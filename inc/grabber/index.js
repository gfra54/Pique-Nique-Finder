import { lieuxCol } from '../../db.js';
import { config, depTtlMs } from '../core/config.js';
import { sleep } from '../core/http.js';
import { getDepartements, collectIds } from './departements.js';
import { scrapeAireDetail } from './scrape.js';
import { normalizeLieu } from '../lieux/normalize.js';

// Lock in-process : un seul grab à la fois (cron + déclenchement admin).
let grabbing = false;
export const isGrabbing = () => grabbing;

/**
 * Grab complet en deux phases (idempotent & incrémental), écrit dans MongoDB.
 *  - Phase 1 : collecte des ids par département (cache Mongo + TTL).
 *  - Phase 2 : pour chaque id inconnu, scrape la fiche et upsert normalisé.
 * La présence d'un doc `lieux` fait sauter le fetch (incrémental). Throttle
 * entre deux fiches.
 *
 * @param {{depTtlMs?:number, throttleMs?:number}} [opts]
 * @returns {Promise<{discovered:number, inserted:number, skipped:number, failed:number}>}
 */
export async function runGrab({
  depTtlMs: ttl = depTtlMs(),
  throttleMs = config.grabThrottleMs,
} = {}) {
  if (grabbing) {
    console.warn('⏭️  grab déjà en cours, appel ignoré');
    return { discovered: 0, inserted: 0, skipped: 0, failed: 0 };
  }
  grabbing = true;
  const stats = { discovered: 0, inserted: 0, skipped: 0, failed: 0 };
  const started = Date.now();

  try {
    // Phase 1 — collecte des ids.
    const ids = new Set();
    for (const dep of getDepartements()) {
      const depIds = await collectIds(dep, ttl);
      depIds.forEach((i) => ids.add(i));
    }
    stats.discovered = ids.size;
    console.log(`🗺️  ${ids.size} aires découvertes sur ${getDepartements().length} départements`);

    // Phase 2 — scraping des fiches inconnues.
    for (const id of ids) {
      const exists = await lieuxCol().findOne({ _id: id }, { projection: { _id: 1 } });
      if (exists) {
        stats.skipped++;
        continue; // incrémental : présence = skip
      }

      const raw = await scrapeAireDetail(id);
      if (!raw) {
        stats.failed++;
      } else {
        const doc = normalizeLieu(raw);
        await lieuxCol().updateOne(
          { _id: id },
          { $set: doc, $setOnInsert: { noteAvg: null, noteCount: 0 } },
          { upsert: true },
        );
        stats.inserted++;
      }
      await sleep(throttleMs); // throttle poli
    }

    const secs = Math.round((Date.now() - started) / 1000);
    console.log(
      `✅ grab terminé en ${secs}s — +${stats.inserted} nouvelles, ` +
        `${stats.skipped} en cache, ${stats.failed} échecs`,
    );
    return stats;
  } finally {
    grabbing = false;
  }
}
