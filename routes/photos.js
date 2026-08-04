// Empilage à la demande des lieux à photographier.
//
// Monté sur /lieux comme routes/notes.js (chemins disjoints de `GET /:id`).
import express from 'express';
import { handleResponse } from '../inc/core/response.js';
import { lieuxCol } from '../db.js';
import { enqueueLieu, queueSize } from '../inc/photos/queue.js';
import { NEEDS_PHOTOS } from '../inc/streetlevel/fetch.js';

const router = express.Router();
export const routePath = '/lieux';

/**
 * POST /api/lieux/:id/photos — signale qu'une fiche vient d'être ouverte.
 *
 * Le filtrage est fait ICI plutôt que dans le worker : la route est publique et
 * la file ne doit contenir que du travail réel. Un lieu déjà photographié (ou
 * déjà constaté sans couverture) n'est donc jamais empilé.
 */
router.post('/:id/photos', handleResponse(async (req, res) => {
  const id = String(req.params.id);
  const doc = await lieuxCol().findOne({ _id: id }, { projection: { photoStreet: 1, photoStreetMiss: 1 } });
  if (!doc) {
    res.status(404);
    throw new Error('Lieu not found');
  }
  if (doc.photoStreet || doc.photoStreetMiss) return { queued: false, reason: 'deja-traite' };
  const queued = await enqueueLieu(id);
  return { queued, reason: queued ? null : 'file-indisponible-ou-deja-en-attente' };
}));

/** GET /api/lieux/photos-queue — taille de la file (supervision). */
router.get('/photos-queue', handleResponse(async () => ({ pending: await queueSize() })));

export default router;
