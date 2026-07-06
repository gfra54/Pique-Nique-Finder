import express from 'express';
import { handleResponse } from '../inc/core/response.js';
import { getNotesSummary, addNote } from '../inc/lieux/notes.js';

const router = express.Router();
// Monté sur la même base que lieux ; les chemins `/:id/notes` ne chevauchent pas
// `/:id` (segment unique) du routeur lieux.
export const routePath = '/lieux';

/** GET /api/lieux/:id/notes — moyenne + nombre d'avis (équivalent GET note.php). */
router.get('/:id/notes', handleResponse(async (req) => {
  return await getNotesSummary(req.params.id);
}));

/** POST /api/lieux/:id/notes — body { note:1..5 } (équivalent POST note.php). */
router.post('/:id/notes', handleResponse(async (req, res) => {
  const id = req.params.id;
  if (!/^\d+$/.test(id)) {
    res.status(400);
    throw new Error('Invalid id');
  }
  const note = Number(req.body?.note);
  if (!Number.isInteger(note) || note < 1 || note > 5) {
    res.status(400);
    throw new Error('Invalid note (expected integer 1..5)');
  }
  return await addNote(id, note);
}));

export default router;
