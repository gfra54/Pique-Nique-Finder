/**
 * Contrat des équipements : FIGÉ (§3.4 de v2.md).
 *
 * Ordre et emojis identiques à `$equipements_importants` du prototype `index.php`,
 * suivis des clés ajoutées par les imports non pique-nique.info (« Carburant »).
 * Ces 10 clés sont garanties présentes sur chaque lieu (forcées à `false` si
 * absentes lors de la normalisation) et pilotent la toolbar du frontend.
 *
 * Toute nouvelle clé s'AJOUTE EN FIN DE LISTE : l'ordre pilote la toolbar, et
 * les documents déjà en base n'ont pas la clé tant qu'ils n'ont pas été
 * réécrits : ce qui est sans effet, un lieu sans la clé dans
 * `equipementsActifs` ne matche simplement pas le filtre.
 *
 * Exposé aussi au frontend via `GET /api/equipements` pour ne pas coder la
 * toolbar en dur.
 */
// `icon` (optionnel) : image servie par le frontend à la place de l'emoji, pour
// les pictos qu'aucun emoji ne rend correctement (table de pique-nique).
// `emoji2` (optionnel) : second emoji superposé au premier, légèrement décalé,
// deux glyphes disent ensemble ce qu'aucun ne dit seul (une tasse ET un
// croissant pour « café », qui couvre aussi les boulangeries).
export const EQUIPEMENTS = [
  { key: 'Table & banc',    emoji: '🪑', icon: '/icons/table-banc.png' },
  { key: 'Wc',              emoji: '🚻' },
  { key: 'Parking',         emoji: '🅿️' },
  { key: 'Poubelle',        emoji: '🗑️' },
  { key: 'Barbecue',        emoji: '🔥' },
  { key: 'Camping-car',     emoji: '🚐' },
  { key: 'Point eau',       emoji: '🚰' },
  { key: 'Aire de jeux',    emoji: '🛝' },
  { key: 'Acces handicape', emoji: '♿' },
  // Ajouté par l'import stations-service / aires d'autoroute (tools/import-stations.js) :
  // vrai uniquement là où la présence de carburant est attestée par une source.
  { key: 'Carburant',       emoji: '⛽' },
  // (Une clé « Abri » 🛖 a existé ici, alimentée par la thématique OSM
  // `amenity=shelter` et par les tags `shelter=yes`/`covered=yes`. Retirée avec
  // cette thématique : 179 560 abris pour 1,27 M de lieux, un abri de bus mal
  // tagué ou une cabane de jardin n'étant pas un lieu de pique-nique. Comme
  // c'était la DERNIÈRE clé, son retrait ne décale l'ordre d'aucune autre.)
  //
  // Ajouté par l'import OSM des commerces de bouche : UNE seule clé pour sept
  // thématiques (café, bar, pub, restaurant, fast-food, boulangerie,
  // pâtisserie). L'utilisateur cherche « un endroit où prendre un café », pas
  // une taxonomie OSM : c'est le `kind` du lieu, affiché dans sa fiche, qui dit
  // lequel des sept il est.
  { key: 'Café',            emoji: '☕', emoji2: '🥐' },
];

/** Les clés du contrat, dans l'ordre. */
export const EQ_KEYS = EQUIPEMENTS.map((e) => e.key);

/**
 * Clé d'équipement à exclure de `equipementsActifs` même quand elle est présente
 * (le prototype PHP filtrait explicitement le logo Pinterest).
 */
export const EQ_EXCLUDE = 'Logo Pinterest';
