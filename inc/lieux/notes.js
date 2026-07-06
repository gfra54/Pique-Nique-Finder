import { notesCol, lieuxCol } from '../../db.js';

/** Arrondi à 2 décimales, `null` si pas d'avis (identique au PHP `note.php`). */
function roundAvg(sum, count) {
  if (!count) return null;
  return Math.round((sum / count) * 100) / 100;
}

/**
 * Recalcule moyenne/nombre d'avis pour un lieu à partir de la collection `notes`
 * (source de vérité) et **dénormalise** le résultat sur le document `lieux`
 * (`noteAvg`/`noteCount`), pour que `GET /api/lieux` n'ait aucune agrégation à
 * faire (§5.3 / §9).
 * @param {string} lieuId
 * @returns {Promise<{count:number, average:number|null}>}
 */
export async function recomputeNotes(lieuId) {
  const notes = await notesCol().find({ lieuId }).project({ note: 1 }).toArray();
  const count = notes.length;
  const sum = notes.reduce((s, n) => s + Number(n.note), 0);
  const average = roundAvg(sum, count);

  await lieuxCol().updateOne(
    { _id: lieuId },
    { $set: { noteAvg: average, noteCount: count, updatedAt: new Date() } },
  );
  return { count, average };
}

/**
 * Résumé des avis d'un lieu (équivalent `GET note.php?id=`).
 * @param {string} lieuId
 * @returns {Promise<{id:string, count:number, average:number|null}>}
 */
export async function getNotesSummary(lieuId) {
  const notes = await notesCol().find({ lieuId }).project({ note: 1 }).toArray();
  const count = notes.length;
  const sum = notes.reduce((s, n) => s + Number(n.note), 0);
  return { id: lieuId, count, average: roundAvg(sum, count) };
}

/**
 * Ajoute un avis (entier 1–5) puis re-dénormalise (équivalent `POST note.php`).
 * @param {string} lieuId identifiant numérique (déjà validé côté route)
 * @param {number} note entier 1–5 (déjà validé côté route)
 * @returns {Promise<{id:string, count:number, average:number|null}>}
 */
export async function addNote(lieuId, note) {
  await notesCol().insertOne({ lieuId, note, date: new Date() });
  const { count, average } = await recomputeNotes(lieuId);
  return { id: lieuId, count, average };
}
