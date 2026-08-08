// Agrégats de lieux par cellule de grille, pour les zooms où l'on ne peut pas
// envoyer les points un par un.
//
// Le chargement par bbox s'arrête à `OSM_MIN_ZOOM` parce qu'une emprise
// continentale renverrait le million de documents de la base. Résultat : hors de
// la zone pique-nique.info (France et Belgique), la carte était vide dès qu'on
// dézoomait : le Luxembourg, l'Espagne ou la Pologne n'existaient qu'à partir du
// zoom 11. On renvoie donc des COMPTES par cellule, que le front dessine comme
// des agrégats cliquables.
//
// Deux économies indispensables, sans quoi c'est injouable à un million de
// documents :
//  - la bbox est ALIGNÉE sur la grille avant d'entrer dans la clé de cache, si
//    bien qu'un déplacement de quelques pixels retombe sur la même réponse ;
//  - le résultat est mis en cache dans Redis, qui est déjà là pour la file des
//    photos. Sans Redis, tout fonctionne, simplement plus lentement.
import { lieuxCol } from '../../db.js';
import { getRedis } from '../core/redis.js';

// Une cellule vise ~110 px à l'écran. L'épingle Leaflet fait 25×41 px, mais
// c'est la LISIBILITÉ de la carte qui commande, pas le non-chevauchement : à
// 60 px, l'Europe se couvrait de deux cents épingles et le fond disparaissait.
// 256 px par tuile, 360° au zoom 0.
const PX_PAR_CELLULE = 110;
export const tailleCellule = (zoom) => 360 / (2 ** zoom * (256 / PX_PAR_CELLULE));

const CACHE_TTL_S = 3600;
const MAX_CELLULES = 8000;

// En deçà de ce zoom, on ignore la bbox demandée et on calcule la grille du
// MONDE ENTIER, une fois par niveau de zoom.
//
// Le coût d'une agrégation ne dépend pas de l'emprise : 1,4 s dans tous les cas,
// c'est le balayage du million de documents qui domine, alors que le résultat,
// lui, reste minuscule aux vues larges : 70 cellules au zoom 4, 2 169 au zoom 7,
// soit 83 Ko. Découper par vue ferait donc payer 2,8 s à chaque déplacement pour
// recalculer la même chose. Au-delà du seuil, l'emprise est assez serrée pour
// que l'agrégation par bbox soit rapide (80 ms au zoom 10) et la réponse légère.
const ZOOM_MONDE = 7;

/**
 * Aligne une bbox sur la grille, vers l'extérieur, et rend AUSSI les indices de
 * cellule entiers. Ce sont eux qui composent la clé de cache : reconstruire des
 * degrés depuis les indices donne -26.000000000000004 ici et -26 là, deux clés
 * différentes pour la même vue : le cache était manqué au moindre déplacement.
 */
function aligner([w, s, e, n], cell) {
  const i0 = Math.floor(w / cell), j0 = Math.floor(s / cell);
  const i1 = Math.ceil(e / cell), j1 = Math.ceil(n / cell);
  return { bbox: [i0 * cell, j0 * cell, i1 * cell, j1 * cell], indices: [i0, j0, i1, j1] };
}

// Agrégations identiques déjà en vol, par clé de cache.
//
// Sans ça, un visiteur qui zoome vite, ou plusieurs visiteurs arrivant ensemble
// sur une vue large, lancent chacun le même balayage d'un million de documents.
// Node reste disponible (tout est asynchrone) mais Mongo sature, et TOUT devient
// lent : y compris les requêtes qui n'ont rien à voir. On mutualise donc :
// la deuxième demande attend le résultat de la première.
const enVol = new Map();

/**
 * Compte les lieux par cellule.
 * @param {{bbox:number[], zoom:number, source?:string[], eq?:string[], noteMin?:number, noteMax?:number}} f
 * @returns {Promise<{cellule:number, clusters:{lat:number,lon:number,n:number}[]}>}
 */
export async function clusters(f) {
  const cell = tailleCellule(f.zoom);
  const monde = f.zoom <= ZOOM_MONDE;
  const { bbox: [w, s, e, n], indices } = aligner(f.bbox, cell);

  const source = (f.source || []).slice().sort();
  const eq = (f.eq || []).slice().sort();
  // La plage de note entre dans la clé : deux filtres différents ne doivent
  // jamais partager un cache.
  const note = Number.isFinite(f.noteMin) || Number.isFinite(f.noteMax)
    ? `${f.noteMin ?? ''}-${f.noteMax ?? ''}` : '';
  const portee = monde ? 'monde' : indices.join(',');
  // `v2` : la forme du payload a changé (ajout de `bbox` par cellule). Sans ce
  // marqueur, les entrées déjà en cache répondraient sans emprise pendant toute
  // leur durée de vie, et le clic retomberait dans l'ancien comportement.
  const cle = `picnic:clusters:v2:z${f.zoom}:${portee}:${source.join('+')}:${eq.join('+')}:${note}`;

  const redis = await getRedis();
  if (redis) {
    const cache = await redis.get(cle).catch(() => null);
    if (cache) return JSON.parse(cache);
  }

  // Même calcul déjà lancé → on s'y raccroche au lieu d'en démarrer un second.
  if (enVol.has(cle)) return await enVol.get(cle);
  const travail = calculer(cle, cell, monde, [w, s, e, n], source, eq, note, f)
    .finally(() => enVol.delete(cle));
  enVol.set(cle, travail);
  return await travail;
}

async function calculer(cle, cell, monde, [w, s, e, n], source, eq, note, f) {
  const redis = await getRedis();

  const match = { valid: { $ne: false } };
  if (!monde) {
    match.latitude = { $gte: s, $lte: n };
    match.longitude = { $gte: w, $lte: e };
  } else {
    match.latitude = { $ne: null };
  }
  if (source.length) match.source = source.length === 1 ? source[0] : { $in: source };
  if (eq.length) match.equipementsActifs = { $all: eq };
  // Un lieu sans note ne satisfait aucune plage : même règle que `passesFilters`
  // côté carte, qui écarte `note_avg == null`.
  if (note) {
    match.noteAvg = {};
    if (Number.isFinite(f.noteMin)) match.noteAvg.$gte = f.noteMin;
    if (Number.isFinite(f.noteMax)) match.noteAvg.$lte = f.noteMax;
  }

  const rows = await lieuxCol().aggregate([
    { $match: match },
    {
      $group: {
        _id: {
          i: { $floor: { $divide: ['$latitude', cell] } },
          j: { $floor: { $divide: ['$longitude', cell] } },
        },
        n: { $sum: 1 },
        // Barycentre plutôt que centre de cellule : l'agrégat se pose sur les
        // lieux réels, pas au milieu d'une case vide.
        lat: { $avg: '$latitude' },
        lon: { $avg: '$longitude' },
        // EMPRISE des lieux de la cellule. Le clic sur un agrégat s'y recadre :
        // sans elle, le front zoomait de +3 crans sur le barycentre, ce qui
        // tombait à côté dès que la cellule contenait deux paquets éloignés :
        // le barycentre est alors au milieu de rien, et la vue huit fois plus
        // serrée n'attrapait ni l'un ni l'autre. On arrive sur une vue vide
        // alors que l'agrégat annonçait des milliers de lieux.
        // Quatre accumulateurs sur un $group déjà en place : coût nul.
        minLat: { $min: '$latitude' },
        maxLat: { $max: '$latitude' },
        minLon: { $min: '$longitude' },
        maxLon: { $max: '$longitude' },
      },
    },
    { $sort: { n: -1 } },
    { $limit: MAX_CELLULES },
  ], { allowDiskUse: true }).toArray();

  const out = {
    cellule: cell,
    clusters: rows.map((r) => ({
      lat: +r.lat.toFixed(5),
      lon: +r.lon.toFixed(5),
      n: r.n,
      bbox: [+r.minLon.toFixed(5), +r.minLat.toFixed(5), +r.maxLon.toFixed(5), +r.maxLat.toFixed(5)],
    })),
  };

  if (redis) await redis.set(cle, JSON.stringify(out), { EX: CACHE_TTL_S }).catch(() => {});
  return out;
}
