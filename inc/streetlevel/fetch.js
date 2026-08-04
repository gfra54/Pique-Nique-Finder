// Récupération des photos d'UN lieu : vues « niveau rue » (chaîne Panoramax →
// Mapillary) + vue aérienne, écriture des JPEG sur disque et mise à jour du
// document Mongo.
//
// Extrait de tools/fetch-photos.js pour être partagé avec le worker de la file
// Redis (inc/photos/worker.js) : les deux doivent produire exactement le même
// résultat en base, sinon une photo obtenue par un clic différerait d'une photo
// obtenue par le script de masse.
import { lieuxCol } from '../../db.js';
import { streetView, streetViewAll } from './index.js';
import { fetchAerial, MAX_ZOOM } from './aerial.js';
// Où l'image atterrit (S3 ou disque) est la seule affaire de ce module : ici on
// ne manipule que l'URL qu'il renvoie.
import { putPhoto } from '../photos/storage.js';

/** Projection minimale attendue par `fetchPhotosForLieu`. */
export const PHOTO_FIELDS = { nom: 1, latitude: 1, longitude: 1, source: 1, photos: 1 };

/** Filtre Mongo « lieu jamais tenté » — succès comme échec mémorisé. */
export const NEEDS_PHOTOS = {
  photoStreet: { $exists: false },
  photoStreetMiss: { $exists: false },
};

/**
 * Interroge les fournisseurs pour un lieu, écrit les images et met le document
 * à jour. N'échoue jamais sur une erreur réseau : elle est remontée dans le
 * résultat, à charge de l'appelant de la journaliser comme il l'entend.
 *
 * @param {{_id:string, latitude:number, longitude:number}} doc
 * @param {object} [opts] providers, radius, maxOffAxis, all, sansAerien,
 *   zoomAerien, dryRun
 * @returns {Promise<{status:'ok'|'vide'|'erreur', hits:object[], entries:object[],
 *   streetCount:number, error:Error|null, aerialError:Error|null}>}
 */
export async function fetchPhotosForLieu(doc, opts = {}) {
  const {
    providers,
    radius = 80,
    maxOffAxis = 70,
    all = false,
    sansAerien = false,
    zoomAerien = MAX_ZOOM,
    dryRun = false,
  } = opts;

  const out = { status: 'vide', hits: [], entries: [], streetCount: 0, error: null, aerialError: null };
  const viewOpts = { chain: providers || undefined, radius, maxOffAxis };

  try {
    out.hits = all
      ? await streetViewAll(doc.latitude, doc.longitude, viewOpts)
      : [await streetView(doc.latitude, doc.longitude, viewOpts)].filter(Boolean);
  } catch (err) {
    // streetView avale déjà les erreurs par fournisseur : un throw ici est
    // anormal (bug, mémoire…). On le signale sans interrompre le lot.
    out.error = err;
  }
  out.streetCount = out.hits.length;

  // Vue aérienne : TOUJOURS récupérée, en plus des vues niveau rue. Elle arrive
  // en dernier (la vue au sol reste la photo principale) — sauf si c'est la
  // seule, auquel cas elle devient la principale.
  if (!sansAerien) {
    try {
      const aerial = await fetchAerial(doc.latitude, doc.longitude, { zoom: zoomAerien });
      if (aerial) out.hits.push(aerial);
    } catch (err) {
      out.aerialError = err;
    }
  }

  if (!out.hits.length) {
    out.status = out.error ? 'erreur' : 'vide';
    // Mémoriser l'absence évite de refaire les appels réseau au passage suivant.
    if (!dryRun) {
      await lieuxCol().updateOne(
        { _id: doc._id },
        { $set: { photoStreetMiss: { at: new Date(), radius } } },
      );
    }
    return out;
  }

  for (const h of out.hits) {
    // Licence : seules les sources ouvertes sont stockées.
    let url = null;
    let storage = null;
    if (h.storable) {
      if (dryRun) {
        url = `(dry-run) ${h.provider}`;
      } else {
        const stored = await putPhoto(doc._id, h.provider, h.image);
        url = stored.url;
        storage = stored.storage;
      }
    }
    out.entries.push({
      url,
      // Où sont les octets ('s3' | 'local') : c'est ce champ, et non l'URL, que
      // lit la migration pour savoir ce qui reste à envoyer.
      ...(storage ? { storage } : {}),
      provider: h.provider,
      providerId: String(h.id),
      heading: h.heading,
      distance: h.distance ?? null,
      camera: { lat: h.lat, lon: h.lng },
      date: h.date || null,
      license: h.license || null,
      attribution: h.attribution,
      storable: !!h.storable,
      bytes: h.image.length,
      ...(h.zoom ? { zoom: h.zoom, metersPerPixel: h.metersPerPixel } : {}),
      fetchedAt: new Date(),
    });
  }

  if (!dryRun) {
    // `photoStreet` = la vue principale (compat) ; `photosStreet` = toutes.
    await lieuxCol().updateOne(
      { _id: doc._id },
      { $set: { photoStreet: out.entries[0], photosStreet: out.entries }, $unset: { photoStreetMiss: '' } },
    );
  }
  out.status = 'ok';
  return out;
}
