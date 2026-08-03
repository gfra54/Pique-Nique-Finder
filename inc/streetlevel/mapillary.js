// Fournisseur Mapillary (API Graph v4, token client gratuit).
//
// Deuxième étage : correct en urbain, aléatoire en rural. Nécessite
// MAPILLARY_TOKEN (format « MLY|… », Developer Portal) — sans lui, l'étage est
// simplement sauté.
//
// Deux contraintes de l'API :
//  - les URLs de vignettes EXPIRENT : on ne persiste jamais `thumb_2048_url`,
//    seulement l'`id` (l'image, elle, est téléchargée tout de suite) ;
//  - la recherche par point est plafonnée à 50 m de rayon.
import { pickBest } from './geo.js';

const GRAPH = 'https://graph.mapillary.com';
const FIELDS = 'id,thumb_2048_url,compass_angle,computed_geometry,geometry,captured_at,is_pano';
const MAX_RADIUS = 50;   // plafond imposé par l'API

export const name = 'mapillary';

export const available = () => !!process.env.MAPILLARY_TOKEN;

export async function find(lat, lng, { radius = MAX_RADIUS, maxOffAxis = 70, timeoutMs = 20000 } = {}) {
  const token = process.env.MAPILLARY_TOKEN;
  if (!token) return null;

  const q = new URLSearchParams({
    fields: FIELDS,
    lat: String(lat),
    lng: String(lng),
    radius: String(Math.min(radius, MAX_RADIUS)),
    limit: '20',
  });
  const res = await fetch(`${GRAPH}/images?${q}`, {
    headers: { Authorization: `OAuth ${token}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`mapillary HTTP ${res.status}`);

  const { data = [] } = await res.json();
  const candidates = data
    .map((i) => {
      const g = i.computed_geometry || i.geometry;
      if (!g || !Array.isArray(g.coordinates)) return null;
      return {
        i,
        lat: g.coordinates[1],
        lng: g.coordinates[0],
        azimuth: i.compass_angle ?? 0,
        isPano: !!i.is_pano,
      };
    })
    .filter(Boolean);

  const best = pickBest(candidates, lat, lng, { radius: Math.min(radius, MAX_RADIUS), maxOffAxis });
  if (!best) return null;

  const { i } = best;
  return {
    provider: name,
    id: i.id,
    lat: best.lat,
    lng: best.lng,
    distance: Math.round(best.dist),
    azimuth: best.azimuth,
    // Convention GPano : `compass_angle` est le cap du CENTRE de
    // l'équirectangulaire (vérifié sur un 360 place de l'Hôtel-de-Ville — le
    // bâtiment, à 159° de la caméra, tombe bien au centre du recadrage).
    // Panoramax utilise l'autre convention, d'où ce champ par fournisseur.
    azimuthAt: 'center',
    date: i.captured_at ? new Date(i.captured_at).toISOString() : null,
    isPano: best.isPano,
    license: 'CC-BY-SA-4.0',
    attribution: 'Mapillary (CC-BY-SA)',
    storable: true,
    href: i.thumb_2048_url || null,   // volatile : consommé immédiatement
  };
}

export async function fetchImage(hit, _heading, { timeoutMs = 30000 } = {}) {
  let url = hit.href;
  // URL absente ou périmée → on redemande une URL fraîche à partir de l'id.
  if (!url) {
    const res = await fetch(`${GRAPH}/${hit.id}?fields=thumb_2048_url`, {
      headers: { Authorization: `OAuth ${process.env.MAPILLARY_TOKEN}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`mapillary refresh HTTP ${res.status}`);
    url = (await res.json()).thumb_2048_url;
  }
  const img = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!img.ok) throw new Error(`mapillary image HTTP ${img.status}`);
  return Buffer.from(await img.arrayBuffer());
}
