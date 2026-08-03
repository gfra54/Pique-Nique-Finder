// Primitives « tuiles glissantes » (Web Mercator) partagées par les rendus
// serveur : carte de la feuille de route PDF et vue aérienne des fiches.
//
// Les serveurs de tuiles utilisés sont publics : requêtes plafonnées, envoyées
// par petits paquets, avec un User-Agent explicite.

export const TILE = 256;
const CONCURRENCY = 4;
const UA = 'pique-nique-finder/2.0 (rendu carte serveur; +https://pique-nique.info)';

// Mêmes fonds que le frontend (public/app.js BASE_STYLES), sous-domaine fixe.
export const TILE_STYLES = {
  plan: { url: 'https://a.tile.openstreetmap.org/{z}/{x}/{y}.png', maxZoom: 19, credit: '© OpenStreetMap' },
  positron: { url: 'https://a.basemaps.cartocdn.com/light_all/{z}/{x}/{y}.png', maxZoom: 20, credit: '© OpenStreetMap, © CARTO' },
  voyager: { url: 'https://a.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png', maxZoom: 20, credit: '© OpenStreetMap, © CARTO' },
  dark: { url: 'https://a.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png', maxZoom: 20, credit: '© OpenStreetMap, © CARTO' },
  opentopo: { url: 'https://a.tile.opentopomap.org/{z}/{x}/{y}.png', maxZoom: 17, credit: '© OpenStreetMap, SRTM | © OpenTopoMap' },
  // Imagerie aérienne. maxZoom 19 : au-delà, le service renvoie une tuile
  // « données non disponibles » (vérifié via son endpoint `tilemap` en France).
  satellite: {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    maxZoom: 19,
    credit: 'Imagery © Esri, Maxar, Earthstar Geographics',
  },
};

/* ----------------------- Projection Web Mercator ------------------------ */
export const lonToPx = (lon, z) => ((lon + 180) / 360) * 2 ** z * TILE;
export const latToPx = (lat, z) => {
  const s = Math.sin((Math.max(-85.05, Math.min(85.05, lat)) * Math.PI) / 180);
  return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * 2 ** z * TILE;
};

async function fetchTile(url) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Referer: 'https://pique-nique.info/' },
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
  } catch {
    return null;   // tuile manquante = trou dans la mosaïque, jamais un échec bloquant
  }
}

/** Exécute les tâches par petits paquets (les serveurs de tuiles n'aiment pas les rafales). */
async function pool(items, worker, size = CONCURRENCY) {
  const out = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(...await Promise.all(items.slice(i, i + size).map(worker)));
  }
  return out;
}

/**
 * Récupère les tuiles couvrant une fenêtre en pixels monde et renvoie les
 * descripteurs de composition `sharp` correspondants.
 *
 * @param {{z:number, x0:number, y0:number, width:number, height:number,
 *          style?:string, maxTiles?:number}} opts x0/y0 = coin haut-gauche en pixels monde
 * @returns {Promise<{layers:object[], credit:string}>}
 */
export async function fetchTileLayers({ z, x0, y0, width, height, style = 'plan', maxTiles = 40 }) {
  const st = TILE_STYLES[style] || TILE_STYLES.plan;
  const max = 2 ** z;
  const jobs = [];
  for (let tx = Math.floor(x0 / TILE); tx <= Math.floor((x0 + width) / TILE); tx++) {
    for (let ty = Math.floor(y0 / TILE); ty <= Math.floor((y0 + height) / TILE); ty++) {
      if (ty < 0 || ty >= max) continue;
      const wrapped = ((tx % max) + max) % max;   // antiméridien
      jobs.push({ tx, ty, url: st.url.replace('{z}', z).replace('{x}', wrapped).replace('{y}', ty) });
      if (jobs.length >= maxTiles) break;
    }
  }
  const tiles = await pool(jobs, async (j) => ({ ...j, buf: await fetchTile(j.url) }));

  const layers = tiles
    .filter((t) => t.buf)
    .map((t) => ({
      input: t.buf,
      left: Math.round(t.tx * TILE - x0),
      top: Math.round(t.ty * TILE - y0),
    }))
    // sharp refuse un composite dont l'origine est hors canevas.
    .filter((l) => l.left > -TILE && l.top > -TILE && l.left < width && l.top < height);

  return { layers, credit: st.credit };
}
