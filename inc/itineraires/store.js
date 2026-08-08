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
export async function createItineraire(query, userId = null) {
  const token = randomBytes(16).toString('hex');
  const now = new Date();
  for (let attempt = 0; attempt < 5; attempt++) {
    const _id = shortId();
    try {
      await itinerairesCol().insertOne({
        _id, query, token, createdAt: now, updatedAt: now,
        // `editeurs` liste les comptes qui l'ont touché EN ÉCRITURE, c'est la
        // définition de « mes itinéraires ». Un itinéraire créé sans compte
        // reste anonyme et le restera : on ne l'adopte pas rétroactivement à la
        // connexion, personne n'a demandé que ce qu'on a fait déconnecté
        // apparaisse dans une liste nominative.
        userId: userId || null,
        editeurs: userId ? [userId] : [],
      });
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
 * Met à jour l'état d'un itinéraire partagé : c'est ce qui fait qu'un lien déjà
 * diffusé pointe toujours sur la dernière version.
 * @returns {Promise<boolean>} false si code inconnu ou token invalide
 */
export async function updateItineraire(id, token, query, userId = null) {
  const maj = { $set: { query, updatedAt: new Date() } };
  // Modifier avec un compte connecté, c'est y « avoir interagi en édition » :
  // l'itinéraire entre dans la liste de cette personne. `$addToSet` : un même
  // compte pousse son état à chaque modification, la liste ne doit pas gonfler.
  if (userId) maj.$addToSet = { editeurs: userId };
  const res = await itinerairesCol().updateOne(
    { _id: String(id), token: String(token || '') },
    maj,
  );
  return res.matchedCount > 0;
}

/**
 * Résumé lisible d'un état stocké : de quoi reconnaître un trajet dans une
 * liste sans l'ouvrir. Tout est déduit du query string, la seule chose qu'on
 * garde d'un itinéraire.
 */
export function resumeQuery(query) {
  const p = new URLSearchParams(String(query || ''));
  const label = (cle) => p.get(`${cle}Label`) || p.get(cle) || null;
  return {
    depart: label('from'),
    arrivee: label('to'),
    lieu: p.get('lieu'),
    // Les étapes désactivées (préfixe `!`) comptent : elles sont dans la liste.
    etapes: (p.get('via') || '').split(',').filter(Boolean).length,
    mode: p.get('mode') || null,
  };
}

/**
 * Itinéraires du tableau de bord : ceux d'un compte, ou les ANONYMES (créés
 * sans être connecté, donc rattachés à personne et invisibles dans « Mes
 * itinéraires » de qui que ce soit). Le jeton d'écriture n'est PAS renvoyé :
 * administrer, ici, c'est regarder, pas récupérer le droit de modifier le
 * trajet de quelqu'un d'autre.
 * @param {{userId?:any, anonymes?:boolean, limite?:number, skip?:number}} o
 */
export async function listItinerairesAdmin(o = {}) {
  const filtre = o.anonymes
    ? { $or: [{ editeurs: { $exists: false } }, { editeurs: { $size: 0 } }] }
    : { editeurs: o.userId };
  const limite = Math.min(Math.max(Number(o.limite) || 50, 1), 200);
  const skip = Math.max(Number(o.skip) || 0, 0);
  const docs = await itinerairesCol()
    .find(filtre).sort({ updatedAt: -1 }).skip(skip).limit(limite + 1).toArray();
  const suite = docs.length > limite;
  return {
    itineraires: docs.slice(0, limite).map((d) => ({
      id: d._id,
      query: d.query,
      resume: resumeQuery(d.query),
      editeurs: (d.editeurs || []).map(String),
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
    })),
    suite,
  };
}

/**
 * Itinéraires d'un compte, du plus récemment modifié au plus ancien.
 * Le `token` d'écriture EST renvoyé : ce sont les siens, et c'est lui qui rend
 * le lien modifiable en le rouvrant (`/i/<code>?t=<token>`) : sans quoi la liste
 * ne proposerait que de la lecture seule sur ses propres trajets.
 * @param {import('mongodb').ObjectId} userId
 */
export async function listItinerairesDe(userId, limite = 100) {
  const docs = await itinerairesCol()
    .find({ editeurs: userId })
    .sort({ updatedAt: -1 })
    .limit(limite)
    .toArray();
  const cle = String(userId);
  return docs.map((d) => {
    // Le classement est PAR UTILISATEUR : un itinéraire modifiable à plusieurs
    // figure dans la liste de chacun, et le rangement de l'un n'a pas à déplacer
    // celui de l'autre. D'où la carte `classement.<userId>` plutôt qu'un champ
    // unique sur le document.
    const c = (d.classement && d.classement[cle]) || null;
    return {
      id: d._id,
      query: d.query,
      token: d.token,
      voyageId: c ? c.voyageId || null : null,
      dossierId: c ? c.dossierId || null : null,
      ordre: c && Number.isFinite(c.ordre) ? c.ordre : null,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
    };
  });
}
