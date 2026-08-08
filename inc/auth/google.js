// Vérification d'un jeton d'identité Google (Google Identity Services).
//
// Le navigateur reçoit de Google un ID token (JWT signé RS256) et nous le
// transmet ; il reste à prouver qu'il vient bien de Google ET qu'il nous est
// destiné. On le fait interroger par Google lui-même (`tokeninfo`) plutôt que de
// vérifier la signature localement : cela éviterait un aller-retour, mais
// imposerait de récupérer et de faire tourner le jeu de clés publiques (JWKS),
// soit une dépendance ou un cache de clés maison : pour une poignée de
// connexions par jour, l'aller-retour est le bon compromis.
//
// Les deux contrôles qui comptent, et qu'on ne peut pas se permettre d'oublier :
//  - `aud` DOIT être notre propre client_id, sinon n'importe quel jeton émis
//    pour n'importe quelle autre application Google ouvrirait un compte ici ;
//  - `email_verified` DOIT être vrai, faute de quoi on lierait un compte à une
//    adresse que le porteur du jeton ne contrôle pas.
import { config } from '../core/config.js';

const TOKENINFO = 'https://oauth2.googleapis.com/tokeninfo';
const ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];

/** La connexion Google est-elle configurée ? (sinon le bouton n'est pas proposé) */
export const googleActif = () => !!config.googleClientId;

/**
 * @param {string} idToken credential renvoyé par Google Identity Services
 * @returns {Promise<{sub:string,email:string,name?:string,picture?:string}|null>}
 */
export async function verifierIdToken(idToken) {
  if (!googleActif() || !idToken) return null;
  let data;
  try {
    const res = await fetch(`${TOKENINFO}?id_token=${encodeURIComponent(idToken)}`, {
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    data = await res.json();
  } catch {
    return null;
  }

  if (data.aud !== config.googleClientId) return null;
  if (!ISSUERS.includes(data.iss)) return null;
  if (data.email_verified !== true && data.email_verified !== 'true') return null;
  if (!data.email || !data.sub) return null;
  // `tokeninfo` refuse déjà un jeton expiré, mais il livre `exp` : on le
  // revérifie, la défense ne coûte rien.
  if (data.exp && Number(data.exp) * 1000 < Date.now()) return null;

  return { sub: String(data.sub), email: data.email, name: data.name, picture: data.picture };
}
