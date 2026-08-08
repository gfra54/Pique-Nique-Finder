// Construction de l'index de toponymes : `npm run toponymes`.
//
// Remplit la collection `toponymes` (parcs, bois, lacs, lieux-dits, communes)
// avec laquelle `npm run nommer` et les imports OSM fabriquent un nom pour les
// centaines de milliers d'objets OSM qui n'en ont pas. Voir inc/geo/toponymes.js
// pour le pourquoi et pour les classes retenues.
//
// Deux chemins, selon l'échelle : les mêmes que pour les lieux :
//   * `--pays=CH`   extrait Geofabrik + osmium (un pays en quelques minutes).
//                   Réutilise le .pbf en cache s'il a moins de 24 h, donc
//                   l'enchaîner à `npm run import-pbf -- --pays=CH --garder`
//                   ne coûte qu'un seul téléchargement.
//   * `--bbox=w,s,e,n`  Overpass, pour une zone précise (mise au point, correctif
//                   local) : inutilisable à l'échelle d'un pays.
//
// Idempotent (upsert par `_id`), donc ré-exécutable sans dommage.
//
// Usage :
//   npm run toponymes -- --pays=FR
//   npm run toponymes -- --pays=FR,BE,CH --garder
//   npm run toponymes -- --bbox=5.01,47.29,5.03,47.31
import fsp from 'node:fs/promises';
import { connect, close } from '../db.js';
import { paysDe } from '../inc/geo/pays.js';
import {
  CLASSES, classeDe, expressionsOsmium, requeteOverpass, bboxDe, toponymeDoc, ecrireToponymes,
} from '../inc/geo/toponymes.js';
import { postOverpass } from '../inc/grabber/overpass.js';
import {
  EXTRAITS, osmiumDisponible, telecharger, fluxGeojson, lireFeatures, decoderId,
} from '../inc/grabber/pbf.js';

const LOT = 5000;

function parseArgs(argv) {
  const o = { pays: null, bbox: null, garder: false, force: false, dryRun: false };
  for (const arg of argv) {
    const [c, v] = arg.replace(/^--/, '').split('=');
    switch (c) {
      case 'pays': {
        const codes = String(v || '').toUpperCase().split(',').map((s) => s.trim()).filter(Boolean);
        const inconnus = codes.filter((x) => !EXTRAITS[x]);
        if (!codes.length || inconnus.length) {
          console.error(`❌ --pays attend ${Object.keys(EXTRAITS).join(' | ')} (reçu : ${v || '-'})`);
          process.exit(1);
        }
        o.pays = codes; break;
      }
      case 'bbox': {
        const n = String(v || '').split(',').map(Number);
        if (n.length !== 4 || n.some((x) => !Number.isFinite(x))) {
          console.error('❌ --bbox attend w,s,e,n en degrés');
          process.exit(1);
        }
        o.bbox = n; break;
      }
      case 'garder': o.garder = true; break;
      case 'force': o.force = true; break;
      case 'dry-run': o.dryRun = true; break;
      default: console.error(`❌ option inconnue : --${c}`); process.exit(1);
    }
  }
  if (!o.pays && !o.bbox) {
    console.error('❌ précisez --pays=FR[,BE…] ou --bbox=w,s,e,n');
    process.exit(1);
  }
  return o;
}

/** Écrit un lot et rend le nombre de documents envoyés. */
async function vider(lot, o) {
  if (!lot.length || o.dryRun) { const n = lot.length; lot.length = 0; return o.dryRun ? n : 0; }
  const n = await ecrireToponymes(lot);
  lot.length = 0;
  return n;
}

async function importerPays(code, o, stats) {
  console.log(`\n🌍 ${code}`);
  const log = (m) => console.log(m);
  const pbf = await telecharger(code, { force: o.force, log });
  // Flux plutôt que fichier : l'export des toponymes norvégiens pèse 2,9 Go,
  // celui de la France ne tiendrait pas sur le disque libre.
  const sortie = await fluxGeojson(pbf, expressionsOsmium(), 'toponymes', { log });

  const lot = [];
  let ecrits = 0;
  for await (const f of lireFeatures(sortie.flux)) {
    const tags = f.properties || {};
    const nom = (tags.name || '').trim();
    if (!nom) continue;                       // un toponyme sans nom n'est pas un toponyme
    const classe = classeDe(tags);
    if (!classe) continue;
    const { type, id } = decoderId(String(f.id || ''));
    if (!type || !id) continue;
    const bbox = bboxDe(f.geometry);
    if (!bbox) continue;
    const lat = (bbox[1] + bbox[3]) / 2, lon = (bbox[0] + bbox[2]) / 2;
    lot.push(toponymeDoc({
      id: `osm:${type[0]}${id}`, nom, classe, lat, lon, bbox, pays: paysDe(lat, lon),
    }));
    ecrits++;
    if (lot.length >= LOT) await vider(lot, o);
    stats.parClasse[classe] = (stats.parClasse[classe] || 0) + 1;
  }
  await vider(lot, o);
  await sortie.fini;
  await sortie.nettoyer();
  if (!o.garder) await fsp.rm(pbf, { force: true });

  console.log(`   ✅ ${ecrits} toponyme(s)`);
  stats.ecrits += ecrits;
}

async function importerBbox(bbox, o, stats) {
  const [w, s, e, n] = bbox;
  console.log(`\n🗺️  bbox ${bbox.join(',')} (Overpass)`);
  const elements = await postOverpass(requeteOverpass([s, w, n, e]));
  if (elements === null) { console.error('   ✗ Overpass en échec'); return; }

  const lot = [];
  for (const el of elements) {
    const tags = el.tags || {};
    const nom = (tags.name || '').trim();
    const classe = classeDe(tags);
    if (!nom || !classe) continue;
    // `out bb` rend l'emprise des ways/relations ; un node n'a que sa position
    // (pas d'emprise, donc pas de test d'appartenance pour lui).
    const b = el.bounds ? [el.bounds.minlon, el.bounds.minlat, el.bounds.maxlon, el.bounds.maxlat] : null;
    const lat = b ? (b[1] + b[3]) / 2 : el.lat;
    const lon = b ? (b[0] + b[2]) / 2 : el.lon;
    if (typeof lat !== 'number' || typeof lon !== 'number') continue;
    lot.push(toponymeDoc({
      id: `osm:${el.type[0]}${el.id}`, nom, classe, lat, lon, bbox: b, pays: paysDe(lat, lon),
    }));
    stats.parClasse[classe] = (stats.parClasse[classe] || 0) + 1;
    stats.ecrits++;
  }
  await vider(lot, o);
  console.log(`   ✅ ${stats.ecrits} toponyme(s)`);
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.pays && !(await osmiumDisponible())) {
    console.error('❌ osmium introuvable. Dépendance système : sudo apt install osmium-tool');
    process.exit(1);
  }

  await connect();
  console.log(
    `🏷️  Index de toponymes : classes : ${Object.entries(CLASSES)
      .map(([k, c]) => `${k} (≤${c.rayon} m)`).join(', ')}${o.dryRun ? ' · DRY-RUN' : ''}`,
  );

  const stats = { ecrits: 0, parClasse: {} };
  const t0 = Date.now();
  if (o.bbox) await importerBbox(o.bbox, o, stats);
  for (const code of o.pays || []) await importerPays(code, o, stats);

  console.log(
    `\n✅ ${stats.ecrits} toponyme(s) en ${Math.round((Date.now() - t0) / 1000)}s : ` +
    Object.entries(stats.parClasse).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}: ${n}`).join(' · '),
  );
  await close();
  process.exit(0);
}

main().catch(async (err) => {
  console.error('❌ import de toponymes échoué :', err);
  await close().catch(() => {});
  process.exit(1);
});
