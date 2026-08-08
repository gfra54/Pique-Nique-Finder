import { lieuxCol } from '../../db.js';
import { config, depTtlMs } from '../core/config.js';
import { sleep } from '../core/http.js';
import { getZones, collectIds, PAYS_CODES } from './departements.js';
import { scrapeAireDetail } from './scrape.js';
import { normalizeLieu } from '../lieux/normalize.js';
import { loadCoordsOverrides } from '../lieux/overrides.js';

// Lock in-process : un seul grab à la fois (cron + déclenchement admin).
let grabbing = false;
export const isGrabbing = () => grabbing;

/**
 * Grab d'une seule fiche, en forçant la réécriture (le grab normal saute les
 * lieux déjà connus). Sert à corriger une fiche précise sans repasser sur les
 * 6 000 autres : `npm run grab -- --lieu=8904`.
 *
 * @param {string} id identifiant pique-nique.info
 * @param {{verbose?:boolean, pays?:string}} [opts] `pays` ('FR'|'BE') n'est
 *   connu que de la Phase 1 : sans lui, le champ déjà en base est laissé tel quel.
 * @returns {Promise<{discovered:number, inserted:number, skipped:number, failed:number}>}
 */
export async function grabLieu(id, { verbose = true, pays } = {}) {
  const log = verbose ? (m) => console.log(m) : () => {};
  const stats = { discovered: 1, inserted: 0, skipped: 0, failed: 0 };
  log(`🔎 fiche #${id} : scraping forcé…`);

  const raw = await scrapeAireDetail(id);
  if (!raw) {
    stats.failed = 1;
    console.log(`   ✗ #${id} : fiche illisible (rien écrit)`);
    return stats;
  }

  const overrides = loadCoordsOverrides();
  const doc = normalizeLieu({ ...raw, pays }, overrides.get(id) || null);
  // `$setOnInsert` sur les notes : une fiche déjà notée conserve ses avis.
  await lieuxCol().updateOne(
    { _id: id },
    { $set: doc, $setOnInsert: { noteAvg: null, noteCount: 0 } },
    { upsert: true },
  );
  stats.inserted = 1;
  const geo = doc.valid ? `${doc.latitude},${doc.longitude}` : '⚠ coords invalides';
  console.log(
    `   ✚ #${id} « ${raw.nom || '(sans nom)'} » : ${doc.equipementsActifs?.length ?? 0} équip. · ` +
    `${doc.photos?.length ?? 0} photo(s) · ${geo}`,
  );
  return stats;
}

/**
 * Grab complet en deux phases (idempotent & incrémental), écrit dans MongoDB.
 *  - Phase 1 : collecte des ids par département (cache Mongo + TTL).
 *  - Phase 2 : pour chaque id inconnu, scrape la fiche et upsert normalisé.
 * La présence d'un doc `lieux` fait sauter le fetch (incrémental). Throttle
 * entre deux fiches.
 *
 * @param {{depTtlMs?:number, throttleMs?:number, verbose?:boolean, pays?:string[]}} [opts]
 *   `verbose` : trace ligne par ligne chaque zone et chaque aire
 *   (activé par `npm run grab`, silencieux pour le cron/boot).
 *   `pays` : sous-ensemble de PAYS_CODES (défaut : France + Belgique).
 * @returns {Promise<{discovered:number, inserted:number, skipped:number, failed:number}>}
 */
export async function runGrab({
  depTtlMs: ttl = depTtlMs(),
  throttleMs = config.grabThrottleMs,
  verbose = false,
  pays = PAYS_CODES,
} = {}) {
  if (grabbing) {
    console.warn('⏭️  grab déjà en cours, appel ignoré');
    return { discovered: 0, inserted: 0, skipped: 0, failed: 0 };
  }
  grabbing = true;
  const stats = { discovered: 0, inserted: 0, skipped: 0, failed: 0 };
  const started = Date.now();
  // Trace détaillée : no-op quand verbose=false.
  const log = verbose ? (msg) => console.log(msg) : () => {};
  // Surcharges de coordonnées manuelles (data/coords-overrides.json).
  const overrides = loadCoordsOverrides();

  try {
    // Phase 1 : collecte des ids, département français par département puis
    // province belge. Le pays est retenu par id : c'est la seule occasion de le
    // connaître, la fiche elle-même ne le dit pas.
    const zones = getZones(pays);
    log(`🗺️  Phase 1 : collecte des ids sur ${zones.length} zones (${pays.join('+')})…`);
    const paysById = new Map();
    const srcLabel = { cache: 'cache frais', fetched: 'récupéré', fallback: 'cache périmé (réseau KO)' };
    for (let d = 0; d < zones.length; d++) {
      const zone = zones[d];
      const { ids: zoneIds, source } = await collectIds(zone, ttl);
      for (const i of zoneIds) if (!paysById.has(i)) paysById.set(i, zone.pays);
      log(
        `   [${String(d + 1).padStart(3)}/${zones.length}] ${zone.label.padEnd(7)} ` +
          `→ ${String(zoneIds.length).padStart(3)} aires (${srcLabel[source]}) ` +
          `· ${paysById.size} cumulées`,
      );
    }
    const ids = paysById.keys();
    stats.discovered = paysById.size;
    console.log(`🗺️  ${paysById.size} aires découvertes sur ${zones.length} zones (${pays.join('+')})`);

    // Phase 2 : scraping des fiches inconnues.
    const total = paysById.size;
    log(`🔎 Phase 2 : ${total} aires à examiner (scraping des nouvelles)…`);
    let n = 0;
    for (const id of ids) {
      n++;
      const prefix = `   [${String(n).padStart(String(total).length)}/${total}] #${id}`;
      const exists = await lieuxCol().findOne({ _id: id }, { projection: { _id: 1 } });
      if (exists) {
        stats.skipped++;
        log(`${prefix} ⏭  déjà en base`);
        continue; // incrémental : présence = skip
      }

      log(`${prefix} ⤓ scraping…`);
      const raw = await scrapeAireDetail(id);
      if (!raw) {
        stats.failed++;
        log(`${prefix} ✗ échec fetch (ignorée)`);
      } else {
        const doc = normalizeLieu({ ...raw, pays: paysById.get(id) }, overrides.get(id) || null);
        await lieuxCol().updateOne(
          { _id: id },
          { $set: doc, $setOnInsert: { noteAvg: null, noteCount: 0 } },
          { upsert: true },
        );
        stats.inserted++;
        const nom = raw.nom || '(sans nom)';
        const nbEq = doc.equipementsActifs?.length ?? 0;
        const geo = doc.valid ? `${doc.latitude},${doc.longitude}` : '⚠ coords invalides';
        log(`${prefix} ✚ « ${nom} » : ${nbEq} équip. · ${geo}`);
      }
      await sleep(throttleMs); // throttle poli
    }

    const secs = Math.round((Date.now() - started) / 1000);
    console.log(
      `✅ grab terminé en ${secs}s : +${stats.inserted} nouvelles, ` +
        `${stats.skipped} en cache, ${stats.failed} échecs`,
    );
    return stats;
  } finally {
    grabbing = false;
  }
}
