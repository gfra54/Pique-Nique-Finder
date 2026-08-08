// Import des stations-service depuis le flux officiel « Prix des carburants en
// France » (système d'information prix-carburants.gouv.fr), exposé en API
// Opendatasoft sur data.economie.gouv.fr.
//
// Le flux instantané v2 est mis à jour toutes les 10 minutes ; on n'en retient
// que ce qui est stable et utile sur une carte de pique-nique : position,
// adresse, type de carburants distribués, quelques services. Les PRIX ne sont
// volontairement pas repris (ils changent en permanence et n'apportent rien
// ici).
//
// Le champ `pop` distingue les stations d'autoroute (`A`) de celles de route
// (`R`) : c'est lui qui permet de raccrocher une station à une aire d'autoroute.
import { EQ_KEYS } from '../core/equipements.js';

/** Provenance inscrite sur les documents `lieux` issus de ce flux. */
export const FUEL_SOURCE = 'prix-carburants.gouv.fr';

/** Thématique (`kind`) portée par les stations-service. */
export const FUEL_KIND = 'station-service';

const DATASET = 'prix-des-carburants-en-france-flux-instantane-v2';
const EXPORT_URL = `https://data.economie.gouv.fr/api/explore/v2.1/catalog/datasets/${DATASET}/exports/json`;

// Champs demandés : l'export complet embarque les prix et les horaires bruts,
// inutiles ici et lourds (~5 Mo → ~2 Mo).
const FIELDS = ['id', 'pop', 'adresse', 'cp', 'ville', 'geom', 'carburants_disponibles', 'services_service'];

const USER_AGENT = 'pique-nique-finder/2.0 (import stations-service, quotidien)';

/**
 * Télécharge l'intégralité du flux (≈ 9 800 points de vente).
 *
 * On passe par `/exports/json` et non `/records` : ce dernier plafonne
 * `offset + limit` à 10 000, soit à peine plus que le nombre de stations : une
 * pagination qui casserait au premier point de vente supplémentaire.
 *
 * @param {{pop?: 'A'|'R', timeoutMs?: number}} [opts] `pop` restreint aux
 *   stations d'autoroute (A) ou de route (R) ; par défaut, tout le flux.
 * @returns {Promise<object[]>} enregistrements bruts Opendatasoft
 */
export async function fetchStations({ pop, timeoutMs = 120000 } = {}) {
  const url = new URL(EXPORT_URL);
  url.searchParams.set('select', FIELDS.join(','));
  if (pop) url.searchParams.set('where', `pop="${pop}"`);

  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`flux carburants: HTTP ${res.status}`);
  const json = await res.json();
  if (!Array.isArray(json)) throw new Error('flux carburants: réponse inattendue');
  return json;
}

// Services du flux → clés du contrat d'équipements. Volontairement avare : on
// ne mappe que ce qui correspond vraiment (« Piste poids lourds » n'est pas un
// parking de repos). Quatre services valent « Café » : sur une station, de quoi
// boire ou manger est ATTESTÉ par le flux et n'a donc pas à être présumé,
// 4 312 boutiques alimentaires, 1 992 restaurations à emporter, 1 241 sur place
// et 608 bars sur ~9 800 points de vente. Une station qui n'en déclare aucun
// n'aura pas la clé, et c'est l'information juste.
const SERVICE_MAP = {
  'Toilettes publiques': 'Wc',
  'Aire de camping-cars': 'Camping-car',
  'Boutique alimentaire': 'Café',
  'Restauration à emporter': 'Café',
  'Restauration sur place': 'Café',
  Bar: 'Café',
};

/**
 * Équipements d'une station : « Carburant » par construction (c'est un point de
 * vente référencé comme tel), plus ce que déclarent ses services.
 * @param {string[]} services
 */
function equipementsFromServices(services) {
  const actifs = new Set(['Carburant']);
  // `services_service` vaut `null` (et pas `[]`) quand la station n'en déclare aucun.
  for (const s of Array.isArray(services) ? services : []) {
    const key = SERVICE_MAP[s];
    if (key) actifs.add(key);
  }
  const eq = {};
  for (const key of EQ_KEYS) eq[key] = actifs.has(key);
  return eq;
}

/** Texte de description : adresse postale, réseau routier, carburants, services. */
function buildDescription(rec) {
  const bits = [];
  const adresse = [rec.adresse, [rec.cp, rec.ville].filter(Boolean).join(' ')]
    .filter(Boolean)
    .join(', ')
    .replace(/\s+/g, ' ')
    .trim();
  if (adresse) bits.push(adresse);
  bits.push(rec.pop === 'A' ? 'Station sur autoroute' : 'Station sur route');
  const carbs = (Array.isArray(rec.carburants_disponibles) ? rec.carburants_disponibles : []).filter(Boolean);
  if (carbs.length) bits.push(`Carburants : ${carbs.join(', ')}`);
  const services = (Array.isArray(rec.services_service) ? rec.services_service : []).filter(Boolean);
  if (services.length) bits.push(`Services : ${services.join(', ')}`);
  return bits.join(' · ');
}

/**
 * Projette un enregistrement du flux vers une fiche brute prête pour
 * `normalizeLieu`, ou `null` si la géolocalisation est inexploitable.
 *
 * L'`_id` est préfixé `fuel:`, aucune collision avec les ids numériques de
 * pique-nique.info ni avec les `osm:` / `ign:`.
 *
 * @param {object} rec enregistrement Opendatasoft
 * @returns {{_id: string, autoroute: boolean, lat: number, lon: number, raw: object}|null}
 */
export function stationToRaw(rec) {
  // `geom` porte le WGS84 propre ; `latitude`/`longitude` du flux sont en
  // millionièmes de degré sous forme de chaîne, on ne s'en sert pas.
  const lat = rec.geom && Number(rec.geom.lat);
  const lon = rec.geom && Number(rec.geom.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (rec.id === undefined || rec.id === null) return null;

  const ville = (rec.ville || '').trim();
  return {
    _id: `fuel:${rec.id}`,
    autoroute: rec.pop === 'A',
    lat,
    lon,
    raw: {
      id: `fuel:${rec.id}`,
      nom: ville ? `Station-service, ${ville}` : 'Station-service',
      description: buildDescription(rec),
      latitude: lat,
      longitude: lon,
      photos: [],
      equipements: equipementsFromServices(rec.services_service),
    },
  };
}
