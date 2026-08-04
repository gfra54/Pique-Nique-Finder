// Pays d'un point, par test d'appartenance aux frontières embarquées.
//
// Appelé par `normalizeLieu` à CHAQUE écriture : doit être purement local et
// rapide. `frontieres.json` est produit par `tools/build-frontieres.js` depuis
// Natural Earth 1:10m, simplifié à ~1,1 km — seuls les lieux situés à moins
// d'un kilomètre d'une frontière peuvent être mal attribués, ce qui est sans
// conséquence pour un champ qui sert au filtrage et au debug.
//
// Remplace la déduction par zone de la phase 1 du grabber : avec cinq pays, les
// grilles et les extraits se recouvrent aux frontières, et un pays déduit de la
// cellule d'import dépendrait de l'ordre des exécutions. Il corrige aussi le
// débordement transfrontalier de l'import France, dont au moins 31 % des objets
// sont hors de France.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FICHIER = path.join(__dirname, 'frontieres.json');

// Chargement paresseux : un process qui n'écrit jamais de lieu (le serveur web,
// par exemple) ne paie pas les 3,5 Mo de JSON.
let index = null;

function charger() {
  const brut = JSON.parse(fs.readFileSync(FICHIER, 'utf8'));
  // Une bbox par POLYGONE, en plus de celle du pays : la France a 21 polygones
  // dispersés de la Guadeloupe à la Réunion, tester ses anneaux un à un pour un
  // point situé en Alsace serait absurde.
  const entrees = [];
  for (const [code, p] of Object.entries(brut.pays)) {
    const polys = p.polygones.map((anneaux) => ({ anneaux, bbox: bboxAnneau(anneaux[0]) }));
    entrees.push({ code, bbox: p.bbox, polys });
  }
  return entrees;
}

function bboxAnneau(anneau) {
  let s = 90, w = 180, n = -90, e = -180;
  for (const [lon, lat] of anneau) {
    if (lat < s) s = lat; if (lat > n) n = lat;
    if (lon < w) w = lon; if (lon > e) e = lon;
  }
  return [s, w, n, e];
}

const dansBbox = (bbox, lat, lon) =>
  lat >= bbox[0] && lat <= bbox[2] && lon >= bbox[1] && lon <= bbox[3];

/** Lancer de rayon sur un anneau [[lon,lat], …]. */
function dansAnneau(anneau, lat, lon) {
  let dedans = false;
  for (let i = 0, j = anneau.length - 1; i < anneau.length; j = i++) {
    const [xi, yi] = anneau[i];
    const [xj, yj] = anneau[j];
    if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) {
      dedans = !dedans;
    }
  }
  return dedans;
}

/** Dans l'anneau extérieur et dans aucun trou. */
function dansPolygone(anneaux, lat, lon) {
  if (!dansAnneau(anneaux[0], lat, lon)) return false;
  for (let i = 1; i < anneaux.length; i++) {
    if (dansAnneau(anneaux[i], lat, lon)) return false;
  }
  return true;
}

/* --- Repli côtier -------------------------------------------------------- */
// Le trait de côte de Natural Earth 1:10m est trop grossier pour les villes du
// littoral : Ajaccio, Saint-Pierre de La Réunion et Mamoudzou sont EN MER dans
// la donnée source — ce n'est pas un effet de la simplification, c'est vrai du
// fichier brut. Sans repli, une aire de pique-nique en bord de mer n'aurait pas
// de pays. On rattache donc un point non contenu au pays dont la frontière est
// la plus proche, dans la limite de RAYON_REPLI. Au-delà, c'est la haute mer.
const RAYON_REPLI_M = 12000;
const M_PAR_DEGRE = 111320;

/** Distance approchée point → segment, en mètres (équirectangulaire). */
function distSegment(lat, lon, [x1, y1], [x2, y2], cosLat) {
  const px = (lon - x1) * cosLat, py = lat - y1;
  const dx = (x2 - x1) * cosLat, dy = y2 - y1;
  const carre = dx * dx + dy * dy;
  const t = carre === 0 ? 0 : Math.max(0, Math.min(1, (px * dx + py * dy) / carre));
  return Math.hypot(px - t * dx, py - t * dy) * M_PAR_DEGRE;
}

function distanceAuPays(pays, lat, lon, cosLat, plafond) {
  let min = Infinity;
  for (const poly of pays.polys) {
    if (!dansBbox(elargir(poly.bbox, plafond), lat, lon)) continue;
    for (const anneau of poly.anneaux) {
      for (let i = 0, j = anneau.length - 1; i < anneau.length; j = i++) {
        const d = distSegment(lat, lon, anneau[j], anneau[i], cosLat);
        if (d < min) min = d;
      }
    }
  }
  return min;
}

const elargir = (bbox, metres) => {
  const d = metres / M_PAR_DEGRE;
  return [bbox[0] - d, bbox[1] - d, bbox[2] + d, bbox[3] + d];
};

/**
 * Code ISO 3166-1 alpha-2 du pays de ce point, ou `null` (haute mer,
 * coordonnées inexploitables). Un point non contenu mais situé à moins de
 * 12 km d'une frontière est rattaché au pays le plus proche — cf. repli côtier.
 * @param {number} lat
 * @param {number} lon
 * @returns {string|null}
 */
export function paysDe(lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  index ??= charger();

  const candidats = [];
  for (const pays of index) {
    if (dansBbox(pays.bbox, lat, lon)) {
      for (const poly of pays.polys) {
        if (dansBbox(poly.bbox, lat, lon) && dansPolygone(poly.anneaux, lat, lon)) return pays.code;
      }
    }
    // Retenu pour le repli : la bbox élargie du pays contient le point.
    if (dansBbox(elargir(pays.bbox, RAYON_REPLI_M), lat, lon)) candidats.push(pays);
  }

  if (!candidats.length) return null;
  const cosLat = Math.cos((lat * Math.PI) / 180);
  let meilleur = null, min = RAYON_REPLI_M;
  for (const pays of candidats) {
    const d = distanceAuPays(pays, lat, lon, cosLat, RAYON_REPLI_M);
    if (d < min) { min = d; meilleur = pays.code; }
  }
  return meilleur;
}
