// Index de toponymes — donner un nom aux objets OSM qui n'en ont pas.
//
// Mesuré sur la base : 99,5 % des `leisure=picnic_table` et 89 % des
// `leisure=playground` n'ont aucun tag `name`. Sans traitement, la carte affiche
// des centaines de milliers d'épingles « Table de pique-nique » indiscernables,
// et l'autocomplétion par nom devient inutile hors France.
//
// On nomme donc au write time par le toponyme le plus proche : le parc qui
// contient l'aire, à défaut le bois ou le lac voisin, à défaut le lieu-dit, à
// défaut la commune. Le reverse geocoding Nominatim est EXCLU (sa politique
// d'usage l'interdit en masse, et à 1 req/s nommer 470 000 lieux prendrait cinq
// jours) : l'index est local, extrait des mêmes fichiers OSM que les lieux.
//
// Le nom dérivé est marqué `nomSource:'toponyme'` — il s'affiche mais ne se
// cherche pas (cf. inc/lieux/store.js et localSearch côté frontend), sinon
// l'utilisateur chercherait un lieu qui n'existe sous ce nom nulle part.
import { toponymesCol } from '../../db.js';

/**
 * Classes de toponymes, de la plus précise à la plus large.
 *
 * `rayon` = distance maximale à laquelle un toponyme de cette classe peut encore
 * nommer un lieu. Il croît avec l'échelle de l'objet : un parc à 250 m décrit
 * encore l'endroit, une commune à 6 km aussi (c'est « à Gérardmer »), un lieu-dit
 * à 6 km non.
 *
 * `tags` sert à la fois au filtre osmium (`nwr/<clé>=<valeurs>`), à la requête
 * Overpass et à la réattribution en relecture : les trois DOIVENT dire la même
 * chose, d'où leur unique définition ici.
 */
export const CLASSES = {
  parc: {
    rayon: 250,
    tags: {
      leisure: ['park', 'garden', 'nature_reserve', 'common'],
      landuse: ['village_green', 'recreation_ground'],
    },
  },
  naturel: {
    rayon: 600,
    tags: {
      natural: ['wood', 'water', 'beach', 'peak', 'spring'],
      landuse: ['forest'],
    },
  },
  lieudit: {
    rayon: 1500,
    tags: {
      place: ['locality', 'hamlet', 'isolated_dwelling', 'farm', 'neighbourhood', 'suburb', 'quarter'],
    },
  },
  localite: {
    rayon: 6000,
    tags: { place: ['village', 'town', 'city', 'borough'] },
  },
};

const NOMS_CLASSES = Object.keys(CLASSES);

/** Classe d'un élément OSM d'après ses tags, ou `null` s'il n'en relève d'aucune. */
export function classeDe(tags = {}) {
  for (const nom of NOMS_CLASSES) {
    for (const [cle, valeurs] of Object.entries(CLASSES[nom].tags)) {
      if (valeurs.includes(tags[cle])) return nom;
    }
  }
  return null;
}

/**
 * Expressions `osmium tags-filter` couvrant toutes les classes. Les valeurs sont
 * regroupées par clé — une clé peut servir à deux classes (`landuse`), d'où la
 * fusion plutôt qu'une expression par classe.
 * @returns {string[]}
 */
export function expressionsOsmium() {
  const parCle = {};
  for (const c of Object.values(CLASSES)) {
    for (const [cle, valeurs] of Object.entries(c.tags)) {
      (parCle[cle] ||= new Set());
      for (const v of valeurs) parCle[cle].add(v);
    }
  }
  return Object.entries(parCle).map(([cle, vals]) => `nwr/${cle}=${[...vals].join(',')}`);
}

/**
 * Requête Overpass QL pour une bbox — chemin ciblé (une zone, un test), pendant
 * de `inc/grabber/overpass.js` pour les lieux.
 * @param {[number,number,number,number]} bbox [s,w,n,e]
 */
export function requeteOverpass(bbox) {
  const box = `(${bbox.join(',')})`;
  const parts = [];
  for (const c of Object.values(CLASSES)) {
    for (const [cle, valeurs] of Object.entries(c.tags)) {
      parts.push(`  nwr["${cle}"~"^(${valeurs.join('|')})$"]["name"]${box};`);
    }
  }
  // `out bb` (et non `out center`) : on veut l'EMPRISE, c'est elle qui permet de
  // dire « l'aire est DANS ce parc ». Le centre s'en déduit, et c'est le même
  // que celui du chemin osmium (centre de bbox).
  return `[out:json][timeout:180];\n(\n${parts.join('\n')}\n);\nout bb tags;`;
}

/**
 * Projette une géométrie GeoJSON vers `[w, s, e, n]`, ou `null` si vide.
 * @param {object} geometry
 */
export function bboxDe(geometry) {
  let s = 90, w = 180, n = -90, e = -180;
  const parcourir = (a) => {
    if (typeof a[0] === 'number') {
      if (a[1] < s) s = a[1];
      if (a[1] > n) n = a[1];
      if (a[0] < w) w = a[0];
      if (a[0] > e) e = a[0];
    } else for (const x of a) parcourir(x);
  };
  parcourir(geometry.coordinates);
  return n < s || e < w ? null : [w, s, e, n];
}

/**
 * Document `toponymes` à partir d'un nom, d'une classe et d'une géométrie.
 * La bbox n'est conservée que pour les surfaces : c'est elle qui permet de
 * préférer « le parc DANS lequel tombe l'aire » au parc le plus proche.
 */
export function toponymeDoc({ id, nom, classe, lat, lon, bbox, pays }) {
  return {
    _id: id,
    nom,
    classe,
    location: { type: 'Point', coordinates: [lon, lat] },
    latitude: lat,
    longitude: lon,
    bbox: bbox && (bbox[2] - bbox[0] > 1e-7 || bbox[3] - bbox[1] > 1e-7) ? bbox : null,
    pays: pays ?? null,
    updatedAt: new Date(),
  };
}

/* ------------------------- Index en mémoire ----------------------------- */

const RAD = Math.PI / 180;

/** Distance approchée en mètres (équirectangulaire) — assez fine à ces échelles. */
function metres(aLat, aLon, bLat, bLon) {
  const dLat = (aLat - bLat) * 111320;
  const dLon = (aLon - bLon) * 111320 * Math.cos(((aLat + bLat) / 2) * RAD);
  return Math.hypot(dLat, dLon);
}

const dansBbox = (b, lat, lon) => b && lon >= b[0] && lon <= b[2] && lat >= b[1] && lat <= b[3];
const aireBbox = (b) => (b[2] - b[0]) * (b[3] - b[1]);

/**
 * Grille de hachage par classe — une maille par classe, calée sur son rayon, de
 * sorte qu'une recherche ne balaie jamais plus de quelques mailles quelle que
 * soit la densité (même principe que `refGrid` côté frontend et que le join
 * stations/aires).
 */
export function creerIndex() {
  const grilles = new Map(); // classe → { maille, cellules: Map }
  for (const [nom, c] of Object.entries(CLASSES)) {
    grilles.set(nom, { maille: c.rayon / 111320, cellules: new Map() });
  }
  let taille = 0;

  const ajouter = (t) => {
    const g = grilles.get(t.classe);
    if (!g || typeof t.latitude !== 'number' || typeof t.longitude !== 'number') return;
    const k = `${Math.floor(t.latitude / g.maille)}:${Math.floor(t.longitude / g.maille)}`;
    const cellule = g.cellules.get(k);
    if (cellule) cellule.push(t); else g.cellules.set(k, [t]);
    taille++;
  };

  /**
   * Meilleur toponyme pour un point, ou `null`.
   *
   * Deux régimes, dans cet ordre :
   *  1. le point tombe DANS l'emprise d'une ou plusieurs surfaces → on garde la
   *     plus petite (la plus spécifique : le square plutôt que la forêt) ;
   *  2. sinon on prend le candidat qui minimise `distance / rayon de sa classe`,
   *     ce qui préfère un parc à 200 m à une commune à 1 km.
   */
  const chercher = (lat, lon) => {
    let contenu = null, contenuAire = Infinity;
    let proche = null, procheScore = Infinity;

    for (const [nom, g] of grilles) {
      const rayon = CLASSES[nom].rayon;
      const dLat = rayon / 111320;
      const dLon = rayon / (111320 * Math.max(Math.cos(lat * RAD), 0.05));
      const i0 = Math.floor((lat - dLat) / g.maille), i1 = Math.floor((lat + dLat) / g.maille);
      const j0 = Math.floor((lon - dLon) / g.maille), j1 = Math.floor((lon + dLon) / g.maille);
      for (let i = i0; i <= i1; i++) {
        for (let j = j0; j <= j1; j++) {
          const cellule = g.cellules.get(`${i}:${j}`);
          if (!cellule) continue;
          for (const t of cellule) {
            if (dansBbox(t.bbox, lat, lon)) {
              const a = aireBbox(t.bbox);
              if (a < contenuAire) { contenu = t; contenuAire = a; }
            }
            const d = metres(lat, lon, t.latitude, t.longitude);
            if (d > rayon) continue;
            const score = d / rayon;
            if (score < procheScore) { proche = t; procheScore = score; }
          }
        }
      }
    }
    return contenu || proche;
  };

  return { ajouter, chercher, get taille() { return taille; } };
}

/**
 * Charge l'index depuis MongoDB. `pays` et `bbox` restreignent la lecture — un
 * index France entière tient en mémoire, pas l'Europe entière.
 * @param {{pays?:string|string[], bbox?:[number,number,number,number]}} [filtres] bbox = [w,s,e,n]
 */
export async function chargerIndex(filtres = {}) {
  const q = {};
  if (filtres.pays) q.pays = Array.isArray(filtres.pays) ? { $in: filtres.pays } : filtres.pays;
  if (filtres.bbox) {
    const [w, s, e, n] = filtres.bbox;
    // Marge du plus grand rayon : un toponyme hors bbox peut encore nommer un
    // lieu situé dedans, au bord.
    const m = Math.max(...Object.values(CLASSES).map((c) => c.rayon)) / 111320;
    q.location = { $geoWithin: { $box: [[w - m * 2, s - m], [e + m * 2, n + m]] } };
  }
  const index = creerIndex();
  const cur = toponymesCol().find(q, {
    projection: { nom: 1, classe: 1, latitude: 1, longitude: 1, bbox: 1 },
  });
  for await (const t of cur) index.ajouter(t);
  return index;
}

/** Upsert idempotent d'un lot de toponymes (même contrat que l'import des lieux). */
export async function ecrireToponymes(docs) {
  if (!docs.length) return 0;
  const ops = docs.map((d) => ({
    updateOne: { filter: { _id: d._id }, update: { $set: d }, upsert: true },
  }));
  await toponymesCol().bulkWrite(ops, { ordered: false });
  return docs.length;
}
