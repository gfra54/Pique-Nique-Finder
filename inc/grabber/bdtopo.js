// Import des aires de repos et de service depuis l'IGN BD TOPO® (classe
// `equipement_de_transport`), servie en WFS par la Géoplateforme.
//
// C'est la seule base nationale qui nomme et délimite les aires : le flux
// carburants ne liste que des stations, et OpenStreetMap n'est pas homogène.
// On y prend le toponyme officiel (« Aire de Repos de Josaphat ») et le
// centroïde de l'emprise, l'API n'ayant besoin que d'un point.
//
// Une aire n'est PAS réputée distribuer du carburant : le champ `Carburant`
// n'est posé qu'à la jointure avec le flux prix-carburants
// (cf. tools/import-stations.js).
import { EQ_KEYS } from '../core/equipements.js';

/** Provenance inscrite sur les documents `lieux` issus de la BD TOPO. */
export const IGN_SOURCE = 'ign-bdtopo';

const WFS_URL = 'https://data.geopf.fr/wfs/ows';
const TYPENAME = 'BDTOPO_V3:equipement_de_transport';
const NATURE = 'Aire de repos ou de service';
const PAGE_SIZE = 1000; // maximum servi par la Géoplateforme en une requête

const USER_AGENT = 'pique-nique-finder/2.0 (import aires BD TOPO, quotidien)';

// `nature_detaillee` de la BD TOPO → `kind` du projet (mêmes clés que l'import
// OSM, pour que le frontend n'ait qu'un jeu de thématiques à connaître).
const KIND_BY_NATURE = {
  'Aire de repos': 'aire-de-repos',
  'Aire de service': 'aire-de-service',
};

// Équipements de base par thématique : alignés sur l'import OSM
// (inc/grabber/overpass.js) : une aire de repos a un parking et des tables, une
// aire de service un parking et des sanitaires.
// (« Café » sur l'aire de service seulement : cf. la même règle dans
// inc/grabber/overpass.js, une aire de repos n'a pas de commerce.)
const BASE_EQ = {
  'aire-de-repos': ['Parking', 'Table & banc'],
  'aire-de-service': ['Parking', 'Wc', 'Café'],
};

/**
 * Télécharge toutes les aires de repos / de service (≈ 1 430 emprises),
 * page par page (le WFS plafonne à PAGE_SIZE par requête).
 * @param {{timeoutMs?: number}} [opts]
 * @returns {Promise<object[]>} features GeoJSON
 */
export async function fetchAires({ timeoutMs = 120000 } = {}) {
  const features = [];
  for (let startIndex = 0; ; startIndex += PAGE_SIZE) {
    const url = new URL(WFS_URL);
    url.search = new URLSearchParams({
      service: 'WFS',
      version: '2.0.0',
      request: 'GetFeature',
      typeName: TYPENAME,
      outputFormat: 'application/json',
      SRSNAME: 'EPSG:4326',
      count: String(PAGE_SIZE),
      startIndex: String(startIndex),
      CQL_FILTER: `nature='${NATURE}'`,
    }).toString();

    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`WFS BD TOPO: HTTP ${res.status}`);
    const json = await res.json();
    const page = Array.isArray(json.features) ? json.features : [];
    features.push(...page);
    if (page.length < PAGE_SIZE) return features; // dernière page
  }
}

/**
 * Centroïde d'une géométrie (Multi)Polygon, par la formule de l'aire signée sur
 * l'anneau extérieur le plus vaste. Les sommets BD TOPO portent un Z bidon
 * (-1000) qu'on ignore. Repli sur le centre de la bbox si l'aire est nulle
 * (anneau dégénéré).
 * @param {object} geometry géométrie GeoJSON
 * @returns {{lat: number, lon: number}|null}
 */
export function centroidOf(geometry) {
  if (!geometry) return null;
  const polygons =
    geometry.type === 'MultiPolygon' ? geometry.coordinates
      : geometry.type === 'Polygon' ? [geometry.coordinates]
        : null;
  if (!polygons || !polygons.length) return null;

  // Anneau extérieur le plus étendu (une aire peut être scindée en plusieurs
  // emprises : parking + station : on garde la principale).
  let best = null;
  let bestSpan = -1;
  for (const poly of polygons) {
    const ring = poly && poly[0];
    if (!Array.isArray(ring) || ring.length < 3) continue;
    const lons = ring.map((p) => p[0]);
    const lats = ring.map((p) => p[1]);
    const span = (Math.max(...lons) - Math.min(...lons)) * (Math.max(...lats) - Math.min(...lats));
    if (span > bestSpan) { bestSpan = span; best = ring; }
  }
  if (!best) return null;

  let twiceArea = 0, cx = 0, cy = 0;
  for (let i = 0, j = best.length - 1; i < best.length; j = i++) {
    const [x1, y1] = best[j];
    const [x2, y2] = best[i];
    const f = x1 * y2 - x2 * y1;
    twiceArea += f;
    cx += (x1 + x2) * f;
    cy += (y1 + y2) * f;
  }
  if (Math.abs(twiceArea) > 1e-12) {
    const k = 1 / (3 * twiceArea);
    return { lon: cx * k, lat: cy * k };
  }
  const lons = best.map((p) => p[0]);
  const lats = best.map((p) => p[1]);
  return {
    lon: (Math.min(...lons) + Math.max(...lons)) / 2,
    lat: (Math.min(...lats) + Math.max(...lats)) / 2,
  };
}

/** Équipements de base de la thématique (le carburant est ajouté à la jointure). */
function baseEquipements(kind) {
  const actifs = new Set(BASE_EQ[kind] || []);
  const eq = {};
  for (const key of EQ_KEYS) eq[key] = actifs.has(key);
  return eq;
}

/**
 * Projette une feature BD TOPO vers une fiche brute prête pour `normalizeLieu`.
 * `cleabs` est l'identifiant stable de l'objet IGN → `_id` `ign:<cleabs>`.
 * @param {object} feature feature GeoJSON du WFS
 * @returns {{_id: string, kind: string, lat: number, lon: number, rings: number[][][], raw: object}|null}
 */
export function aireToRaw(feature) {
  const p = (feature && feature.properties) || {};
  const kind = KIND_BY_NATURE[p.nature_detaillee];
  if (!kind || !p.cleabs) return null;
  // Aires démolies / en projet : la BD TOPO les garde avec un autre état.
  if (p.etat_de_l_objet && p.etat_de_l_objet !== 'En service') return null;

  const c = centroidOf(feature.geometry);
  if (!c) return null;

  const id = `ign:${p.cleabs}`;
  const commune = (p.commune || '').trim();
  const defaut = kind === 'aire-de-service' ? 'Aire de service' : 'Aire de repos';
  const nom = (p.toponyme || '').trim() || (commune ? `${defaut} : ${commune}` : defaut);

  return {
    _id: id,
    kind,
    lat: c.lat,
    lon: c.lon,
    // Anneaux extérieurs conservés pour la jointure spatiale avec les stations.
    rings: outerRings(feature.geometry),
    raw: {
      id,
      nom,
      description: commune ? `${defaut} · commune de ${commune}` : defaut,
      latitude: c.lat,
      longitude: c.lon,
      photos: [],
      equipements: baseEquipements(kind),
    },
  };
}

/** Anneaux extérieurs d'une géométrie (Multi)Polygon, pour le point-en-polygone. */
export function outerRings(geometry) {
  if (!geometry) return [];
  if (geometry.type === 'Polygon') return geometry.coordinates.slice(0, 1);
  if (geometry.type === 'MultiPolygon') return geometry.coordinates.map((poly) => poly[0]).filter(Boolean);
  return [];
}
