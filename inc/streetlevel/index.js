// Orchestrateur « street-level » : Panoramax → Mapillary.
//
// Ordre choisi par coût croissant et confort juridique décroissant. La vue
// aérienne (inc/streetlevel/aerial.js) N'EST PAS dans cette chaîne : couvrant
// tout le territoire, elle est récupérée systématiquement, en plus. Chaque
// fournisseur expose le même contrat :
//   find(lat, lng, opts)            -> hit | null
//   fetchImage(hit, heading, opts)  -> Buffer JPEG
//   available()                     -> le fournisseur est-il configuré ?
// C'est ce contrat qui permet d'ajouter ou de retirer un étage sans toucher au
// reste du code.
import * as panoramax from './panoramax.js';
import * as mapillary from './mapillary.js';
import { bearing, cropEquirect, toJpeg } from './geo.js';

export const PROVIDERS = { panoramax, mapillary };
const DEFAULT_CHAIN = ['panoramax', 'mapillary'];

/** Chaîne effective : ordre demandé, restreint aux fournisseurs configurés. */
export function resolveChain(names = DEFAULT_CHAIN) {
  return names
    .map((n) => PROVIDERS[n])
    .filter((p) => p && p.available());
}

/**
 * Interroge UN fournisseur et renvoie l'image orientée vers le lieu, ou null.
 * Un `find` en erreur ne remonte jamais : il fait simplement passer au suivant —
 * c'est tout l'intérêt du montage en chaîne.
 */
async function tryProvider(provider, lat, lng, opts) {
  let hit = null;
  try {
    hit = await provider.find(lat, lng, opts);
  } catch (err) {
    if (opts.onTry) opts.onTry(provider.name, 'erreur', err.message);
    return null;
  }
  if (!hit) {
    if (opts.onTry) opts.onTry(provider.name, 'vide');
    return null;
  }
  if (opts.maxAgeMs && hit.date && Date.parse(hit.date) < Date.now() - opts.maxAgeMs) {
    if (opts.onTry) opts.onTry(provider.name, 'trop ancienne', hit.date);
    return null;
  }

  // Cap depuis la POSITION DE LA CAMÉRA vers la cible (pas l'inverse).
  const heading = bearing(hit.lat, hit.lng, lat, lng);
  let image;
  try {
    image = await provider.fetchImage(hit, heading, opts);
  } catch (err) {
    if (opts.onTry) opts.onTry(provider.name, 'image KO', err.message);
    return null;
  }

  // Les prises en 360° arrivent en équirectangulaire complète : on en extrait
  // la fenêtre qui regarde le lieu.
  if (hit.isPano) {
    image = await cropEquirect(image, {
      heading,
      azimuth: hit.azimuth || 0,
      azimuthAt: hit.azimuthAt || 'left',
      fov: opts.fov ?? 90,
      vfov: opts.vfov ?? 60,
    });
  }
  image = await toJpeg(image, { width: opts.width ?? 900 });
  return { ...hit, heading: Math.round(heading), image };
}

/**
 * Interroge TOUS les fournisseurs configurés et renvoie chaque vue obtenue,
 * dans l'ordre de la chaîne. Utilisé par `--all` : on veut alors plusieurs
 * points de vue du même lieu, pas seulement le premier disponible.
 * @returns {Promise<object[]>} (tableau vide si aucun fournisseur ne répond)
 */
export async function streetViewAll(lat, lng, opts = {}) {
  const chain = resolveChain(opts.chain || DEFAULT_CHAIN);
  const hits = [];
  for (const provider of chain) {
    const hit = await tryProvider(provider, lat, lng, opts);
    if (hit) hits.push(hit);
  }
  return hits;
}

/**
 * Première vue obtenue en descendant la chaîne (mode par défaut).
 * @param {number} lat
 * @param {number} lng
 * @param {{chain?:string[], radius?:number, maxAgeMs?:number, fov?:number,
 *          vfov?:number, width?:number, onTry?:Function}} [opts]
 * @returns {Promise<{provider:string, id:string, heading:number, image:Buffer}|null>}
 */
export async function streetView(lat, lng, opts = {}) {
  for (const provider of resolveChain(opts.chain || DEFAULT_CHAIN)) {
    const hit = await tryProvider(provider, lat, lng, opts);
    if (hit) return hit;
  }
  return null;
}
