// Migration one-shot : JSON sur disque (prototype PHP) → MongoDB.
// `npm run migrate`. Idempotent (upserts). Préserve coords & notes produits par
// les utilisateurs (non régénérables par le grab).
//
//   data/lieux/{id}.json       → collection `lieux` (via normalizeLieu)
//   data/coords/{id}.json      → coordsOverride + recalcul lat/lon/location
//   data/notes/{id}.json (tab) → collection `notes` + recalcul noteAvg/noteCount
//
// Si `data/` est absent (nouveau projet), le script ne fait rien.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, close, lieuxCol, notesCol } from '../db.js';
import { normalizeLieu } from '../inc/lieux/normalize.js';
import { recomputeNotes } from '../inc/lieux/notes.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'data');

async function readJson(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch { return null; }
}
async function listJson(dir) {
  try {
    return (await fs.readdir(dir)).filter((f) => f.endsWith('.json'));
  } catch { return []; }
}
const idOf = (filename) => path.basename(filename, '.json');

async function main() {
  if (!(await readJson(path.join(DATA, '..', 'package.json')))) { /* noop */ }
  const hasData = await fs.stat(DATA).then((s) => s.isDirectory()).catch(() => false);
  if (!hasData) {
    console.log('ℹ️  Aucun dossier data/ : rien à migrer (nouveau projet).');
    return;
  }
  await connect();

  // 1) Lieux
  const coordsDir = path.join(DATA, 'coords');
  const lieuxFiles = await listJson(path.join(DATA, 'lieux'));
  let nbLieux = 0;
  for (const file of lieuxFiles) {
    const id = idOf(file);
    const raw = await readJson(path.join(DATA, 'lieux', file));
    if (!raw) continue;
    // 2) Override coords éventuel appliqué à l'écriture.
    const override = await readJson(path.join(coordsDir, `${id}.json`));
    const doc = normalizeLieu({ id, ...raw }, override);
    await lieuxCol().updateOne(
      { _id: id },
      { $set: doc, $setOnInsert: { noteAvg: null, noteCount: 0 } },
      { upsert: true },
    );
    nbLieux++;
  }
  console.log(`✅ ${nbLieux} lieux importés`);

  // 3) Notes (tableau par lieu) → documents + dénormalisation.
  const notesFiles = await listJson(path.join(DATA, 'notes'));
  let nbNotes = 0;
  for (const file of notesFiles) {
    const id = idOf(file);
    const arr = await readJson(path.join(DATA, 'notes', file));
    if (!Array.isArray(arr) || !arr.length) continue;
    const docs = arr.map((n) => ({
      lieuId: id,
      note: Number(n.note ?? n),
      date: n.date ? new Date(n.date) : new Date(),
    })).filter((n) => Number.isInteger(n.note));
    if (docs.length) {
      await notesCol().insertMany(docs);
      await recomputeNotes(id);
      nbNotes += docs.length;
    }
  }
  console.log(`✅ ${nbNotes} avis importés`);

  await close();
  console.log('🎉 Migration terminée');
}

main().catch(async (err) => {
  console.error('❌ Migration échouée:', err);
  await close().catch(() => {});
  process.exit(1);
});
