import { randomBytes } from 'node:crypto';
import { itinerairesCol } from '../../db.js';

// Alphabet sans caractères ambigus (0/O, 1/l/I) : les codes courts se lisent et
// se dictent sans erreur.
const ALPHABET = '23456789abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ';
const ID_LENGTH = 8;
export const MAX_QUERY = 2000;   // garde-fou : l'état tient largement dedans

/** Code court aléatoire (56^8 ≈ 9,6·10^13 combinaisons). */
function shortId() {
  const bytes = randomBytes(ID_LENGTH);
  let out = '';
  for (let i = 0; i < ID_LENGTH; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

/** Valide/normalise l'état sérialisé (le query string du permalink). */
export function normalizeQuery(raw) {
  const q = String(raw || '').replace(/^\?/, '');
  if (!q || q.length > MAX_QUERY) return null;
  return q;
}

/**
 * Crée un itinéraire partagé. Le `token` renvoyé n'est connu que du créateur :
 * il conditionne les mises à jour ultérieures (le code court seul ne donne qu'un
 * accès en lecture).
 * @param {string} query état sérialisé (query string du permalink)
 * @returns {Promise<{id:string, token:string}>}
 */
export async function createItineraire(query) {
  const token = randomBytes(16).toString('hex');
  const now = new Date();
  for (let attempt = 0; attempt < 5; attempt++) {
    const _id = shortId();
    try {
      await itinerairesCol().insertOne({ _id, query, token, createdAt: now, updatedAt: now });
      return { id: _id, token };
    } catch (err) {
      if (err.code !== 11000) throw err;   // 11000 = collision d'_id → on retire
    }
  }
  throw new Error('Génération du code court impossible');
}

/**
 * Lit un itinéraire partagé (jamais le token).
 * @returns {Promise<{id:string, query:string, updatedAt:Date}|null>}
 */
export async function getItineraire(id) {
  const doc = await itinerairesCol().findOne({ _id: String(id) });
  if (!doc) return null;
  return { id: doc._id, query: doc.query, updatedAt: doc.updatedAt };
}

/**
 * Met à jour l'état d'un itinéraire partagé — c'est ce qui fait qu'un lien déjà
 * diffusé pointe toujours sur la dernière version.
 * @returns {Promise<boolean>} false si code inconnu ou token invalide
 */
export async function updateItineraire(id, token, query) {
  const res = await itinerairesCol().updateOne(
    { _id: String(id), token: String(token || '') },
    { $set: { query, updatedAt: new Date() } },
  );
  return res.matchedCount > 0;
}
