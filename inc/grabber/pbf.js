// Import OSM par extraits Geofabrik + osmium, en remplacement d'Overpass pour
// les gros volumes.
//
// Overpass reste en place (`overpass.js`) : c'est lui qui sert aux
// rafraîchissements ciblés, sur une bbox ou un objet. Ce module ajoute un
// chemin, il n'en retire pas. Le sweep France par Overpass, c'était 137 cellules
// et ~2 h dont l'essentiel passé à encaisser des 429/504 ; ici, filtrer les
// 56,8 M de nœuds suisses prend 30 secondes.
//
// Le résultat doit être RIGOUREUSEMENT identique à celui d'Overpass : mêmes
// `_id`, mêmes équipements, mêmes coordonnées, sinon un pays importé par un
// chemin puis rafraîchi par l'autre verrait ses épingles bouger. D'où la
// réutilisation de `elementToRaw` telle quelle, et le centre de BBOX plutôt que
// le centroïde de surface : c'est ce que calcule `out center` d'Overpass.
//
// Dépendance système : `osmium-tool` (apt install osmium-tool). Pas de module
// npm, aucun lecteur PBF JS ne tient la charge d'un extrait national.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { KINDS } from './overpass.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const CACHE_DIR = path.join(__dirname, '..', '..', '.tmp', 'osm');

/**
 * Extraits Geofabrik par code pays ISO : l'Europe géographique.
 *
 * Le poids total (~30 Go) n'est PAS une contrainte : l'import est séquentiel et
 * efface chaque extrait après traitement, donc seul le plus gros compte sur le
 * disque (France, 5,05 Go). En revanche le téléchargement domine le temps
 * d'exécution.
 *
 * Quelques micro-États (Andorre, Monaco, Liechtenstein, Saint-Marin) n'ont pas
 * d'extrait propre : ils sont contenus dans celui de leur voisin, et le champ
 * `pays` les distingue de toute façon puisqu'il vient des coordonnées.
 * `ireland-and-northern-ireland` recouvre partiellement `great-britain` : sans
 * conséquence, l'upsert par `_id` est idempotent.
 */
export const EXTRAITS = {
  // Cœur du projet
  FR: 'europe/france',
  BE: 'europe/belgium',
  ES: 'europe/spain',
  IT: 'europe/italy',
  DE: 'europe/germany',
  CH: 'europe/switzerland',
  // Europe de l'Ouest et du Nord
  LU: 'europe/luxembourg',
  NL: 'europe/netherlands',
  AT: 'europe/austria',
  PT: 'europe/portugal',
  GB: 'europe/great-britain',
  IE: 'europe/ireland-and-northern-ireland',
  DK: 'europe/denmark',
  SE: 'europe/sweden',
  NO: 'europe/norway',
  FI: 'europe/finland',
  IS: 'europe/iceland',
  // Europe centrale et orientale
  PL: 'europe/poland',
  CZ: 'europe/czech-republic',
  SK: 'europe/slovakia',
  HU: 'europe/hungary',
  RO: 'europe/romania',
  BG: 'europe/bulgaria',
  EE: 'europe/estonia',
  LV: 'europe/latvia',
  LT: 'europe/lithuania',
  UA: 'europe/ukraine',
  BY: 'europe/belarus',
  MD: 'europe/moldova',
  // Balkans et Méditerranée
  SI: 'europe/slovenia',
  HR: 'europe/croatia',
  BA: 'europe/bosnia-herzegovina',
  RS: 'europe/serbia',
  ME: 'europe/montenegro',
  MK: 'europe/macedonia',
  AL: 'europe/albania',
  GR: 'europe/greece',
  MT: 'europe/malta',
  CY: 'europe/cyprus',
  TR: 'europe/turkey',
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
  // Regroupe les valeurs par clé : `nwr/leisure=playground,picnic_table,firepit`.
  // Seule la PREMIÈRE paire clé=valeur du filtre Overpass est reprise : une
  // exclusion (`["x"!="y"]`) n'est de toute façon pas exprimable ici, tags-filter
  // sélectionne, il n'exclut pas. C'est `KINDS[].match` qui tranche à la
  // relecture, ce qui garantit au passage la même règle que via Overpass.
  const parCle = {};
  for (const k of kinds) {
    const m = KINDS[k].filter.match(/\["([^"]+)"="([^"]+)"\]/);
    if (m) (parCle[m[1]] ||= new Set()).add(m[2]);
  }
  const expressions = Object.entries(parCle).map(([cle, vals]) => `nwr/${cle}=${[...vals].join(',')}`);
  return exporterGeojson(pbf, expressions, 'lieux', { log });
}

/**
 * Filtre un extrait sur des expressions `osmium tags-filter` arbitraires et
 * l'exporte en GeoJSON séquentiel. Sert aux lieux comme aux toponymes : c'est le
 * même extrait qu'on traverse deux fois, une passe par jeu de tags.
 * @param {string} pbf
 * @param {string[]} expressions expressions tags-filter (`nwr/leisure=park,garden`)
 * @param {string} suffixe nom du fichier intermédiaire (deux passes coexistent)
 * @returns {Promise<string>} chemin du .geojsonseq (à supprimer par l'appelant)
 */
export async function exporterGeojson(pbf, expressions, suffixe, { log = () => {} } = {}) {
  const filtre = `${pbf}.${suffixe}.pbf`;
  const geo = `${pbf}.${suffixe}.geojsonseq`;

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

/** Centre de la bbox d'une géométrie GeoJSON : ce que calcule `out center`. */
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
export function decoderId(idOsmium) {
  const lettre = idOsmium[0];
  if (lettre !== 'a') return { type: TYPE_PAR_LETTRE[lettre], id: idOsmium.slice(1) };
  const a = Number(idOsmium.slice(1));
  if (!Number.isFinite(a)) return { type: undefined, id: null };
  return a % 2 === 0
    ? { type: 'way', id: String(a / 2) }
    : { type: 'relation', id: String((a - 1) / 2) };
}

/**
 * Relit le GeoJSON séquentiel ligne à ligne. Le format geojsonseq (RFC 8142)
 * préfixe chaque enregistrement d'un séparateur RS (0x1e) : sans le retirer,
 * `JSON.parse` échoue sur la première ligne.
 * @param {string} fichier
 * @yields {object} feature GeoJSON
 */
export async function* lireFeatures(source) {
  // `source` est soit un chemin de fichier, soit un flux déjà ouvert (cf.
  // `fluxGeojson`).
  const entree = typeof source === 'string' ? fs.createReadStream(source) : source;
  const rl = readline.createInterface({ input: entree, crlfDelay: Infinity });
  for await (const brut of rl) {
    const ligne = brut.replace(/^\x1e/, '').trim();
    if (!ligne) continue;
    try { yield JSON.parse(ligne); } catch { /* ligne tronquée : on passe */ }
  }
}

/**
 * Comme `exporterGeojson`, mais sans jamais écrire le GeoJSON sur le disque :
 * `osmium export` sort sur STDOUT et on lit le flux.
 *
 * Ce n'est pas une coquetterie. L'export des toponymes norvégiens produit un
 * fichier de 2,9 Go ; pour la France ou l'Allemagne, l'intermédiaire dépasserait
 * la place libre et l'import s'arrêterait en cours de route. Le pbf filtré, lui,
 * reste sur disque : il est vingt fois plus petit et osmium a besoin de le relire.
 *
 * @returns {{flux:import('node:stream').Readable, fini:Promise<void>, nettoyer:()=>Promise<void>}}
 */
export async function fluxGeojson(pbf, expressions, suffixe, { log = () => {} } = {}) {
  const filtre = `${pbf}.${suffixe}.pbf`;
  log(`   osmium tags-filter (${expressions.join(' ')})…`);
  await run('osmium', ['tags-filter', pbf, ...expressions, '-o', filtre, '--overwrite']);

  log('   osmium export (flux)…');
  const p = spawn('osmium', [
    'export', filtre, '-f', 'geojsonseq', '--add-unique-id=type_id',
    '--geometry-types=point,polygon',
  ], { stdio: ['ignore', 'pipe', 'inherit'] });

  const fini = new Promise((resolve, reject) => {
    p.on('error', reject);
    // 0 = fin normale ; SIGPIPE si l'appelant a cessé de lire, ce qui est licite.
    p.on('close', (code, sig) => (code === 0 || sig === 'SIGPIPE' ? resolve() : reject(new Error(`osmium export a renvoyé ${code}`))));
  });

  return {
    flux: p.stdout,
    fini,
    nettoyer: async () => {
      if (!p.killed && p.exitCode === null) p.kill();
      await fsp.rm(filtre, { force: true });
    },
  };
}

/**
 * Rend, pour chaque objet retenu, un élément au format Overpass : de sorte que
 * `elementToRaw` s'applique sans changement.
 * @param {string} fichier
 * @param {string[]} kinds thèmes demandés, dans l'ordre de priorité
 * @yields {{element:object, kind:string}}
 */
export async function* lireElements(fichier, kinds) {
  for await (const f of lireFeatures(fichier)) {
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
