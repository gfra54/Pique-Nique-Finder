// Cookie de session : lecture, pose, retrait.
//
// Le cookie est lu à la main plutôt qu'avec `cookie-parser` : une seule valeur
// nous intéresse, la dépendance ne se justifie pas.
import { utilisateurDeSession } from './store.js';

export const COOKIE = 'pnf_session';

/** Valeur d'un cookie dans l'en-tête `Cookie` brut. */
export function lireCookie(req, nom) {
  const brut = req.headers.cookie;
  if (!brut) return null;
  for (const part of brut.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === nom) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

/**
 * Attache `req.user` (le document utilisateur) quand la session est valide.
 * N'interdit RIEN : c'est chaque route qui décide si elle exige un compte,
 * la plupart d'entre elles fonctionnent aussi bien sans.
 */
export async function attacherUtilisateur(req, _res, next) {
  try {
    req.sessionToken = lireCookie(req, COOKIE);
    req.user = await utilisateurDeSession(req.sessionToken);
  } catch (err) {
    console.warn('session illisible', err.message);
    req.user = null;
  }
  next();
}

/** Garde pour les routes qui exigent un compte. */
export function exigerUtilisateur(req, res, next) {
  if (!req.user) {
    res.status(401).json({ error: 'Connexion requise' });
    return;
  }
  next();
}

/**
 * `sameSite: 'lax'` et non 'strict' : le retour d'une redirection Google est une
 * navigation venue d'un autre site, et 'strict' n'enverrait pas le cookie.
 * `secure` seulement en HTTPS : sinon le cookie serait rejeté en développement
 * sur http://localhost.
 */
export function poserCookieSession(req, res, jeton, maxAge) {
  res.cookie(COOKIE, jeton, {
    httpOnly: true,
    sameSite: 'lax',
    secure: req.secure || req.get('x-forwarded-proto') === 'https',
    maxAge,
    path: '/',
  });
}

export function retirerCookieSession(res) {
  res.clearCookie(COOKIE, { path: '/' });
}
