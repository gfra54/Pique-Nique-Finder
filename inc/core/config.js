import dotenv from 'dotenv';

dotenv.config();

const toInt = (v, def) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
};

/**
 * Configuration centralisée, lue une seule fois depuis l'environnement.
 * Cf. `.env.modele` pour la liste des variables et leurs défauts.
 */
export const config = {
  port: toInt(process.env.PORT, 3000),
  mongoUri: process.env.MONGO_URI || 'mongodb://localhost:27017/picnic',
  cronSchedule: process.env.CRON_SCHEDULE || '0 4 * * *',
  grabOnEmpty: /^(1|true|yes)$/i.test(process.env.GRAB_ON_EMPTY || ''),
  depTtlDays: toInt(process.env.DEP_TTL_DAYS, 7),
  grabThrottleMs: toInt(process.env.GRAB_THROTTLE_MS, 200),
  corsOrigin: process.env.CORS_ORIGIN || '*',
  // Nombre de reverse-proxies devant l'app (0 = exposition directe).
  trustProxy: toInt(process.env.TRUST_PROXY, 1),
  // Origine publique du site, pour les URL ABSOLUES des cartes de partage :
  // `og:image` avec un chemin relatif est ignoré par tous les robots. Vide =
  // déduite de la requête, ce qui suppose un X-Forwarded-Proto correct.
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
  adminToken: process.env.ADMIN_TOKEN || '',
  // Connexion Google (Google Identity Services). Vide = le bouton Google n'est
  // pas proposé et /api/auth/google refuse tout : l'app doit tourner sans.
  googleClientId: process.env.GOOGLE_CLIENT_ID || '',
  // File des photos à la demande (Redis + cron in-process).
  redisUrl: process.env.REDIS_URL || 'redis://127.0.0.1:6379',
  photoQueueSchedule: process.env.PHOTO_QUEUE_CRON || '* * * * *',
  photoQueueBatch: toInt(process.env.PHOTO_QUEUE_BATCH, 10),
  photoThrottleMs: toInt(process.env.PHOTO_THROTTLE_MS, 800),
  // Stockage objet S3-compatible des photos. Tant que les quatre champs
  // obligatoires ne sont pas tous renseignés, le stockage reste le disque local
  // (`public/photos/street`) : l'app doit fonctionner sans S3.
  s3: {
    endpoint: process.env.S3_ENDPOINT || '',
    region: process.env.S3_REGION || 'us-east-1',
    bucket: process.env.S3_BUCKET || '',
    accessKeyId: process.env.S3_ACCESS_KEY_ID || '',
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY || '',
    // Base publique servie aux navigateurs (CDN, domaine perso). Vide = déduite
    // de l'endpoint et du bucket.
    publicBaseUrl: (process.env.S3_PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
    prefix: (process.env.S3_PREFIX || 'photos/street').replace(/^\/+|\/+$/g, ''),
    // MinIO/Ceph et certains hébergeurs n'acceptent que l'URL « path-style ».
    forcePathStyle: /^(1|true|yes)$/i.test(process.env.S3_FORCE_PATH_STYLE || ''),
    // ACL posée à l'écriture. Vide = aucune (Cloudflare R2 refuse le paramètre).
    acl: process.env.S3_ACL === undefined ? 'public-read' : process.env.S3_ACL,
    cacheControl: process.env.S3_CACHE_CONTROL || 'public, max-age=604800',
  },
};

export const depTtlMs = () => config.depTtlDays * 24 * 3600 * 1000;
