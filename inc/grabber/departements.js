import { departementsCol } from '../../db.js';
import { fetchText } from '../core/http.js';

/**
 * Liste des départements parcourus par le grabber (identique à `lieux.php`) :
 * 01..19, 21..95, 2A, 2B, 971, 972, 973, 974, 976.
 * @returns {string[]}
 */
export function getDepartements() {
  const pad = (n) => String(n).padStart(2, '0');
  const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => pad(a + i));
  return [...range(1, 19), ...range(21, 95), '2A', '2B', '971', '972', '973', '974', '976'];
}

const URL_DEP = (dep) =>
  `https://www.pique-nique.info/AireRecherche.php?departement=${dep}`;

/**
 * Phase 1 — collecte des ids d'aires d'un département, avec cache Mongo + TTL.
 * Le cache (`departements`) est rafraîchi au-delà du TTL pour découvrir les
 * nouvelles aires (différence assumée avec le PHP qui cachait « pour toujours »).
 * En cas d'échec réseau, on retombe sur les ids en cache s'il y en a.
 *
 * @param {string} dep code département
 * @param {number} ttlMs fraîcheur du cache (ms)
 * @returns {Promise<{ids:string[], source:'cache'|'fetched'|'fallback'}>}
 *   `source` : 'cache' = TTL frais, 'fetched' = récupéré en ligne,
 *   'fallback' = échec réseau, ids servis depuis un cache périmé.
 */
export async function collectIds(dep, ttlMs) {
  const cached = await departementsCol().findOne({ _id: dep });
  const fresh = cached && Date.now() - new Date(cached.fetchedAt).getTime() < ttlMs;
  if (fresh) return { ids: cached.ids, source: 'cache' };

  const html = await fetchText(URL_DEP(dep));
  if (!html) return { ids: cached?.ids ?? [], source: 'fallback' };

  // Regex d'extraction identique au prototype PHP.
  const ids = [...html.matchAll(/AireDetail\.php\?lieu=(\d+)/g)].map((m) => m[1]);
  const uniqueIds = [...new Set(ids)];

  await departementsCol().updateOne(
    { _id: dep },
    { $set: { ids: uniqueIds, html, fetchedAt: new Date() } },
    { upsert: true },
  );
  return { ids: uniqueIds, source: 'fetched' };
}
