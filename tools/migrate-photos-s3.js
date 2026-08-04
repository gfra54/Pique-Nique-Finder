// Migration one-shot des photos locales vers le stockage objet :
// `npm run photos-s3`.
//
// Pour chaque lieu dont une vue pointe encore sur `/photos/street/…`, envoie le
// fichier local sur S3 sous la même clé (`<prefix>/<id>-<fournisseur>.jpg`) puis
// réécrit l'URL dans `photosStreet[]` et `photoStreet`.
//
// REPRISE : c'est la mise à jour Mongo qui fait avancer le curseur — un lieu
// dont les URL ont été réécrites sort du filtre. Le script se relance donc sans
// refaire le travail déjà fait, et une interruption au pire réenvoie les vues
// d'un seul lieu (l'écriture S3 est idempotente, même clé, même contenu).
//
// Les fichiers locaux ne sont PAS supprimés par défaut : on garde de quoi
// revenir en arrière tant que le résultat n'a pas été vérifié. `--supprimer`
// les retire une fois la base à jour.
//
// Usage :
//   npm run photos-s3 -- --verifier      # teste la config S3, ne migre rien
//   npm run photos-s3 -- --dry-run       # simule (aucune écriture S3 ni Mongo)
//   npm run photos-s3                    # migre tout
//   npm run photos-s3 -- --limit=200     # les 200 premiers lieux
//   npm run photos-s3 -- --parallele=16  # plus d'envois simultanés
//   npm run photos-s3 -- --supprimer     # + efface le fichier local après coup
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, close, lieuxCol } from '../db.js';
import {
  s3Enabled, storageMode, checkStorage, keyFromFile, putObject, proxyUrl, fileFor, LOCAL_PREFIX,
} from '../inc/photos/storage.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const LOCAL_URL_RE = new RegExp(`^${LOCAL_PREFIX}/`);

// Une vue reste à traiter dans deux cas :
//  - elle est encore sur le disque (`storage` absent) → à envoyer sur S3 ;
//  - elle porte une URL absolue de bucket, héritée de la première version de ce
//    script, d'avant le proxy → à ramener sur le chemin `/photos/street/…`.
// `storage:'absent'` marque les vues dont le fichier local a disparu, pour
// qu'elles ne soient pas resélectionnées à chaque exécution.
const QUERY = {
  $or: [
    { photosStreet: { $elemMatch: { url: { $regex: `^${LOCAL_PREFIX}/` }, storage: { $nin: ['s3', 'absent'] } } } },
    { photosStreet: { $elemMatch: { url: { $regex: '^https?://' } } } },
  ],
};

function parseArgs(argv) {
  const o = { limit: 0, parallele: 8, dryRun: false, supprimer: false, verifier: false };
  for (const arg of argv) {
    const [k, v] = arg.replace(/^--/, '').split('=');
    switch (k) {
      case 'limit': o.limit = parseInt(v, 10) || 0; break;
      case 'parallele': case 'concurrency': o.parallele = Math.max(1, parseInt(v, 10) || 8); break;
      case 'dry-run': o.dryRun = true; break;
      case 'supprimer': case 'delete-local': o.supprimer = true; break;
      case 'verifier': case 'check': o.verifier = true; break;
      default:
        console.error(`❌ option inconnue: --${k}`);
        process.exit(1);
    }
  }
  return o;
}

const fmtOctets = (n) => (n > 1e9 ? `${(n / 1e9).toFixed(2)} Go` : `${Math.round(n / 1e6)} Mo`);

/**
 * Migre un lieu. N'écrit en base qu'une fois toutes ses vues envoyées : un lieu
 * est migré entièrement ou pas du tout, jamais à moitié.
 * @returns {Promise<{vues:number, octets:number, manquants:number, erreur:Error|null}>}
 */
async function migrerLieu(doc, o) {
  const res = { vues: 0, octets: 0, recolles: 0, manquants: 0, erreur: null };
  const locaux = [];
  const vues = [];
  let modifie = false;

  for (const entry of doc.photosStreet || []) {
    if (!entry || typeof entry.url !== 'string') { vues.push(entry); continue; }
    const file = fileFor(doc._id, entry.provider);

    // Cas 2 — URL absolue de bucket : rien à envoyer, juste à remettre le
    // chemin proxy. Les octets sont déjà là-haut.
    if (!LOCAL_URL_RE.test(entry.url)) {
      vues.push({ ...entry, url: proxyUrl(file), storage: 's3' });
      res.recolles++;
      modifie = true;
      continue;
    }

    // Déjà sur S3, ou fichier local définitivement introuvable : on n'y touche plus.
    if (entry.storage === 's3' || entry.storage === 'absent') { vues.push(entry); continue; }

    const local = path.join(PUBLIC_DIR, entry.url.replace(/^\/+/, ''));
    let buf;
    try {
      buf = await fs.readFile(local);
    } catch {
      // Fichier disparu : on marque plutôt que d'inventer une référence S3 qui
      // pointerait dans le vide — et pour ne pas resélectionner ce lieu à vie.
      res.manquants++;
      vues.push({ ...entry, storage: 'absent' });
      modifie = true;
      continue;
    }
    if (!o.dryRun) await putObject(keyFromFile(file), buf);
    locaux.push(local);
    vues.push({ ...entry, url: proxyUrl(file), storage: 's3' });
    res.vues++;
    res.octets += buf.length;
    modifie = true;
  }

  if (!modifie) return res;

  // `photoStreet` est une copie de la vue principale : on la ré-aligne sur la
  // même entrée, repérée par son fournisseur (l'indice pourrait bouger).
  const principale = vues.find((v) => v && v.provider === doc.photoStreet?.provider) || vues[0];

  if (!o.dryRun) {
    await lieuxCol().updateOne(
      { _id: doc._id },
      { $set: { photosStreet: vues, photoStreet: principale } },
    );
    if (o.supprimer) {
      for (const f of locaux) await fs.unlink(f).catch(() => {});
    }
  }
  return res;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));

  if (o.verifier) {
    const r = await checkStorage();
    r.etapes.forEach((e) => console.log(e));
    process.exit(r.ok ? 0 : 1);
  }
  if (!s3Enabled()) {
    console.error(
      '❌ S3 n\'est pas configuré (mode « ' + storageMode() + ' ») — renseignez S3_ENDPOINT,\n' +
      '   S3_BUCKET, S3_ACCESS_KEY_ID et S3_SECRET_ACCESS_KEY dans .env (cf. .env.modele).',
    );
    process.exit(1);
  }

  await connect();
  const total = await lieuxCol().countDocuments(QUERY);
  console.log(
    `📦 Migration des photos vers S3 — ${total} lieu(x) à traiter · ` +
      `${o.parallele} envois simultanés${o.dryRun ? ' · DRY-RUN' : ''}` +
      `${o.supprimer ? ' · suppression des fichiers locaux' : ''}`,
  );
  if (!total) { await close(); process.exit(0); }

  let cursor = lieuxCol().find(QUERY, { projection: { photoStreet: 1, photosStreet: 1 } });
  if (o.limit) cursor = cursor.limit(o.limit);

  const started = Date.now();
  const stats = { lieux: 0, vues: 0, octets: 0, recolles: 0, manquants: 0, erreurs: 0 };
  const attendu = o.limit ? Math.min(o.limit, total) : total;

  // Fenêtre glissante : `parallele` lieux en vol, on en relance un dès qu'un
  // se termine (plutôt que des lots, où l'on attendrait le plus lent).
  const enVol = new Set();
  const lancer = async (doc) => {
    try {
      const r = await migrerLieu(doc, o);
      stats.vues += r.vues;
      stats.octets += r.octets;
      stats.recolles += r.recolles;
      stats.manquants += r.manquants;
    } catch (err) {
      stats.erreurs++;
      console.log(`   ✗ #${doc._id} : ${err.message}`);
    }
    stats.lieux++;
    if (stats.lieux % 100 === 0 || stats.lieux === attendu) {
      const secs = (Date.now() - started) / 1000;
      const reste = attendu - stats.lieux;
      const eta = stats.lieux ? Math.round((secs / stats.lieux) * reste) : 0;
      console.log(
        `   [${String(stats.lieux).padStart(String(attendu).length)}/${attendu}] ` +
          `${stats.vues} vues · ${fmtOctets(stats.octets)} · ` +
          `${(stats.lieux / secs).toFixed(1)} lieux/s · reste ~${Math.round(eta / 60)} min`,
      );
    }
  };

  for await (const doc of cursor) {
    const p = lancer(doc).finally(() => enVol.delete(p));
    enVol.add(p);
    if (enVol.size >= o.parallele) await Promise.race(enVol);
  }
  await Promise.all(enVol);

  const secs = Math.round((Date.now() - started) / 1000);
  console.log(
    `✅ terminé en ${Math.floor(secs / 60)} min ${secs % 60}s — ${stats.lieux} lieu(x), ` +
      `${stats.vues} vue(s) envoyée(s) (${fmtOctets(stats.octets)})` +
      `${stats.recolles ? `, ${stats.recolles} URL recollée(s) sur le proxy` : ''}` +
      `${stats.manquants ? `, ${stats.manquants} fichier(s) local(aux) introuvable(s)` : ''}` +
      `${stats.erreurs ? `, ${stats.erreurs} erreur(s)` : ''}`,
  );
  if (stats.manquants) {
    console.log('   Les vues dont le fichier manque gardent leur URL locale : relancez');
    console.log('   `npm run photos -- --force --lieu=<id>` pour les régénérer.');
  }
  if (!o.supprimer && !o.dryRun) {
    console.log('   Fichiers locaux conservés. Une fois le rendu vérifié :');
    console.log('   npm run photos-s3 -- --supprimer   (ou rm -rf public/photos/street)');
  }
  await close();
  process.exit(stats.erreurs ? 1 : 0);
}

main().catch(async (err) => {
  console.error('❌ migration échouée:', err);
  await close().catch(() => {});
  process.exit(1);
});
