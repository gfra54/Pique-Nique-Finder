// Fabrique `inc/geo/frontieres.json` à partir de Natural Earth 1:10m.
// One-shot, à rejouer seulement si l'on veut d'autres frontières ou une autre
// tolérance de simplification.
//
// Pourquoi un fichier embarqué plutôt qu'un service : `normalizeLieu` calcule le
// pays à CHAQUE écriture, sur des centaines de milliers d'objets. Un appel
// réseau y est exclu.
//
// Le fichier va dans `inc/geo/` et non dans `data/` : `data/` est gitignoré, or
// le code en dépend à l'exécution — un clone frais doit fonctionner.
//
// Usage :
//   node tools/build-frontieres.js                 # tolérance par défaut
//   node tools/build-frontieres.js --tolerance=0.005
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SORTIE = path.join(__dirname, '..', 'inc', 'geo', 'frontieres.json');
const SOURCE = 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_10m_admin_0_countries.geojson';

// ~200 m. Largement suffisant : le champ `pays` sert au filtrage et au debug,
// pas à trancher un litige frontalier. Seuls les lieux situés à moins de 200 m
// d'une frontière peuvent être mal attribués.
const TOLERANCE = 0.002;
// 4 décimales ≈ 11 m — au-delà on stockerait du bruit.
const DECIMALES = 4;

/** Douglas-Peucker sur un anneau [[lon,lat], …]. */
function simplifier(points, tol) {
  if (points.length <= 3) return points;
  const garde = new Uint8Array(points.length);
  garde[0] = garde[points.length - 1] = 1;
  const pile = [[0, points.length - 1]];
  while (pile.length) {
    const [i, j] = pile.pop();
    let max = 0, idx = -1;
    const [x1, y1] = points[i], [x2, y2] = points[j];
    const dx = x2 - x1, dy = y2 - y1;
    const norme = Math.hypot(dx, dy);
    for (let k = i + 1; k < j; k++) {
      const [x, y] = points[k];
      // Distance point-segment ; segment dégénéré → distance au point.
      const d = norme === 0
        ? Math.hypot(x - x1, y - y1)
        : Math.abs(dy * x - dx * y + x2 * y1 - y2 * x1) / norme;
      if (d > max) { max = d; idx = k; }
    }
    if (max > tol && idx > 0) {
      garde[idx] = 1;
      pile.push([i, idx], [idx, j]);
    }
  }
  return points.filter((_, i) => garde[i]);
}

/** Plus grande dimension d'un anneau, en degrés. */
function etendue(anneau) {
  let s = 90, w = 180, n = -90, e = -180;
  for (const [lon, lat] of anneau) {
    if (lat < s) s = lat; if (lat > n) n = lat;
    if (lon < w) w = lon; if (lon > e) e = lon;
  }
  return Math.max(n - s, e - w);
}

const arrondir = (p) => [
  +p[0].toFixed(DECIMALES),
  +p[1].toFixed(DECIMALES),
];

function bboxDe(polygones) {
  let s = 90, w = 180, n = -90, e = -180;
  for (const poly of polygones) {
    for (const [lon, lat] of poly[0]) {
      if (lat < s) s = lat; if (lat > n) n = lat;
      if (lon < w) w = lon; if (lon > e) e = lon;
    }
  }
  return [s, w, n, e];
}

async function main() {
  const tolArg = process.argv.find((a) => a.startsWith('--tolerance='));
  const tol = tolArg ? parseFloat(tolArg.split('=')[1]) : TOLERANCE;

  console.log(`⤓ téléchargement de Natural Earth 1:10m…`);
  const res = await fetch(SOURCE, { signal: AbortSignal.timeout(180000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const geo = await res.json();
  console.log(`   ${geo.features.length} entités`);

  const pays = {};
  let anneauxAvant = 0, anneauxApres = 0, ptsAvant = 0, ptsApres = 0;

  for (const f of geo.features) {
    // ISO_A2_EH plutôt qu'ISO_A2 : ce dernier vaut « -99 » pour une vingtaine
    // de territoires (Kosovo, Somaliland, France d'outre-mer selon l'édition).
    const code = f.properties.ISO_A2_EH;
    if (!code || code === '-99' || code.length !== 2) continue;

    const brut = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
    const polygones = [];
    for (const poly of brut) {
      const anneaux = [];
      for (const anneau of poly) {
        anneauxAvant++; ptsAvant += anneau.length;
        // Tolérance proportionnelle à l'étendue de l'anneau. Une tolérance
        // absolue rabote les petites îles jusqu'à l'absurde : à 0,01° La Réunion
        // tombait à 23 points et Saint-Pierre se retrouvait « hors de France ».
        // Le plafond `tol` s'applique aux grands contours continentaux, seuls
        // responsables du poids du fichier.
        const s = simplifier(anneau, Math.min(tol, etendue(anneau) / 400)).map(arrondir);
        // Un anneau réduit à moins de 4 points ne délimite plus rien : c'est un
        // îlot plus petit que la tolérance, on le laisse tomber.
        if (s.length < 4) continue;
        anneaux.push(s);
        anneauxApres++; ptsApres += s.length;
      }
      if (anneaux.length) polygones.push(anneaux);
    }
    if (!polygones.length) continue;

    // Un même code peut apparaître deux fois (métropole + dépendance) : on cumule.
    if (pays[code]) pays[code].polygones.push(...polygones);
    else pays[code] = { nom: f.properties.ADMIN, polygones };
  }

  for (const code of Object.keys(pays)) pays[code].bbox = bboxDe(pays[code].polygones);

  await fs.mkdir(path.dirname(SORTIE), { recursive: true });
  await fs.writeFile(SORTIE, JSON.stringify({ tolerance: tol, source: 'Natural Earth 1:10m', pays }));
  const taille = (await fs.stat(SORTIE)).size;

  console.log(
    `✅ ${Object.keys(pays).length} pays écrits dans inc/geo/frontieres.json — ` +
    `${(taille / 1e6).toFixed(2)} Mo`,
  );
  console.log(
    `   simplification (tolérance ${tol}°) : ${ptsAvant} → ${ptsApres} points ` +
    `(${Math.round((1 - ptsApres / ptsAvant) * 100)} % en moins), ` +
    `${anneauxAvant - anneauxApres} anneaux trop petits écartés`,
  );
}

main().catch((err) => { console.error('❌', err); process.exit(1); });
