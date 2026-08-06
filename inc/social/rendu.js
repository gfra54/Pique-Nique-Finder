// Sert index.html avec ses balises de partage calculées côté serveur.
//
// Monté AVANT `express.static`, sinon le statique répondrait `/` en premier et
// la page partirait sans balises — même piège que le proxy photo.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getItineraire } from '../itineraires/store.js';
import { contexte, balises, baseUrl, urlCanonique } from './meta.js';
import { imageApercu } from './image.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INDEX = path.join(__dirname, '..', '..', 'public', 'index.html');

// Le gabarit est relu à chaque démarrage seulement : index.html ne change pas
// en production, et le relire à chaque requête coûterait un accès disque par
// visiteur.
let gabarit = null;
const chargerGabarit = () => (gabarit ??= fs.readFileSync(INDEX, 'utf8'));

/* --------------------------- Cache CDN ---------------------------------- */
// Durées de vie côté CDN, en secondes. Le NAVIGATEUR, lui, revalide toujours :
// c'est le CDN qu'on laisse servir sans repasser par nous.
//
// `CDN-Cache-Control` prime sur `Cache-Control` chez Cloudflare, ce qui permet
// de donner zéro au navigateur et beaucoup à l'edge — sans cette séparation, un
// visiteur garderait une page figée dans son propre cache, hors de portée de
// toute purge.
const TTL = {
  // Page nue. Son contenu ne dépend de rien, mais elle forme un COUPLE avec
  // app.js/styles.css, servis par `express.static` en `max-age=0` — donc
  // revalidés à chaque visite. Une heure d'edge sur la page, c'était une heure
  // pendant laquelle une mise en ligne servait l'ancien HTML avec le nouveau
  // script : un `getElementById` d'un élément pas encore présent plantait au
  // niveau racine et la carte entière restait blanche. Le TTL de la coquille
  // borne ce décalage, d'où la minute (comme le lien court).
  defaut: 60,
  // Fiche ou itinéraire : un lieu peut être renommé (`npm run nommer`) ou
  // recevoir sa photo via la file à la demande. Quelques minutes suffisent à
  // absorber une rafale de robots sans figer le contenu pour la journée.
  contenu: 600,
  // Lien court : MUTABLE par conception — tant que son auteur détient le jeton,
  // chaque modification de l'itinéraire est poussée sous le même code, et un
  // lien déjà diffusé doit montrer la dernière version. Une minute suffit à
  // encaisser les robots qui arrivent tous ensemble au premier partage, sans
  // qu'aucun humain ne puisse voir une version périmée.
  lienCourt: 60,
};

function poserCache(res, ttl) {
  // `stale-while-revalidate` : passé le délai, l'edge sert l'ancienne copie et
  // rafraîchit en tâche de fond. Personne n'attend jamais un rendu.
  res.set('Cache-Control', 'public, max-age=0, must-revalidate');
  res.set('CDN-Cache-Control', `public, max-age=${ttl}, stale-while-revalidate=${ttl * 6}`);
}

/** Remplace le <title> d'origine et insère les balises juste avant </head>. */
function injecter(html, bloc) {
  return html
    .replace(/\s*<title>[\s\S]*?<\/title>/i, '')
    .replace('</head>', `${bloc}\n</head>`);
}

/**
 * Middleware Express pour `/` et `/i/:id`.
 *
 * Une erreur ici ne doit JAMAIS empêcher la page de s'afficher : en cas de
 * pépin (base indisponible, S3 muet, OSRM lent), on sert le gabarit brut. Un
 * aperçu manquant est un désagrément, une page blanche est une panne.
 */
export function servirPage(req, res) {
  rendre(req).then(({ html, ttl }) => {
    poserCache(res, ttl);
    res.type('html').send(html);
  }).catch((err) => {
    console.warn(`⚠️  rendu social : ${err.message}`);
    // Réponse dégradée (gabarit sans balises) : surtout NE PAS la mettre en
    // cache, sinon une panne d'une seconde fige une page amputée pendant une
    // heure sur tout le réseau.
    res.set('Cache-Control', 'no-store');
    res.set('CDN-Cache-Control', 'no-store');
    fsp.readFile(INDEX, 'utf8').then((h) => res.type('html').send(h)).catch(() => res.sendFile(INDEX));
  });
}

async function rendre(req) {
  const html = chargerGabarit();
  const base = baseUrl(req);

  // Lien court : la requête stockée redonne l'état, donc le contexte. C'est le
  // lien que les gens partagent réellement — sans cette résolution, tous les
  // partages auraient le même aperçu générique.
  let params = new URLSearchParams(req.query);
  const code = req.params.id ? String(req.params.id) : null;
  if (code) {
    const it = await getItineraire(code);
    if (it && it.query) params = new URLSearchParams(it.query);
  }
  // Canonique NORMALISÉE : on écarte l'état de carte (lat/lon/z/eq/panel…), qui
  // ne change pas le contenu. Sans ça, chaque déplacement de carte engendrait
  // une URL distincte — doublons pour les moteurs, cache CDN inutilisable.
  const url = urlCanonique(base, params, code);

  const ctx = await contexte(params);
  const image = await imageApercu(ctx, base);
  const ttl = code ? TTL.lienCourt : (ctx.type === 'defaut' ? TTL.defaut : TTL.contenu);
  return { html: injecter(html, balises(ctx, base, url, image)), ttl };
}
