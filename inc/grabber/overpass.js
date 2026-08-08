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
 *  - `match`   : même condition, côté JS, une requête interroge toutes les
 *                thématiques d'un coup, il faut ensuite réattribuer chaque
 *                élément. Les deux DOIVENT dire la même chose, d'où leur
 *                voisinage immédiat ici.
 *  - `base`    : équipements toujours actifs pour la thématique, c'est le lien
 *                entre un tag OSM et le filtre correspondant du frontend.
 *  - `defautNom`: nom de repli quand l'élément OSM n'a pas de tag `name`.
 */
// Base commune aux sept commerces de bouche (cf. le bloc `cafe` plus bas).
const BASE_CAFE = ['Café', 'Point eau', 'Wc', 'Poubelle'];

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
  // Une aire de SERVICE, c'est par définition celle qui a des commerces : d'où
  // « Café » d'office. L'aire de REPOS n'en a pas : c'est très exactement la
  // distinction que les deux imports (OSM et IGN) se donnent la peine de tenir,
  // la brouiller enverrait chercher un café sur un parking avec des tables.
  'aire-de-service': {
    label: 'Aire de service',
    filter: '["highway"="services"]',
    match: (t) => t.highway === 'services',
    base: ['Parking', 'Wc', 'Café'],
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
  // (Une thématique `abri` : `amenity=shelter` hors `shelter_type=public_transport`
  //, a existé ici. Retirée : même débarrassée des abribus, elle pesait 179 560
  // lieux, pour l'essentiel des abris de bus mal tagués et des cabanes, qui ne
  // sont pas des lieux de pique-nique. La clé d'équipement « Abri » a disparu
  // avec elle du contrat, cf. inc/core/equipements.js.)
  /* --- Commerces de bouche : sept thématiques, UN seul filtre ------------
   * Elles partagent toutes la base `Café` : sur la carte on cherche « un
   * endroit où s'arrêter boire un café », pas à distinguer un pub d'un
   * fast-food : c'est le `kind`, affiché dans la fiche, qui le dit. S'y
   * ajoutent `Point eau`, `Wc` et `Poubelle` : un commerce ouvert au public en
   * a, et c'est ce qu'on vient y chercher quand on pique-nique à côté. On les
   * pose donc par convention, sans attendre le tag OSM correspondant : qui
   * n'est renseigné que sur une poignée d'objets.
   * Volumes FR mesurés (taginfo Geofabrik) : café 17 141, bar 20 712, pub
   * 4 220, fast-food 30 133, restaurant 91 826, boulangerie 29 436,
   * pâtisserie 2 715 : soit ~196 000 objets, dont un tiers seulement porte un
   * `opening_hours` (repris tel quel dans le document, cf. `elementToRaw`). */
  cafe: {
    label: 'Café',
    filter: '["amenity"="cafe"]',
    match: (t) => t.amenity === 'cafe',
    base: BASE_CAFE,
    defautNom: 'Café',
  },
  bar: {
    label: 'Bar',
    filter: '["amenity"="bar"]',
    match: (t) => t.amenity === 'bar',
    base: BASE_CAFE,
    defautNom: 'Bar',
  },
  pub: {
    label: 'Pub',
    filter: '["amenity"="pub"]',
    match: (t) => t.amenity === 'pub',
    base: BASE_CAFE,
    defautNom: 'Pub',
  },
  restaurant: {
    label: 'Restaurant',
    filter: '["amenity"="restaurant"]',
    match: (t) => t.amenity === 'restaurant',
    base: BASE_CAFE,
    defautNom: 'Restaurant',
  },
  'fast-food': {
    label: 'Restauration rapide',
    filter: '["amenity"="fast_food"]',
    match: (t) => t.amenity === 'fast_food',
    base: BASE_CAFE,
    defautNom: 'Restauration rapide',
  },
  boulangerie: {
    label: 'Boulangerie',
    filter: '["shop"="bakery"]',
    match: (t) => t.shop === 'bakery',
    base: BASE_CAFE,
    defautNom: 'Boulangerie',
  },
  patisserie: {
    label: 'Pâtisserie',
    filter: '["shop"="pastry"]',
    match: (t) => t.shop === 'pastry',
    base: BASE_CAFE,
    defautNom: 'Pâtisserie',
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
  'aire-de-pique-nique', 'table-de-pique-nique', 'barbecue', 'foyer',
  // Commerces de bouche : ~196 000 objets pour la France à eux seuls, soit à
  // peu près le double du lot précédent. C'est le prix assumé d'un filtre
  // « café » utile : mais c'est aussi pourquoi `npm run import-pbf` (1 min par
  // pays) est de loin le meilleur chemin pour un premier chargement, Overpass
  // restant pour les rafraîchissements ciblés.
  'cafe', 'bar', 'pub', 'restaurant', 'fast-food', 'boulangerie', 'patisserie',
];

/** Les sept thématiques qui partagent le filtre « Café ». */
export const KINDS_CAFE = ['cafe', 'bar', 'pub', 'restaurant', 'fast-food', 'boulangerie', 'patisserie'];

/** Renvoie true si un tag OSM « oui-ish » (yes/designated/limited/customers). */
const yesish = (v) => ['yes', 'designated', 'limited', 'customers', 'public'].includes(v);

/**
 * Dérive les équipements actifs d'un élément OSM : base de la thématique +
 * enrichissement selon les tags présents. Retourne un objet `{ EQ_KEY: bool }`
 * couvrant toutes les clés du contrat (les absentes à false), directement
 * consommable par `normalizeLieu`.
 *
 * L'enrichissement compte autant que la base : une `tourism=picnic_site` taguée
 * `bbq=yes` + `toilets=yes` doit ressortir sous ces trois filtres, pas seulement
 * sous « Table & banc ». (`shelter=yes` n'y figure plus : la clé « Abri » a été
 * retirée du contrat en même temps que la thématique du même nom.)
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
 * n'ont pas de `name` : sans cette dérivation la carte n'affiche qu'un même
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
    // Horaires d'ouverture, repris TELS QUELS dans leur syntaxe OSM
    // (« Mo-Fr 08:00-19:00; Sa 09:00-13:00 ») : c'est une grammaire spécifiée,
    // que le frontend interprète pour dire « ouvert / ferme à 19:00 ». La
    // réécrire à l'import, ce serait perdre les cas que le lecteur sait traiter
    // et que le réécrivain ne connaît pas encore. Absent sur les deux tiers des
    // objets : auquel cas on n'affiche rien plutôt que de deviner.
    horaires: (tags.opening_hours || '').trim() || null,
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
        console.warn(`⚠️  Overpass ${endpoint} échec: ${err.message}${last ? ' (cellule ignorée)' : ', retry'}`);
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
