import express from 'express';
import { handleResponse } from '../inc/core/response.js';
import { exigerUtilisateur } from '../inc/auth/middleware.js';
import {
  listVoyages, creerVoyage, renommerVoyage, supprimerVoyage,
  ajouterDossier, renommerDossier, supprimerDossier,
  ordonnerVoyages, ordonnerDossiers,
} from '../inc/voyages/store.js';

const router = express.Router();
export const routePath = '/voyages';

// Un voyage n'existe que pour son propriétaire : toutes les routes exigent un
// compte, et chaque opération refiltre sur `userId` en base (cf. store.js).
// Le garde ici ne dispense pas de ce second filtre : il dit seulement qu'il y a
// quelqu'un, pas que ce quelqu'un est le bon.
router.use(exigerUtilisateur);

/** Renvoie le résultat, ou lève avec le code qui convient. */
function ou400(res, r, code = 400) {
  if (r && r.erreur) { res.status(r.erreur.includes('inconnu') ? 404 : code); throw new Error(r.erreur); }
  return r;
}

router.get('/', handleResponse(async (req) => ({ voyages: await listVoyages(req.user._id) })));

router.post('/', handleResponse(async (req, res) =>
  ou400(res, await creerVoyage(req.user._id, req.body && req.body.nom))));

// AVANT `/:id` : « ordre » serait sinon lu comme l'identifiant d'un voyage.
router.put('/ordre', handleResponse(async (req, res) =>
  ou400(res, await ordonnerVoyages(req.user._id, req.body && req.body.ids))));

router.put('/:id/dossiers/ordre', handleResponse(async (req, res) =>
  ou400(res, await ordonnerDossiers(req.user._id, req.params.id, req.body && req.body.ids))));

router.patch('/:id', handleResponse(async (req, res) =>
  ou400(res, await renommerVoyage(req.user._id, req.params.id, req.body && req.body.nom))));

router.delete('/:id', handleResponse(async (req, res) =>
  ou400(res, await supprimerVoyage(req.user._id, req.params.id))));

router.post('/:id/dossiers', handleResponse(async (req, res) =>
  ou400(res, await ajouterDossier(req.user._id, req.params.id, req.body && req.body.nom))));

router.patch('/:id/dossiers/:did', handleResponse(async (req, res) =>
  ou400(res, await renommerDossier(req.user._id, req.params.id, req.params.did, req.body && req.body.nom))));

router.delete('/:id/dossiers/:did', handleResponse(async (req, res) =>
  ou400(res, await supprimerDossier(req.user._id, req.params.id, req.params.did))));

export default router;
