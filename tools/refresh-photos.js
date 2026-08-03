// Corrige les photos des fiches déjà en base : `npm run refresh-photos`.
//
// Le premier grabber ramassait TOUTES les images `photos/` de la page détail,
// y compris les vignettes de la section « Aires à proximité » — qui sont les
// photos d'AUTRES aires. Le scraper ne retient désormais que la photo de l'aire
// (la seule hors <a>) ; ce script rejoue l'extraction sur les fiches déjà
// enregistrées, que le grab incrémental ne repasse jamais.
//
// Seul le champ `photos` est réécrit : nom, coordonnées, équipements, notes et
// photo « niveau rue » sont laissés intacts.
//
// Usage :
//   npm run refresh-photos                 # toutes les fiches pique-nique.info
//   npm run refresh-photos -- --lieu=8904  # une seule
//   npm run refresh-photos -- --limit=100
//   npm run refresh-photos -- --dry-run    # simulation (aucune écriture)
import { connect, close, lieuxCol } from '../db.js';
import { scrapeAireDetail } from '../inc/grabber/scrape.js';
import { sleep } from '../inc/core/http.js';
import { config } from '../inc/core/config.js';

function parseArgs(argv) {
  const o = { lieu: null, limit: 0, dryRun: false, throttle: config.grabThrottleMs };
  for (const arg of argv) {
    const [k, v] = arg.replace(/^--/, '').split('=');
    switch (k) {
      case 'lieu': o.lieu = String(v); break;
      case 'limit': o.limit = parseInt(v, 10) || 0; break;
      case 'throttle': o.throttle = parseInt(v, 10) || 0; break;
      case 'dry-run': o.dryRun = true; break;
      default:
        console.error(`❌ option inconnue: --${k}`);
        process.exit(1);
    }
  }
  return o;
}

const same = (a = [], b = []) => a.length === b.length && a.every((x, i) => x === b[i]);

async function main() {
  const o = parseArgs(process.argv.slice(2));
  await connect();

  const query = o.lieu ? { _id: o.lieu } : { source: 'pique-nique.info' };
  let cursor = lieuxCol().find(query, { projection: { photos: 1, nom: 1 } }).sort({ _id: 1 });
  if (o.limit) cursor = cursor.limit(o.limit);
  const docs = await cursor.toArray();

  if (!docs.length) {
    console.log('ℹ️  aucune fiche à traiter.');
    await close();
    process.exit(0);
  }

  console.log(`🖼️  ${docs.length} fiche(s) à revérifier${o.dryRun ? ' · DRY-RUN' : ''} ` +
    `· ${o.throttle} ms entre deux requêtes`);
  const started = Date.now();
  const stats = { corrigees: 0, inchangees: 0, vidées: 0, echecs: 0 };
  const width = String(docs.length).length;

  for (let i = 0; i < docs.length; i++) {
    const d = docs[i];
    const prefix = `   [${String(i + 1).padStart(width)}/${docs.length}] #${d._id} ${(d.nom || '').slice(0, 34)}`;

    const raw = await scrapeAireDetail(d._id);
    if (!raw) {
      stats.echecs++;
      console.log(`${prefix} ✗ fiche illisible (inchangée)`);
      await sleep(o.throttle);
      continue;
    }

    const photos = raw.photos || [];
    if (same(photos, d.photos || [])) {
      stats.inchangees++;
    } else {
      if (!o.dryRun) await lieuxCol().updateOne({ _id: d._id }, { $set: { photos } });
      if (!photos.length) stats.vidées++; else stats.corrigees++;
      console.log(`${prefix} ✚ ${(d.photos || []).length} → ${photos.length} photo(s)`);
    }
    await sleep(o.throttle);
  }

  const secs = Math.round((Date.now() - started) / 1000);
  console.log(
    `✅ terminé en ${secs}s — ${stats.corrigees} fiche(s) corrigée(s), ` +
    `${stats.vidées} sans photo propre, ${stats.inchangees} déjà correcte(s), ${stats.echecs} échec(s)`,
  );
  await close();
  process.exit(0);
}

main().catch(async (err) => {
  console.error('❌ correction des photos échouée:', err);
  await close().catch(() => {});
  process.exit(1);
});
