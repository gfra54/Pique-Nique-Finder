const USER_AGENT =
  'pique-nique-finder/2.0 (+https://github.com; grabber respectueux, throttlé)';

/**
 * Récupère le texte d'une URL avec timeout, User-Agent explicite et quelques
 * retries. Renvoie `null` en cas d'échec (jamais d'exception) : le grabber
 * traite un `null` comme « fiche à ignorer » (§7.5), garantissant qu'aucun
 * document partiel n'est écrit.
 *
 * @param {string} url
 * @param {{timeoutMs?:number, retries?:number}} [opts]
 * @returns {Promise<string|null>}
 */
export async function fetchText(url, { timeoutMs = 15000, retries = 2 } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'fr' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      if (attempt === retries) {
        console.warn(`⚠️  fetch échoué (${url}): ${err.message}`);
        return null;
      }
      // Backoff léger avant retry.
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    }
  }
  return null;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
