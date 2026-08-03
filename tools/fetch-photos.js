// Récupération d'une photo « niveau rue » par lieu : `npm run photos`.
//
// Pour chaque lieu de la base, interroge la chaîne Panoramax → Mapillary
// (cf. inc/streetlevel/) avec ses coordonnées GPS exactes, oriente la vue vers
// le lieu, recadre les 360° et enregistre les JPEG dans
// public/photos/street/<id>-<fournisseur>.jpg. Les références sont écrites dans
// `photosStreet` (et `photoStreet` = la principale) ; les absences de couverture
// « niveau rue » sont mémorisées dans `photoStreetMiss` pour ne pas refaire les
// appels réseau à chaque passage.
//
// Reprise : par défaut un lieu déjà traité (succès OU échec mémorisé) est sauté,
// donc le script se relance sans perdre le travail déjà fait.
//
// Une VUE AÉRIENNE (satellite Esri, zoom maximal) est TOUJOURS récupérée, en
// plus des vues « niveau rue » : l'imagerie aérienne couvre tout le territoire,
// donc c'est souvent la seule image disponible pour une aire isolée.
//
// Fournisseurs « niveau rue » actifs = ceux qui sont configurés :
//   Panoramax  toujours (aucune clé) — CC-BY-SA, image stockable
//   Mapillary  si MAPILLARY_TOKEN     — CC-BY-SA, image stockable
//
// Par défaut la chaîne s'arrête au PREMIER fournisseur qui répond. Avec
// `--all`, tous les fournisseurs configurés sont interrogés et chaque vue est
// conservée (`photosStreet[]`, un fichier `<id>-<fournisseur>.jpg` par vue) ;
// `photoStreet` reste la vue principale.
//
// Usage :
//   npm run photos -- --check              # teste les clés de chaque fournisseur
//   npm run photos                         # toute la base, reprise automatique
//   npm run photos -- --all                # tous les fournisseurs, pas seulement le 1er
//   npm run photos -- --sans-aerien        # sans la vue satellite
//   npm run photos -- --zoom-aerien=18     # vue satellite moins zoomée
//   npm run photos -- --lieu=999           # un seul lieu (retraité même si déjà fait)
//   npm run photos -- --limit=50           # les 50 premiers à traiter
//   npm run photos -- --source=pique-nique.info
//   npm run photos -- --sans-photo         # seulement les lieux sans photo d'origine
//   npm run photos -- --providers=panoramax,mapillary
//   npm run photos -- --radius=120 --throttle=1200
//   npm run photos -- --force              # ignore l'état précédent
//   npm run photos -- --retry-echecs       # rejoue seulement les échecs mémorisés
//   npm run photos -- --dry-run            # n'écrit ni fichier ni base
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, close, lieuxCol } from '../db.js';
import { sleep } from '../inc/core/http.js';
import { streetView, streetViewAll, resolveChain, PROVIDERS } from '../inc/streetlevel/index.js';
import { fetchAerial, MAX_ZOOM } from '../inc/streetlevel/aerial.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.join(__dirname, '..', 'public', 'photos', 'street');
const PUBLIC_PREFIX = '/photos/street';

/* ------------------------------- Options -------------------------------- */
function parseArgs(argv) {
  const o = {
    lieu: null,
    limit: 0,
    source: null,
    radius: 80,
    maxOffAxis: 70,
    throttle: 800,
    providers: null,
    force: false,
    retryEchecs: false,
    sansPhoto: false,
    zoomAerien: MAX_ZOOM,
    sansAerien: false,
    dryRun: false,
    all: false,
    check: false,
  };
  for (const arg of argv) {
    const [k, v] = arg.replace(/^--/, '').split('=');
    switch (k) {
      case 'lieu': o.lieu = String(v); break;
      case 'limit': o.limit = parseInt(v, 10) || 0; break;
      case 'source': o.source = String(v); break;
      case 'radius': o.radius = parseInt(v, 10) || 80; break;
      case 'max-hors-axe': o.maxOffAxis = parseInt(v, 10) || 70; break;
      case 'throttle': o.throttle = parseInt(v, 10) || 0; break;
      case 'providers': o.providers = String(v).split(',').map((s) => s.trim()).filter(Boolean); break;
      case 'force': o.force = true; break;
      case 'retry-echecs': case 'retry-misses': o.retryEchecs = true; break;
      case 'sans-photo': o.sansPhoto = true; break;
      case 'zoom-aerien': o.zoomAerien = parseInt(v, 10) || MAX_ZOOM; break;
      case 'sans-aerien': o.sansAerien = true; break;
      case 'dry-run': o.dryRun = true; break;
      case 'all': o.all = true; break;
      case 'check': case 'verifier': o.check = true; break;
      default:
        console.error(`❌ option inconnue: --${k}`);
        process.exit(1);
    }
  }
  if (o.providers) {
    const bad = o.providers.filter((p) => !PROVIDERS[p]);
    if (bad.length) {
      console.error(`❌ fournisseur inconnu: ${bad.join(', ')} (attendu: ${Object.keys(PROVIDERS).join(' | ')})`);
      process.exit(1);
    }
  }
  return o;
}

/** Filtre Mongo des lieux à traiter. */
function buildQuery(o) {
  if (o.lieu) return { _id: o.lieu };
  const q = { valid: { $ne: false }, latitude: { $ne: null }, longitude: { $ne: null } };
  if (o.source) q.source = o.source;
  if (o.sansPhoto) q.photos = { $in: [null, []] };
  if (o.retryEchecs) {
    q.photoStreetMiss = { $exists: true };
    q.photoStreet = { $exists: false };
  } else if (!o.force) {
    // Reprise : on ignore ce qui a déjà été tenté (succès comme échec).
    q.photoStreet = { $exists: false };
    q.photoStreetMiss = { $exists: false };
  }
  return q;
}

/** `osm:n123` → `osm-n123` : un id utilisable tel quel dans un nom de fichier/URL. */
const safeName = (id) => String(id).replace(/[^A-Za-z0-9._-]/g, '-');
const fileFor = (id, provider) => `${safeName(id)}-${provider}.jpg`;

/**
 * Vérifie la configuration de chaque fournisseur sur un point volontairement
 * bien couvert (place de l'Hôtel-de-Ville, Paris) : dit lequel répond, lequel
 * manque de clé, et lequel a une clé refusée.
 */
async function checkProviders() {
  const LAT = 48.85699, LNG = 2.35201;
  console.log('🔑 Vérification des fournisseurs (point test : Paris, Hôtel de Ville)\n');
  for (const name of Object.keys(PROVIDERS)) {
    const p = PROVIDERS[name];
    if (!p.available()) {
      const env = { mapillary: 'MAPILLARY_TOKEN' }[name];
      console.log(`   ⚪ ${name.padEnd(10)} non configuré${env ? ` — renseignez ${env} dans .env` : ''}`);
      continue;
    }
    // Erreur classique : coller le « Client secret » au lieu de l'Access Token.
    if (name === 'mapillary' && !/^MLY\|/.test(process.env.MAPILLARY_TOKEN || '')) {
      console.log('   🔴 mapillary  jeton au mauvais format — attendu « MLY|<id>|<jeton> » ' +
        '(c\'est l\'Access Token, pas le Client secret)');
      continue;
    }
    try {
      const hit = await p.find(LAT, LNG, { radius: 80 });
      if (!hit) { console.log(`   🟡 ${name.padEnd(10)} clé acceptée, mais aucune photo sur le point test`); continue; }
      const img = await p.fetchImage(hit, 0, {});
      console.log(`   🟢 ${name.padEnd(10)} OK — photo ${Math.round(img.length / 1024)} ko` +
        `${hit.distance != null ? `, à ${hit.distance} m` : ''}${hit.storable ? '' : ' (non stockable)'}`);
    } catch (err) {
      console.log(`   🔴 ${name.padEnd(10)} ÉCHEC — ${err.message}`);
    }
  }
  // La vue aérienne ne demande aucune clé : on vérifie juste qu'elle répond.
  try {
    const a = await fetchAerial(LAT, LNG, {});
    console.log(`   🟢 ${'aérien'.padEnd(10)} OK — vue satellite ${Math.round(a.image.length / 1024)} ko` +
      ` (zoom ${a.zoom}, ~${a.metersPerPixel} m/pixel)`);
  } catch (err) {
    console.log(`   🔴 ${'aérien'.padEnd(10)} ÉCHEC — ${err.message}`);
  }
  console.log('\n   Documentation des clés : voir .env.modele');
}

/* --------------------------------- Main --------------------------------- */
async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.check) { await checkProviders(); process.exit(0); }
  const chain = resolveChain(o.providers || undefined);
  if (!chain.length && o.sansAerien) {
    console.error('❌ aucune source disponible (chaîne vide et vue aérienne désactivée).');
    process.exit(1);
  }

  await connect();
  const query = buildQuery(o);
  let cursor = lieuxCol().find(query, {
    projection: { nom: 1, latitude: 1, longitude: 1, source: 1, photos: 1 },
  });
  if (o.limit) cursor = cursor.limit(o.limit);
  const docs = await cursor.toArray();

  if (o.lieu && !docs.length) {
    console.error(`❌ lieu #${o.lieu} introuvable en base.`);
    await close();
    process.exit(1);
  }

  console.log(
    `📷 ${docs.length} lieu(x) à traiter · chaîne: ${chain.map((p) => p.name).join(' → ') || '(aucune)'}` +
      `${o.sansAerien ? '' : ` + aérien z${Math.min(o.zoomAerien, MAX_ZOOM)}`}` +
      ` · rayon ${o.radius} m${o.dryRun ? ' · DRY-RUN' : ''}`,
  );
  const inactifs = Object.keys(PROVIDERS).filter((n) => !chain.some((p) => p.name === n));
  if (inactifs.length) console.log(`   (non configuré(s), ignoré(s) : ${inactifs.join(', ')})`);
  if (!docs.length) { await close(); process.exit(0); }

  if (!o.dryRun) await fs.mkdir(OUT_DIR, { recursive: true });

  const started = Date.now();
  const stats = { ok: 0, vide: 0, erreur: 0, nonStocke: 0 };
  const perProvider = {};
  let consecutiveErrors = 0;
  const width = String(docs.length).length;

  for (let i = 0; i < docs.length; i++) {
    const d = docs[i];
    const prefix = `   [${String(i + 1).padStart(width)}/${docs.length}] #${d._id} ${(d.nom || '').slice(0, 38)}`;

    const opts = {
      chain: o.providers || undefined,
      radius: o.radius,
      maxOffAxis: o.maxOffAxis,
    };
    // `--all` : on interroge TOUS les fournisseurs et on garde chaque vue,
    // au lieu de s'arrêter au premier qui répond.
    let hits = [];
    try {
      hits = o.all
        ? await streetViewAll(d.latitude, d.longitude, opts)
        : [await streetView(d.latitude, d.longitude, opts)].filter(Boolean);
      consecutiveErrors = 0;
    } catch (err) {
      // streetView avale déjà les erreurs par fournisseur : un throw ici est
      // anormal (bug, mémoire…) → on compte et on continue.
      stats.erreur++;
      consecutiveErrors++;
      console.log(`${prefix} ✗ erreur: ${err.message}`);
    }
    if (!hits.length) stats.vide++;   // aucune vue « niveau rue » (l'aérien reste)

    // Vue aérienne : TOUJOURS récupérée, en plus des vues niveau rue. Elle
    // arrive en dernier (la vue au sol reste la photo principale) — sauf si
    // c'est la seule, auquel cas elle devient la principale.
    if (!o.sansAerien) {
      try {
        const aerial = await fetchAerial(d.latitude, d.longitude, { zoom: o.zoomAerien });
        if (aerial) hits.push(aerial);
      } catch (err) {
        console.log(`${prefix} ⚠ vue aérienne indisponible : ${err.message}`);
      }
    }

    if (!hits.length) {
      console.log(`${prefix} · aucune image`);
      if (!o.dryRun) {
        await lieuxCol().updateOne(
          { _id: d._id },
          { $set: { photoStreetMiss: { at: new Date(), radius: o.radius } } },
        );
      }
      // Backoff si le réseau/les fournisseurs déraillent en série.
      await sleep(o.throttle + (consecutiveErrors > 3 ? 5000 : 0));
      continue;
    }

    const entries = [];
    for (const h of hits) {
      perProvider[h.provider] = (perProvider[h.provider] || 0) + 1;

      // Licence : seules les sources ouvertes sont écrites sur disque.
      let url = null;
      if (h.storable) {
        const file = fileFor(d._id, h.provider);
        if (!o.dryRun) await fs.writeFile(path.join(OUT_DIR, file), h.image);
        url = `${PUBLIC_PREFIX}/${file}`;
      } else {
        stats.nonStocke++;
      }

      entries.push({
        url,
        provider: h.provider,
        providerId: String(h.id),
        heading: h.heading,
        distance: h.distance ?? null,
        camera: { lat: h.lat, lon: h.lng },
        date: h.date || null,
        license: h.license || null,
        attribution: h.attribution,
        storable: !!h.storable,
        bytes: h.image.length,
        ...(h.zoom ? { zoom: h.zoom, metersPerPixel: h.metersPerPixel } : {}),
        fetchedAt: new Date(),
      });
    }

    if (!o.dryRun) {
      // `photoStreet` = la vue principale (compat) ; `photosStreet` = toutes.
      await lieuxCol().updateOne(
        { _id: d._id },
        { $set: { photoStreet: entries[0], photosStreet: entries }, $unset: { photoStreetMiss: '' } },
      );
    }
    stats.ok++;
    console.log(
      `${prefix} ✅ ` + hits.map((h) => `${h.provider}` +
        `${h.zoom ? ` z${h.zoom}` : ''}` +
        `${h.distance ? ` ${h.distance}m` : ''}` +
        `${h.provider === 'aerien' ? '' : ` cap ${h.heading}°${h.isPano ? ' 360°' : ''}`}` +
        ` ${Math.round(h.image.length / 1024)}ko` +
        `${h.storable ? '' : ' (non stockée)'}`).join('  |  '),
    );

    await sleep(o.throttle);
  }

  const secs = Math.round((Date.now() - started) / 1000);
  const detail = Object.entries(perProvider).map(([p, n]) => `${p}: ${n}`).join(' · ') || '—';
  console.log(
    `✅ terminé en ${secs}s — ${stats.ok} photo(s) (${detail}), ` +
      `${stats.vide} sans vue niveau rue, ${stats.erreur} erreur(s)` +
      `${stats.nonStocke ? `, ${stats.nonStocke} non stockée(s) (licence)` : ''}`,
  );
  await close();
  process.exit(0);
}

main().catch(async (err) => {
  console.error('❌ récupération des photos échouée:', err);
  await close().catch(() => {});
  process.exit(1);
});
