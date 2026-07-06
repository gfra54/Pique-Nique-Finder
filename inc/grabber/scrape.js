import * as cheerio from 'cheerio';
import { fetchText } from '../core/http.js';
import { EQ_KEYS } from '../core/equipements.js';

const URL_DETAIL = (id) => `https://www.pique-nique.info/AireDetail.php?lieu=${id}`;

/**
 * Phase 2 — scrape la fiche détail d'une aire (port cheerio de
 * `scrape_aire_detail()` du PHP). Parse via des labels texte précis.
 * Renvoie `null` si le fetch échoue (fiche ignorée, aucune écriture partielle).
 *
 * @param {string} id identifiant source pique-nique.info
 * @returns {Promise<object|null>} fiche brute (lat/lon en chaînes)
 */
export async function scrapeAireDetail(id) {
  const html = await fetchText(URL_DETAIL(id));
  if (!html) return null; // échec → skip (comme le PHP)
  const $ = cheerio.load(html);

  // <strong>Latitude</strong> : 45.94  → texte du nœud suivant, ":" retiré.
  const afterStrong = (label) => {
    const el = $('strong').filter((_, e) => $(e).text().includes(label)).first();
    const txt = el.length ? el[0].nextSibling?.data ?? '' : '';
    return String(txt).replace(':', '').trim();
  };

  const photos = [];
  $('img[src*="photos/"]').each((_, img) => {
    const src = ($(img).attr('src') || '').trim();
    if (src && !photos.includes(src)) photos.push(src);
  });

  const equipements = {};
  const h4 = $('h4').filter((_, e) => $(e).text().includes('Equipements')).first();
  h4.nextAll().find('img').addBack('img').each((_, img) => {
    const alt = ($(img).attr('alt') || '').trim();
    const src = $(img).attr('src') || '';
    if (!alt || !EQ_KEYS.includes(alt)) return;
    equipements[alt] = !src.includes('off'); // actif = src ne contient PAS "off"
  });

  return {
    id,
    nom: $('h2').first().text().trim(),
    description: $('h4')
      .filter((_, e) => $(e).text().includes('Description'))
      .first()
      .nextAll('p')
      .first()
      .text()
      .trim(),
    latitude: afterStrong('Latitude'),
    longitude: afterStrong('Longitude'),
    photos,
    equipements,
  };
}
