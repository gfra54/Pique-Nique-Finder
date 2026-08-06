// Fabrication du libellé d'un lieu OSM sans nom, à partir du toponyme voisin.
//
// « Aire de jeux » + « Square des Billetottes » → « Aire de jeux du Square des
// Billetottes ». Le seul point délicat est l'article : en français il dépend du
// genre du nom commun qui ouvre le toponyme, information qu'aucune source ne
// donne. On la déduit d'une liste des mots qui ouvrent réellement les toponymes
// (square, parc, bois… / forêt, plage, place…) ; hors liste on retombe sur « de »,
// qui est correct pour un nom propre (« de Gérardmer », « d'Annecy »).
//
// L'interface est en français quel que soit le pays (les libellés de repli le
// sont déjà : « Table de pique-nique » à Berlin comme à Nantes), donc la règle
// s'applique partout — « Aire de jeux de Bahnhofstrasse » reste lisible.

// Mots communs ouvrant un toponyme, par genre. Volontairement court : ce qui
// n'y figure pas est traité comme un nom propre, ce qui est le cas le plus
// fréquent et donne « de X ».
const MASCULIN = new Set([
  'square', 'parc', 'jardin', 'bois', 'lac', 'etang', 'stade', 'camping', 'village',
  'hameau', 'mont', 'col', 'pic', 'port', 'pont', 'moulin', 'chateau', 'domaine',
  'plateau', 'vallon', 'ruisseau', 'canal', 'sentier', 'chemin', 'quai', 'boulevard',
  'cimetiere', 'terrain', 'espace', 'complexe', 'centre', 'site', 'belvedere',
  'marais', 'verger', 'clos', 'pare', 'plan', 'bassin', 'golf', 'gouffre', 'rocher',
]);
const FEMININ = new Set([
  'foret', 'plage', 'place', 'rue', 'avenue', 'route', 'allee', 'ile', 'vallee',
  'colline', 'mare', 'source', 'prairie', 'ferme', 'montagne', 'cascade', 'fontaine',
  'baie', 'pointe', 'anse', 'zone', 'aire', 'reserve', 'clairiere', 'digue',
  'promenade', 'esplanade', 'cite', 'commune', 'maison', 'tour', 'croix', 'chapelle',
  'abbaye', 'carriere', 'gare', 'butte', 'coulee', 'roselier', 'prade',
]);

const sansAccents = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/**
 * Complément de nom : « du Square X », « de la Forêt Y », « d'Annecy »…
 * @param {string} toponyme
 * @returns {string} complément prêt à concaténer (article compris)
 */
export function complementDe(toponyme) {
  const t = toponyme.trim();
  // Article déjà porté par le toponyme : on le contracte.
  const m = /^(les|le|la|l')\s*/i.exec(t);
  if (m) {
    const reste = t.slice(m[0].length);
    const art = m[1].toLowerCase();
    if (art === 'les') return `des ${reste}`;
    if (art === 'le') return `du ${reste}`;
    if (art === 'la') return `de la ${reste}`;
    return `de l'${reste}`;
  }
  const premier = sansAccents(t.split(/[\s-]/)[0] || '');
  const voyelle = /^[aeiouy]/.test(sansAccents(t)); // 'h' exclu : « le hameau », « de Honfleur »
  // Un nom commun à initiale vocalique élide l'article quel que soit son genre
  // (« de l'Étang du Roi », pas « du Étang du Roi »).
  if (voyelle && (MASCULIN.has(premier) || FEMININ.has(premier))) return `de l'${t}`;
  if (MASCULIN.has(premier)) return `du ${t}`;
  if (FEMININ.has(premier)) return `de la ${t}`;
  if (voyelle) return `d'${t}`;
  return `de ${t}`;
}

/**
 * Nom dérivé d'un lieu : libellé de la thématique + complément toponymique.
 * `libelle` est le `defautNom` de la thématique (« Aire de jeux »), passé en
 * paramètre pour que ce module ne dépende pas de l'import OSM (et l'inverse).
 * @param {string} libelle
 * @param {string} toponyme
 */
export const nomDerive = (libelle, toponyme) => `${libelle} ${complementDe(toponyme)}`;
