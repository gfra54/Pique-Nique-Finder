// Bootstrap Express : API /api/* + frontend statique ./public + cron grabber.
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import helmet from 'helmet';
import cors from 'cors';
import rateLimit from 'express-rate-limit';

import { config } from './inc/core/config.js';
import { connect, lieuxCol } from './db.js';
import { startCron } from './inc/grabber/cron.js';
import { runGrab } from './inc/grabber/index.js';
import { startPhotoQueueCron } from './inc/photos/worker.js';
import { photoProxy } from './inc/photos/proxy.js';
import { servirPage } from './inc/social/rendu.js';

// Modules de route (chacun exporte `default` = router et `routePath`).
import * as photos from './routes/photos.js';
import * as clusters from './routes/clusters.js';
import * as lieux from './routes/lieux.js';
import * as notes from './routes/notes.js';
import * as equipements from './routes/equipements.js';
import * as admin from './routes/admin.js';
import * as itineraires from './routes/itineraires.js';
import * as print from './routes/print.js';

// L'ordre compte : trois routers partagent le préfixe /lieux. `photos` passe en
// premier — sinon son `GET /photos-queue` serait avalé par le `GET /:id` de
// `lieux`, qui répondrait « Lieu not found » pour l'id « photos-queue ».
const routes = { photos, clusters, lieux, notes, equipements, admin, itineraires, print };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

// CSP désactivée : le frontend charge des CDN (Leaflet/Turf) + inline.
// referrerPolicy désactivée : helmet pose sinon `Referrer-Policy: no-referrer`,
// ce qui prive les serveurs de tuiles OpenStreetMap du Referer qu'exige leur
// politique d'usage → tuiles « Access blocked / 403 ». Sans cet en-tête, le
// navigateur envoie son origine par défaut (strict-origin-when-cross-origin).
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
  referrerPolicy: false,
}));
// CORS UNIQUEMENT sur l'API, pas sur les pages.
//
// `cors({origin:true})` renvoie l'origine de la requête, ce qui l'oblige à poser
// `Vary: Origin`. Or Cloudflare refuse de mettre en cache toute réponse dont le
// `Vary` porte autre chose qu'`Accept-Encoding` : appliqué à la racine, ce
// middleware condamnait chaque page au statut DYNAMIC, quels que soient les
// en-têtes de cache. Le HTML n'a de toute façon aucun besoin de CORS — il est
// chargé par navigation, pas par XHR d'une autre origine.
app.use('/api', cors({ origin: config.corsOrigin === '*' ? true : config.corsOrigin }));
app.use(express.json());

// L'app tourne derrière un reverse-proxy (pm2 sur 8421, nginx devant) qui pose
// `X-Forwarded-For`. Sans ce réglage, express-rate-limit lève
// ERR_ERL_UNEXPECTED_X_FORWARDED_FOR et compte tout le monde sur l'IP du proxy.
// La valeur est le NOMBRE de sauts de confiance, pas `true` : `true` ferait
// confiance à un en-tête envoyé par le client, qui pourrait alors se donner une
// IP différente à chaque requête et contourner les quotas.
app.set('trust proxy', config.trustProxy);

app.use((req, _res, next) => {
  if (req.path.startsWith('/api')) console.log(`➡️  ${req.method} ${req.originalUrl}`);
  next();
});

// Rate limit sur /api/lieux (protège surtout le POST des notes).
app.use('/api/lieux', rateLimit({ windowMs: 60_000, max: 120, standardHeaders: true, legacyHeaders: false }));
// Itinéraires partagés : création/mise à jour appelées à chaque modification.
app.use('/api/itineraires', rateLimit({ windowMs: 60_000, max: 90, standardHeaders: true, legacyHeaders: false }));
// Feuille de route PDF : coûteuse (tuiles + photos + rendu) → quota serré.
app.use('/api/print', rateLimit({ windowMs: 60_000, max: 12, standardHeaders: true, legacyHeaders: false }));

// Montage automatique des routers sous /api/<routePath>.
for (const name in routes) {
  const mod = routes[name];
  if (!mod.default || !mod.routePath) {
    console.warn(`⚠️  route "${name}" sans default/routePath, ignorée`);
    continue;
  }
  app.use(`/api${mod.routePath}`, mod.default);
  console.log(`🔗 /api${mod.routePath} (${name})`);
}

// Pages HTML : servies par `servirPage`, qui calcule les balises Open Graph
// côté serveur — les robots des réseaux sociaux n'exécutent pas JavaScript,
// donc une carte de partage ne peut pas être posée depuis app.js.
// AVANT express.static, sinon le statique répondrait `/` sans les balises.
// Les liens courts /i/<code> résolvent en plus la requête stockée pour retrouver
// le lieu ou l'itinéraire partagé. (Les assets d'index.html sont en absolu.)
app.get('/', servirPage);
app.get('/i/:id', servirPage);

// Photos : le chemin est le même qu'avant, le contenu vient du bucket S3.
// AVANT express.static, sinon un fichier encore présent dans public/photos/street
// (migration non terminée, ou pas encore nettoyée) prendrait le dessus. Le proxy
// rend la main s'il n'y a pas de S3 configuré ou pas d'objet : le service
// statique répond alors comme avant.
app.get('/photos/street/:file', photoProxy);

// Frontend statique à la racine.
app.use('/', express.static(path.join(__dirname, 'public')));

connect(config.mongoUri).then(async () => {
  app.listen(config.port, () => {
    console.log(`🥪 Serveur prêt : http://localhost:${config.port}/`);
    console.log(`   API : http://localhost:${config.port}/api/lieux`);
    startCron();
    startPhotoQueueCron();
  });

  // Optionnel : premier remplissage si la base est vide.
  if (config.grabOnEmpty) {
    const count = await lieuxCol().countDocuments({}, { limit: 1 });
    if (count === 0) {
      console.log('📭 base vide → lancement d\'un grab initial en tâche de fond…');
      runGrab().catch((err) => console.error('❌ grab initial échoué:', err));
    }
  }
});
