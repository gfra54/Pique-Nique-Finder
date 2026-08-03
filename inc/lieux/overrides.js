// Surcharge manuelle des coordonnées GPS (data/coords-overrides.json).
//
// Un seul fichier éditable à la main : { "<id>": { latitude, longitude } }.
// Alimente le paramètre `override` de `normalizeLieu` (contrat §1.7) — utilisé au
// grab (fiches neuves) et par `npm run overrides` (application immédiate en base).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..', '..', 'data', 'coords-overrides.json',
);

const toNum = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(',', '.').trim());
  return Number.isFinite(n) ? n : null;
};

/**
 * Charge les surcharges de coordonnées depuis le fichier JSON local.
 * Ignore silencieusement le fichier absent/illisible et les entrées incomplètes
 * (latitude ou longitude à null) — pratique pour scaffolder une entrée à remplir.
 * @returns {Map<string,{latitude:number, longitude:number}>}
 */
export function loadCoordsOverrides() {
  const map = new Map();
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch {
    return map; // fichier absent ou JSON invalide → aucune surcharge
  }
  for (const [id, v] of Object.entries(raw)) {
    if (id.startsWith('_')) continue; // clés de doc (_README…) ignorées
    const lat = toNum(v?.latitude);
    const lon = toNum(v?.longitude);
    if (lat === null || lon === null) continue; // entrée non renseignée
    map.set(String(id), { latitude: lat, longitude: lon });
  }
  return map;
}
