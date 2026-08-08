// Comptes utilisateurs et sessions.
//
// Deux façons d'entrer, un seul compte à l'arrivée : mot de passe local ou
// Google. La clé d'identité est l'ADRESSE E-MAIL, normalisée en minuscules,
// quelqu'un qui s'est inscrit avec un mot de passe puis revient par Google
// retrouve son compte, et l'inverse aussi. Sans cela on fabriquerait deux
// comptes pour une personne, chacun avec la moitié de ses itinéraires.
//
// Aucune dépendance ajoutée : le hachage est le `scrypt` de node (celui que
// recommande l'OWASP à défaut d'argon2), les sessions sont des jetons aléatoires
// en base plutôt que des JWT : un JWT ne se révoque pas, une ligne se supprime.
import { randomBytes, scrypt, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { usersCol, sessionsCol } from '../../db.js';

const scryptAsync = promisify(scrypt);

// Paramètres de coût : N=16384 est le réglage « interactif » classique, ~50 ms
// par vérification sur cette machine. Ils sont écrits DANS le hash, donc les
// relever un jour n'invalidera pas les mots de passe déjà enregistrés.
const SCRYPT_N = 16384;
const KEYLEN = 64;
const SESSION_JOURS = 30;

export const MIN_PASSWORD = 8;

/** Adresse normalisée : c'est elle qui identifie un compte. */
export const normalizeEmail = (raw) => String(raw || '').trim().toLowerCase();

/** Validation volontairement large : le seul juge fiable est l'envoi d'un mail. */
export const emailValide = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);

/** `scrypt$N$sel$empreinte`, tout en hexadécimal. */
async function hacher(motDePasse) {
  const sel = randomBytes(16);
  const dk = await scryptAsync(motDePasse, sel, KEYLEN, { N: SCRYPT_N });
  return `scrypt$${SCRYPT_N}$${sel.toString('hex')}$${dk.toString('hex')}`;
}

/** Comparaison en temps constant : une comparaison `===` fuit la longueur du préfixe commun. */
async function verifier(motDePasse, stocke) {
  const parts = String(stocke || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'scrypt') return false;
  const N = parseInt(parts[1], 10);
  const sel = Buffer.from(parts[2], 'hex');
  const attendu = Buffer.from(parts[3], 'hex');
  if (!Number.isFinite(N) || !sel.length || !attendu.length) return false;
  const dk = await scryptAsync(motDePasse, sel, attendu.length, { N });
  return timingSafeEqual(dk, attendu);
}

/**
 * Avatar d'un compte sans photo Google : Gravatar, l'annuaire d'avatars indexé
 * par adresse e-mail. `d=404` est le point important : sans image inscrite,
 * Gravatar renvoie une erreur au lieu d'une silhouette générique, ce qui laisse
 * le frontend retomber sur l'initiale plutôt que d'afficher le même bonhomme
 * anonyme pour tout le monde.
 *
 * SHA-256 et non MD5 : Gravatar accepte les deux, mais MD5 n'a plus sa place
 * dans du code neuf, et c'est l'empreinte d'une adresse e-mail qui circule ici
 * en clair dans une URL.
 */
function gravatar(email) {
  const empreinte = createHash('sha256').update(String(email || '').trim().toLowerCase()).digest('hex');
  return `https://www.gravatar.com/avatar/${empreinte}?s=160&d=404`;
}

/** Projection publique d'un compte : jamais le hash, jamais les jetons. */
export const toPublicUser = (u) => (u ? {
  id: String(u._id),
  email: u.email,
  nom: u.nom || null,
  // Photo Google si le compte en vient, sinon Gravatar. Le frontend traite les
  // deux de la même façon et retombe sur l'initiale si l'image ne se charge pas :
  // c'est ce qui rend le `d=404` de Gravatar utile plutôt que gênant.
  avatar: u.avatar || gravatar(u.email),
  // 'local' | 'google' | 'local+google' : ce que l'utilisateur peut utiliser
  // pour revenir, affiché tel quel dans « Mon compte ».
  methodes: [u.passwordHash ? 'local' : null, u.googleId ? 'google' : null].filter(Boolean),
  // Rôle d'administration (cf. inc/auth/admin.js), exposé pour une seule
  // raison : afficher l'entrée « Administration » dans le menu du compte. Il ne
  // gouverne rien côté client, chaque route du tableau de bord le revérifie.
  admin: u.admin === true,
  createdAt: u.createdAt,
} : null);

/**
 * Crée un compte à mot de passe. Refuse une adresse déjà prise par un compte
 * local ; si l'adresse existe via Google seulement, le mot de passe est AJOUTÉ
 * au compte existant : c'est la même personne, elle se donne une seconde porte.
 * @returns {Promise<{user:object}|{erreur:string}>}
 */
export async function creerCompteLocal(emailBrut, motDePasse) {
  const email = normalizeEmail(emailBrut);
  if (!emailValide(email)) return { erreur: 'Adresse e-mail invalide' };
  if (String(motDePasse || '').length < MIN_PASSWORD) {
    return { erreur: `Mot de passe trop court (${MIN_PASSWORD} caractères minimum)` };
  }
  const existant = await usersCol().findOne({ email });
  if (existant && existant.passwordHash) return { erreur: 'Un compte existe déjà avec cette adresse' };

  const passwordHash = await hacher(motDePasse);
  if (existant) {
    await usersCol().updateOne({ _id: existant._id }, { $set: { passwordHash, updatedAt: new Date() } });
    return { user: { ...existant, passwordHash } };
  }
  const now = new Date();
  const doc = { email, passwordHash, googleId: null, nom: null, avatar: null, createdAt: now, updatedAt: now };
  const res = await usersCol().insertOne(doc);
  return { user: { ...doc, _id: res.insertedId } };
}

/**
 * Vérifie un couple e-mail / mot de passe.
 * Le message d'erreur est le MÊME pour une adresse inconnue et un mot de passe
 * faux : le distinguer dirait à un inconnu quelles adresses sont inscrites.
 */
export async function verifierIdentifiants(emailBrut, motDePasse) {
  const email = normalizeEmail(emailBrut);
  const u = await usersCol().findOne({ email });
  if (!u || !u.passwordHash) return null;
  return (await verifier(String(motDePasse || ''), u.passwordHash)) ? u : null;
}

/**
 * Connexion Google : retrouve le compte par `googleId`, sinon par e-mail (le
 * compte local de la même personne), sinon le crée.
 * @param {{sub:string, email:string, name?:string, picture?:string}} profil
 */
export async function compteDepuisGoogle(profil) {
  const email = normalizeEmail(profil.email);
  const now = new Date();
  const existant = await usersCol().findOne({ $or: [{ googleId: profil.sub }, { email }] });
  if (existant) {
    await usersCol().updateOne({ _id: existant._id }, {
      $set: {
        googleId: profil.sub,
        nom: existant.nom || profil.name || null,
        avatar: profil.picture || existant.avatar || null,
        updatedAt: now,
      },
    });
    return { ...existant, googleId: profil.sub, nom: existant.nom || profil.name || null };
  }
  const doc = {
    email,
    passwordHash: null,
    googleId: profil.sub,
    nom: profil.name || null,
    avatar: profil.picture || null,
    createdAt: now,
    updatedAt: now,
  };
  const res = await usersCol().insertOne(doc);
  return { ...doc, _id: res.insertedId };
}

/* --------------------------- Sessions ---------------------------------- */
// Le cookie porte le jeton en clair, la base n'en garde que le SHA-256 : une
// fuite de la collection ne donne à personne le droit de se connecter. Même
// raisonnement que pour les mots de passe, sans le coût du scrypt : un jeton de
// 32 octets aléatoires n'a pas besoin d'être ralenti, il ne se devine pas.
const empreinte = (jeton) => createHash('sha256').update(String(jeton)).digest('hex');

/** Ouvre une session et renvoie le jeton à poser en cookie. */
export async function ouvrirSession(userId) {
  const jeton = randomBytes(32).toString('hex');
  const now = new Date();
  await sessionsCol().insertOne({
    _id: empreinte(jeton),
    userId,
    createdAt: now,
    expiresAt: new Date(now.getTime() + SESSION_JOURS * 24 * 3600 * 1000),
  });
  return { jeton, maxAge: SESSION_JOURS * 24 * 3600 * 1000 };
}

/** Utilisateur d'un jeton de session, ou null (jeton inconnu ou expiré). */
export async function utilisateurDeSession(jeton) {
  if (!jeton) return null;
  const sess = await sessionsCol().findOne({ _id: empreinte(jeton) });
  // L'index TTL de Mongo balaie avec jusqu'à une minute de retard : on revérifie
  // ici plutôt que d'accorder ce sursis à une session périmée.
  if (!sess || (sess.expiresAt && sess.expiresAt < new Date())) return null;
  return await usersCol().findOne({ _id: sess.userId });
}

/** Ferme une session (déconnexion). */
export async function fermerSession(jeton) {
  if (!jeton) return;
  await sessionsCol().deleteOne({ _id: empreinte(jeton) });
}

/** Change le mot de passe d'un compte (l'ancien est exigé s'il en avait un). */
export async function changerMotDePasse(user, ancien, nouveau) {
  if (String(nouveau || '').length < MIN_PASSWORD) {
    return { erreur: `Mot de passe trop court (${MIN_PASSWORD} caractères minimum)` };
  }
  // Un compte créé via Google n'a pas d'ancien mot de passe à redonner : il s'en
  // ajoute un, ce qui lui ouvre la porte locale.
  if (user.passwordHash && !(await verifier(String(ancien || ''), user.passwordHash))) {
    return { erreur: 'Mot de passe actuel incorrect' };
  }
  await usersCol().updateOne(
    { _id: user._id },
    { $set: { passwordHash: await hacher(nouveau), updatedAt: new Date() } },
  );
  return { ok: true };
}
