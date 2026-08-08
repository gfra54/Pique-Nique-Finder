import { departementsCol } from '../../db.js';
import { fetchText } from '../core/http.js';

/**
 * Zones parcourues en Phase 1 : départements français + provinces belges.
 *
 * Le site sert la Belgique sous /BE/ avec le MÊME formulaire
 * `AireRecherche.php?departement=<code>`, les provinces portant les codes
 * 400..409 (pas de région bruxelloise). En revanche les fiches, elles, restent
 * servies par la RACINE : /BE/AireDetail.php ne renvoie qu'une page vide, alors
 * que /AireDetail.php?lieu=5067 rend bien « Park van Merksem ». Les ids sont
 * donc dans un espace de nommage global, sans collision avec la France, et la
 * Phase 2 (scrape.js) n'a rien à changer.
 */
const PAYS = {
  FR: {
    label: 'France',
    base: 'https://www.pique-nique.info',
    codes: () => {
      const pad = (n) => String(n).padStart(2, '0');
      const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => pad(a + i));
      // Identique à `lieux.php` : 01..19, 21..95, 2A, 2B, 971..976.
      return [...range(1, 19), ...range(21, 95), '2A', '2B', '971', '972', '973', '974', '976'];
    },
  },
  BE: {
    label: 'Belgique',
    base: 'https://www.pique-nique.info/BE',
    // Anvers, Luxembourg, Limbourg, Flandre orientale, Brabant flamand,
    // Flandre occidentale, Brabant wallon, Hainaut, Liège, Namur.
    codes: () => Array.from({ length: 10 }, (_, i) => String(400 + i)),
  },
};

export const PAYS_CODES = Object.keys(PAYS);

/**
 * Liste des zones à parcourir.
 *
 * La clé de cache Mongo n'est préfixée que pour les pays autres que la France :
 * les entrées `departements` déjà en base (« 01 », « 2A »…) restent valides.
 *
 * @param {string[]} [pays] sous-ensemble de PAYS_CODES (défaut : tous)
 * @returns {{code:string, pays:string, cacheKey:string, url:string, label:string}[]}
 */
export function getZones(pays = PAYS_CODES) {
  const zones = [];
  for (const p of pays) {
    const def = PAYS[p];
    if (!def) throw new Error(`pays inconnu: ${p} (attendu: ${PAYS_CODES.join(' | ')})`);
    for (const code of def.codes()) {
      zones.push({
        code,
        pays: p,
        cacheKey: p === 'FR' ? code : `${p}-${code}`,
        url: `${def.base}/AireRecherche.php?departement=${code}`,
        label: `${p} ${code}`,
      });
    }
  }
  return zones;
}

/**
 * Phase 1 : collecte des ids d'aires d'une zone, avec cache Mongo + TTL.
 * Le cache (`departements`) est rafraîchi au-delà du TTL pour découvrir les
 * nouvelles aires (différence assumée avec le PHP qui cachait « pour toujours »).
 * En cas d'échec réseau, on retombe sur les ids en cache s'il y en a.
 *
 * @param {{code:string, pays:string, cacheKey:string, url:string}} zone
 * @param {number} ttlMs fraîcheur du cache (ms)
 * @returns {Promise<{ids:string[], source:'cache'|'fetched'|'fallback'}>}
 *   `source` : 'cache' = TTL frais, 'fetched' = récupéré en ligne,
 *   'fallback' = échec réseau, ids servis depuis un cache périmé.
 */
export async function collectIds(zone, ttlMs) {
  const cached = await departementsCol().findOne({ _id: zone.cacheKey });
  const fresh = cached && Date.now() - new Date(cached.fetchedAt).getTime() < ttlMs;
  if (fresh) return { ids: cached.ids, source: 'cache' };

  const html = await fetchText(zone.url);
  if (!html) return { ids: cached?.ids ?? [], source: 'fallback' };

  // Regex d'extraction identique au prototype PHP.
  const ids = [...html.matchAll(/AireDetail\.php\?lieu=(\d+)/g)].map((m) => m[1]);
  const uniqueIds = [...new Set(ids)];

  await departementsCol().updateOne(
    { _id: zone.cacheKey },
    { $set: { ids: uniqueIds, html, fetchedAt: new Date(), pays: zone.pays, code: zone.code } },
    { upsert: true },
  );
  return { ids: uniqueIds, source: 'fetched' };
}
