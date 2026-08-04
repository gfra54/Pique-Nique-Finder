// Vidage périodique de la file des photos (cron in-process, comme le grabber).
//
// Toutes les minutes : on retire un lot d'ids de la file Redis, on récupère
// leurs photos, on s'arrête. Les 120 000 lieux jamais photographiés rendent un
// passage exhaustif irréaliste ; la file inverse le problème — seul ce qu'un
// visiteur a réellement ouvert est traité.
import cron from 'node-cron';
import { lieuxCol } from '../../db.js';
import { config } from '../core/config.js';
import { sleep } from '../core/http.js';
import { takeLieux } from './queue.js';
import { fetchPhotosForLieu, PHOTO_FIELDS, NEEDS_PHOTOS } from '../streetlevel/fetch.js';

// Un lot peut durer plus d'une minute (réseau + recadrage sharp) : le verrou
// évite que deux passages se marchent dessus.
let running = false;

export const isDraining = () => running;

/**
 * Traite un lot de la file.
 * @param {object} [opts] options de `fetchPhotosForLieu`, plus :
 *   `batch` (taille du lot), `verbose` (une ligne par lieu, pour `npm run
 *   photo-queue`), `quiet` (aucune ligne de bilan).
 * @returns {Promise<{taken:number, ok:number, vide:number, ignores:number}|null>}
 *   `null` si un passage précédent tourne encore.
 */
export async function drainPhotoQueue(opts = {}) {
  if (running) return null;
  running = true;
  try {
    const batch = opts.batch || config.photoQueueBatch;
    const log = opts.verbose ? (m) => console.log(m) : () => {};
    const ids = await takeLieux(batch);
    if (!ids.length) {
      log('   file vide.');
      return { taken: 0, ok: 0, vide: 0, ignores: 0 };
    }
    log(`   ${ids.length} id(s) retiré(s) de la file : ${ids.join(', ')}`);

    // Re-test du besoin en base : entre l'empilage et maintenant, le lieu a pu
    // être traité par le script de masse ou par un autre lot.
    const docs = await lieuxCol()
      .find({ _id: { $in: ids }, ...NEEDS_PHOTOS }, { projection: PHOTO_FIELDS })
      .toArray();

    const stats = { taken: ids.length, ok: 0, vide: 0, ignores: ids.length - docs.length };
    if (stats.ignores) log(`   ${stats.ignores} déjà traité(s) depuis l'empilage — ignoré(s)`);

    for (const doc of docs) {
      const prefix = `   #${doc._id} ${(doc.nom || '').slice(0, 38)}`;
      if (typeof doc.latitude !== 'number' || typeof doc.longitude !== 'number') {
        stats.ignores++;
        log(`${prefix} ⚠ coordonnées inexploitables`);
        continue;
      }
      const res = await fetchPhotosForLieu(doc, opts);
      if (res.status === 'ok') {
        stats.ok++;
        log(`${prefix} ✅ ` + res.hits.map((h) => `${h.provider}` +
          `${h.zoom ? ` z${h.zoom}` : ''}${h.distance ? ` ${h.distance}m` : ''}` +
          ` ${Math.round(h.image.length / 1024)}ko`).join('  |  '));
      } else {
        stats.vide++;
        log(`${prefix} · aucune image`);
      }
      if (res.aerialError) log(`${prefix} ⚠ vue aérienne : ${res.aerialError.message}`);
      if (res.error) console.warn(`   photo #${doc._id} : ${res.error.message}`);
      await sleep(config.photoThrottleMs);
    }
    if (!opts.quiet) {
      console.log(
        `📷 file photos : ${stats.taken} id(s) → ${stats.ok} photographié(s), ` +
          `${stats.vide} sans couverture, ${stats.ignores} déjà fait(s)`,
      );
    }
    return stats;
  } finally {
    running = false;
  }
}

/** Planifie le vidage de la file (défaut : toutes les minutes). */
export function startPhotoQueueCron() {
  if (!cron.validate(config.photoQueueSchedule)) {
    console.warn(`⚠️  PHOTO_QUEUE_CRON invalide ("${config.photoQueueSchedule}"), file photos désactivée`);
    return;
  }
  cron.schedule(config.photoQueueSchedule, () => {
    drainPhotoQueue().catch((err) => console.error('❌ file photos échouée:', err));
  });
  console.log(`⏰ file photos planifiée (${config.photoQueueSchedule}, lot de ${config.photoQueueBatch})`);
}
