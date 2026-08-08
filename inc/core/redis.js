// Connexion Redis partagée (file d'attente des photos à récupérer).
//
// Contrairement à MongoDB, Redis n'est PAS vital ici : il ne porte qu'une file
// de travail opportuniste. Une indisponibilité ne doit donc jamais faire tomber
// le serveur : `getRedis()` renvoie `null`, l'appelant s'en passe, et on ne
// retente qu'au bout de `DOWN_MS` pour ne pas marteler un Redis éteint à chaque
// clic sur une épingle.
import { createClient } from 'redis';
import { config } from './config.js';

const DOWN_MS = 30_000;

let clientPromise = null;
let downUntil = 0;
let warned = false;

function markDown(err) {
  downUntil = Date.now() + DOWN_MS;
  if (!warned) {
    console.warn(`⚠️  Redis indisponible (${err.message}) : file des photos désactivée`);
    warned = true;
  }
}

async function openClient() {
  const client = createClient({
    url: config.redisUrl,
    // Sans limite, node-redis retente indéfiniment en tâche de fond.
    socket: { reconnectStrategy: (retries) => (retries > 3 ? false : 200 * (retries + 1)) },
  });
  // Indispensable : sans écouteur, un 'error' émis par node-redis devient une
  // exception non capturée qui tue le process.
  client.on('error', markDown);
  try {
    await client.connect();
    warned = false;
    return client;
  } catch (err) {
    markDown(err);
    return null;
  }
}

/**
 * Client Redis prêt à l'emploi, ou `null` si Redis est injoignable.
 * @returns {Promise<import('redis').RedisClientType|null>}
 */
export async function getRedis() {
  if (Date.now() < downUntil) return null;
  if (!clientPromise) clientPromise = openClient();
  const client = await clientPromise;
  if (!client || !client.isReady) {
    clientPromise = null;   // la prochaine tentative rouvrira une connexion
    return null;
  }
  return client;
}

/** Ferme la connexion (scripts one-shot ; le serveur, lui, ne ferme jamais). */
export async function closeRedis() {
  const client = clientPromise ? await clientPromise : null;
  clientPromise = null;
  if (client) await client.quit().catch(() => {});
}
