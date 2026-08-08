import express from 'express';
import { handleResponse } from '../inc/core/response.js';
import {
  creerCompteLocal, verifierIdentifiants, compteDepuisGoogle, ouvrirSession,
  fermerSession, changerMotDePasse, toPublicUser,
} from '../inc/auth/store.js';
import { verifierIdToken, googleActif } from '../inc/auth/google.js';
import { config } from '../inc/core/config.js';
import { exigerUtilisateur, poserCookieSession, retirerCookieSession } from '../inc/auth/middleware.js';

const router = express.Router();
export const routePath = '/auth';

/** Ouvre la session et répond avec le compte : le chemin commun aux 3 entrées. */
async function connecter(req, res, user) {
  const { jeton, maxAge } = await ouvrirSession(user._id);
  poserCookieSession(req, res, jeton, maxAge);
  return { user: toPublicUser(user) };
}

/**
 * GET /api/auth/config : ce que le frontend doit savoir AVANT d'afficher la
 * modale : proposer un bouton Google sans client_id ne mènerait qu'à une erreur.
 */
router.get('/config', handleResponse(async () => ({
  google: googleActif() ? config.googleClientId : null,
})));

/** GET /api/auth/me : compte courant, ou `{user:null}` si personne. */
router.get('/me', handleResponse(async (req) => ({ user: toPublicUser(req.user) })));

/** POST /api/auth/register : création d'un compte local, connecté dans la foulée. */
router.post('/register', handleResponse(async (req, res) => {
  const { email, password } = req.body || {};
  const r = await creerCompteLocal(email, password);
  if (r.erreur) { res.status(400); throw new Error(r.erreur); }
  return await connecter(req, res, r.user);
}));

/** POST /api/auth/login : e-mail + mot de passe. */
router.post('/login', handleResponse(async (req, res) => {
  const { email, password } = req.body || {};
  const user = await verifierIdentifiants(email, password);
  // Message unique : distinguer « adresse inconnue » de « mot de passe faux »
  // révélerait à un inconnu quelles adresses possèdent un compte ici.
  if (!user) { res.status(401); throw new Error('Adresse ou mot de passe incorrect'); }
  return await connecter(req, res, user);
}));

/** POST /api/auth/google : `credential` = l'ID token de Google Identity Services. */
router.post('/google', handleResponse(async (req, res) => {
  const profil = await verifierIdToken(req.body && req.body.credential);
  if (!profil) { res.status(401); throw new Error('Jeton Google invalide'); }
  return await connecter(req, res, await compteDepuisGoogle(profil));
}));

/** POST /api/auth/logout : ferme la session côté serveur ET côté navigateur. */
router.post('/logout', handleResponse(async (req, res) => {
  await fermerSession(req.sessionToken);
  retirerCookieSession(res);
  return { ok: true };
}));

/** POST /api/auth/password : change (ou pose) le mot de passe du compte courant. */
router.post('/password', exigerUtilisateur, handleResponse(async (req, res) => {
  const { ancien, nouveau } = req.body || {};
  const r = await changerMotDePasse(req.user, ancien, nouveau);
  if (r.erreur) { res.status(400); throw new Error(r.erreur); }
  return { ok: true };
}));

export default router;
