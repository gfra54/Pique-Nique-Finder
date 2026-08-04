// Recalcule le champ `pays` des lieux déjà en base : `npm run pays`.
//
// Nécessaire parce que `normalizeLieu` ne s'applique qu'à l'écriture, et que les
// imports n'y repassent pas (le grab saute les lieux connus, l'import OSM ne
// réécrit qu'au prochain sweep). Les documents actuels portent soit un `pays`
// déduit de la zone d'import — donc faux dès qu'une cellule déborde chez le
// voisin — soit rien du tout.
//
// Idempotent : ne réécrit que les documents dont le pays change réellement.
//
// Usage :
//   npm run pays                 # toute la base
//   npm run pays -- --dry-run    # compte sans écrire
//   npm run pays -- --source=openstreetmap
import { connect, close, lieuxCol } from '../db.js';
import { paysDe } from '../inc/geo/pays.js';

function parseArgs(argv) {
  const o = { dryRun: false, source: null, lot: 2000 };
  for (const arg of argv) {
    const [k, v] = arg.replace(/^--/, '').split('=');
    switch (k) {
      case 'dry-run': o.dryRun = true; break;
      case 'source': o.source = String(v); break;
      case 'lot': o.lot = parseInt(v, 10) || 2000; break;
      default: console.error(`❌ option inconnue: --${k}`); process.exit(1);
    }
  }
  return o;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  await connect();

  const filtre = { valid: { $ne: false }, latitude: { $ne: null }, longitude: { $ne: null } };
  if (o.source) filtre.source = o.source;

  const total = await lieuxCol().countDocuments(filtre);
  console.log(`🌍 recalcul du pays sur ${total} lieu(x)${o.dryRun ? ' · DRY-RUN' : ''}`);

  const cursor = lieuxCol().find(filtre, { projection: { latitude: 1, longitude: 1, pays: 1 } });
  const stats = { lus: 0, changes: 0, inchanges: 0, sansPays: 0 };
  const parPays = {};
  let lot = [];
  const started = Date.now();

  const vider = async () => {
    if (!lot.length || o.dryRun) { lot = []; return; }
    await lieuxCol().bulkWrite(lot, { ordered: false });
    lot = [];
  };

  for await (const d of cursor) {
    stats.lus++;
    const nouveau = paysDe(d.latitude, d.longitude);
    if (!nouveau) stats.sansPays++;
    parPays[nouveau || '—'] = (parPays[nouveau || '—'] || 0) + 1;

    if ((d.pays ?? null) === (nouveau ?? null)) { stats.inchanges++; continue; }
    stats.changes++;
    lot.push({ updateOne: { filter: { _id: d._id }, update: { $set: { pays: nouveau } } } });
    if (lot.length >= o.lot) await vider();

    if (stats.lus % 50000 === 0) {
      console.log(`   ${stats.lus}/${total} · ${stats.changes} modifié(s)`);
    }
  }
  await vider();

  const secs = Math.round((Date.now() - started) / 1000);
  console.log(
    `✅ ${stats.lus} lieu(x) en ${secs}s — ${stats.changes} pays corrigé(s), ` +
    `${stats.inchanges} inchangé(s), ${stats.sansPays} sans pays (hors terres)`,
  );
  console.log('\nRépartition :');
  Object.entries(parPays).sort((a, b) => b[1] - a[1]).slice(0, 15)
    .forEach(([p, n]) => console.log(`   ${String(p).padEnd(4)} ${String(n).padStart(8)}`));

  await close();
  process.exit(0);
}

main().catch(async (err) => {
  console.error('❌ recalcul du pays échoué:', err);
  await close().catch(() => {});
  process.exit(1);
});
