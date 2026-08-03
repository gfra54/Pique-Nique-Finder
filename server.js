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

// Modules de route (chacun exporte `default` = router et `routePath`).
import * as lieux from './routes/lieux.js';
import * as notes from './routes/notes.js';
import * as equipements from './routes/equipements.js';
import * as admin from './routes/admin.js';
import * as itineraires from './routes/itineraires.js';
import * as print from './routes/print.js';

// L'ordre compte : `lieux` (/:id) avant `notes` (/:id/notes) — chemins disjoints.
const routes = { lieux, notes, equipements, admin, itineraires, print };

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
app.use(cors({ origin: config.corsOrigin === '*' ? true : config.corsOrigin }));
app.use(express.json());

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

// Liens courts /i/<code> : servent l'app, qui résout le code via l'API et
// restaure l'état. (Les assets d'index.html sont référencés en absolu.)
app.get('/i/:id', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// Frontend statique à la racine.
app.use('/', express.static(path.join(__dirname, 'public')));

connect(config.mongoUri).then(async () => {
  app.listen(config.port, () => {
    console.log(`🥪 Serveur prêt : http://localhost:${config.port}/`);
    console.log(`   API : http://localhost:${config.port}/api/lieux`);
    startCron();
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
