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
  adminToken: process.env.ADMIN_TOKEN || '',
};

export const depTtlMs = () => config.depTtlDays * 24 * 3600 * 1000;
