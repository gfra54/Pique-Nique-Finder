// Image d'aperçu (og:image) : 1200×630, le format attendu par toutes les
// plateformes. Servie telle quelle, une photo de lieu (souvent 640×480 ou un
// panoramique recadré) serait rognée n'importe comment par chacune d'elles.
//
// Deux sources selon le contexte :
//   lieu       → sa photo principale, recadrée, avec un bandeau portant son nom ;
//   itinéraire → la carte du trajet, rendue par le même code que la feuille de
//                route PDF (inc/print/staticmap.js).
//
// Le résultat est rangé sur S3 sous `og/…` : un robot ne repasse pas souvent,
// mais quand un lien circule il repasse beaucoup. Sans stockage objet
// configuré, on renonce simplement à l'image générée et on retombe sur la photo
// d'origine — jamais d'erreur pour un aperçu.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { lieuxCol } from '../../db.js';
import { putObject, publicUrl, s3Enabled, objectExists } from '../photos/storage.js';
import { renderRouteMap } from '../print/staticmap.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const L = 1200, H = 630;
const UA = 'pique-nique-finder/2.0 (apercu de partage)';

// Préfixe propre, distinct de `S3_PREFIX` (photos/street) : ces images sont
// dérivées et régénérables, on doit pouvoir les purger sans toucher aux photos.
const cleOg = (nom) => `og/${nom.replace(/[^A-Za-z0-9._-]/g, '-')}`;

/** Télécharge une image, en absolu comme en relatif au site. */
async function telecharger(url, base) {
  const abs = url.startsWith('http') ? url : `${base}${url}`;
  const res = await fetch(abs, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000) });
  if (!res.ok) return null;
  return Buffer.from(await res.arrayBuffer());
}

/** Bandeau bas + titre, en SVG composité par-dessus l'image. */
function bandeau(titre, sousTitre) {
  const echap = (s) => String(s || '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const t = echap(titre.length > 52 ? `${titre.slice(0, 51)}…` : titre);
  const s = echap(sousTitre || '');
  return Buffer.from(
    `<svg width="${L}" height="${H}" xmlns="http://www.w3.org/2000/svg">
      <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#000" stop-opacity="0"/>
        <stop offset="1" stop-color="#000" stop-opacity="0.78"/>
      </linearGradient></defs>
      <rect x="0" y="${H - 210}" width="${L}" height="210" fill="url(#g)"/>
      <text x="56" y="${H - 92}" font-family="system-ui,Segoe UI,Roboto,sans-serif"
            font-size="52" font-weight="700" fill="#fff">${t}</text>
      ${s ? `<text x="56" y="${H - 44}" font-family="system-ui,Segoe UI,Roboto,sans-serif"
            font-size="26" fill="#d1fae5">${s}</text>` : ''}
    </svg>`,
  );
}

/** Recadre en 1200×630 et incruste le bandeau. */
async function composer(image, titre, sousTitre) {
  return await sharp(image)
    .resize(L, H, { fit: 'cover', position: 'attention' })
    .composite([{ input: bandeau(titre, sousTitre) }])
    .jpeg({ quality: 82 })
    .toBuffer();
}

/**
 * URL absolue de l'image d'aperçu, ou `null` s'il n'y a rien à montrer.
 * @param {object} ctx contexte issu de `inc/social/meta.js`
 * @param {string} base URL absolue du site
 */
export async function imageApercu(ctx, base) {
  try {
    if (ctx.type === 'lieu') {
      const img = await imageLieu(ctx, base);
      if (img) return img;
    } else if (ctx.type === 'itineraire') {
      const img = await imageItineraire(ctx, base);
      if (img) return img;
    }
    // Rien à montrer (page d'accueil, ou fiche sans la moindre photo) : le logo
    // plutôt qu'une carte « summary » sans visuel, qui passe inaperçue dans un
    // fil de discussion.
    return await imageDefaut();
  } catch (err) {
    console.warn(`⚠️  aperçu social (${ctx.type}) : ${err.message}`);
  }
  // Dernier repli : la photo brute vaut mieux que pas d'image du tout.
  return ctx.photo ? (ctx.photo.startsWith('http') ? ctx.photo : `${base}${ctx.photo}`) : null;
}

/**
 * Carte par défaut : le logo du site, contenu et centré sur fond blanc.
 *
 * En PNG et non en JPEG : le logo est un aplat avec du texte fin, que la
 * compression JPEG salirait de halos. L'image est unique et réutilisée partout,
 * son poids importe donc peu.
 */
async function imageDefaut() {
  if (!s3Enabled()) return null;
  const cle = cleOg('defaut.png');
  if (await objectExists(cle)) return publicUrl(cle);

  const svg = await fsp.readFile(path.join(__dirname, '..', '..', 'public', 'logo.svg'));
  // `fit: 'inside'` = contenu sans recadrage ni déformation. La marge de 22 %
  // évite que le logo touche les bords : plusieurs plateformes rognent
  // légèrement l'aperçu selon le format d'affichage.
  const logo = await sharp(svg, { density: 400 })
    .resize(Math.round(L * 0.56), Math.round(H * 0.56), { fit: 'inside' })
    .png()
    .toBuffer();

  const image = await sharp({
    create: { width: L, height: H, channels: 4, background: '#ffffff' },
  })
    .composite([{ input: logo, gravity: 'centre' }])
    .png()
    .toBuffer();

  return await putObject(cle, image, 'image/png');
}

async function imageLieu(ctx, base) {
  if (!ctx.photo) return null;
  if (!s3Enabled()) return `${base}${ctx.photo}`;

  const cle = cleOg(`lieu-${String(ctx.id).replace(/[^A-Za-z0-9._-]/g, '-')}.jpg`);
  if (await objectExists(cle)) return publicUrl(cle);

  const src = await telecharger(ctx.photo, base);
  if (!src) return null;
  return await putObject(cle, await composer(src, ctx.titre, 'Pique Nique Finder'), 'image/jpeg');
}

/**
 * Carte du trajet. La géométrie n'est pas dans l'URL partagée (qui ne porte que
 * les extrémités) : on la redemande à OSRM, une seule fois — le résultat est
 * ensuite servi depuis S3.
 */
async function imageItineraire(ctx, base) {
  if (!s3Enabled()) return null;
  const pt = (s) => {
    const [lat, lon] = String(s || '').split(',').map(Number);
    return Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null;
  };
  const from = pt(ctx.from), to = pt(ctx.to);
  if (!from || !to) return null;

  // Les ÉTAPES sont indispensables à la fidélité de l'aperçu. Sans elles, OSRM
  // rend son itinéraire par défaut — pour un Metz → Vareilles avec deux étapes,
  // il repassait par Orléans et Lyon, un trajet que l'utilisateur n'a jamais vu.
  // Injectées comme waypoints, elles imposent le tracé exact, et OSRM ne rend
  // alors plus qu'une seule route : la question de l'alternative choisie ne se
  // pose plus.
  const via = await etapes(ctx.via);

  const signature = `${ctx.from}_${ctx.to}_${ctx.via || ''}_${ctx.mode || 'car'}_${ctx.style || 'plan'}`
    .replace(/[^A-Za-z0-9._-]/g, '-');
  const cle = cleOg(`trajet-${signature}.jpg`);
  if (await objectExists(cle)) return publicUrl(cle);

  // Même profil que le frontend : le vélo ne suit pas les mêmes routes.
  const profil = ctx.mode === 'bike' ? 'cycling' : 'driving';
  const points = [from, ...via, to].map((p) => `${p.lon},${p.lat}`).join(';');
  const url = `https://router.project-osrm.org/route/v1/${profil}/${points}`
    + '?overview=simplified&geometries=geojson';
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) return null;
  const data = await res.json();
  const coords = data?.routes?.[0]?.geometry?.coordinates;
  if (!coords || coords.length < 2) return null;

  // `renderRouteMap` rend `{ image, credit, zoom, tiles }`, pas un Buffer. Il
  // dessine lui-même le point de départ, le drapeau d'arrivée et les pastilles
  // numérotées des étapes — les mêmes repères que la carte et que le PDF.
  const carte = await renderRouteMap({
    coordinates: coords, from, to, via, style: ctx.style || 'plan', width: L, height: H,
  });
  if (!carte || !carte.image) return null;

  const km = Math.round((data.routes[0].distance || 0) / 1000);
  const detail = [km ? `${km} km` : null, via.length ? `${via.length} étape${via.length > 1 ? 's' : ''}` : null]
    .filter(Boolean).join(' · ');
  return await putObject(
    cle,
    await composer(carte.image, ctx.titre, detail ? `${detail} — les aires de pique-nique du trajet` : 'Pique Nique Finder'),
    'image/jpeg',
  );
}

/** Coordonnées des étapes, dans l'ordre du permalien (`via=id1,id2`). */
async function etapes(param) {
  const ids = String(param || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!ids.length) return [];
  const docs = await lieuxCol()
    .find({ _id: { $in: ids } }, { projection: { latitude: 1, longitude: 1, nom: 1 } })
    .toArray();
  const parId = new Map(docs.map((d) => [d._id, d]));
  // L'ordre du permalien est l'ordre de parcours : Mongo, lui, rend ce qu'il veut.
  return ids
    .map((id) => parId.get(id))
    .filter((d) => d && Number.isFinite(d.latitude) && Number.isFinite(d.longitude))
    .map((d) => ({ lat: d.latitude, lon: d.longitude, label: d.nom }));
}
