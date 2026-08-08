import express from 'express';
import { handleResponse } from '../inc/core/response.js';
import {
  createItineraire, getItineraire, updateItineraire, listItinerairesDe,
  normalizeQuery, MAX_QUERY,
} from '../inc/itineraires/store.js';
import { exigerUtilisateur } from '../inc/auth/middleware.js';
import { classerItineraire, ordonnerItineraires } from '../inc/voyages/store.js';

const router = express.Router();
export const routePath = '/itineraires';

/**
 * POST /api/itineraires : crée un lien court pour l'état passé (`query` = le
 * query string du permalink). Renvoie `{id, token}` : le token reste au créateur
 * et lui seul permet de mettre le lien à jour ensuite.
 */
router.post('/', handleResponse(async (req, res) => {
  const query = normalizeQuery(req.body && req.body.query);
  if (!query) {
    res.status(400);
    throw new Error(`query manquant ou trop long (max ${MAX_QUERY})`);
  }
  return await createItineraire(query, req.user ? req.user._id : null);
}));

/**
 * GET /api/itineraires/mine : les itinéraires du compte courant.
 * AVANT `/:id`, sinon « mine » serait lu comme un code court et répondrait 404
 * (même piège que `/photos-queue` face au `GET /:id` de `lieux`).
 */
router.get('/mine', exigerUtilisateur, handleResponse(async (req) => ({
  itineraires: await listItinerairesDe(req.user._id),
})));

/**
 * PUT /api/itineraires/ordre : nouvel ordre à l'intérieur d'un conteneur.
 * AVANT `/:id`, sinon « ordre » serait pris pour un code court.
 */
router.put('/ordre', exigerUtilisateur, handleResponse(async (req) =>
  await ordonnerItineraires(req.user._id, req.body && req.body.ids)));

/** GET /api/itineraires/:id, état partagé (lecture publique). 404 si inconnu. */
router.get('/:id', handleResponse(async (req, res) => {
  const it = await getItineraire(req.params.id);
  if (!it) {
    res.status(404);
    throw new Error('Itinéraire not found');
  }
  return it;
}));

/**
 * PUT /api/itineraires/:id, remplace l'état (le lien déjà diffusé pointe donc
 * toujours sur la dernière version). Exige le token de création.
 */
router.put('/:id', handleResponse(async (req, res) => {
  const query = normalizeQuery(req.body && req.body.query);
  if (!query) {
    res.status(400);
    throw new Error(`query manquant ou trop long (max ${MAX_QUERY})`);
  }
  const ok = await updateItineraire(
    req.params.id, req.body && req.body.token, query, req.user ? req.user._id : null,
  );
  if (!ok) {
    res.status(403);
    throw new Error('Code inconnu ou token invalide');
  }
  return { id: req.params.id, updated: true };
}));

/**
 * PUT /api/itineraires/:id/classement : range l'itinéraire dans un voyage et,
 * éventuellement, dans un de ses dossiers. `voyageId: null` le sort du rangement.
 * Purement cosmétique : rien de ce qui suit ne change le contenu du trajet.
 */
router.put('/:id/classement', exigerUtilisateur, handleResponse(async (req, res) => {
  const { voyageId = null, dossierId = null } = req.body || {};
  const r = await classerItineraire(req.user._id, req.params.id, voyageId, dossierId);
  if (r.erreur) { res.status(404); throw new Error(r.erreur); }
  return { ok: true };
}));

export default router;
