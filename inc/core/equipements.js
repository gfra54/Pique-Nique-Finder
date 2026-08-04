/**
 * Contrat des équipements — FIGÉ (§3.4 de v2.md).
 *
 * Ordre et emojis identiques à `$equipements_importants` du prototype `index.php`,
 * suivis des clés ajoutées par les imports non pique-nique.info (« Carburant »).
 * Ces 10 clés sont garanties présentes sur chaque lieu (forcées à `false` si
 * absentes lors de la normalisation) et pilotent la toolbar du frontend.
 *
 * Toute nouvelle clé s'AJOUTE EN FIN DE LISTE : l'ordre pilote la toolbar, et
 * les documents déjà en base n'ont pas la clé tant qu'ils n'ont pas été
 * réécrits — ce qui est sans effet, un lieu sans la clé dans
 * `equipementsActifs` ne matche simplement pas le filtre.
 *
 * Exposé aussi au frontend via `GET /api/equipements` pour ne pas coder la
 * toolbar en dur.
 */
// `icon` (optionnel) : image servie par le frontend à la place de l'emoji, pour
// les pictos qu'aucun emoji ne rend correctement (table de pique-nique).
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
  // Ajouté par l'import OSM : `amenity=shelter` (hors abribus) et tout lieu
  // tagué `shelter=yes` / `covered=yes` — un abri de pluie, seul équipement des
  // thématiques OSM qui n'avait aucune clé correspondante.
  { key: 'Abri',            emoji: '🛖' },
];

/** Les clés du contrat, dans l'ordre. */
export const EQ_KEYS = EQUIPEMENTS.map((e) => e.key);

/**
 * Clé d'équipement à exclure de `equipementsActifs` même quand elle est présente
 * (le prototype PHP filtrait explicitement le logo Pinterest).
 */
export const EQ_EXCLUDE = 'Logo Pinterest';
