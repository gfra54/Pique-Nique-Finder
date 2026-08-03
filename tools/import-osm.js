// Import « pseudo-aires » OpenStreetMap : `npm run import`.
//
// Charge dans MongoDB (collection `lieux`) les aires de jeux, aires de repos et
// aires de service issues d'OpenStreetMap via l'API Overpass. Ces lieux ne
// viennent PAS de pique-nique.info : ils portent `source:'openstreetmap'` + un
// `kind`, un `_id` préfixé `osm:` (aucune collision avec les ids numériques), et
// leurs `equipementsActifs` pilotent le filtre thématique du frontend (une aire
// de jeux ne s'affiche sous filtre que si « Aire de jeux » est coché, etc.).
//
// Idempotent : upsert par `_id`, ré-exécutable pour rafraîchir. Throttle entre
// chaque cellule Overpass (politesse envers le service public).
//
// Usage :
//   npm run import                 # les 3 thématiques
//   npm run import -- jeux         # aires de jeux seules
//   npm run import -- repos service
import { connect, close, lieuxCol } from '../db.js';
import { normalizeLieu } from '../inc/lieux/normalize.js';
import { sleep } from '../inc/core/http.js';
import { KINDS, franceCells, fetchOverpass, elementToRaw } from '../inc/grabber/overpass.js';

const THROTTLE_MS = 1500; // pause entre deux cellules Overpass

// Alias CLI → clés de KINDS.
const ALIAS = {
  jeux: 'aire-de-jeux',
  repos: 'aire-de-repos',
  service: 'aire-de-service',
  'aire-de-jeux': 'aire-de-jeux',
  'aire-de-repos': 'aire-de-repos',
  'aire-de-service': 'aire-de-service',
};

/** Résout les thématiques demandées en CLI (toutes par défaut). */
function selectedKinds() {
  const args = process.argv.slice(2).map((a) => a.toLowerCase());
  if (!args.length) return Object.keys(KINDS);
  const kinds = [];
  for (const a of args) {
    const k = ALIAS[a];
    if (!k) {
      console.error(`❌ thématique inconnue: « ${a} » (attendu: jeux | repos | service)`);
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
    `🌳 Import OSM — thématiques: ${kinds.map((k) => KINDS[k].label).join(', ')} ` +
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

    let cellUp = 0;
    for (const el of elements) {
      // Retrouve la thématique depuis les tags (l'élément peut matcher plusieurs
      // sélecteurs, on prend le premier demandé qui correspond).
      const kind = kinds.find((k) => matchesKind(k, el.tags || {}));
      if (!kind) continue;

      const mapped = elementToRaw(el, kind);
      if (!mapped) continue; // coords inexploitables
      stats.fetched++;

      if (seen.has(mapped._id)) { stats.skipped++; continue; }
      seen.add(mapped._id);

      const doc = {
        ...normalizeLieu(mapped.raw),
        source: 'openstreetmap',
        kind: mapped.kind,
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
    `✅ import terminé en ${secs}s — ${stats.upserted} pseudo-aires écrites ` +
      `(${detail}), ${stats.skipped} doublons, ${stats.cellsFailed} cellules en échec`,
  );
  await close();
  process.exit(0);
}

/** Un élément OSM appartient-il à la thématique `kind` ? (contrôle par tags) */
function matchesKind(kind, tags) {
  if (kind === 'aire-de-jeux') return tags.leisure === 'playground';
  if (kind === 'aire-de-repos') return tags.highway === 'rest_area';
  if (kind === 'aire-de-service') return tags.highway === 'services';
  return false;
}

main().catch((err) => {
  console.error('❌ import échoué:', err);
  process.exit(1);
});
