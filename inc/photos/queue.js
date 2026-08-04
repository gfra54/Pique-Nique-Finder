// File des lieux dont il faut récupérer les photos, dans Redis.
//
// Alimentée par l'ouverture d'une fiche côté carte (POST /api/lieux/:id/photos),
// vidée toutes les minutes par inc/photos/worker.js. Structure : un SET, pas une
// liste — dix clics sur la même épingle ne doivent produire qu'un seul travail,
// et `SPOP` retire les ids au moment où il les distribue, donc deux passages qui
// se chevauchent ne traitent jamais le même lieu.
import { getRedis } from '../core/redis.js';

export const QUEUE_KEY = 'picnic:photos:queue';

// Garde-fou : la file est alimentée par une route publique. Au-delà, on refuse
// d'empiler — les ids en trop reviendront au prochain clic, rien n'est perdu.
export const MAX_QUEUE = 1000;

/**
 * Empile un lieu. Sans Redis (ou file pleine) : `false`, sans erreur.
 * @returns {Promise<boolean>} vrai si l'id vient d'être ajouté (absent avant)
 */
export async function enqueueLieu(id) {
  const redis = await getRedis();
  if (!redis) return false;
  if (await redis.sCard(QUEUE_KEY) >= MAX_QUEUE) return false;
  return (await redis.sAdd(QUEUE_KEY, String(id))) > 0;
}

/**
 * Retire et renvoie jusqu'à `n` ids. Le retrait est atomique : la purge dont
 * parle le cahier des charges est donc faite ici, pas après traitement.
 * @returns {Promise<string[]>}
 */
export async function takeLieux(n) {
  const redis = await getRedis();
  if (!redis) return [];
  // `sPopCount`, PAS `sPop(key, n)` : depuis node-redis v5 le second argument de
  // `sPop` est ignoré et un seul membre revient — le lot se réduisait à 1 lieu.
  const ids = await redis.sPopCount(QUEUE_KEY, n);
  if (!ids) return [];
  return Array.isArray(ids) ? ids : [ids];
}

/** Nombre d'ids en attente (0 si Redis est injoignable). */
export async function queueSize() {
  const redis = await getRedis();
  if (!redis) return 0;
  return await redis.sCard(QUEUE_KEY);
}
