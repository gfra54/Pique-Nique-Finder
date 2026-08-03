// Géométrie et recadrage pour la récupération d'images « niveau rue ».
//
// Deux besoins : calculer le cap caméra → cible (la caméra est sur la route, le
// lieu est à côté : sans ce cap on photographie le bitume), et extraire d'une
// équirectangulaire 360° la portion qui regarde effectivement le lieu.

const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;

/**
 * Cap (0-360°, 0 = nord) du point 1 vers le point 2.
 * Le point 1 doit être la POSITION DE LA CAMÉRA renvoyée par le fournisseur,
 * jamais la coordonnée cible — sinon le cap vaut 0 et la vue est aléatoire.
 */
export function bearing(lat1, lng1, lat2, lng2) {
  const dLng = rad(lng2 - lng1);
  const y = Math.sin(dLng) * Math.cos(rad(lat2));
  const x = Math.cos(rad(lat1)) * Math.sin(rad(lat2))
    - Math.sin(rad(lat1)) * Math.cos(rad(lat2)) * Math.cos(dLng);
  return (deg(Math.atan2(y, x)) + 360) % 360;
}

/** Distance en mètres entre deux points (haversine). */
export function haversine(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const dLat = rad(lat2 - lat1), dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/** Plus petit écart angulaire (0-180°) entre deux caps. */
export function angleDiff(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/**
 * Choisit la meilleure prise de vue parmi les candidats d'un fournisseur.
 *
 * Trier par distance seule ne suffit pas : la photo la plus proche est souvent
 * une image PLATE prise par une caméra embarquée qui regarde la route, pas le
 * lieu — et une image plate ne peut pas être réorientée. D'où :
 *  - les 360° sont privilégiées (recadrables vers n'importe quel cap) ;
 *  - une image plate n'est retenue que si son propre azimut vise déjà le lieu
 *    à `maxOffAxis` près, et elle est pénalisée proportionnellement à l'écart.
 *
 * @param {{lat:number,lng:number,azimuth:number,isPano:boolean}[]} cands
 * @returns {object|null} le candidat retenu, enrichi de `dist`/`off`
 */
export function pickBest(cands, lat, lng, { radius = 80, maxOffAxis = 70, panoBonus = 12 } = {}) {
  const scored = [];
  for (const c of cands) {
    const dist = haversine(lat, lng, c.lat, c.lng);
    if (dist > radius) continue;
    const head = bearing(c.lat, c.lng, lat, lng);
    let off = 0;
    if (!c.isPano) {
      off = angleDiff(head, c.azimuth ?? 0);
      if (off > maxOffAxis) continue;          // regarde ailleurs : inexploitable
    }
    scored.push({ ...c, dist, off, score: dist + (c.isPano ? 0 : panoBonus + off * 0.3) });
  }
  scored.sort((a, b) => a.score - b.score);
  return scored[0] || null;
}

// `sharp` est une dépendance native : chargée à la demande (et une seule fois),
// pour que le serveur web n'en paie jamais le coût.
let sharpMod;
async function getSharp() {
  if (sharpMod === undefined) {
    try {
      sharpMod = (await import('sharp')).default;
    } catch (err) {
      console.warn(`⚠️  sharp indisponible (${err.message}) : les 360° seront enregistrés sans recadrage.`);
      sharpMod = null;
    }
  }
  return sharpMod;
}

/**
 * Extrait d'une équirectangulaire la fenêtre orientée vers `heading`.
 *
 * `azimuth` situe l'image dans le monde ; l'oublier décale toutes les vues d'un
 * angle constant — invisible sur une image de test, flagrant sur les cent
 * suivantes. Reste à savoir À QUELLE COLONNE il se rapporte, ce qui dépend du
 * fournisseur :
 *  - `left` (Panoramax) : l'azimut est celui de la colonne de gauche. Vérifié
 *    sur une prise GoPro Max place de l'Hôtel-de-Ville (azimut 265°, le
 *    bâtiment situé à ~130° apparaît bien au centre, soit azimut+180).
 *  - `center` (Mapillary, convention GPano) : l'azimut est celui du centre.
 *
 * @param {Buffer} buffer JPEG équirectangulaire (360×180)
 * @param {{heading:number, azimuth?:number, azimuthAt?:'left'|'center',
 *          fov?:number, vfov?:number, pitch?:number}} opts
 * @returns {Promise<Buffer>} JPEG recadré (ou l'original si sharp manque)
 */
export async function cropEquirect(buffer, {
  heading, azimuth = 0, azimuthAt = 'left', fov = 90, vfov = 60, pitch = 0,
}) {
  const sharp = await getSharp();
  if (!sharp) return buffer;

  const { width: W, height: H } = await sharp(buffer).metadata();
  if (!W || !H) return buffer;

  const cropW = Math.max(1, Math.min(W, Math.round((W * fov) / 360)));
  const cropH = Math.max(1, Math.min(H, Math.round((H * vfov) / 180)));
  const rel = (((heading - azimuth) % 360) + 360) % 360;   // cap relatif à l'azimut
  const centerX = (azimuthAt === 'center' ? ((rel + 180) % 360) : rel) / 360 * W;
  // `top` borné : un pitch extrême ne doit pas sortir de l'image.
  const top = Math.max(0, Math.min(H - cropH,
    Math.round(H / 2 - cropH / 2 + (pitch / 180) * H)));
  const left = Math.round(centerX - cropW / 2);

  // La fenêtre peut chevaucher la couture 0°/360° → deux extractions recollées.
  if (left < 0 || left + cropW > W) {
    const a = ((left % W) + W) % W;
    const wA = Math.min(cropW, W - a);
    const partA = await sharp(buffer).extract({ left: a, top, width: wA, height: cropH }).toBuffer();
    const partB = await sharp(buffer).extract({ left: 0, top, width: cropW - wA, height: cropH }).toBuffer();
    return sharp({ create: { width: cropW, height: cropH, channels: 3, background: '#000' } })
      .composite([{ input: partA, left: 0, top: 0 }, { input: partB, left: wA, top: 0 }])
      .jpeg({ quality: 82 })
      .toBuffer();
  }

  return sharp(buffer).extract({ left, top, width: cropW, height: cropH }).jpeg({ quality: 82 }).toBuffer();
}

/** Redimensionne/compresse la vignette finale (no-op si sharp manque). */
export async function toJpeg(buffer, { width = 900, quality = 82 } = {}) {
  const sharp = await getSharp();
  if (!sharp) return buffer;
  return sharp(buffer)
    .resize({ width, withoutEnlargement: true })
    .jpeg({ quality, mozjpeg: true })
    .toBuffer();
}
