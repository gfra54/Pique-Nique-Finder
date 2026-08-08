// Vidage manuel de la file des photos : `npm run photo-queue`.
//
// Fait à la main ce que le cron in-process fait chaque minute, mais en verbeux :
// on voit les ids retirés de Redis, le fournisseur retenu et le poids de chaque
// image. Utile pour observer le mécanisme ou rattraper un retard.
//
// ⚠️  Le serveur pm2 vide la même file toutes les minutes : les deux se
// partagent les ids (SPOP est atomique, aucun doublon), donc un id traité ici ne
// le sera pas là-bas.
//
// Usage :
//   npm run photo-queue                  # un lot (PHOTO_QUEUE_BATCH), verbeux
//   npm run photo-queue -- --batch=50    # un lot plus gros
//   npm run photo-queue -- --tout        # boucle jusqu'à ce que la file soit vide
//   npm run photo-queue -- --etat        # ne traite rien, affiche la taille de la file
//   npm run photo-queue -- --dry-run     # n'écrit ni fichier ni base
import { connect, close } from '../db.js';
import { drainPhotoQueue } from '../inc/photos/worker.js';
import { queueSize } from '../inc/photos/queue.js';
import { closeRedis } from '../inc/core/redis.js';
import { config } from '../inc/core/config.js';

function parseArgs(argv) {
  const o = { batch: config.photoQueueBatch, tout: false, etat: false, dryRun: false };
  for (const arg of argv) {
    const [k, v] = arg.replace(/^--/, '').split('=');
    switch (k) {
      case 'batch': o.batch = parseInt(v, 10) || config.photoQueueBatch; break;
      case 'tout': case 'all': o.tout = true; break;
      case 'etat': case 'state': o.etat = true; break;
      case 'dry-run': o.dryRun = true; break;
      default:
        console.error(`❌ option inconnue: --${k}`);
        process.exit(1);
    }
  }
  return o;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  await connect();

  const pending = await queueSize();
  console.log(`📷 file « photos » : ${pending} lieu(x) en attente${o.dryRun ? ' · DRY-RUN' : ''}`);
  if (o.etat) return;
  if (!pending) {
    console.log('   Rien à faire : ouvrez la fiche d\'un lieu sur la carte pour l\'alimenter.');
    return;
  }

  let tours = 0;
  const total = { taken: 0, ok: 0, vide: 0, ignores: 0 };
  do {
    tours++;
    console.log(`\n▶️  lot ${tours} (jusqu'à ${o.batch} lieux)`);
    const s = await drainPhotoQueue({ batch: o.batch, verbose: true, quiet: true, dryRun: o.dryRun });
    if (!s) { console.warn('⏭️  un vidage est déjà en cours (cron du serveur) : on s\'arrête.'); break; }
    for (const k of Object.keys(total)) total[k] += s[k];
    if (!s.taken) break;
  } while (o.tout);

  console.log(
    `\n✅ ${total.taken} id(s) traité(s) en ${tours} lot(s) : ${total.ok} photographié(s), ` +
      `${total.vide} sans couverture, ${total.ignores} déjà fait(s) · ` +
      `${await queueSize()} encore en attente`,
  );
}

main()
  .catch((err) => { console.error('❌ vidage de la file échoué:', err); process.exitCode = 1; })
  .finally(async () => { await closeRedis(); await close(); process.exit(process.exitCode || 0); });
