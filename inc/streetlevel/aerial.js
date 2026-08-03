// Vue aérienne du lieu (imagerie satellite Esri World Imagery).
//
// Contrairement aux fournisseurs « niveau rue », celui-ci n'est pas dans la
// chaîne de repli : l'imagerie aérienne couvre TOUT le territoire, donc elle est
// récupérée systématiquement, en plus de ce que la chaîne a pu trouver. Pour
// beaucoup d'aires isolées, c'est même la seule vue disponible.
import sharp from 'sharp';
import { TILE, TILE_STYLES, lonToPx, latToPx, fetchTileLayers } from '../core/tiles.js';

export const name = 'aerien';

// z19 = zoom maximal servi par Esri en France (au-delà : « données non
// disponibles »), soit ~0,20 m/pixel à nos latitudes.
export const MAX_ZOOM = TILE_STYLES.satellite.maxZoom;

/**
 * Compose une vue aérienne centrée sur le point, au zoom le plus fin possible.
 *
 * @param {number} lat
 * @param {number} lon
 * @param {{zoom?:number, width?:number, height?:number}} [opts]
 * @returns {Promise<object|null>} même forme qu'un « hit » de fournisseur
 */
export async function fetchAerial(lat, lon, { zoom = MAX_ZOOM, width = 900, height = 675 } = {}) {
  const z = Math.min(zoom, MAX_ZOOM);
  const x0 = lonToPx(lon, z) - width / 2;
  const y0 = latToPx(lat, z) - height / 2;

  const { layers, credit } = await fetchTileLayers({
    z, x0, y0, width, height, style: 'satellite',
    maxTiles: Math.ceil((width / TILE + 1) * (height / TILE + 1)) + 2,
  });
  if (!layers.length) return null;   // aucune tuile → pas de vue aérienne

  const image = await sharp({ create: { width, height, channels: 3, background: '#e9e9e5' } })
    .composite(layers)
    .jpeg({ quality: 84 })
    .toBuffer();

  // Échelle au sol, utile pour juger le cadrage : 156543 m/px à l'équateur.
  const mPerPx = (156543.03392 * Math.cos((lat * Math.PI) / 180)) / 2 ** z;
  return {
    provider: name,
    id: `${z}/${lat.toFixed(5)},${lon.toFixed(5)}`,
    lat,
    lng: lon,
    distance: 0,
    azimuth: 0,
    heading: 0,
    date: null,
    isPano: false,
    zoom: z,
    metersPerPixel: Math.round(mPerPx * 100) / 100,
    license: null,
    attribution: credit,
    storable: true,
    image,
  };
}
