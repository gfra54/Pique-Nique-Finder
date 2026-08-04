// Import OSM par extraits Geofabrik + osmium, en remplacement d'Overpass pour
// les gros volumes.
//
// Overpass reste en place (`overpass.js`) : c'est lui qui sert aux
// rafraîchissements ciblés, sur une bbox ou un objet. Ce module ajoute un
// chemin, il n'en retire pas. Le sweep France par Overpass, c'était 137 cellules
// et ~2 h dont l'essentiel passé à encaisser des 429/504 ; ici, filtrer les
// 56,8 M de nœuds suisses prend 30 secondes.
//
// Le résultat doit être RIGOUREUSEMENT identique à celui d'Overpass — mêmes
// `_id`, mêmes équipements, mêmes coordonnées — sinon un pays importé par un
// chemin puis rafraîchi par l'autre verrait ses épingles bouger. D'où la
// réutilisation de `elementToRaw` telle quelle, et le centre de BBOX plutôt que
// le centroïde de surface : c'est ce que calcule `out center` d'Overpass.
//
// Dépendance système : `osmium-tool` (apt install osmium-tool). Pas de module
// npm — aucun lecteur PBF JS ne tient la charge d'un extrait national.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { KINDS } from './overpass.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const CACHE_DIR = path.join(__dirname, '..', '..', '.tmp', 'osm');

/** Extraits Geofabrik par code pays ISO. */
export const EXTRAITS = {
  FR: 'europe/france',
  BE: 'europe/belgium',
  ES: 'europe/spain',
  IT: 'europe/italy',
  DE: 'europe/germany',
  CH: 'europe/switzerland',
};

const url = (slug) => `https://download.geofabrik.de/${slug}-latest.osm.pbf`;

/** Exécute une commande en héritant de stderr, et rejette si le code ≠ 0. */
function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'inherit', 'inherit'] });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} a renvoyé ${code}`))));
  });
}

/** `osmium-tool` est-il installé ? */
export async function osmiumDisponible() {
  try { await run('osmium', ['--version']); return true; } catch { return false; }
}

/**
 * Télécharge l'extrait d'un pays s'il n'est pas déjà en cache.
 * @returns {Promise<string>} chemin du .osm.pbf
 */
export async function telecharger(code, { force = false, log = () => {} } = {}) {
  const slug = EXTRAITS[code];
  if (!slug) throw new Error(`pays sans extrait Geofabrik : ${code}`);
  await fsp.mkdir(CACHE_DIR, { recursive: true });
  const dest = path.join(CACHE_DIR, `${code}.osm.pbf`);

  if (!force) {
    const st = await fsp.stat(dest).catch(() => null);
    // Geofabrik publie une fois par jour : un extrait de moins de 24 h est bon.
    if (st && Date.now() - st.mtimeMs < 24 * 3600 * 1000) {
      log(`   extrait en cache (${(st.size / 1e6).toFixed(0)} Mo, ${Math.round((Date.now() - st.mtimeMs) / 3600000)} h)`);
      return dest;
    }
  }

  log(`   téléchargement de ${url(slug)}…`);
  const res = await fetch(url(slug), { redirect: 'follow', signal: AbortSignal.timeout(3600_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} sur ${url(slug)}`);
  const tmp = `${dest}.partiel`;
  await fsp.writeFile(tmp, res.body);
  await fsp.rename(tmp, dest);
  const st = await fsp.stat(dest);
  log(`   ${(st.size / 1e6).toFixed(0)} Mo`);
  return dest;
}

/**
 * Filtre l'extrait sur les tags des thèmes demandés, puis l'exporte en GeoJSON
 * séquentiel. Les deux fichiers intermédiaires sont supprimés par l'appelant.
 * @returns {Promise<string>} chemin du .geojsonseq
 */
export async function filtrerEtExporter(pbf, kinds, { log = () => {} } = {}) {
  const filtre = `${pbf}.filtre.pbf`;
  const geo = `${pbf}.geojsonseq`;

  // Regroupe les valeurs par clé : `nwr/leisure=playground,picnic_table,firepit`.
  // L'exclusion `shelter_type != public_transport` n'est PAS exprimable ici —
  // tags-filter sélectionne, il n'exclut pas. C'est `KINDS[].match` qui la fera
  // à la relecture, ce qui garantit au passage la même règle que via Overpass.
  const parCle = {};
  for (const k of kinds) {
    const m = KINDS[k].filter.match(/\["([^"]+)"="([^"]+)"\]/);
    if (m) (parCle[m[1]] ||= new Set()).add(m[2]);
  }
  const expressions = Object.entries(parCle).map(([cle, vals]) => `nwr/${cle}=${[...vals].join(',')}`);

  log(`   osmium tags-filter (${expressions.join(' ')})…`);
  await run('osmium', ['tags-filter', pbf, ...expressions, '-o', filtre, '--overwrite']);

  // `--geometry-types=point,polygon` est INDISPENSABLE : par défaut osmium sort
  // chaque way fermé DEUX fois, en linestring puis en polygone, ce qui doublait
  // le décompte des aires de jeux.
  log('   osmium export…');
  await run('osmium', [
    'export', filtre, '-f', 'geojsonseq', '--add-unique-id=type_id',
    '--geometry-types=point,polygon', '-o', geo, '--overwrite',
  ]);

  await fsp.rm(filtre, { force: true });
  return geo;
}

/** Centre de la bbox d'une géométrie GeoJSON — ce que calcule `out center`. */
export function centreBbox(geometry) {
  let s = 90, w = 180, n = -90, e = -180;
  const parcourir = (a) => {
    if (typeof a[0] === 'number') {
      if (a[1] < s) s = a[1]; if (a[1] > n) n = a[1];
      if (a[0] < w) w = a[0]; if (a[0] > e) e = a[0];
    } else for (const x of a) parcourir(x);
  };
  parcourir(geometry.coordinates);
  if (n < s || e < w) return null;
  return { lat: (s + n) / 2, lon: (w + e) / 2 };
}

const TYPE_PAR_LETTRE = { n: 'node', w: 'way', r: 'relation' };

/**
 * `--add-unique-id=type_id` numérote les POLYGONES en identifiants d'AREA
 * (`a8772666`), pas en `w`/`r` : sans décodage, aucune surface n'est retenue et
 * l'import perd 40 % des objets, silencieusement.
 *
 * Convention libosmium : area = way×2 si l'aire vient d'un way, relation×2+1 si
 * elle vient d'une relation. Vérifié contre l'API OSM (a8772666 → way 4386333,
 * « Spielplatz Robinson/Zelgli »).
 */
function decoderId(idOsmium) {
  const lettre = idOsmium[0];
  if (lettre !== 'a') return { type: TYPE_PAR_LETTRE[lettre], id: idOsmium.slice(1) };
  const a = Number(idOsmium.slice(1));
  if (!Number.isFinite(a)) return { type: undefined, id: null };
  return a % 2 === 0
    ? { type: 'way', id: String(a / 2) }
    : { type: 'relation', id: String((a - 1) / 2) };
}

/**
 * Relit le GeoJSON séquentiel et rend, pour chaque objet retenu, un élément au
 * format Overpass — de sorte que `elementToRaw` s'applique sans changement.
 *
 * Le format geojsonseq (RFC 8142) préfixe chaque enregistrement d'un séparateur
 * RS (0x1e) : sans le retirer, `JSON.parse` échoue sur la première ligne.
 *
 * @param {string} fichier
 * @param {string[]} kinds thèmes demandés, dans l'ordre de priorité
 * @yields {{element:object, kind:string}}
 */
export async function* lireElements(fichier, kinds) {
  const rl = readline.createInterface({ input: fs.createReadStream(fichier), crlfDelay: Infinity });
  for await (const brut of rl) {
    const ligne = brut.replace(/^\x1e/, '').trim();
    if (!ligne) continue;
    let f;
    try { f = JSON.parse(ligne); } catch { continue; }
    const tags = f.properties || {};

    // Un objet peut porter plusieurs tags de thèmes (une picnic_site avec un
    // barbecue) : on retient le PREMIER thème demandé qui correspond, exactement
    // comme le fait la boucle de tools/import-osm.js.
    const kind = kinds.find((k) => KINDS[k].match(tags));
    if (!kind) continue;

    const { type, id } = decoderId(String(f.id || ''));
    if (!type || !id) continue;

    let el;
    if (f.geometry.type === 'Point') {
      el = { type, id, lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0], tags };
    } else {
      const c = centreBbox(f.geometry);
      if (!c) continue;
      el = { type, id, center: c, tags };
    }
    yield { element: el, kind };
  }
}
