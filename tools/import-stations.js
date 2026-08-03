// Import « stations-service + aires d'autoroute » : `npm run stations`.
//
// Deux sources officielles complémentaires, écrites dans la collection `lieux` :
//
//   1. Le flux « Prix des carburants en France » (prix-carburants.gouv.fr, via
//      l'API Opendatasoft de data.economie.gouv.fr) → les points de vente de
//      carburant (`source: 'prix-carburants.gouv.fr'`, `kind: 'station-service'`,
//      `_id` préfixé `fuel:`). Ils portent tous l'équipement « Carburant ».
//
//   2. La BD TOPO® de l'IGN (classe `equipement_de_transport`, WFS
//      Géoplateforme) → les aires de repos et de service, AVEC OU SANS station
//      (`source: 'ign-bdtopo'`, `kind: 'aire-de-repos'` / `'aire-de-service'`,
//      `_id` préfixé `ign:`). C'est la seule base nationale qui les nomme et les
//      délimite.
//
// Les deux jeux sont ensuite croisés spatialement : une aire ne reçoit
// l'équipement « Carburant » que si une station du flux tombe dans son emprise
// (ou à moins de JOIN_TOLERANCE_M de son contour). Une aire de repos nue reste
// donc sans carburant — c'est tout l'intérêt d'avoir les deux sources.
//
// Idempotent : upsert par `_id`, conçu pour tourner tous les jours en cron.
//
// Usage :
//   npm run stations                  # stations + aires, puis jointure
//   npm run stations -- --stations    # stations seules
//   npm run stations -- --aires       # aires seules (jointure avec le flux quand même)
//   npm run stations -- --pop=A       # stations d'autoroute uniquement
import { connect, close, lieuxCol } from '../db.js';
import { normalizeLieu } from '../inc/lieux/normalize.js';
import { fetchStations, stationToRaw, FUEL_SOURCE, FUEL_KIND } from '../inc/grabber/carburants.js';
import { fetchAires, aireToRaw, IGN_SOURCE } from '../inc/grabber/bdtopo.js';

// Tolérance de la jointure : une station peut être numérisée juste en marge de
// l'emprise de l'aire (voie de desserte, relevé plus ancien).
const JOIN_TOLERANCE_M = 150;
const GRID_CELL = 0.01; // ~1,1 km — l'index spatial des stations

/* ----------------------------- Options CLI ----------------------------- */
function parseArgs() {
  const args = process.argv.slice(2).map((a) => a.toLowerCase());
  const popArg = args.find((a) => a.startsWith('--pop='));
  const pop = popArg ? popArg.slice(6).toUpperCase() : undefined;
  if (pop && pop !== 'A' && pop !== 'R') {
    console.error(`❌ --pop attend A (autoroute) ou R (route), reçu « ${pop} »`);
    process.exit(1);
  }
  const only = args.filter((a) => a === '--stations' || a === '--aires');
  return {
    pop,
    doStations: !only.length || only.includes('--stations'),
    doAires: !only.length || only.includes('--aires'),
  };
}

/* --------------------------- Géométrie --------------------------------- */
/** Distance approchée en mètres (équirectangulaire) — suffisant à 150 m près. */
function metersBetween(aLat, aLon, bLat, bLon) {
  const dLat = (aLat - bLat) * 111320;
  const dLon = (aLon - bLon) * 111320 * Math.cos(((aLat + bLat) / 2) * Math.PI / 180);
  return Math.hypot(dLat, dLon);
}

/** Point dans un anneau fermé (lancer de rayon). `ring` = [[lon,lat,…], …]. */
function pointInRing(lon, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Une station est-elle dans l'aire, ou à portée de son contour ? */
function stationOnAire(station, rings) {
  for (const ring of rings) {
    if (!Array.isArray(ring) || ring.length < 3) continue;
    if (pointInRing(station.lon, station.lat, ring)) return true;
    for (const [lon, lat] of ring) {
      if (metersBetween(station.lat, station.lon, lat, lon) <= JOIN_TOLERANCE_M) return true;
    }
  }
  return false;
}

/* ------------------------- Jointure spatiale ---------------------------- */
/** Index des stations par cellule de ~1,1 km, pour ne tester qu'un voisinage. */
function buildStationGrid(stations) {
  const grid = new Map();
  for (const s of stations) {
    const k = `${Math.floor(s.lat / GRID_CELL)}:${Math.floor(s.lon / GRID_CELL)}`;
    const cell = grid.get(k);
    if (cell) cell.push(s); else grid.set(k, [s]);
  }
  return grid;
}

/** Stations des cellules couvrant l'emprise d'une aire (marge d'une cellule). */
function stationsNear(grid, rings) {
  let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
  for (const ring of rings) {
    for (const [lon, lat] of ring) {
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
    }
  }
  if (!Number.isFinite(minLat)) return [];
  const out = [];
  for (let i = Math.floor(minLat / GRID_CELL) - 1; i <= Math.floor(maxLat / GRID_CELL) + 1; i++) {
    for (let j = Math.floor(minLon / GRID_CELL) - 1; j <= Math.floor(maxLon / GRID_CELL) + 1; j++) {
      const cell = grid.get(`${i}:${j}`);
      if (cell) out.push(...cell);
    }
  }
  return out;
}

/* ----------------------------- Écriture -------------------------------- */
/** Upsert d'une fiche brute normalisée, en préservant les notes existantes. */
async function upsert(_id, raw, source, kind) {
  const doc = { ...normalizeLieu(raw), source, kind };
  await lieuxCol().updateOne(
    { _id },
    { $set: doc, $setOnInsert: { noteAvg: null, noteCount: 0 } },
    { upsert: true },
  );
}

/* ------------------------------- Main ---------------------------------- */
async function main() {
  const { pop, doStations, doAires } = parseArgs();
  const started = Date.now();
  await connect();

  // Le flux carburants est toujours téléchargé : même en `--aires`, c'est lui
  // qui dit quelles aires distribuent du carburant.
  console.log(`⛽ Flux prix-carburants${pop ? ` (pop=${pop})` : ''} — téléchargement…`);
  const records = await fetchStations({ pop });
  const stations = records.map(stationToRaw).filter(Boolean);
  console.log(
    `   ${records.length} enregistrements, ${stations.length} exploitables ` +
      `(${stations.filter((s) => s.autoroute).length} sur autoroute)`,
  );

  let written = 0;
  if (doStations) {
    for (const s of stations) {
      await upsert(s._id, s.raw, FUEL_SOURCE, FUEL_KIND);
      written++;
    }
    console.log(`   ✓ ${written} stations-service écrites`);
  }

  let airesWritten = 0, airesFuel = 0;
  if (doAires) {
    console.log('🛣  Aires de repos / de service (IGN BD TOPO) — téléchargement…');
    const features = await fetchAires();
    const aires = features.map(aireToRaw).filter(Boolean);
    console.log(`   ${features.length} emprises, ${aires.length} exploitables`);

    const grid = buildStationGrid(stations);
    for (const a of aires) {
      const hasFuel = stationsNear(grid, a.rings).some((s) => stationOnAire(s, a.rings));
      // Le carburant d'une aire n'est jamais présumé : il est attesté par le
      // flux officiel, ou il est absent.
      a.raw.equipements.Carburant = hasFuel;
      if (hasFuel) airesFuel++;
      await upsert(a._id, a.raw, IGN_SOURCE, a.kind);
      airesWritten++;
    }
    const repos = aires.filter((a) => a.kind === 'aire-de-repos').length;
    console.log(
      `   ✓ ${airesWritten} aires écrites (${repos} de repos, ${airesWritten - repos} de service) — ` +
        `${airesFuel} avec station-service, ${airesWritten - airesFuel} sans`,
    );
  }

  const secs = Math.round((Date.now() - started) / 1000);
  console.log(`✅ import stations terminé en ${secs}s — ${written} stations, ${airesWritten} aires`);
  await close();
  process.exit(0);
}

main().catch(async (err) => {
  console.error('❌ import stations échoué:', err);
  process.exit(1);
});
