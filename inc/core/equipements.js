/**
 * Contrat des équipements — FIGÉ (§3.4 de v2.md).
 *
 * Ordre et emojis identiques à `$equipements_importants` du prototype `index.php`.
 * Ces 9 clés sont garanties présentes sur chaque lieu (forcées à `false` si
 * absentes lors de la normalisation) et pilotent la toolbar du frontend.
 *
 * Exposé aussi au frontend via `GET /api/equipements` pour ne pas coder la
 * toolbar en dur.
 */
export const EQUIPEMENTS = [
  { key: 'Table & banc',    emoji: '🪑' },
  { key: 'Wc',              emoji: '🚻' },
  { key: 'Parking',         emoji: '🅿️' },
  { key: 'Poubelle',        emoji: '🗑️' },
  { key: 'Barbecue',        emoji: '🔥' },
  { key: 'Camping-car',     emoji: '🚐' },
  { key: 'Point eau',       emoji: '🚰' },
  { key: 'Aire de jeux',    emoji: '🎠' },
  { key: 'Acces handicape', emoji: '♿' },
];

/** Les 9 clés du contrat, dans l'ordre. */
export const EQ_KEYS = EQUIPEMENTS.map((e) => e.key);

/**
 * Clé d'équipement à exclure de `equipementsActifs` même quand elle est présente
 * (le prototype PHP filtrait explicitement le logo Pinterest).
 */
export const EQ_EXCLUDE = 'Logo Pinterest';
