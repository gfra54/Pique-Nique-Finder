import express from 'express';
import { handleResponse } from '../inc/core/response.js';
import {
  createItineraire, getItineraire, updateItineraire, normalizeQuery, MAX_QUERY,
} from '../inc/itineraires/store.js';

const router = express.Router();
export const routePath = '/itineraires';

/**
 * POST /api/itineraires — crée un lien court pour l'état passé (`query` = le
 * query string du permalink). Renvoie `{id, token}` : le token reste au créateur
 * et lui seul permet de mettre le lien à jour ensuite.
 */
router.post('/', handleResponse(async (req, res) => {
  const query = normalizeQuery(req.body && req.body.query);
  if (!query) {
    res.status(400);
    throw new Error(`query manquant ou trop long (max ${MAX_QUERY})`);
  }
  return await createItineraire(query);
}));

/** GET /api/itineraires/:id — état partagé (lecture publique). 404 si inconnu. */
router.get('/:id', handleResponse(async (req, res) => {
  const it = await getItineraire(req.params.id);
  if (!it) {
    res.status(404);
    throw new Error('Itinéraire not found');
  }
  return it;
}));

/**
 * PUT /api/itineraires/:id — remplace l'état (le lien déjà diffusé pointe donc
 * toujours sur la dernière version). Exige le token de création.
 */
router.put('/:id', handleResponse(async (req, res) => {
  const query = normalizeQuery(req.body && req.body.query);
  if (!query) {
    res.status(400);
    throw new Error(`query manquant ou trop long (max ${MAX_QUERY})`);
  }
  const ok = await updateItineraire(req.params.id, req.body && req.body.token, query);
  if (!ok) {
    res.status(403);
    throw new Error('Code inconnu ou token invalide');
  }
  return { id: req.params.id, updated: true };
}));

export default router;
