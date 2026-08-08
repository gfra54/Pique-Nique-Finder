import { EQ_KEYS, EQ_EXCLUDE } from '../core/equipements.js';
import { paysDe } from '../geo/pays.js';

/**
 * Parse une coordonnée scrapée (chaîne, éventuellement à virgule décimale) en
 * `number`. Renvoie `null` si non exploitable.
 * @param {unknown} v
 * @returns {number|null}
 */
function parseCoord(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const n = parseFloat(String(v).replace(',', '.').trim());
  return Number.isFinite(n) ? n : null;
}

const validLat = (n) => n !== null && n >= -90 && n <= 90;
const validLon = (n) => n !== null && n >= -180 && n <= 180;

/**
 * Applique le contrat de normalisation (§3.1) à une fiche brute issue du
 * scraping, identique à ce que faisait `index.php` à l'affichage :
 *  - lat/lon = override s'il existe, sinon valeurs scrapées ; converties en number ;
 *  - `equipements` : les 9 clés du contrat sont forcées (false si absentes) ;
 *  - `equipementsActifs` = clés à true, `Logo Pinterest` exclu, triées A→Z ;
 *  - `location` GeoJSON `[lon, lat]` ;
 *  - `valid: false` si lat/lon inexploitables (le lieu sera exclu des listes).
 *
 * Ne touche pas à `noteAvg`/`noteCount` (dénormalisés à part depuis `notes`) :
 * les valeurs par défaut ne sont posées qu'à l'insertion via `$setOnInsert`.
 *
 * @param {object} raw fiche brute { id, nom, description, latitude, longitude, photos, equipements }
 * @param {{latitude?: number|string, longitude?: number|string}|null} [override] override coords (§1.7)
 * @returns {object} document `lieux` (hors `_id`), prêt pour `$set`
 */
export function normalizeLieu(raw, override = null) {
  const scrapLat = parseCoord(raw.latitude);
  const scrapLon = parseCoord(raw.longitude);
  const ovLat = override ? parseCoord(override.latitude) : null;
  const ovLon = override ? parseCoord(override.longitude) : null;

  const latitude = ovLat !== null ? ovLat : scrapLat;
  const longitude = ovLon !== null ? ovLon : scrapLon;
  const valid = validLat(latitude) && validLon(longitude);

  // Force les 9 clés du contrat, en conservant les valeurs scrapées.
  const rawEq = raw.equipements && typeof raw.equipements === 'object' ? raw.equipements : {};
  const equipements = {};
  for (const key of EQ_KEYS) equipements[key] = rawEq[key] === true;

  // Actifs = clés vraies, hors exclusion, triées alphabétiquement.
  const equipementsActifs = Object.keys(equipements)
    .filter((k) => equipements[k] && k !== EQ_EXCLUDE)
    .sort((a, b) => a.localeCompare(b, 'fr'));

  const now = new Date();
  const photos = Array.isArray(raw.photos) ? raw.photos.filter(Boolean) : [];

  // Provenance du NOM, distincte de celle du lieu : 'officiel' (source qui nomme
  // ses fiches : pique-nique.info, IGN, prix-carburants), 'osm' (tag `name`),
  // 'toponyme' (nom fabriqué à partir du toponyme voisin, cf. inc/geo/toponymes.js),
  // 'absent'. Un nom fabriqué s'affiche mais ne s'indexe pas dans la recherche :
  // sinon l'utilisateur cherche un lieu qui n'existe sous ce nom nulle part.
  const nom = (raw.nom || '').trim();
  const nomSource = raw.nomSource || (nom ? 'officiel' : 'absent');

  const doc = {
    nom,
    nomSource,
    description: (raw.description || '').trim(),
    latitude,
    longitude,
    location: valid ? { type: 'Point', coordinates: [longitude, latitude] } : null,
    photos,
    equipements,
    equipementsActifs,
    coordsOverride:
      ovLat !== null && ovLon !== null ? { latitude: ovLat, longitude: ovLon } : null,
    valid,
    source: 'pique-nique.info',
    // Pays déduit des COORDONNÉES (ISO 3166-1 alpha-2), pas de la provenance du
    // flux : les grilles d'import débordent largement chez les voisins, et un
    // pays déduit de la cellule dépendrait de l'ordre des exécutions. Quand les
    // coordonnées sont inexploitables, on retombe sur ce que l'appelant sait
    // (la zone de la phase 1 du grabber) : c'est tout ce qui reste.
    pays: (valid ? paysDe(latitude, longitude) : null) ?? raw.pays ?? null,
    scrapedAt: raw.scrapedAt ? new Date(raw.scrapedAt) : now,
    updatedAt: now,
  };
  return doc;
}
