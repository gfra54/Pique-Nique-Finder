// Carte statique « façon Leaflet » assemblée côté serveur : tuiles du fond de
// carte choisi + tracé de l'itinéraire + pastilles départ/étapes/arrivée.
//
// Sert la feuille de route PDF, qui doit montrer un vrai fond de carte et pas
// seulement la polyligne. Les primitives de tuiles sont dans inc/core/tiles.js
// (partagées avec la vue aérienne des fiches).
import sharp from 'sharp';
import { TILE, TILE_STYLES, lonToPx, latToPx, fetchTileLayers } from '../core/tiles.js';

const MAX_TILES = 40;   // garde-fou : ~1 PDF = quelques dizaines de tuiles

/** Zoom maximal tel que la bbox tienne dans la vue ET sous le plafond de tuiles. */
function pickZoom(bbox, width, height, maxZoom) {
  const [w, s, e, n] = bbox;
  for (let z = maxZoom; z >= 0; z--) {
    const pw = lonToPx(e, z) - lonToPx(w, z);
    const ph = latToPx(s, z) - latToPx(n, z);
    if (pw > width || ph > height) continue;
    const tiles = Math.ceil(width / TILE + 1) * Math.ceil(height / TILE + 1);
    if (tiles <= MAX_TILES) return z;
  }
  return 0;
}

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * Rend la carte de l'itinéraire.
 * @param {{coordinates:number[][], from?:object, to?:object, via?:object[],
 *          style?:string, width?:number, height?:number, padding?:number}} opts
 * @returns {Promise<{image:Buffer, credit:string, zoom:number, tiles:number}|null>}
 */
export async function renderRouteMap({
  coordinates = [], from = null, to = null, via = [],
  style = 'plan', width = 1240, height = 700, padding = 26,
} = {}) {
  if (coordinates.length < 2) return null;
  const st = TILE_STYLES[style] || TILE_STYLES.plan;

  const lons = coordinates.map((c) => c[0]);
  const lats = coordinates.map((c) => c[1]);
  const bbox = [Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats)];
  const z = pickZoom(bbox, width - 2 * padding, height - 2 * padding, st.maxZoom);

  // Fenêtre en pixels monde, centrée sur la bbox.
  const cx = (lonToPx(bbox[0], z) + lonToPx(bbox[2], z)) / 2;
  const cy = (latToPx(bbox[1], z) + latToPx(bbox[3], z)) / 2;
  const x0 = cx - width / 2;
  const y0 = cy - height / 2;

  const { layers, credit } = await fetchTileLayers({
    z, x0, y0, width, height, style, maxTiles: MAX_TILES,
  });

  // Tracé + pastilles, en coordonnées de la fenêtre.
  const px = (lon) => (lonToPx(lon, z) - x0).toFixed(1);
  const py = (lat) => (latToPx(lat, z) - y0).toFixed(1);
  const path = coordinates.map((c, i) => `${i ? 'L' : 'M'}${px(c[0])},${py(c[1])}`).join('');
  const dot = (pt, label, fill) => (pt && Number.isFinite(pt.lat) && Number.isFinite(pt.lon)
    ? `<circle cx="${px(pt.lon)}" cy="${py(pt.lat)}" r="13" fill="${fill}" stroke="#fff" stroke-width="3"/>` +
      `<text x="${px(pt.lon)}" y="${py(pt.lat)}" text-anchor="middle" dominant-baseline="central" ` +
      `font-family="Helvetica,sans-serif" font-size="14" font-weight="bold" fill="#fff">${esc(label)}</text>`
    : '');

  const overlay = Buffer.from(
    `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">` +
    `<path d="${path}" fill="none" stroke="#ffffff" stroke-width="9" stroke-linejoin="round" stroke-linecap="round" opacity="0.85"/>` +
    `<path d="${path}" fill="none" stroke="#2563eb" stroke-width="5" stroke-linejoin="round" stroke-linecap="round"/>` +
    dot(from, 'D', '#374151') +
    via.map((v, i) => dot(v, String(i + 1), '#ea580c')).join('') +
    dot(to, 'A', '#111827') +
    '</svg>',
  );

  const image = await sharp({
    create: { width, height, channels: 3, background: '#e9e9e5' },
  })
    .composite([...layers, { input: overlay }])
    .jpeg({ quality: 88 })
    .toBuffer();

  return { image, credit, zoom: z, tiles: layers.length };
}
