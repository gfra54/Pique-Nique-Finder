import { lieuxCol } from '../../db.js';

/**
 * Projette un document Mongo `lieux` vers l'objet « format liste » consommé par
 * le frontend (identique à l'ancien dump inline de `index.php`).
 * @param {object} doc
 * @param {boolean} [withDescription]
 */
export function toListItem(doc, withDescription = false) {
  const item = {
    id: doc._id,
    nom: doc.nom,
    lat: doc.latitude,
    lon: doc.longitude,
    photos: doc.photos || [],
    equipements: doc.equipementsActifs || [], // = equipementsActifs
    note_avg: doc.noteAvg ?? null,
    note_count: doc.noteCount ?? 0,
  };
  if (withDescription) item.description = doc.description || '';
  return item;
}

/**
 * Construit le filtre Mongo à partir des query params déjà parsés.
 * @param {{bbox?: number[], eq?: string[], noteMin?: number, noteMax?: number, updatedSince?: Date}} f
 */
function buildQuery(f = {}) {
  // On exclut toujours les lieux invalides (équivalent du `continue` PHP quand
  // lat/lon manquent). `valid: {$ne:false}` couvre les docs legacy sans le champ.
  const query = { valid: { $ne: false } };

  if (Array.isArray(f.bbox) && f.bbox.length === 4) {
    const [minLon, minLat, maxLon, maxLat] = f.bbox;
    query.location = {
      $geoWithin: { $box: [[minLon, minLat], [maxLon, maxLat]] },
    };
  }

  if (Array.isArray(f.eq) && f.eq.length) {
    query.equipementsActifs = { $all: f.eq };
  }

  if (typeof f.noteMin === 'number' || typeof f.noteMax === 'number') {
    // Exclut les lieux sans avis (noteAvg null), comme le filtre note du proto.
    query.noteAvg = { $ne: null };
    if (typeof f.noteMin === 'number') query.noteAvg.$gte = f.noteMin;
    if (typeof f.noteMax === 'number') query.noteAvg.$lte = f.noteMax;
  }

  if (f.updatedSince instanceof Date) {
    query.updatedAt = { $gte: f.updatedSince };
  }

  return query;
}

/**
 * Liste normalisée des lieux (équivalent du dump de `index.php`).
 * @returns {Promise<{count:number, lieux:object[]}>}
 */
export async function listLieux(filters = {}) {
  const query = buildQuery(filters);
  const docs = await lieuxCol().find(query).toArray();
  const lieux = docs.map((d) => toListItem(d));
  return { count: lieux.length, lieux };
}

/**
 * Détail d'un lieu (ajoute la description).
 * @param {string} id
 * @returns {Promise<object|null>}
 */
export async function getLieu(id) {
  const doc = await lieuxCol().findOne({ _id: id });
  if (!doc || doc.valid === false) return null;
  return toListItem(doc, true);
}
