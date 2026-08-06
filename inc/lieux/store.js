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
    // Provenance : 'pique-nique.info' (défaut) ou 'openstreetmap' (pseudo-aires).
    // `kind` distingue la thématique OSM (aire-de-jeux / -repos / -service) et
    // pilote la couleur du pin côté frontend.
    source: doc.source || 'pique-nique.info',
    kind: doc.kind || null,
    // Provenance du nom ('officiel' | 'osm' | 'toponyme' | 'absent') : un nom
    // fabriqué à partir du toponyme voisin s'affiche mais ne s'indexe PAS dans
    // l'autocomplétion — sinon on propose un lieu qui n'existe sous ce nom
    // nulle part ailleurs.
    nom_source: doc.nomSource || null,
    // Photo « niveau rue » récupérée par tools/fetch-photos.js (Panoramax…),
    // utilisée en repli quand la fiche n'a pas de photo d'origine. `credit` est
    // l'attribution à afficher (obligatoire pour les licences CC-BY-SA).
    photo_street: (doc.photoStreet && doc.photoStreet.url) || null,
    photo_street_credit: (doc.photoStreet && doc.photoStreet.attribution) || null,
    // Toutes les vues récupérées (une par fournisseur, + la vue aérienne).
    // `provider` sert au frontend à ordonner la galerie : niveau rue d'abord,
    // photo d'origine ensuite, vue aérienne en dernier.
    photos_street: (doc.photosStreet || [])
      .filter((p) => p && p.url)
      .map((p) => ({ url: p.url, credit: p.attribution || p.provider, provider: p.provider })),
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

  // Filtre par provenance (chargement séparé côté frontend : aires
  // pique-nique.info chargées en entier, pseudo-aires chargées par bbox). Une
  // liste est acceptée — le frontend charge OSM, stations-service et aires IGN
  // en une seule requête bbox.
  if (Array.isArray(f.source) && f.source.length) {
    query.source = f.source.length === 1 ? f.source[0] : { $in: f.source };
  } else if (typeof f.source === 'string' && f.source) {
    query.source = f.source;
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
