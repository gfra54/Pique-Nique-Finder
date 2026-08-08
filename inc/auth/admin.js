// Qui est administrateur, et comment on le devient.
//
// Le rôle est un simple booléen `admin` sur le document utilisateur, et il ne se
// donne QUE depuis la ligne de commande (`npm run admin -- <email>`). Aucune
// route ne le pose : une interface qui sait fabriquer des administrateurs est
// une interface dont la compromission donne tout, alors qu'un accès shell à la
// machine donne déjà tout de toute façon. Le tableau de bord ne fait donc que
// LIRE la liste des comptes.
//
// Le compte est désigné par son ADRESSE E-MAIL, comme partout ailleurs ici :
// c'est l'identité, quelle que soit la méthode de connexion.
import { usersCol } from '../../db.js';
import { normalizeEmail } from './store.js';

/** Vrai si ce document utilisateur porte le rôle. `null` (déconnecté) → faux. */
export const estAdmin = (user) => !!(user && user.admin === true);

/**
 * Garde des routes du tableau de bord.
 *
 * Un non-administrateur reçoit **404**, pas 403 : répondre « interdit » dirait à
 * un curieux que l'URL existe et mérite qu'on insiste. Un visiteur déconnecté
 * reçoit 401, parce que lui a quelque chose à faire (se connecter).
 */
export function exigerAdmin(req, res, next) {
  if (!req.user) {
    res.status(401).json({ error: 'Connexion requise' });
    return;
  }
  if (!estAdmin(req.user)) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  next();
}

/**
 * Donne ou retire le rôle. Le compte doit EXISTER : on ne crée pas un compte par
 * ce biais, un administrateur est quelqu'un qui s'est déjà inscrit normalement,
 * sinon il n'aurait pas de mot de passe (ni de lien Google) pour se connecter.
 * @param {string} emailBrut
 * @param {boolean} valeur
 * @returns {Promise<{user:object}|{erreur:string}>}
 */
export async function definirAdmin(emailBrut, valeur) {
  const email = normalizeEmail(emailBrut);
  if (!email) return { erreur: 'Adresse e-mail manquante' };
  const u = await usersCol().findOne({ email });
  if (!u) return { erreur: `Aucun compte pour « ${email} » (la personne doit s'inscrire d'abord)` };
  // `$unset` plutôt que `admin:false` : le champ absent est l'état par défaut de
  // tous les autres comptes, autant que le retrait y ramène exactement.
  await usersCol().updateOne(
    { _id: u._id },
    valeur
      ? { $set: { admin: true, updatedAt: new Date() } }
      : { $unset: { admin: '' }, $set: { updatedAt: new Date() } },
  );
  return { user: { ...u, admin: valeur } };
}

/** Les comptes administrateurs, par ordre alphabétique d'adresse. */
export async function listerAdmins() {
  return await usersCol().find({ admin: true }).sort({ email: 1 }).toArray();
}
