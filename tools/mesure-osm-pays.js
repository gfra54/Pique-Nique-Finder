// Lot 1.3 de EXTENSION-INTERNATIONALE.md — dimensionnement avant codage.
//
// Sort, par pays et par thème : le nombre d'objets OSM et le taux de nommage
// (part des objets portant un tag `name`). Ces deux chiffres conditionnent les
// seuils de zoom du chargement lazy et la stratégie de nommage du lot 2.
//
// Source : instances régionales de taginfo (taginfo.geofabrik.de/<region>/), qui
// répondent en quelques millisecondes là où un `out count` Overpass expire sur
// les gros tags — le comptage des bancs français dépasse même son délai maximal.
// Autre avantage décisif : ces instances sont découpées par PAYS, alors que nos
// requêtes Overpass utilisent une bbox brute qui déborde largement chez les
// voisins.
//
// Usage :
//   node tools/mesure-osm-pays.js              # tableau lisible
//   node tools/mesure-osm-pays.js --json       # sortie brute
import { KINDS } from '../inc/grabber/overpass.js';

const PAYS = {
  FR: 'europe:france',
  BE: 'europe:belgium',
  ES: 'europe:spain',
  IT: 'europe:italy',
  DE: 'europe:germany',
  CH: 'europe:switzerland',
};

const BASE = 'https://taginfo.geofabrik.de';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Extrait le couple key/value d'un filtre Overpass `["k"="v"]…` (1er seulement). */
function tagOf(filter) {
  const m = filter.match(/\["([^"]+)"="([^"]+)"\]/);
  return m ? { key: m[1], value: m[2] } : null;
}

async function json(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'pique-nique-finder/2.0 (dimensionnement ponctuel)' },
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.json();
}

/** Nombre total d'objets portant ce tag dans la région. */
async function total(region, key, value) {
  const d = await json(`${BASE}/${region}/api/4/tag/stats?key=${encodeURIComponent(key)}&value=${encodeURIComponent(value)}`);
  return d.data.find((x) => x.type === 'all')?.count ?? 0;
}

/** Combien de ces objets portent aussi un tag `name`. */
async function avecNom(region, key, value) {
  const d = await json(
    `${BASE}/${region}/api/4/tag/combinations?key=${encodeURIComponent(key)}&value=${encodeURIComponent(value)}` +
    '&page=1&rp=200&sortname=to_count&sortorder=desc',
  );
  return d.data.find((x) => x.other_key === 'name')?.together_count ?? 0;
}

async function main() {
  const themes = Object.entries(KINDS)
    .map(([kind, def]) => ({ kind, label: def.label, ...tagOf(def.filter) }))
    .filter((t) => t.key);

  const resultats = [];
  for (const t of themes) {
    for (const [code, region] of Object.entries(PAYS)) {
      try {
        const n = await total(region, t.key, t.value);
        const nom = n ? await avecNom(region, t.key, t.value) : 0;
        resultats.push({ kind: t.kind, tag: `${t.key}=${t.value}`, pays: code, n, nom });
      } catch (err) {
        resultats.push({ kind: t.kind, tag: `${t.key}=${t.value}`, pays: code, n: null, nom: null, err: err.message });
      }
      await sleep(250); // instance publique : on reste poli
    }
  }

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(resultats, null, 2));
    return;
  }

  const codes = Object.keys(PAYS);
  const pad = (s, n) => String(s).padStart(n);
  console.log('\nVOLUMES — nombre d\'objets OSM par pays\n');
  console.log('thème'.padEnd(22) + codes.map((c) => pad(c, 9)).join('') + pad('TOTAL', 10));
  console.log('-'.repeat(22 + codes.length * 9 + 10));
  const parKind = {};
  for (const r of resultats) (parKind[r.kind] ||= {})[r.pays] = r;
  let totalGeneral = 0;
  for (const t of themes) {
    const row = parKind[t.kind] || {};
    const somme = codes.reduce((s, c) => s + (row[c]?.n || 0), 0);
    totalGeneral += somme;
    console.log(t.kind.padEnd(22) + codes.map((c) => pad(row[c]?.n ?? '—', 9)).join('') + pad(somme, 10));
  }
  console.log('-'.repeat(22 + codes.length * 9 + 10));
  console.log('TOTAL'.padEnd(22) + codes.map((c) =>
    pad(resultats.filter((r) => r.pays === c).reduce((s, r) => s + (r.n || 0), 0), 9)).join('') + pad(totalGeneral, 10));

  console.log('\n\nTAUX DE NOMMAGE — part des objets portant un tag `name`\n');
  console.log('thème'.padEnd(22) + codes.map((c) => pad(c, 9)).join(''));
  console.log('-'.repeat(22 + codes.length * 9));
  for (const t of themes) {
    const row = parKind[t.kind] || {};
    console.log(t.kind.padEnd(22) + codes.map((c) => {
      const r = row[c];
      if (!r || !r.n) return pad('—', 9);
      return pad(`${Math.round((r.nom / r.n) * 100)}%`, 9);
    }).join(''));
  }
  console.log('');
}

main().catch((err) => { console.error('❌', err); process.exit(1); });
