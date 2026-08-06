// Import « pseudo-aires » depuis OpenStreetMap via l'API Overpass.
//
// Chaque élément OSM est projeté sur le contrat d'équipements figé
// (inc/core/equipements.js) afin de se comporter comme une aire normale vis-à-vis
// du filtre thématique du frontend : c'est le sens de `base` ci-dessous, qui lie
// une thématique à la clé de filtre correspondante.
//
// `DEFAUT` ne retient que les thématiques qui *constituent* un endroit où
// pique-niquer. `amenity=bench` et `amenity=drinking_water` sont définies mais
// hors du lot par défaut : un banc ou une fontaine n'est pas un lieu de
// pique-nique, et leur volume (le comptage Overpass des bancs français dépasse
// même le délai maximal du service) noierait la carte. Elles restent
// importables nommément : `npm run import -- banc eau`.
import { EQ_KEYS } from '../core/equipements.js';
import { sleep } from '../core/http.js';
import { nomDerive } from '../lieux/nommage.js';

// Endpoints Overpass publics : on tente le premier, puis le second en secours.
const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.openstreetmap.fr/api/interpreter',
];

const USER_AGENT =
  'pique-nique-finder/2.0 (+https://github.com; import OSM respectueux, throttlé)';

/**
 * Définition des thématiques importées.
 *  - `filter`  : fragment Overpass QL (sans le sélecteur d'aire, ajouté par bbox).
 *  - `match`   : même condition, côté JS — une requête interroge toutes les
 *                thématiques d'un coup, il faut ensuite réattribuer chaque
 *                élément. Les deux DOIVENT dire la même chose, d'où leur
 *                voisinage immédiat ici.
 *  - `base`    : équipements toujours actifs pour la thématique — c'est le lien
 *                entre un tag OSM et le filtre correspondant du frontend.
 *  - `defautNom`: nom de repli quand l'élément OSM n'a pas de tag `name`.
 */
export const KINDS = {
  'aire-de-jeux': {
    label: 'Aire de jeux',
    filter: '["leisure"="playground"]',
    match: (t) => t.leisure === 'playground',
    base: ['Aire de jeux'],
    defautNom: 'Aire de jeux',
  },
  'aire-de-repos': {
    label: 'Aire de repos',
    filter: '["highway"="rest_area"]',
    match: (t) => t.highway === 'rest_area',
    base: ['Parking', 'Table & banc'],
    defautNom: 'Aire de repos',
  },
  'aire-de-service': {
    label: 'Aire de service',
    filter: '["highway"="services"]',
    match: (t) => t.highway === 'services',
    base: ['Parking', 'Wc'],
    defautNom: 'Aire de service',
  },
  // Le tag OSM qui décrit exactement l'objet de ce site.
  'aire-de-pique-nique': {
    label: 'Aire de pique-nique',
    filter: '["tourism"="picnic_site"]',
    match: (t) => t.tourism === 'picnic_site',
    base: ['Table & banc'],
    defautNom: 'Aire de pique-nique',
  },
  'table-de-pique-nique': {
    label: 'Table de pique-nique',
    filter: '["leisure"="picnic_table"]',
    match: (t) => t.leisure === 'picnic_table',
    base: ['Table & banc'],
    defautNom: 'Table de pique-nique',
  },
  barbecue: {
    label: 'Barbecue',
    filter: '["amenity"="bbq"]',
    match: (t) => t.amenity === 'bbq',
    base: ['Barbecue'],
    defautNom: 'Barbecue',
  },
  foyer: {
    label: 'Foyer',
    filter: '["leisure"="firepit"]',
    match: (t) => t.leisure === 'firepit',
    base: ['Barbecue'],
    defautNom: 'Foyer',
  },
  // `amenity=shelter` est majoritairement composé d'abribus : sans l'exclusion
  // de `shelter_type=public_transport`, on importerait le réseau de bus français.
  abri: {
    label: 'Abri',
    filter: '["amenity"="shelter"]["shelter_type"!="public_transport"]',
    match: (t) => t.amenity === 'shelter' && t.shelter_type !== 'public_transport',
    base: ['Abri'],
    defautNom: 'Abri',
  },
  banc: {
    label: 'Banc',
    filter: '["amenity"="bench"]',
    match: (t) => t.amenity === 'bench',
    base: ['Table & banc'],
    defautNom: 'Banc',
  },
  'point-eau': {
    label: 'Point d\'eau',
    filter: '["amenity"="drinking_water"]',
    match: (t) => t.amenity === 'drinking_water',
    base: ['Point eau'],
    defautNom: 'Point d\'eau',
  },
};

/** Thématiques balayées quand la CLI n'en nomme aucune (cf. en-tête). */
export const DEFAUT = [
  'aire-de-jeux', 'aire-de-repos', 'aire-de-service',
  'aire-de-pique-nique', 'table-de-pique-nique', 'barbecue', 'foyer', 'abri',
];

/** Renvoie true si un tag OSM « oui-ish » (yes/designated/limited/customers). */
const yesish = (v) => ['yes', 'designated', 'limited', 'customers', 'public'].includes(v);

/**
 * Dérive les équipements actifs d'un élément OSM : base de la thématique +
 * enrichissement selon les tags présents. Retourne un objet `{ EQ_KEY: bool }`
 * couvrant toutes les clés du contrat (les absentes à false), directement
 * consommable par `normalizeLieu`.
 *
 * L'enrichissement compte autant que la base : une `tourism=picnic_site` taguée
 * `bbq=yes` + `toilets=yes` + `shelter=yes` doit ressortir sous ces trois
 * filtres, pas seulement sous « Table & banc ».
 * @param {string} kind
 * @param {Record<string,string>} tags
 */
function equipementsFromTags(kind, tags = {}) {
  const actifs = new Set(KINDS[kind].base);

  if (yesish(tags.wheelchair)) actifs.add('Acces handicape');
  if (yesish(tags.toilets) || tags.toilets === 'yes') actifs.add('Wc');
  if (yesish(tags.drinking_water) || yesish(tags.water_point)) actifs.add('Point eau');
  if (yesish(tags.bench) || yesish(tags.table) || yesish(tags.picnic_table)) actifs.add('Table & banc');
  if (yesish(tags.waste_basket) || yesish(tags.waste_disposal)) actifs.add('Poubelle');
  if (yesish(tags.bbq) || yesish(tags.barbecue_grill) || yesish(tags.fireplace)) actifs.add('Barbecue');
  if (yesish(tags.shelter) || yesish(tags.covered)) actifs.add('Abri');
  if (yesish(tags.parking) || tags.amenity === 'parking') actifs.add('Parking');
  if (tags.leisure === 'playground' || yesish(tags.playground)) actifs.add('Aire de jeux');

  const eq = {};
  for (const key of EQ_KEYS) eq[key] = actifs.has(key);
  return eq;
}

/**
 * Nom d'un élément OSM : son tag `name` s'il en a un, sinon un nom fabriqué à
 * partir du toponyme le plus proche (« Aire de jeux du Square des Billetottes »),
 * sinon le libellé générique de la thématique.
 *
 * Mesuré sur la base : 99,5 % des tables de pique-nique et 89 % des aires de jeux
 * n'ont pas de `name` — sans cette dérivation la carte n'affiche qu'un même
 * libellé répété des centaines de milliers de fois.
 * @param {string} kind
 * @param {Record<string,string>} tags
 * @param {number} lat
 * @param {number} lon
 * @param {{chercher:(lat:number,lon:number)=>object|null}|null} index index de toponymes
 */
export function nommerElement(kind, tags, lat, lon, index = null) {
  const propre = (tags.name || '').trim();
  if (propre) return { nom: propre, nomSource: 'osm' };
  const libelle = KINDS[kind].defautNom;
  const topo = index ? index.chercher(lat, lon) : null;
  return topo
    ? { nom: nomDerive(libelle, topo.nom), nomSource: 'toponyme' }
    : { nom: libelle, nomSource: 'absent' };
}

/**
 * Projette un élément Overpass (node/way/relation avec `out center`) vers une
 * fiche brute { _id, kind, raw } prête pour `normalizeLieu`, ou `null` si les
 * coordonnées sont inexploitables.
 * @param {object} el élément Overpass
 * @param {string} kind thématique
 * @param {object|null} [index] index de toponymes (cf. inc/geo/toponymes.js)
 */
export function elementToRaw(el, kind, index = null) {
  const lat = el.type === 'node' ? el.lat : el.center?.lat;
  const lon = el.type === 'node' ? el.lon : el.center?.lon;
  if (typeof lat !== 'number' || typeof lon !== 'number') return null;

  const tags = el.tags || {};
  const typeChar = el.type[0]; // n / w / r
  const { nom, nomSource } = nommerElement(kind, tags, lat, lon, index);
  return {
    _id: `osm:${typeChar}${el.id}`,
    kind,
    raw: {
      id: `osm:${typeChar}${el.id}`,
      nom,
      nomSource,
      description: (tags.description || '').trim(),
      latitude: lat,
      longitude: lon,
      photos: [],
      equipements: equipementsFromTags(kind, tags),
    },
  };
}

/**
 * Construit la requête Overpass QL pour une bbox et un sous-ensemble de
 * thématiques. `out center tags` fournit un point même pour les ways/relations.
 * @param {[number,number,number,number]} bbox [south, west, north, east]
 * @param {string[]} kinds clés de KINDS à interroger
 */
function buildQuery(bbox, kinds) {
  const [s, w, n, e] = bbox;
  const box = `(${s},${w},${n},${e})`;
  // Bbox brute : on assume le débordement sur les zones limitrophes (import plus
  // léger côté Overpass qu'un filtre `area` France, qui déclenche plus de 429).
  const parts = kinds.map((k) => `  nwr${KINDS[k].filter}${box};`).join('\n');
  return `[out:json][timeout:180];\n(\n${parts}\n);\nout center tags;`;
}

/**
 * Interroge Overpass pour une bbox. Tente chaque endpoint avec retries ; renvoie
 * la liste d'éléments (`[]` possible) ou `null` si tout a échoué (cellule
 * ignorée, ré-exécutable).
 * @param {[number,number,number,number]} bbox
 * @param {string[]} kinds
 * @param {{timeoutMs?:number, retries?:number}} [opts]
 * @returns {Promise<object[]|null>}
 */
export async function fetchOverpass(bbox, kinds, opts = {}) {
  return postOverpass(buildQuery(bbox, kinds), opts);
}

/**
 * Poste une requête Overpass QL brute (mêmes endpoints, mêmes retries).
 * Utilisée telle quelle par l'import de toponymes, dont la requête n'a rien à
 * voir avec les thématiques de lieux.
 * @param {string} query
 * @param {{timeoutMs?:number, retries?:number}} [opts]
 * @returns {Promise<object[]|null>}
 */
export async function postOverpass(query, { timeoutMs = 185000, retries = 1 } = {}) {
  for (const endpoint of ENDPOINTS) {
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'User-Agent': USER_AGENT,
          },
          body: query,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.status === 429 || res.status === 504) throw new Error(`HTTP ${res.status} (surcharge)`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        return Array.isArray(json.elements) ? json.elements : [];
      } catch (err) {
        const last = endpoint === ENDPOINTS[ENDPOINTS.length - 1] && attempt === retries;
        console.warn(`⚠️  Overpass ${endpoint} échec: ${err.message}${last ? ' (cellule ignorée)' : ' — retry'}`);
        if (last) return null;
        await sleep(2000 * (attempt + 1)); // backoff avant retry / bascule endpoint
      }
    }
  }
  return null;
}

/**
 * Découpe le territoire couvert (métropole + Corse + DROM) en cellules bbox.
 * Des cellules plus petites gardent chaque réponse Overpass légère et évitent les
 * timeouts dans les zones denses.
 * @param {number} [stepLat] pas en degrés de latitude
 * @param {number} [stepLon] pas en degrés de longitude
 * @returns {Array<[number,number,number,number]>} bboxes [s,w,n,e]
 */
export function franceCells(stepLat = 1, stepLon = 1.5) {
  // Boîtes englobantes larges (on interroge, Overpass renvoie vide si rien).
  const regions = [
    { name: 'metropole', s: 41.0, w: -5.4, n: 51.2, e: 9.8 },
    { name: 'guadeloupe', s: 15.8, w: -61.9, n: 16.6, e: -60.9 },
    { name: 'martinique', s: 14.3, w: -61.3, n: 14.9, e: -60.7 },
    { name: 'guyane', s: 2.0, w: -54.7, n: 6.0, e: -51.5 },
    { name: 'reunion', s: -21.5, w: 55.1, n: -20.8, e: 55.9 },
    { name: 'mayotte', s: -13.1, w: 45.0, n: -12.6, e: 45.4 },
  ];
  const cells = [];
  for (const r of regions) {
    for (let lat = r.s; lat < r.n; lat += stepLat) {
      for (let lon = r.w; lon < r.e; lon += stepLon) {
        cells.push([
          +lat.toFixed(4),
          +lon.toFixed(4),
          +Math.min(lat + stepLat, r.n).toFixed(4),
          +Math.min(lon + stepLon, r.e).toFixed(4),
        ]);
      }
    }
  }
  return cells;
}
