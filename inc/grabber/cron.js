import cron from 'node-cron';
import { config } from '../core/config.js';
import { runGrab, isGrabbing } from './index.js';

/**
 * Planifie le grabber (cron in-process). Le lock de `runGrab` empêche déjà les
 * chevauchements ; on log simplement les exécutions/skips.
 * > Scale horizontal : remplacer par un lock Mongo (collection `locks`).
 */
export function startCron() {
  if (!cron.validate(config.cronSchedule)) {
    console.warn(`⚠️  CRON_SCHEDULE invalide ("${config.cronSchedule}"), cron désactivé`);
    return;
  }
  cron.schedule(config.cronSchedule, async () => {
    if (isGrabbing()) {
      console.warn('grab déjà en cours, skip');
      return;
    }
    try {
      await runGrab();
    } catch (err) {
      console.error('❌ grab planifié échoué:', err);
    }
  });
  console.log(`⏰ grabber planifié (${config.cronSchedule})`);
}
