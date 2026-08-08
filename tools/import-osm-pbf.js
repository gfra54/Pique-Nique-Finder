// Import OSM multi-pays par extraits Geofabrik : `npm run import-pbf`.
//
// Même résultat en base que `npm run import` (Overpass), mais praticable à
// l'échelle de plusieurs pays : ~1 min par pays au lieu de ~2 h pour la France
// seule. Overpass reste le bon outil pour rafraîchir une zone précise.
//
// SÉQUENTIEL PAR CONSTRUCTION : les six extraits pèsent 14,8 Go pour ~9 Go
// libres sur cette machine. On télécharge, on filtre, on écrit, on efface, puis
// on passe au pays suivant. `--garder` conserve les .pbf (cache de 24 h) si la
// place le permet.
//
// Usage :
//   npm run import-pbf                        # les 6 pays, thèmes par défaut
//   npm run import-pbf -- --pays=CH           # un seul pays
//   npm run import-pbf -- --pays=CH,BE picnic table
//   npm run import-pbf -- --garder            # ne pas effacer les extraits
//   npm run import-pbf -- --dry-run           # ne rien écrire en base
//   npm run import-pbf -- --sans-noms         # ne pas dériver les noms de toponymes
import fsp from 'node:fs/promises';
import { connect, close, lieuxCol } from '../db.js';
import { normalizeLieu } from '../inc/lieux/normalize.js';
import { KINDS, DEFAUT, elementToRaw } from '../inc/grabber/overpass.js';
import { EXTRAITS, osmiumDisponible, telecharger, filtrerEtExporter, lireElements } from '../inc/grabber/pbf.js';
import { chargerIndex } from '../inc/geo/toponymes.js';

const ALIAS = {
  jeux: 'aire-de-jeux', repos: 'aire-de-repos', service: 'aire-de-service',
  picnic: 'aire-de-pique-nique', 'pique-nique': 'aire-de-pique-nique',
  table: 'table-de-pique-nique', bbq: 'barbecue', firepit: 'foyer',
  café: 'cafe', bakery: 'boulangerie', pastry: 'patisserie', 'fast_food': 'fast-food',
  bench: 'banc', eau: 'point-eau', water: 'point-eau',
  ...Object.fromEntries(Object.keys(KINDS).map((k) => [k, k])),
};

function parseArgs(argv) {
  const o = { pays: Object.keys(EXTRAITS), kinds: [], garder: false, dryRun: false, force: false, sansNoms: false };
  for (const arg of argv) {
    if (!arg.startsWith('--')) {
      const k = ALIAS[arg.toLowerCase()];
      if (!k) { console.error(`❌ thématique inconnue : « ${arg} », voir « npm run import -- --liste »`); process.exit(1); }
      if (!o.kinds.includes(k)) o.kinds.push(k);
      continue;
    }
    const [c, v] = arg.replace(/^--/, '').split('=');
    switch (c) {
      case 'pays': {
        const codes = String(v || '').toUpperCase().split(',').map((s) => s.trim()).filter(Boolean);
        const bad = codes.filter((x) => !EXTRAITS[x]);
        if (!codes.length || bad.length) {
          console.error(`❌ --pays attend ${Object.keys(EXTRAITS).join(' | ')} (reçu : ${v || '-'})`);
          process.exit(1);
        }
        o.pays = codes; break;
      }
      case 'garder': o.garder = true; break;
      case 'sans-noms': o.sansNoms = true; break;
      case 'dry-run': o.dryRun = true; break;
      case 'force': o.force = true; break;
      default: console.error(`❌ option inconnue : --${c}`); process.exit(1);
    }
  }
  if (!o.kinds.length) o.kinds = DEFAUT;
  return o;
}

async function importerPays(code, o, stats) {
  const t0 = Date.now();
  console.log(`\n🌍 ${code}`);
  const log = (m) => console.log(m);

  const pbf = await telecharger(code, { force: o.force, log });
  // L'index de toponymes vient du MÊME extrait, chargé avant d'écrire quoi que
  // ce soit : c'est lui qui donne un nom aux 99 % d'objets OSM qui n'en ont pas.
  // Vide si `npm run toponymes` n'a pas encore tourné pour ce pays : l'import
  // reste alors identique à ce qu'il était (libellé générique).
  const index = o.sansNoms ? null : await chargerIndex({ pays: code });
  if (index) log(`   ${index.taille} toponyme(s) en index`);
  const geo = await filtrerEtExporter(pbf, o.kinds, { log });

  const perKind = {};
  let lus = 0, ecrits = 0, ignores = 0;
  let lot = [];
  const vider = async () => {
    if (!lot.length || o.dryRun) { lot = []; return; }
    await lieuxCol().bulkWrite(lot, { ordered: false });
    lot = [];
  };

  for await (const { element, kind } of lireElements(geo, o.kinds)) {
    lus++;
    const mapped = elementToRaw(element, kind, index);
    if (!mapped) { ignores++; continue; }   // coordonnées inexploitables
    const doc = {
      ...normalizeLieu(mapped.raw), source: 'openstreetmap', kind: mapped.kind,
      horaires: mapped.horaires,   // syntaxe OSM brute, cf. elementToRaw
    };
    lot.push({
      updateOne: {
        filter: { _id: mapped._id },
        update: { $set: doc, $setOnInsert: { noteAvg: null, noteCount: 0 } },
        upsert: true,
      },
    });
    perKind[kind] = (perKind[kind] || 0) + 1;
    ecrits++;
    if (lot.length >= 2000) await vider();
  }
  await vider();

  await fsp.rm(geo, { force: true });
  if (!o.garder) await fsp.rm(pbf, { force: true });

  const secs = Math.round((Date.now() - t0) / 1000);
  console.log(
    `   ✅ ${ecrits} objet(s) en ${secs}s` +
    `${ignores ? ` (${ignores} sans coordonnées)` : ''}, ` +
    Object.entries(perKind).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}: ${n}`).join(' · '),
  );
  stats.ecrits += ecrits;
  stats.lus += lus;
  for (const [k, n] of Object.entries(perKind)) stats.perKind[k] = (stats.perKind[k] || 0) + n;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));

  if (!(await osmiumDisponible())) {
    console.error('❌ osmium introuvable. Dépendance système : sudo apt install osmium-tool');
    process.exit(1);
  }

  await connect();
  console.log(
    `📦 Import OSM par extraits : pays : ${o.pays.join(', ')} · ` +
    `${o.kinds.length} thématique(s)${o.dryRun ? ' · DRY-RUN' : ''}` +
    `${o.garder ? ' · extraits conservés' : ''}`,
  );

  const stats = { lus: 0, ecrits: 0, perKind: {}, echecs: [] };
  const t0 = Date.now();
  for (const code of o.pays) {
    try {
      await importerPays(code, o, stats);
    } catch (err) {
      stats.echecs.push(`${code}: ${err.message}`);
      console.error(`   ✗ ${code} : ${err.message}`);
    }
  }

  const mins = Math.round((Date.now() - t0) / 60000);
  console.log(
    `\n✅ ${stats.ecrits} objet(s) écrit(s) en ${mins} min sur ${o.pays.length} pays\n   ` +
    Object.entries(stats.perKind).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}: ${n}`).join(' · '),
  );
  if (stats.echecs.length) console.log(`   ⚠️  échecs : ${stats.echecs.join(' | ')}`);

  await close();
  process.exit(stats.echecs.length ? 1 : 0);
}

main().catch(async (err) => {
  console.error('❌ import échoué :', err);
  await close().catch(() => {});
  process.exit(1);
});
