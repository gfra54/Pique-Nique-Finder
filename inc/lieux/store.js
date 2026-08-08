import { lieuxCol } from '../../db.js';
import { adminDe } from './admin.js';

/**
 * Projette un document Mongo `lieux` vers l'objet « format liste » consommé par
 * le frontend (identique à l'ancien dump inline de `index.php`).
 *
 * C'est ICI que les surcharges d'administration (`doc.admin`, cf. `./admin.js`)
 * sont appliquées : la base garde la valeur de la source, tout ce qui lit passe
 * par cette fonction, et un import qui réécrit la fiche n'efface donc rien.
 *
 * @param {object} doc
 * @param {boolean} [withDescription]
 */
export function toListItem(doc, withDescription = false) {
  const a = adminDe(doc);
  const masquees = a.photosMasquees && a.photosMasquees.length ? new Set(a.photosMasquees) : null;
  const visible = (url) => !!url && (!masquees || !masquees.has(url));

  const item = {
    id: doc._id,
    nom: a.nom || doc.nom,
    lat: doc.latitude,
    lon: doc.longitude,
    photos: (doc.photos || []).filter(visible),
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
    // l'autocomplétion : sinon on propose un lieu qui n'existe sous ce nom
    // nulle part ailleurs. 'admin' est au contraire cherchable : c'est un nom
    // saisi à la main, donc voulu, et qui fait autorité sur celui de la source.
    nom_source: a.nom ? 'admin' : (doc.nomSource || null),
    // Horaires d'ouverture en syntaxe OSM (commerces de bouche uniquement), tels
    // qu'importés : c'est le frontend qui les interprète pour dire « ouvert ».
    horaires: doc.horaires || null,
    // Photo « niveau rue » récupérée par tools/fetch-photos.js (Panoramax…),
    // utilisée en repli quand la fiche n'a pas de photo d'origine. `credit` est
    // l'attribution à afficher (obligatoire pour les licences CC-BY-SA).
    photo_street: (doc.photoStreet && visible(doc.photoStreet.url) && doc.photoStreet.url) || null,
    photo_street_credit: (doc.photoStreet && doc.photoStreet.attribution) || null,
    // Toutes les vues récupérées (une par fournisseur, + la vue aérienne).
    // `provider` sert au frontend à ordonner la galerie : niveau rue d'abord,
    // photo d'origine ensuite, vue aérienne en dernier.
    photos_street: (doc.photosStreet || [])
      .filter((p) => p && visible(p.url))
      .map((p) => ({ url: p.url, credit: p.attribution || p.provider, provider: p.provider })),
  };
  // Photos téléversées depuis le tableau de bord : quelqu'un les a choisies, donc
  // elles passent devant tout le reste dans la galerie. Champs absents quand il
  // n'y en a pas : la liste part à 34 000 lieux, chaque clé vide s'y multiplie.
  const ajouts = (a.photosAjoutees || []).filter((p) => p && visible(p.url));
  if (ajouts.length) item.photos_admin = ajouts.map((p) => ({ url: p.url, credit: p.credit || '' }));
  if (a.photosOrdre && a.photosOrdre.length) item.photos_ordre = a.photosOrdre;

  if (withDescription) item.description = a.description || doc.description || '';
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
  // liste est acceptée : le frontend charge OSM, stations-service et aires IGN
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
