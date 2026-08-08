// Import « pseudo-aires » OpenStreetMap : `npm run import`.
//
// Charge dans MongoDB (collection `lieux`) les objets OSM qui décrivent un
// endroit où pique-niquer, via l'API Overpass. Ces lieux ne viennent PAS de
// pique-nique.info : ils portent `source:'openstreetmap'` + un `kind`, un `_id`
// préfixé `osm:` (aucune collision avec les ids numériques), et leurs
// `equipementsActifs` pilotent le filtre thématique du frontend (une aire de
// jeux ne s'affiche sous filtre que si « Aire de jeux » est coché, etc.).
//
// Idempotent : upsert par `_id`, ré-exécutable pour rafraîchir. Throttle entre
// chaque cellule Overpass (politesse envers le service public).
//
// Usage :
//   npm run import                 # le lot par défaut (8 thématiques)
//   npm run import -- jeux         # aires de jeux seules
//   npm run import -- picnic table barbecue
//   npm run import -- banc eau     # hors lot par défaut : très gros volumes
//   npm run import -- --liste      # liste les thématiques et leurs tags
import { connect, close, lieuxCol } from '../db.js';
import { normalizeLieu } from '../inc/lieux/normalize.js';
import { sleep } from '../inc/core/http.js';
import { KINDS, DEFAUT, franceCells, fetchOverpass, elementToRaw } from '../inc/grabber/overpass.js';
import { chargerIndex } from '../inc/geo/toponymes.js';

const THROTTLE_MS = 1500; // pause entre deux cellules Overpass

// Alias courts pour la CLI ; le nom complet du `kind` marche toujours.
const ALIAS = {
  jeux: 'aire-de-jeux',
  repos: 'aire-de-repos',
  service: 'aire-de-service',
  picnic: 'aire-de-pique-nique',
  'pique-nique': 'aire-de-pique-nique',
  table: 'table-de-pique-nique',
  bbq: 'barbecue',
  firepit: 'foyer',
  cafe: 'cafe', café: 'cafe', bakery: 'boulangerie', pastry: 'patisserie',
  'fast_food': 'fast-food',
  bench: 'banc',
  eau: 'point-eau',
  water: 'point-eau',
  ...Object.fromEntries(Object.keys(KINDS).map((k) => [k, k])),
};

/** Résout les thématiques demandées en CLI (le lot `DEFAUT` sinon). */
function selectedKinds() {
  const args = process.argv.slice(2).map((a) => a.toLowerCase());
  if (args.includes('--liste')) {
    console.log('Thématiques disponibles (★ = dans le lot par défaut) :');
    for (const [k, def] of Object.entries(KINDS)) {
      console.log(`  ${DEFAUT.includes(k) ? '★' : ' '} ${k.padEnd(22)} ${def.filter.padEnd(56)} → ${def.base.join(', ')}`);
    }
    process.exit(0);
  }
  if (!args.length) return DEFAUT;
  const kinds = [];
  for (const a of args) {
    const k = ALIAS[a];
    if (!k) {
      console.error(`❌ thématique inconnue: « ${a} », voir « npm run import -- --liste »`);
      process.exit(1);
    }
    if (!kinds.includes(k)) kinds.push(k);
  }
  return kinds;
}

async function main() {
  const kinds = selectedKinds();
  const cells = franceCells();
  const started = Date.now();
  const stats = { fetched: 0, upserted: 0, skipped: 0, cellsFailed: 0 };
  const perKind = Object.fromEntries(kinds.map((k) => [k, 0]));

  await connect();
  console.log(
    `🌳 Import OSM : thématiques: ${kinds.map((k) => KINDS[k].label).join(', ')} ` +
      `· ${cells.length} cellules à interroger`,
  );

  const seen = new Set(); // dédoublonnage inter-cellules (ways à cheval)

  for (let c = 0; c < cells.length; c++) {
    const bbox = cells[c];
    const prefix = `   [${String(c + 1).padStart(String(cells.length).length)}/${cells.length}] bbox ${bbox.join(',')}`;

    const elements = await fetchOverpass(bbox, kinds);
    if (elements === null) {
      stats.cellsFailed++;
      console.log(`${prefix} ✗ échec Overpass (ignorée)`);
      await sleep(THROTTLE_MS);
      continue;
    }
    if (!elements.length) {
      console.log(`${prefix} · 0 élément`);
      await sleep(THROTTLE_MS);
      continue;
    }

    // Index de toponymes limité à la cellule : c'est lui qui nomme les objets
    // OSM anonymes (99 % des tables). Chargé par cellule plutôt que par pays,
    // la lecture Mongo est négligeable devant le throttle Overpass de 1,5 s.
    const index = await chargerIndex({ bbox: [bbox[1], bbox[0], bbox[3], bbox[2]] });

    let cellUp = 0;
    for (const el of elements) {
      // Retrouve la thématique depuis les tags (l'élément peut matcher plusieurs
      // sélecteurs, on prend le premier demandé qui correspond).
      const kind = kinds.find((k) => KINDS[k].match(el.tags || {}));
      if (!kind) continue;

      const mapped = elementToRaw(el, kind, index);
      if (!mapped) continue; // coords inexploitables
      stats.fetched++;

      if (seen.has(mapped._id)) { stats.skipped++; continue; }
      seen.add(mapped._id);

      const doc = {
        ...normalizeLieu(mapped.raw),
        source: 'openstreetmap',
        kind: mapped.kind,
        horaires: mapped.horaires,   // syntaxe OSM brute, cf. elementToRaw
      };
      await lieuxCol().updateOne(
        { _id: mapped._id },
        { $set: doc, $setOnInsert: { noteAvg: null, noteCount: 0 } },
        { upsert: true },
      );
      stats.upserted++;
      perKind[kind]++;
      cellUp++;
    }
    console.log(`${prefix} → ${elements.length} éléments, ${cellUp} écrits`);
    await sleep(THROTTLE_MS);
  }

  const secs = Math.round((Date.now() - started) / 1000);
  const detail = kinds.map((k) => `${KINDS[k].label}: ${perKind[k]}`).join(' · ');
  console.log(
    `✅ import terminé en ${secs}s : ${stats.upserted} pseudo-aires écrites ` +
      `(${detail}), ${stats.skipped} doublons, ${stats.cellsFailed} cellules en échec`,
  );
  await close();
  process.exit(0);
}

main().catch((err) => {
  console.error('❌ import échoué:', err);
  process.exit(1);
});
