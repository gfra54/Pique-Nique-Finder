// Fournisseur Panoramax (API STAC, sans clé, licences ouvertes).
//
// Catalogue fédéré agrégeant IGN, OSM-Fr et les instances des collectivités.
// C'est le premier étage de la chaîne : gratuit et juridiquement confortable
// (CC-BY-SA / Etalab), donc les images peuvent être stockées et republiées avec
// l'attribution.
import { pickBest } from './geo.js';

const API = 'https://api.panoramax.xyz/api';
export const name = 'panoramax';

/** Le fournisseur est utilisable sans configuration. */
export const available = () => true;

/**
 * Cherche la photo la plus proche du point (recherche par bbox, l'API STAC
 * n'offre pas de tri par distance).
 * @param {number} lat
 * @param {number} lng
 * @param {{radius?:number, timeoutMs?:number}} [opts] radius en mètres
 * @returns {Promise<object|null>}
 */
export async function find(lat, lng, { radius = 80, maxOffAxis = 70, timeoutMs = 20000 } = {}) {
  const d = radius / 111320;
  const bbox = [lng - d, lat - d, lng + d, lat + d].join(',');
  const res = await fetch(`${API}/search?bbox=${bbox}&limit=50`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`panoramax search HTTP ${res.status}`);

  const { features = [] } = await res.json();
  if (!features.length) return null;

  const candidates = features
    .filter((f) => f.geometry && Array.isArray(f.geometry.coordinates))
    .map((f) => {
      const p = f.properties || {};
      const io = p['pers:interior_orientation'] || {};
      return {
        f,
        p,
        lat: f.geometry.coordinates[1],
        lng: f.geometry.coordinates[0],
        azimuth: p['view:azimuth'] ?? 0,
        isPano: io.field_of_view === 360 || p['pano:halved'] !== undefined,
      };
    });

  const best = pickBest(candidates, lat, lng, { radius, maxOffAxis });
  if (!best) return null;

  const { f, p } = best;
  return {
    provider: name,
    id: f.id,
    lat: best.lat,
    lng: best.lng,
    distance: Math.round(best.dist),
    azimuth: best.azimuth,
    azimuthAt: 'left',      // convention Panoramax (cf. cropEquirect)
    date: p.datetime || null,
    isPano: best.isPano,
    license: p.license || 'CC-BY-SA-4.0',
    attribution: `${p['geovisio:producer'] || 'Panoramax'} — Panoramax (${p.license || 'CC-BY-SA'})`,
    storable: true,   // licence ouverte : image stockable/republiable
    // Une 360° perd ~3/4 de sa largeur au recadrage : on part du `hd` pour que
    // la vue finale reste nette. Les images plates sont servies en `sd`.
    href: (f.assets && (best.isPano
      ? (f.assets.hd?.href || f.assets.sd?.href)
      : (f.assets.sd?.href || f.assets.hd?.href))) || null,
  };
}

/** Télécharge l'image (équirectangulaire complète si la prise est en 360°). */
export async function fetchImage(hit, _heading, { timeoutMs = 30000 } = {}) {
  const url = hit.href || `${API}/pictures/${hit.id}/sd.jpg`;
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`panoramax image HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}
