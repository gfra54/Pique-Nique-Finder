/* =========================================================================
 * Aires de pique-nique — frontend v2
 * Porté depuis index.php : Leaflet + markercluster + Turf, autocomplete
 * combiné (local + Photon), filtres équipements/note, itinéraire OSRM
 * multi-tracés + filtre distance/temporel, permalinks. Les données viennent
 * de l'API (/api/lieux, /api/equipements, /api/lieux/:id/notes).
 * ========================================================================= */

'use strict';

/* ------------------------------- État ---------------------------------- */
let lieux = [];                 // lieux chargés (pique-nique.info entier + OSM par bbox)
let equipements = [];
const lieuById = new Map();     // id → lieu (les épingles ne sont plus des objets)
const loadedIds = new Set();    // ids déjà intégrés (dédoublonnage des chargements bbox)

const activeEq = new Set();     // filtres équipements (AND)
// Filtre actif à l'arrivée sur le site : c'est l'objet de la page, et sans lui
// une vue dense montre surtout des bancs, des abris et des stations-service.
// Il coûte 235 aires pique-nique.info sur 6 151 (celles dont la fiche ne
// mentionne pas de table) — un clic sur le rail les ramène.
const EQ_DEFAUT = 'Table & banc';
let showNearby = true;          // afficher les aires du couloir (hors étapes) ?
let noteFilter = null;          // { min, max } ou null
let searchMode = 'lieu';        // 'lieu' | 'itineraire'
let openLieuId = null;          // popup de lieu ouverte
let booting = true;             // supprime l'écriture d'URL pendant l'init

// Itinéraire
let fromPt = null;              // { lat, lon, label }
let toPt = null;
let travelMode = 'car';         // 'car' | 'bike'
let distKm = 10;
let routes = [];               // tracés OSRM
let selectedRouteIndex = 0;
let pendingRouteIndex = null;  // alternative demandée par l'URL (?route=), à appliquer au 1er calcul
let selectedRouteLine = null;  // turf lineString du tracé sélectionné (pleine résolution)
let simplifiedRouteLine = null;// version simplifiée (rapide) pour le filtrage distance
let routeCandidateIds = null;  // Set<id> des lieux dans le couloir (cache géo), null si pas de trajet
const etapeCache = new Map();  // clé lieuId → { text }

// Étapes intermédiaires du trajet : lieux ajoutés depuis leur popup, dans l'ordre
// de parcours. Persistées dans l'URL (?via=id1,id2) et injectées comme waypoints
// OSRM entre le départ et l'arrivée.
let viaLieux = [];             // [{ id, nom, lat, lon }]
let routeLegs = [];            // tronçons OSRM du tracé choisi (départ→ét.1, ét.1→ét.2, …)
let routeLegsKey = '';         // signature du trajet ayant produit ces tronçons
let baseRoute = null;          // trajet direct départ→arrivée, référence du détour
let baseRouteKey = '';         // signature (départ|arrivée|mode) de cette référence

// Partage : code court (`shareId`) + jeton d'écriture (`shareToken`, conservé en
// localStorage par le créateur et par quiconque reçoit un lien modifiable).
// Rien n'est stocké côté serveur tant que le bouton « Partager » n'a pas été
// utilisé. `shareMode` retient lequel des deux liens on propose ('lecture' ou
// 'edition') — un choix d'affichage, jamais persisté : le lien modifiable se
// redemande sciemment.
let shareId = null;
let shareToken = null;
let shareMode = 'lecture';
let lastPushedQuery = null;

// Paramètres d'URL capturés au chargement : `syncURL()` réécrit l'URL très tôt
// (et efface p.ex. ?lieu tant qu'aucune popup n'est ouverte), donc les
// restaurations doivent lire cet instantané, pas `location.search` courant.
// Remplacé par l'état stocké quand la page est ouverte via un lien court.
let initialParams = new URLSearchParams(location.search);

const DURATION_FACTOR = () => (travelMode === 'car' ? 0.9 : 1.0);

/* ------------------------------ Utils ---------------------------------- */
const normaliser = (s) =>
  (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

function fmtKm(m) { return (m / 1000).toFixed(1) + ' km'; }
const fmtDeltaKm = (m) => (m < 0 ? '−' : '+') + fmtKm(Math.abs(m));
const fmtDeltaDuration = (s) => (s < 0 ? '−' : '+') + fmtDuration(Math.abs(s));
function fmtDuration(sec) {
  const m = Math.round(sec / 60);
  if (m < 60) return m + ' min';
  const h = Math.floor(m / 60);
  return h + ' h ' + String(m % 60).padStart(2, '0');
}
const toMin = (hhmm) => {
  const [h, m] = (hhmm || '').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
};
const $ = (id) => document.getElementById(id);
/**
 * Écouteur tolérant à un élément absent. Le HTML est servi par le cache CDN
 * alors que ce script revalide à chaque requête : après une mise en ligne, un
 * visiteur peut recevoir l'ancienne page ET le nouveau script. Un
 * `$('nouveau').addEventListener` planterait alors au niveau racine — donc
 * avant `boot()`, et c'est toute la carte qui ne s'affiche plus, pour un bouton
 * manquant. On prévient dans la console et on continue.
 */
function on(id, ev, fn) {
  const el = $(id);
  if (el) el.addEventListener(ev, fn);
  else console.warn(`#${id} absent du HTML — page en cache plus ancienne que app.js ?`);
}
const coordStr = (pt) => `${pt.lat.toFixed(6)},${pt.lon.toFixed(6)}`;

// État « chargement » d'un bouton : spinner CSS (.loading) + désactivation.
function setBtnLoading(btn, on) {
  if (!btn) return;
  btn.classList.toggle('loading', on);
  btn.disabled = on;
}

/* ------------------------------ Carte ---------------------------------- */
// Rendu par MapLibre GL JS (branche `maplibre`, à comparer avec Leaflet sur
// `master`). Deux conventions de GL diffèrent de Leaflet et empoisonneraient
// tout le fichier si elles n'étaient pas enfermées ici :
//
//  * **le zoom** — une tuile GL fait 512 px là où Leaflet en compte 256, donc un
//    zoom GL vaut le zoom Leaflet MOINS UN à échelle égale. Or le permalink,
//    l'API d'agrégats (`tailleCellule`) et tous les seuils du fichier raisonnent
//    en zoom « 256 px ». `zoomCarte()` traduit dans ce sens, `setVue()` dans
//    l'autre, et rien d'autre n'appelle `map.getZoom()` — sinon les liens
//    partagés entre les deux branches ne désigneraient plus la même vue.
//  * **l'ordre des coordonnées** — GL parle en `[lon, lat]`, Leaflet en
//    `[lat, lon]`. Les fonctions de ce fichier gardent la convention `lat, lon`
//    du reste de l'application ; l'inversion se fait au contact de l'API GL.
const GL_DELTA = 1;

/** Zoom en convention Leaflet/tuiles 256 px (celui de l'URL et de l'API). */
const zoomCarte = () => map.getZoom() + GL_DELTA;
/** Le même, arrondi : seuils et paramètre `zoom=` de l'API d'agrégats. */
const zoomEntier = () => Math.round(zoomCarte());

// Fonds de carte disponibles (tous gratuits, sans clé API). Chaque style porte un
// nom court + un template d'URL servant à la fois à la couche et à la vignette
// d'aperçu (une vraie tuile au-dessus des Alpes/Méditerranée).
const BASE_STYLES = [
  { id: 'plan', key: 'Plan (OSM)', short: 'Plan',
    url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
    opts: { maxZoom: 19, attribution: '© OpenStreetMap' } },
  { id: 'positron', key: 'Clair (Positron)', short: 'Clair',
    url: 'https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png',
    opts: { maxZoom: 20, subdomains: 'abcd', attribution: '© OpenStreetMap, © CARTO' } },
  { id: 'voyager', key: 'Coloré (Voyager)', short: 'Coloré',
    url: 'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png',
    opts: { maxZoom: 20, subdomains: 'abcd', attribution: '© OpenStreetMap, © CARTO' } },
  { id: 'dark', key: 'Sombre (Dark)', short: 'Sombre',
    url: 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png',
    opts: { maxZoom: 20, subdomains: 'abcd', attribution: '© OpenStreetMap, © CARTO' } },
  { id: 'opentopo', key: 'Relief (OpenTopo)', short: 'Relief',
    url: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',
    opts: { maxZoom: 17, attribution: '© OpenStreetMap, SRTM | © OpenTopoMap' } },
  { id: 'satellite', key: 'Satellite (Esri)', short: 'Satellite',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    opts: { maxZoom: 19, attribution: 'Imagery © Esri' } },
];
const styleId = (key) => (BASE_STYLES.find((s) => s.key === key) || {}).id;
const styleKeyFromId = (id) => (BASE_STYLES.find((s) => s.id === id) || {}).key;

/** Gabarit `{s}` de Leaflet → liste d'URL, la forme qu'attend une source GL. */
function tuiles(s) {
  const url = s.url.replace('{r}', '');
  if (!url.includes('{s}')) return [url];
  const subs = typeof s.opts.subdomains === 'string'
    ? s.opts.subdomains.split('') : (s.opts.subdomains || ['a', 'b', 'c']);
  return subs.map((x) => url.replace('{s}', x));
}

/**
 * Style GL : les six fonds sont TOUS déclarés, un seul visible. Changer de fond
 * revient alors à basculer une visibilité — là où `map.setStyle()` détruirait
 * sources, couches et images, qu'il faudrait toutes réinstaller. GL ne demande
 * aucune tuile d'une couche invisible, donc les cinq autres ne coûtent rien.
 * Pas de `glyphs` : aucune couche ne pose de texte (les nombres sont dans les
 * infobulles), donc pas de serveur de polices à joindre.
 */
function styleGL() {
  const sources = {};
  const layers = [];
  for (const s of BASE_STYLES) {
    sources[`base-${s.id}`] = {
      type: 'raster',
      tiles: tuiles(s),
      tileSize: 256,
      maxzoom: s.opts.maxZoom,
      attribution: s.opts.attribution,
    };
    layers.push({
      id: `base-${s.id}`,
      type: 'raster',
      source: `base-${s.id}`,
      layout: { visibility: s.key === currentBaseName ? 'visible' : 'none' },
    });
  }
  return { version: 8, sources, layers };
}

// Vignette d'aperçu : tuile fixe z5/x16/y11 (France est / Alpes / Méditerranée).
function previewUrl(s) {
  const sub = typeof s.opts.subdomains === 'string' ? s.opts.subdomains[0]
    : Array.isArray(s.opts.subdomains) ? s.opts.subdomains[0] : 'a';
  return s.url
    .replace('{s}', sub).replace('{z}', '5').replace('{x}', '16').replace('{y}', '11').replace('{r}', '');
}
// Style initial depuis le permalink (?style=…), sinon défaut. Pas de localStorage :
// le fond de carte fait partie de l'état d'URL partageable.
let currentBaseName = styleKeyFromId(initialParams.get('style')) || 'Plan (OSM)';

const map = new maplibregl.Map({
  container: 'map',
  style: styleGL(),
  center: [2, 46.5],
  zoom: 6 - GL_DELTA,
  maxZoom: 19 - GL_DELTA,
  attributionControl: { compact: true },
  // Carte tenue au nord : le filtre couloir, les bbox et les jalons du trajet
  // raisonnent tous sur une vue non pivotée, et l'inclinaison n'apporte rien à
  // une carte de points. On retire donc la rotation partout où GL la propose.
  dragRotate: false,
  pitchWithRotate: false,
  touchPitch: false,
});
map.touchZoomRotate.disableRotation();
// La carte n'est utilisable qu'une fois le style chargé : avant, `addSource`
// lève. Tout ce qui pose des sources, des couches ou des images attend cette
// promesse (voir `installerCouches`, appelée par `boot`).
const carteChargee = new Promise((resolve) => map.on('load', resolve));

/** Recentre la carte (convention lat/lon + zoom 256 px, comme partout ici). */
function setVue(lat, lon, z) {
  map.jumpTo({ center: [lon, lat], zoom: (z ?? zoomCarte()) - GL_DELTA });
}

// Change de fond de carte : une visibilité à basculer, le style contenant déjà
// les six sources.
function switchBaseLayer(name) {
  if (styleId(name) && name !== currentBaseName) {
    const appliquer = () => {
      for (const s of BASE_STYLES) {
        map.setLayoutProperty(`base-${s.id}`, 'visibility', s.key === name ? 'visible' : 'none');
      }
    };
    currentBaseName = name;
    if (map.isStyleLoaded()) appliquer(); else carteChargee.then(appliquer);
    renderLayerMenu();
    syncURL();
  }
  toggleLayerMenu(false);
}

// À partir de ce zoom, plus aucun regroupement : chaque lieu a son épingle.
const NO_CLUSTER_ZOOM = 10;

/* --- Les lieux : deux sources GeoJSON, une seule alimentée à la fois -------
 * `lieux-groupes` regroupe (l'équivalent de markercluster : GL sait le faire
 * nativement, côté worker), `lieux-nus` ne regroupe pas. Deux sources et non
 * une, parce que les options de regroupement d'une source GL sont figées à sa
 * création : basculer, c'est vider l'une et remplir l'autre — exactement ce que
 * faisaient `clusterGroup` / `plainGroup`.
 * Dès qu'un itinéraire est tracé, on passe aux épingles nues : le couloir a
 * déjà réduit le nombre d'aires et l'utilisateur veut les voir une à une. */
const SRC_GROUPES = 'lieux-groupes';
const SRC_NUS = 'lieux-nus';
const VIDE = { type: 'FeatureCollection', features: [] };
let unclustered = false;
let couchesPretes = false;

const srcActive = () => (unclustered ? SRC_NUS : SRC_GROUPES);

/** Bascule entre regroupement et épingles nues (no-op si déjà dans ce mode). */
function setClustering(on) {
  if (unclustered === !on) return;
  unclustered = !on;
  if (!couchesPretes) return;
  // La source abandonnée est vidée : sinon ses épingles resteraient dessinées.
  map.getSource(unclustered ? SRC_GROUPES : SRC_NUS).setData(VIDE);
  for (const id of ['pins-groupes', 'pins-groupes-amas']) {
    map.setLayoutProperty(id, 'visibility', unclustered ? 'none' : 'visible');
  }
  map.setLayoutProperty('pins-nus', 'visibility', unclustered ? 'visible' : 'none');
}

/**
 * Recentre sur un lieu et ouvre sa fiche. En mode regroupé il faut d'abord
 * s'approcher assez pour que l'épingle existe individuellement — d'où le zoom
 * minimum `NO_CLUSTER_ZOOM`, seuil au-delà duquel plus rien n'est regroupé.
 */
function showLieu(id, latlon, zoom) {
  const lieu = id != null ? lieuById.get(id) : null;
  const pos = lieu ? posDe(lieu) : (latlon ? { lat: latlon[0], lon: latlon[1] } : null);
  if (!pos) return;
  const cible = unclustered
    ? Math.max(zoomCarte(), zoom || 13)
    : Math.max(zoom || 14, NO_CLUSTER_ZOOM);
  setVue(pos.lat, pos.lon, cible);
  if (lieu) ouvrirPopupLieu(lieu);
}

// C3 — permalink de l'état carte à chaque moveend.
map.on('moveend', syncURL);

/* --------------------------- Permalink --------------------------------- */
/**
 * Sérialise l'état courant (carte, filtres, itinéraire) en query string. C'est
 * cette même chaîne qui est stockée derrière un lien court — d'où le drapeau
 * `withShare` : le code de partage lui-même n'a pas à y figurer.
 */
function buildParams(withShare = true) {
  const p = new URLSearchParams();
  const c = map.getCenter();
  p.set('lat', c.lat.toFixed(5));
  p.set('lon', c.lng.toFixed(5));
  // Zoom en convention 256 px, pour qu'un lien reste lisible par la version
  // Leaflet. GL zoome en continu, d'où les décimales (que `parseInt` de l'autre
  // branche tronquera sans dommage).
  p.set('z', String(Math.round(zoomCarte() * 100) / 100));

  for (const eq of activeEq) p.append('eq', eq);
  if (openLieuId) p.set('lieu', openLieuId);
  if (currentBaseName !== 'Plan (OSM)') p.set('style', styleId(currentBaseName));

  p.set('panel', searchMode);
  // On stocke le label (nom saisi/résolu) à côté des coordonnées → au rechargement,
  // le nom est restauré sans reverse-geocoding. On évite d'écrire un label qui ne
  // serait que la chaîne de coordonnées.
  if (fromPt) {
    p.set('from', coordStr(fromPt));
    if (fromPt.label && fromPt.label !== coordStr(fromPt)) p.set('fromLabel', fromPt.label);
  }
  if (toPt) {
    p.set('to', coordStr(toPt));
    if (toPt.label && toPt.label !== coordStr(toPt)) p.set('toLabel', toPt.label);
  }
  // Étapes : ids dans l'ordre de parcours (les ids ne contiennent pas de virgule).
  if (viaLieux.length) p.set('via', viaLieux.map((v) => v.id).join(','));
  if (fromPt || toPt) {
    p.set('mode', travelMode);
    p.set('dist', String(distKm));
    if (!showNearby) p.set('near', '0');
    // Alternative retenue parmi les tracés proposés (0 = la première).
    if (selectedRouteIndex > 0) p.set('route', String(selectedRouteIndex));
    if (departMinutes() != null) p.set('start', $('startTime').value);
  }
  // Code de partage + jeton d'édition : présents dans l'URL longue (donc
  // transportables d'un navigateur à l'autre par copier-coller), jamais dans
  // l'état stocké derrière le lien court — sinon le partager donnerait aussi le
  // droit de le modifier.
  if (withShare && shareId) {
    p.set('i', shareId);
    if (shareToken) p.set('t', shareToken);
  }
  return p;
}

/** État sérialisé destiné au stockage d'un lien court (sans le code lui-même). */
const currentQuery = () => buildParams(false).toString();

function syncURL() {
  if (booting) return;
  if (panelCollapsed) updateMiniPanel();   // le résumé réduit suit l'état courant
  history.replaceState(null, '', '?' + buildParams().toString());
  pushShare();   // un lien court déjà créé suit les modifications
}

/* --------------------------- Partage (lien court) ---------------------- */
/**
 * Pousse l'état courant sous le lien court existant (débouncé) : c'est ce qui
 * garantit qu'un lien déjà diffusé montre toujours la dernière version.
 * Sans code/jeton (rien n'a été partagé, ou on consulte le lien de quelqu'un
 * d'autre), c'est un no-op.
 */
const pushShare = debounce(async () => {
  if (!shareId || !shareToken) return;
  const query = currentQuery();
  if (query === lastPushedQuery) return;
  try {
    const res = await fetch(`/api/itineraires/${encodeURIComponent(shareId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: shareToken, query }),
    });
    if (res.ok) lastPushedQuery = query;
  } catch { /* réessayé à la prochaine modification */ }
}, 1200);

/** Copie dans le presse-papier (avec repli si l'API n'est pas disponible). */
async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Repli (contexte non sécurisé, navigateur ancien) : `execCommand('copy')`
    // ne sait copier qu'une vraie sélection — d'où le champ jetable, qui rend
    // la fonction utilisable depuis n'importe où (et pas seulement le partage).
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-1000px;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
  }
}

/**
 * URL à partager. En mode « édition » le jeton d'écriture voyage dans le lien
 * (`?t=`) : celui qui l'ouvre le range dans son `localStorage` et pousse dès
 * lors ses propres modifications sous le même code. C'est le seul moyen de
 * partager les droits — le jeton n'est jamais dans l'état stocké, et le code
 * court seul reste en lecture.
 */
function shareLinkUrl(mode = shareMode) {
  const base = `${location.origin}/i/${shareId}`;
  return mode === 'edition' && shareToken
    ? `${base}?t=${encodeURIComponent(shareToken)}`
    : base;
}

/**
 * Crée le lien court à la demande (premier clic) puis le copie. Les clics
 * suivants réutilisent le même code : le lien partagé reste valable et reflète
 * les modifications ultérieures.
 */
async function ensureShareLink() {
  if (!shareId || !shareToken) {
    const res = await fetch('/api/itineraires', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: currentQuery() }),
    });
    if (!res.ok) throw new Error('création refusée');
    const data = await res.json();
    shareId = data.id;
    shareToken = data.token;
    localStorage.setItem(`share-token:${shareId}`, shareToken);
    syncURL();                        // mémorise le code dans le permalink long
  }
  lastPushedQuery = null;
  pushShare();                        // aligne le stockage sur l'état courant
  // Toujours la forme en lecture : c'est aussi ce que la feuille de route PDF
  // imprime, et un jeton d'écriture n'a rien à faire sur un papier qui circule.
  return shareLinkUrl('lecture');
}

/** Affiche (et copie) le lien du mode courant, une fois le code court obtenu. */
async function showShareLink() {
  const url = shareLinkUrl();
  $('shareUrl').value = url;
  $('shareResult').hidden = false;
  // `?.` pour la même raison que `on()` : une page en cache peut ne pas encore
  // avoir la bascule, le lien doit quand même se copier.
  $('shareRead')?.classList.toggle('active', shareMode !== 'edition');
  $('shareWrite')?.classList.toggle('active', shareMode === 'edition');
  const copied = await copyToClipboard(url);
  const quoi = copied ? 'Lien copié' : 'Copiez ce lien';
  $('shareMsg').textContent = shareMode === 'edition'
    // Le ton est volontairement net : ce lien donne le droit d'écrire, et rien
    // ne permet de le retirer ensuite (le jeton est le seul secret).
    ? `${quoi} — toute personne qui l’ouvrira pourra modifier ce trajet.`
    : `${quoi} — il restera à jour si vous modifiez le trajet.`;
}

async function shareItinerary() {
  const btn = $('btnShare');
  btn.classList.add('loading');
  try {
    await ensureShareLink();
    await showShareLink();
  } catch (err) {
    console.error('partage échoué', err);
    $('shareResult').hidden = false;
    $('shareUrl').value = '';
    $('shareMsg').textContent = 'Partage impossible pour le moment.';
  } finally {
    btn.classList.remove('loading');
  }
}

/**
 * Ouverture d'un lien court `/i/<code>` : récupère l'état stocké, s'en sert
 * comme paramètres initiaux et rétablit une URL normale. Sans jeton on reste en
 * lecture ; le jeton vient soit du `localStorage` (on est le créateur), soit du
 * lien lui-même (`/i/<code>?t=…`, partage avec droits de modification) — auquel
 * cas il est rangé pour les visites suivantes, le lien n'étant pas forcément
 * conservé par celui qui l'a reçu.
 */
async function resolveShortLink() {
  const m = location.pathname.match(/^\/i\/([A-Za-z0-9]{4,32})\/?$/);
  if (!m) return;
  // Lu AVANT le `replaceState` ci-dessous, qui remplace le query string par
  // l'état stocké et emporterait le jeton avec lui.
  const jeton = new URLSearchParams(location.search).get('t');
  try {
    const res = await fetch(`/api/itineraires/${m[1]}`);
    if (!res.ok) throw new Error('code inconnu');
    const data = await res.json();
    initialParams = new URLSearchParams(data.query || '');
    shareId = m[1];
    if (jeton) localStorage.setItem(`share-token:${shareId}`, jeton);
    shareToken = jeton || localStorage.getItem(`share-token:${shareId}`);
    lastPushedQuery = data.query || null;
    history.replaceState(null, '', '/?' + (data.query || ''));
  } catch (err) {
    console.warn('lien court non résolu', err);
    history.replaceState(null, '', '/');
  }
}

/* --------------------------- Chargement -------------------------------- */
async function boot() {
  // Lien court : l'état stocké remplace les paramètres d'URL avant toute
  // restauration.
  await resolveShortLink();

  let base = [];
  try {
    // Aires pique-nique.info : peu nombreuses (~6k) → chargées en entier au boot
    // (autocomplétion par nom et filtre couloir restent complets pour elles).
    // Les pseudo-aires OSM (50k+) sont chargées ensuite par bbox, à la demande.
    // Le style GL se charge pendant ce temps : ses sources et ses images doivent
    // exister avant qu'une seule épingle ne soit posée.
    const [lieuxData, eqData] = await Promise.all([
      fetchLieux('/api/lieux?source=pique-nique.info'),
      fetch('/api/equipements').then((r) => r.json()),
      carteChargee.then(installerCouches),
    ]);
    base = lieuxData.lieux || [];
    equipements = eqData || [];
  } catch (err) {
    console.error('Chargement API échoué', err);
    alert('Impossible de charger les données.');
    return;
  }

  buildToolbar(equipements);
  // Intègre les aires de base (indexées, ids marqués « chargés »).
  for (const l of base) { loadedIds.add(l.id); lieux.push(l); lieuById.set(l.id, l); indexRefLieu(l); }

  // Restaure l'état depuis l'URL (synchrone), puis lève le drapeau booting.
  restoreFromURL();
  updateToolbarUI();
  updateNoteButtonUI();
  updateMarkers();

  booting = false;
  // Mobile : on démarre sur la card réduite — l'écran est trop étroit pour la
  // carte ET le panneau, et celui-ci se rouvre d'un toucher. Sur grand écran le
  // panneau reste ouvert : c'est là qu'on commence une recherche.
  if (isMobileLayout()) setPanelCollapsed(true);
  // La popup ouverte est reprise de l'URL AVANT le premier `syncURL()`, sinon
  // le paramètre `lieu` serait effacé (openLieuId encore nul) et un second
  // rechargement n'aurait plus rien à restaurer.
  openLieuId = initialParams.get('lieu') || null;
  syncURL();

  restoreOpenLieu();
  // Si un itinéraire est présent dans l'URL, il est (re)calculé ici — après
  // résolution des étapes (?via), qui font partie du tracé demandé à OSRM.
  if (fromPt && toPt) {
    await restoreVia(initialParams.get('via'));
    renderEtapes();
    refreshEtapeIcons();
    if (viaLieux.length) { updateMarkers(); syncURL(); }  // les étapes échappent aux filtres
    computeRoute();
  }

  // Premier chargement de la vue courante, puis à chaque déplacement : les
  // points au-delà d'OSM_MIN_ZOOM, les agrégats en deçà. Les deux fonctions se
  // désistent d'elles-mêmes hors de leur plage de zoom, et toutes deux diffèrent
  // leur requête — le `setView` de la restauration d'URL n'a pas encore rendu
  // la main ici, l'appel d'amorce et le `moveend` de son animation se
  // rattrapent donc en un seul chargement.
  refreshView();
  map.on('moveend', refreshView);
}

/** Recharge ce que la vue courante demande (points ou agrégats). */
function refreshView() { scheduleOsmForView(); syncClusters(); }

/* --------------------------- Toolbar ----------------------------------- */
function buildToolbar(list) {
  const wrap = $('eqButtons');
  wrap.innerHTML = '';
  for (const { key, emoji, icon } of list) {
    const b = document.createElement('button');
    b.className = 'tool-btn';
    // `icon` (image) l'emporte sur l'emoji quand le contrat en fournit un.
    if (icon) b.innerHTML = `<img class="tool-ico-img" src="${escapeHtml(icon)}" alt="" />`;
    else b.textContent = emoji;
    b.title = key;
    b.dataset.key = key;
    b.addEventListener('click', () => {
      if (activeEq.has(key)) activeEq.delete(key);
      else activeEq.add(key);
      updateToolbarUI();
      updateMarkers();
      syncURL();
    });
    wrap.appendChild(b);
  }
}
function updateToolbarUI() {
  document.querySelectorAll('#eqButtons .tool-btn').forEach((b) => {
    b.classList.toggle('active', activeEq.has(b.dataset.key));
  });
}

/* --------------------------- Markers ----------------------------------- */
// Couleurs des pins : les aires pique-nique.info (le cœur du site) portent une
// pin VERTE distinctive ; les pseudo-aires OSM gardent la pin BLEUE par défaut
// de Leaflet. `label` (emoji + intitulé) sert au badge de provenance en popup.
const PSEUDO_META = {
  'aire-de-jeux': { label: '🛝 Aire de jeux' },
  'aire-de-repos': { label: '🅿️ Aire de repos' },
  'aire-de-service': { label: '🛣️ Aire de service' },
  'station-service': { label: '⛽ Station-service' },
  'aire-de-pique-nique': { label: '🧺 Aire de pique-nique' },
  'table-de-pique-nique': { label: '🪑 Table de pique-nique' },
  barbecue: { label: '🔥 Barbecue' },
  foyer: { label: '🔥 Foyer' },
  abri: { label: '🛖 Abri' },
  banc: { label: '🪑 Banc' },
  'point-eau': { label: '🚰 Point d\'eau' },
};

// Provenances chargées à la demande (par bbox), par opposition aux aires
// pique-nique.info chargées en entier au boot. Libellé = mention affichée dans
// le badge de provenance du popup.
const LAZY_SOURCES = {
  openstreetmap: 'OpenStreetMap',
  'prix-carburants.gouv.fr': 'prix-carburants.gouv.fr',
  'ign-bdtopo': 'IGN BD TOPO®',
};
const LAZY_SOURCE_PARAM = Object.keys(LAZY_SOURCES).join(',');

/* --- Épingles : des images GL, plus des éléments du DOM ------------------
 * Leaflet posait un `<img>` par lieu ; GL dessine des symboles à partir d'un
 * atlas d'images enregistrées une fois pour toutes (`map.addImage`). C'est ce
 * qui permet d'afficher des milliers d'épingles sans autant de nœuds DOM — le
 * but même de cette branche. Une épingle n'est donc plus un objet mais un NOM,
 * porté par la propriété `icon` de chaque point.
 */

/** Goutte colorée en SVG ; `label` inscrit un numéro (étapes du trajet). */
function pinSVG(color, label) {
  const inner = label
    ? `<circle cx="13" cy="13" r="6.6" fill="#fff"/>` +
      `<text x="13" y="13.4" text-anchor="middle" dominant-baseline="middle" ` +
      `font-family="system-ui,sans-serif" font-size="9" font-weight="700" fill="${color}">${label}</text>`
    : `<circle cx="13" cy="13" r="4.6" fill="#fff"/>`;
  return `<svg width="26" height="38" viewBox="0 0 26 38" xmlns="http://www.w3.org/2000/svg">` +
    `<path d="M13 0C5.8 0 0 5.8 0 13c0 9.4 11.1 23 12.4 24.5a.8.8 0 0 0 1.2 0C14.9 36 26 22.4 26 13 26 5.8 20.2 0 13 0z" ` +
    `fill="${color}" stroke="#fff" stroke-width="1.6"/>${inner}</svg>`;
}

/** Charge une URL (ou un data-URI SVG) en `HTMLImageElement`. */
function chargerImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

/**
 * Enregistre une image d'épingle dans l'atlas GL, dessinée à 2× puis déclarée
 * `pixelRatio: 2` — c'est ce qui la rend nette sur un écran dense.
 * `rogne` retire des pixels EN BAS avant l'enregistrement : les PNG du jeu
 * partagent un gabarit 102×150 avec ~8 px transparents sous la pointe, soit
 * 2 px une fois réduits à 27×40. Sans ce rognage, l'ancrage « bas de l'image »
 * ferait flotter chaque épingle deux pixels au-dessus de sa coordonnée —
 * l'équivalent exact de l'`iconAnchor [13.5, 38]` de la version Leaflet.
 */
const PIN_MARGE = 3;            // place pour l'ombre portée, sur trois côtés
// Enregistrements en cours : `addImage` refuse un nom déjà pris, et deux
// republications rapprochées demandent la même goutte d'étape avant que la
// première n'ait fini de la dessiner.
const pinsEnCours = new Set();

async function ajouterPin(nom, src, l, h, rogne = 0) {
  if (map.hasImage(nom) || pinsEnCours.has(nom)) return;
  pinsEnCours.add(nom);
  let img;
  try {
    img = await chargerImage(src);
  } catch (err) {
    // Sans ce `finally`, un nom resté « en cours » ne serait plus jamais
    // réessayé et son épingle manquerait pour de bon.
    pinsEnCours.delete(nom);
    console.warn(`épingle ${nom} illisible`, err);
    return;
  }
  const c = document.createElement('canvas');
  c.width = (l + PIN_MARGE * 2) * 2;
  c.height = (h - rogne + PIN_MARGE) * 2;
  const ctx = c.getContext('2d');
  // Ombre CUITE dans la texture : GL ne sait pas appliquer un `drop-shadow` CSS
  // à un symbole, et sans elle une épingle claire se perd sur une vue satellite.
  // Elle déborde donc de la marge, sauf en bas où le rognage l'emporte — sans
  // conséquence, la pointe étant déjà contrastée.
  ctx.shadowColor = 'rgba(0,0,0,.45)';
  ctx.shadowBlur = 3;
  ctx.shadowOffsetY = 2;
  ctx.drawImage(img, PIN_MARGE * 2, PIN_MARGE * 2, l * 2, h * 2);
  if (!map.hasImage(nom)) map.addImage(nom, ctx.getImageData(0, 0, c.width, c.height), { pixelRatio: 2 });
  pinsEnCours.delete(nom);
}

const svgURI = (svg) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
const ajouterPinSVG = (nom, svg) => ajouterPin(nom, svgURI(svg), 26, 38);

// Épingle de pique-nique.info : la table dessinée dedans dit la nature du lieu
// mieux qu'une couleur. Les étapes gardent la goutte SVG, seule à porter un
// numéro. `pin-defaut` (goutte bleue) remplace `L.Icon.Default` : Leaflet parti,
// ses images le sont aussi, et c'est elle qui habille les regroupements.
const PIN_DEFAUT = 'pin-defaut';
const PICNIC_ICON = 'pin-picnic';
const KIND_ICONS = {
  'station-service': 'pin-station',
  'aire-de-jeux': 'pin-parc',
  'aire-de-repos': 'pin-repos',
  'table-de-pique-nique': 'pin-picnic',
};
const FICHIERS_PIN = {
  'pin-picnic': 'marker-picnic.png',
  'pin-station': 'pin-station.png',
  'pin-parc': 'pin-parc.png',
  'pin-repos': 'pin-repos.png',
};

/** Charge l'atlas d'épingles (appelé une fois, au chargement du style). */
async function chargerPins() {
  await Promise.all([
    ...Object.entries(FICHIERS_PIN).map(([nom, f]) => ajouterPin(nom, `/icons/${f}`, 27, 40, 2)),
    ajouterPinSVG(PIN_DEFAUT, pinSVG('#2a81cb')),
  ]);
}

/**
 * Épingle d'étape : goutte orange numérotée, dessinée à la demande — leur nombre
 * n'est pas connu d'avance.
 *
 * Le `pinsEnCours` est ici LOAD-BEARING. Sans lui, chaque republication
 * redemandait une inscription déjà en vol, et cette demande — satisfaite
 * immédiatement puisqu'il n'y avait rien à faire — replanifiait une
 * republication. Le tout en micro-tâches : la file ne se vidait jamais, donc le
 * chargement de l'image (une macro-tâche) n'avait jamais lieu, donc l'épingle
 * n'existait jamais, donc la boucle ne s'arrêtait pas. Page figée, itinéraire
 * jamais tracé.
 */
function iconEtape(n) {
  const nom = `pin-etape-${n}`;
  if (!map.hasImage(nom) && !pinsEnCours.has(nom)) {
    ajouterPinSVG(nom, pinSVG('#ea580c', String(n))).then(rebuildPins);
  }
  return nom;
}

// Repères des extrémités du trajet : rond blanc au départ, drapeau à damier à
// l'arrivée (le mât est planté sur le point, le damier flotte à côté). Ils
// restent des marqueurs DOM : ils sont deux, et un `maplibregl.Marker` accepte
// n'importe quel élément — SVG compris — sans passer par l'atlas.
const ORIGIN_SVG = `<svg width="20" height="20" viewBox="0 0 20 20" xmlns="http://www.w3.org/2000/svg">` +
  `<circle cx="10" cy="10" r="7" fill="#fff" stroke="#374151" stroke-width="3"/></svg>`;
const FINISH_SVG = `<svg width="26" height="32" viewBox="0 0 26 32" xmlns="http://www.w3.org/2000/svg">` +
  `<rect x="4" y="2" width="18" height="12" fill="#fff"/>` +
  `<rect x="4" y="2" width="6" height="6" fill="#111"/>` +
  `<rect x="16" y="2" width="6" height="6" fill="#111"/>` +
  `<rect x="10" y="8" width="6" height="6" fill="#111"/>` +
  `<rect x="4" y="2" width="18" height="12" fill="none" stroke="#111" stroke-width="1"/>` +
  `<path d="M3.5 1.5V31" stroke="#111" stroke-width="2.5" stroke-linecap="round"/></svg>`;

let fromMarker = null;
let toMarker = null;

/** Élément DOM d'un marqueur ponctuel (repère de trajet, jalon horaire). */
function elementMarqueur(html, classe, titre) {
  const el = document.createElement('div');
  el.className = classe;
  el.innerHTML = html;
  if (titre) el.title = titre;
  return el;
}

/** (Re)pose les repères départ/arrivée — uniquement quand un trajet est tracé. */
function updateEndpointMarkers() {
  if (fromMarker) { fromMarker.remove(); fromMarker = null; }
  if (toMarker) { toMarker.remove(); toMarker = null; }
  if (!selectedRouteLine) return;
  // `offset` reproduit l'ancrage de la version Leaflet : le rond est centré sur
  // le point, le drapeau posé par le pied de son mât (3,5 px du bord gauche).
  const place = (pt, svg, prefix, opts) => new maplibregl.Marker({
    element: elementMarqueur(svg, 'route-endpoint', `${prefix} ${pt.label || ''}`.trim()),
    ...opts,
  }).setLngLat([pt.lon, pt.lat]).addTo(map);
  if (fromPt) fromMarker = place(fromPt, ORIGIN_SVG, 'Départ :', { anchor: 'center' });
  if (toPt) toMarker = place(toPt, FINISH_SVG, 'Arrivée :', { anchor: 'bottom', offset: [9.5, 1] });
}

// Un lieu est une pseudo-aire OSM si sa provenance l'indique OU si son id porte
// le préfixe `osm:` (robuste même si l'API ne renvoie pas encore `source`).
const isOsmLieu = (l) => l.source === 'openstreetmap' || String(l.id).startsWith('osm:');
// Pseudo-aire = tout ce qui ne vient pas de pique-nique.info (OSM, stations
// prix-carburants, aires IGN) : pas de notes, pas de fiche pique-nique.info.
const isPseudoLieu = (l) =>
  (!!l.source && l.source !== 'pique-nique.info') || /^(osm|fuel|ign):/.test(String(l.id));

/**
 * Nom d'image du pin : goutte orange numérotée pour une étape du trajet, sinon
 * épingle pique-nique.info, épingle dessinée du `kind` (station, aire de jeux,
 * table), sinon la goutte bleue par défaut.
 *
 * Un groupe porte la MÊME épingle qu'un lieu isolé de sa thématique : la goutte
 * numérotée qu'il arborait auparavant faisait lire « 4 » comme une catégorie de
 * plus, là où le pictogramme dit ce qui est sur place. Le nombre reste dans le
 * titre de la popup et dans l'infobulle du meneur (« 4 tables de pique-nique du
 * Parc X »), où il est lisible sans se battre avec le fond de carte.
 */
function iconFor(l) {
  const rang = viaLieux.findIndex((v) => v.id === l.id);
  if (rang >= 0) return iconEtape(rang + 1);
  return isPseudoLieu(l) ? (KIND_ICONS[l.kind] || PIN_DEFAUT) : PICNIC_ICON;
}

/* --- Doublons : un import OSM qui redit un lieu déjà décrit ailleurs ----- */
// OSM recoupe largement les sources de référence : une aire de jeux tombe
// souvent sur une aire déjà répertoriée par pique-nique.info, une aire de repos
// sur l'emprise que l'IGN a nommée. Deux épingles pour le même endroit : on
// masque celle d'OSM, la source de référence étant plus riche (photos, notes)
// ou plus officielle (toponyme IGN).
//
// Chaque thématique a son rayon : un point d'aire de jeux est précis, le
// centroïde d'une emprise d'aire d'autoroute peut tomber à 200 m du point OSM.
// Grille de ~1,1 km, voisinage 3×3 → aucun balayage des ~6 000 références.
// Une référence se désigne soit par sa provenance ('pique-nique.info',
// 'ign-bdtopo'), soit par un `kind` ('kind:aire-de-pique-nique') — nécessaire
// depuis que les imports OSM se recoupent entre eux : une table, un barbecue ou
// un abri tombent presque toujours DANS une `tourism=picnic_site`, qui les décrit
// déjà. `ref` accepte donc une liste ; une seule correspondance suffit à masquer.
const DUP_CELL = 0.01;
const PICNIC_REFS = ['pique-nique.info', 'kind:aire-de-pique-nique'];
const DUP_RULES = {
  'aire-de-jeux': { ref: ['pique-nique.info'], radius: 100 },
  'aire-de-repos': { ref: ['ign-bdtopo'], radius: 300 },
  'aire-de-service': { ref: ['ign-bdtopo'], radius: 300 },
  'aire-de-pique-nique': { ref: ['pique-nique.info'], radius: 100 },
  'table-de-pique-nique': { ref: PICNIC_REFS, radius: 100 },
  barbecue: { ref: PICNIC_REFS, radius: 100 },
  foyer: { ref: PICNIC_REFS, radius: 100 },
  abri: { ref: PICNIC_REFS, radius: 100 },
  banc: { ref: PICNIC_REFS, radius: 100 },
  'point-eau': { ref: PICNIC_REFS, radius: 100 },
};
// Noms de référence réellement utilisés : inutile d'indexer le reste.
const REF_NAMES = new Set(Object.values(DUP_RULES).flatMap((r) => r.ref));
const refGrid = new Map();         // "ref|i:j" → [lieux de référence]

const gridKey = (ref, lat, lon) =>
  `${ref}|${Math.floor(lat / DUP_CELL)}:${Math.floor(lon / DUP_CELL)}`;

/** Sous quels noms de référence ce lieu doit-il être indexé (0, 1 ou 2) ? */
const refNamesOf = (l) =>
  [l.source || 'pique-nique.info', `kind:${l.kind}`].filter((n) => REF_NAMES.has(n));

function indexRefLieu(l) {
  if (typeof l.lat !== 'number' || typeof l.lon !== 'number') return;
  for (const name of refNamesOf(l)) {
    const k = gridKey(name, l.lat, l.lon);
    const cell = refGrid.get(k);
    if (cell) cell.push(l); else refGrid.set(k, [l]);
  }
}

/** Distance approchée en mètres (équirectangulaire) — largement assez fine ici. */
function metersBetween(aLat, aLon, bLat, bLon) {
  const dLat = (aLat - bLat) * 111320;
  const dLon = (aLon - bLon) * 111320 * Math.cos(((aLat + bLat) / 2) * Math.PI / 180);
  return Math.hypot(dLat, dLon);
}

/** Un lieu de la provenance `ref` est-il à moins de `radius` mètres d'ici ? */
function nearRefLieu(ref, lat, lon, radius) {
  const i = Math.floor(lat / DUP_CELL), j = Math.floor(lon / DUP_CELL);
  for (let di = -1; di <= 1; di++) {
    for (let dj = -1; dj <= 1; dj++) {
      const cell = refGrid.get(`${ref}|${i + di}:${j + dj}`);
      if (!cell) continue;
      for (const p of cell) {
        if (metersBetween(lat, lon, p.lat, p.lon) <= radius) return true;
      }
    }
  }
  return false;
}

/** Ce lieu sert-il de référence à au moins une thématique ? */
const isRefSource = (l) => refNamesOf(l).length > 0;

/**
 * Confronte un lieu OSM à ses sources de référence (`dupPicnic`, lu par
 * `passesFilters` et l'autocomplétion locale). Les références doivent être
 * indexées d'abord — c'est la passe préalable d'`addLieux`.
 */
function flagDuplicate(l) {
  const rule = DUP_RULES[l.kind];
  l.dupPicnic = !!rule && typeof l.lat === 'number' && typeof l.lon === 'number' &&
    rule.ref.some((r) => nearRefLieu(r, l.lat, l.lon, rule.radius));
}

/* --- Regroupement : plusieurs objets identiques au même endroit ---------- */
// OSM cartographie chaque table de pique-nique individuellement : une aire d'une
// dizaine de tables donne dix épingles superposées, illisibles et sans intérêt
// (mesuré sur la base : 178 000 tables pour 99 000 endroits distincts, soit 44 %
// d'épingles en trop). On n'en montre qu'une, au centre de gravité du groupe et
// libellée au pluriel.
//
// Le regroupement est incrémental, comme `refGrid` : seuls les MENEURS sont
// indexés, un suiveur ne l'est jamais. Un groupe ne peut donc pas s'étendre de
// proche en proche — son rayon reste borné par `rayon` autour du meneur, là où
// un regroupement par chaînage aurait fusionné toute une berge de 2 km.
// Corollaire assumé : le meneur est le premier arrivé (ordre de Mongo), donc le
// découpage dépend de l'ordre de chargement — sans conséquence visible, l'épingle
// étant posée au barycentre.
//
// Étendre à d'autres thématiques = une ligne ici. Mesures sur la base actuelle :
// barbecue −18 %, foyer −13 %, abri −12 %, aire de jeux −15 %.
const GROUPE_CELL = 0.01;
const GROUPES = {
  'table-de-pique-nique': {
    rayon: 100, singulier: 'Table de pique-nique', pluriel: 'tables de pique-nique',
  },
};
const groupeGrid = new Map();      // "kind|i:j" → [lieux meneurs]

/** Nom affiché : le pluriel du groupe, en conservant son complément toponymique. */
function nomAffiche(lieu) {
  const g = lieu.groupe;
  if (!g || g.n < 2) return lieu.nom;
  const regle = GROUPES[lieu.kind];
  // « Table de pique-nique du Parc X » → « 4 tables de pique-nique du Parc X ».
  const suffixe = lieu.nom.startsWith(regle.singulier) ? lieu.nom.slice(regle.singulier.length) : '';
  return `${g.n} ${regle.pluriel}${suffixe}`;
}

/**
 * Rien à recaler ici : l'épingle d'un meneur est un point de la source GeoJSON,
 * dont la position (`posDe`) et l'infobulle (`nomAffiche`) sont relues à chaque
 * `setData`. La fonction reste comme point d'accroche du regroupement — c'est
 * `rebuildPins()`, en fin de lot, qui publie le barycentre à jour.
 */
function majMeneur() { pinsPerimes = true; }

/**
 * Rattache un lieu au groupe voisin de même thématique, ou en fait un meneur.
 * À appeler APRÈS `flagDuplicate` : un lieu déjà masqué comme doublon ne doit
 * pas devenir meneur, sinon tout son groupe disparaîtrait avec lui.
 */
function grouper(lieu) {
  const regle = GROUPES[lieu.kind];
  if (!regle || lieu.dupPicnic) return;
  if (typeof lieu.lat !== 'number' || typeof lieu.lon !== 'number') return;

  const i = Math.floor(lieu.lat / GROUPE_CELL), j = Math.floor(lieu.lon / GROUPE_CELL);
  for (let di = -1; di <= 1; di++) {
    for (let dj = -1; dj <= 1; dj++) {
      const cellule = groupeGrid.get(`${lieu.kind}|${i + di}:${j + dj}`);
      if (!cellule) continue;
      for (const meneur of cellule) {
        if (metersBetween(lieu.lat, lieu.lon, meneur.lat, meneur.lon) > regle.rayon) continue;
        const g = meneur.groupe;
        g.n++; g.sommeLat += lieu.lat; g.sommeLon += lieu.lon;
        g.lat = g.sommeLat / g.n; g.lon = g.sommeLon / g.n;
        lieu.groupeMasque = true;
        majMeneur(meneur);
        return;
      }
    }
  }
  lieu.groupe = { n: 1, sommeLat: lieu.lat, sommeLon: lieu.lon, lat: lieu.lat, lon: lieu.lon };
  const k = `${lieu.kind}|${i}:${j}`;
  const cellule = groupeGrid.get(k);
  if (cellule) cellule.push(lieu); else groupeGrid.set(k, [lieu]);
}

/** Position affichée d'un lieu : le barycentre s'il mène un groupe. */
const posDe = (l) => (l.groupe ? { lat: l.groupe.lat, lon: l.groupe.lon } : { lat: l.lat, lon: l.lon });

/** Point GeoJSON d'un lieu, tel que la source GL le consomme. */
function featureDe(lieu) {
  const p = posDe(lieu);
  const props = { id: String(lieu.id), icon: iconFor(lieu) };
  // Infobulle réservée aux meneurs de groupe : c'est le seul cas où l'épingle
  // en dit moins que le lieu (« 4 tables… » derrière une seule table dessinée).
  if (lieu.groupe && lieu.groupe.n > 1) props.tip = nomAffiche(lieu);
  return { type: 'Feature', geometry: { type: 'Point', coordinates: [p.lon, p.lat] }, properties: props };
}

let pinsPerimes = false;

/**
 * Republie les épingles visibles dans la source active. Remplace la mise à jour
 * incrémentale de Leaflet (`clusterGroup.addLayers`) : une source GL se
 * réalimente en bloc, mais le coût est celui d'un parcours de tableau — le
 * regroupement, lui, est refait dans un worker, hors du fil principal.
 */
function rebuildPins() {
  if (!couchesPretes) { pinsPerimes = true; return; }
  pinsPerimes = false;
  const features = [];
  for (const l of lieux) {
    if (typeof l.lat !== 'number' || typeof l.lon !== 'number') continue;
    if (passesFilters(l)) features.push(featureDe(l));
  }
  map.getSource(srcActive()).setData({ type: 'FeatureCollection', features });
}

/**
 * Fusionne un lot de lieux fraîchement chargés (boot ou bbox OSM) : ignore les
 * ids déjà connus (dédoublonnage) et republie les épingles. Renvoie le nombre de
 * nouveaux lieux intégrés.
 * @param {object[]} newLieux items « format liste » de /api/lieux
 */
function addLieux(newLieux) {
  let ajoutes = 0;
  // Deux passes : les lieux de référence (IGN…) doivent être indexés AVANT que
  // les lieux OSM du même lot ne leur soient confrontés — le lot arrive dans
  // l'ordre de Mongo, pas par provenance.
  const fresh = newLieux.filter((l) => !loadedIds.has(l.id));
  for (const l of fresh) if (isRefSource(l)) indexRefLieu(l);
  for (const l of fresh) {
    if (loadedIds.has(l.id)) continue;   // doublon à l'intérieur du lot
    loadedIds.add(l.id);
    lieux.push(l);
    lieuById.set(l.id, l);
    if (isOsmLieu(l)) { flagDuplicate(l); grouper(l); }
    if (passesFilters(l)) ajoutes++;
  }
  if (fresh.length) rebuildPins();
  return newLieux.length ? ajoutes : 0;
}

/* --------------------------- Couches GL -------------------------------- */
// Décalage de la popup selon le côté où GL la place : au-dessus d'une épingle
// haute de 40 px, elle doit dégager la pointe ; sur les côtés, elle s'aligne au
// milieu du pictogramme.
const POPUP_OFFSET = {
  top: [0, 6], bottom: [0, -44], left: [12, -20], right: [-12, -20],
  'top-left': [8, 6], 'top-right': [-8, 6],
  'bottom-left': [10, -40], 'bottom-right': [-10, -40],
};

const layoutPin = (icone) => ({
  'icon-image': icone,
  'icon-anchor': 'bottom',
  // Comme Leaflet : toutes les épingles sont dessinées, aucune n'est écartée
  // parce qu'une voisine occupe déjà la place.
  'icon-allow-overlap': true,
  'icon-ignore-placement': true,
});

/**
 * Pose sources, couches et interactions. Appelé une seule fois, après le
 * chargement du style — `addSource` lève tant qu'il n'est pas prêt.
 * L'ordre des couches est celui du dessin : tracés en dessous, agrégats, puis
 * épingles.
 */
async function installerCouches() {
  await chargerPins();

  map.addSource('routes', { type: 'geojson', data: VIDE });
  map.addLayer({
    id: 'routes',
    type: 'line',
    source: 'routes',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    // L'alternative retenue se distingue par son opacité, lue sur la donnée :
    // changer de tracé n'est qu'un `setData`, pas une reconstruction de couche.
    paint: {
      'line-color': '#2563eb',
      'line-width': 5,
      'line-opacity': ['case', ['boolean', ['get', 'sel'], false], 0.9, 0.25],
    },
  });

  map.addSource('agg', { type: 'geojson', data: VIDE });
  map.addLayer({ id: 'agg', type: 'symbol', source: 'agg', layout: layoutPin(PIN_DEFAUT) });

  // Regroupement natif de GL : calculé dans un worker (supercluster), là où
  // markercluster occupait le fil principal.
  map.addSource(SRC_GROUPES, {
    type: 'geojson',
    data: VIDE,
    cluster: true,
    clusterRadius: 60,
    // `clusterMaxZoom` est le dernier zoom OÙ l'on regroupe : un cran sous le
    // seuil voulu, et en zoom GL (d'où le `- GL_DELTA`).
    clusterMaxZoom: NO_CLUSTER_ZOOM - GL_DELTA - 1,
  });
  map.addSource(SRC_NUS, { type: 'geojson', data: VIDE });

  map.addLayer({
    id: 'pins-groupes-amas',
    type: 'symbol',
    source: SRC_GROUPES,
    filter: ['has', 'point_count'],
    // Un amas se dessine comme une épingle ordinaire (pas de pastille chiffrée) :
    // le clic l'ouvre, et le zoom en découvre le détail.
    layout: layoutPin(PIN_DEFAUT),
  });
  map.addLayer({
    id: 'pins-groupes',
    type: 'symbol',
    source: SRC_GROUPES,
    filter: ['!', ['has', 'point_count']],
    layout: layoutPin(['get', 'icon']),
  });
  map.addLayer({
    id: 'pins-nus',
    type: 'symbol',
    source: SRC_NUS,
    layout: { ...layoutPin(['get', 'icon']), visibility: 'none' },
  });

  for (const id of ['pins-groupes', 'pins-nus']) {
    map.on('click', id, (e) => {
      const lieu = lieuById.get(e.features[0].properties.id);
      if (lieu) ouvrirPopupLieu(lieu);
    });
  }
  map.on('click', 'pins-groupes-amas', (e) => zoomerAmas(e.features[0]));
  map.on('click', 'agg', (e) => {
    const [lon, lat] = e.features[0].geometry.coordinates;
    setVue(lat, lon, Math.max(zoomEntier() + 3, OSM_MIN_ZOOM));
  });
  map.on('click', 'routes', (e) => selectRoute(Number(e.features[0].properties.idx), false));

  // Curseur + infobulle : GL n'a pas de `bindTooltip`, c'est une popup sans
  // cadre que l'on suit à la souris. Seuls les objets qui en portent une
  // (`tip`) la déclenchent — un meneur de groupe, un agrégat.
  for (const id of ['pins-groupes', 'pins-groupes-amas', 'pins-nus', 'agg', 'routes']) {
    map.on('mouseenter', id, () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', id, () => { map.getCanvas().style.cursor = ''; cacherInfobulle(); });
    map.on('mousemove', id, (e) => montrerInfobulle(e));
  }

  couchesPretes = true;
  if (pinsPerimes) rebuildPins();
}

/** Clic sur un amas : on s'approche jusqu'au zoom où il se dissout. */
async function zoomerAmas(f) {
  const [lon, lat] = f.geometry.coordinates;
  try {
    const z = await map.getSource(SRC_GROUPES).getClusterExpansionZoom(f.properties.cluster_id);
    map.easeTo({ center: [lon, lat], zoom: Number.isFinite(z) ? z : map.getZoom() + 2 });
  } catch {
    map.easeTo({ center: [lon, lat], zoom: map.getZoom() + 2 });
  }
}

/* --- Infobulle de survol ------------------------------------------------ */
const infobulle = new maplibregl.Popup({
  closeButton: false, closeOnClick: false, className: 'tip-popup', offset: 14,
});
function montrerInfobulle(e) {
  const tip = e.features[0].properties.tip;
  if (!tip) { cacherInfobulle(); return; }
  infobulle.setLngLat(e.lngLat).setText(tip).addTo(map);
}
function cacherInfobulle() { infobulle.remove(); }

/* --- Popup d'un lieu ---------------------------------------------------- */
let lieuPopup = null;

/** Ferme la fiche ouverte. `silencieux` saute la remise à zéro du permalink. */
function fermerPopupLieu(silencieux) {
  if (!lieuPopup) return;
  const p = lieuPopup;
  lieuPopup = null;
  if (silencieux) p.off('close', surFermeturePopup);
  p.remove();
}

function surFermeturePopup() {
  lieuPopup = null;
  if (openLieuId) { openLieuId = null; syncURL(); }   // C5
}

/**
 * Ouvre la fiche d'un lieu. Remplace `bindPopup` : GL ne rattache pas de popup
 * à un symbole, c'est le clic sur la couche qui l'ouvre — et une seule à la fois.
 */
function ouvrirPopupLieu(lieu) {
  fermerPopupLieu(true);
  const pos = posDe(lieu);
  const root = buildPopupHTML(lieu);
  // Largeur fixée : la galerie s'accroche sur la largeur de la piste, qui doit
  // donc être stable (sinon le snap tombe entre deux photos).
  lieuPopup = new maplibregl.Popup({ maxWidth: '250px', offset: POPUP_OFFSET, className: 'popup-lieu' })
    .setLngLat([pos.lon, pos.lat])
    .setDOMContent(root)
    .addTo(map);
  lieuPopup.on('close', surFermeturePopup);

  openLieuId = lieu.id;                 // C5
  syncURL();
  setupGallery(root);
  loadNotation(lieu.id, root.querySelector('[data-notation]'));
  if (selectedRouteLine) loadEtape(lieu, root.querySelector('[data-etape]'));
  const btn = root.querySelector('[data-etape-btn]');
  if (btn) btn.addEventListener('click', () => toggleEtape(lieu, btn));
  setupCopyId(root.querySelector('[data-copy-id]'));
  signalPhotoNeed(lieu.id);
}

// --- Chargement par bbox des pseudo-aires OSM (potentiellement 50k+) ---
// Zoom à partir duquel on charge les lieux un par un ; en deçà, ce sont les
// agrégats (`loadClusters`) qui occupent le terrain. Relevé de 11 à 14 depuis
// que la base couvre l'Europe : à 8 km de côté (zoom 11) une cellule d'agrégat
// reste parfaitement lisible, alors qu'une bbox de ce zoom peut renvoyer
// plusieurs milliers de points sur une région dense. L'agrégation, elle, coûte
// 60 ms au zoom 11 et 10 ms au zoom 13.
const OSM_MIN_ZOOM = 14;
let lastOsmBbox = null;           // dernière emprise chargée (évite les refetch inutiles)
let osmAbort = null;              // requête bbox en vol, annulée par la suivante
// Délai d'attente avant d'interroger le serveur après un déplacement : le temps
// qu'une rafale de zoom/pan se termine, pour ne payer que la vue d'arrivée.
const AGG_DEBOUNCE = 300;

const bboxStr = (b) => [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()].map((x) => x.toFixed(5)).join(',');
const bboxContains = (o, b) =>
  o && b.getWest() >= o.w && b.getSouth() >= o.s && b.getEast() <= o.e && b.getNorth() <= o.n;

/* --- Témoin de chargement ------------------------------------------------ */
// Les lieux arrivent par requêtes successives (bbox, agrégats, couloir
// d'itinéraire) : sans témoin, une carte encore vide ne se distingue pas d'une
// carte sans rien à montrer. Un compteur plutôt qu'un booléen — plusieurs
// chargements se chevauchent (points + agrégats au franchissement du seuil de
// zoom) et le premier terminé éteindrait le témoin des autres.
// Le délai d'allumage évite le clignotement des réponses instantanées (cache).
const LOAD_DELAI = 200;
let chargesEnCours = 0;
let loadTimer = null;

function majTemoin() {
  const el = $('loadIndicator');
  if (!el) return;
  if (chargesEnCours > 0) {
    if (el.hidden && !loadTimer) loadTimer = setTimeout(() => { loadTimer = null; el.hidden = false; }, LOAD_DELAI);
  } else {
    clearTimeout(loadTimer); loadTimer = null;
    el.hidden = true;
  }
}
function debutCharge() { chargesEnCours++; majTemoin(); }
function finCharge() { chargesEnCours = Math.max(0, chargesEnCours - 1); majTemoin(); }

/** `fetch` JSON compté par le témoin ; `null` si la requête est abandonnée. */
async function fetchLieux(url, signal) {
  debutCharge();
  try {
    return await fetch(url, { signal }).then((r) => r.json());
  } finally {
    finCharge();
  }
}

/* --- Agrégats : les lieux hors pique-nique.info aux vues larges ----------- */
// En deçà d'OSM_MIN_ZOOM on ne peut pas charger les points (un million en base),
// mais on ne peut pas non plus ne rien montrer : hors de France et de Belgique,
// les seules zones couvertes par pique-nique.info, la carte était vide au moindre
// dézoom. Le serveur renvoie donc des COMPTES par cellule (`/api/lieux/clusters`)
// que l'on dessine comme des pastilles cliquables.
let lastAggKey = null;
let aggTimer = null;              // rafraîchissement différé (coalesce les rafales)
let aggAbort = null;              // requête en vol, annulée dès qu'une plus récente part

// Un agrégat porte la goutte bleue, la même que les amas de la source
// regroupée : un agrégat doit se lire comme un agrégat, où qu'il soit. Le compte
// va dans l'infobulle et non dans l'épingle — inscrit dessus, il fabriquait des
// pastilles de tailles inégales qui se chevauchaient et masquaient le fond.
const viderAgg = () => { if (couchesPretes) map.getSource('agg').setData(VIDE); };

/**
 * Aligne les agrégats sur l'état courant. Point d'entrée unique : le nettoyage
 * (trajet tracé, zoom repassé au-dessus du seuil) est immédiat, le chargement
 * est différé de `AGG_DEBOUNCE` et coalescé.
 *
 * Ce délai n'est pas un confort : au boot, la restauration de `?lat/lon/z`
 * passe par un `setView` animé qui ne publie le nouveau zoom qu'à la frame
 * suivante. Un appel immédiat partait donc sur la vue par défaut (France
 * entière au zoom 6) et le `moveend` de l'animation en déclenchait un second
 * sur la vue demandée — deux requêtes d'agrégats pour un seul chargement de
 * page, dont la première ne servait à rien. Même mécanique au zoom/dézoom
 * rapide, où chaque cran empilait sa requête.
 */
function syncClusters() {
  // Un trajet est tracé → PAS d'agrégats. Ils sont comptés côté serveur sur une
  // simple grille et n'ont aucune notion du couloir : ils afficheraient des
  // épingles à Orléans ou à Genève pour un Metz → Vareilles, exactement ce que
  // le filtre d'itinéraire sert à écarter. Les aires du trajet, elles, sont
  // chargées une par une par `loadOsmForRoute`, quel que soit le zoom.
  if (zoomEntier() >= OSM_MIN_ZOOM || selectedRouteLine) {
    cancelClusters();
    viderAgg();
    // La clé est remise à zéro même quand le groupe était déjà vide : sinon un
    // abandon (ci-dessous) laisse la clé de la vue courante en place et plus
    // rien ne se redessine quand le trajet est effacé.
    lastAggKey = null;
    return;
  }
  clearTimeout(aggTimer);
  aggTimer = setTimeout(loadClusters, AGG_DEBOUNCE);
}

/** Annule un rafraîchissement programmé et la requête éventuellement en vol. */
function cancelClusters() {
  clearTimeout(aggTimer);
  aggTimer = null;
  if (aggAbort) { aggAbort.abort(); aggAbort = null; }
}

/** Charge et dessine les agrégats de la vue (en deçà du zoom des points). */
async function loadClusters() {
  aggTimer = null;
  // Zoom ENTIER : le serveur arrondit de toute façon pour choisir la taille de
  // cellule, et le zoom continu de GL fabriquerait sinon une clé différente à
  // chaque cran de molette.
  const z = zoomEntier();
  if (z >= OSM_MIN_ZOOM || selectedRouteLine) { cancelClusters(); viderAgg(); lastAggKey = null; return; }
  const b = map.getBounds();
  const eq = [...activeEq].sort().join(',');
  // Les agrégats doivent suivre les MÊMES filtres que les épingles, sans quoi
  // ils annoncent des lieux que la carte n'affichera pas une fois zoomée.
  const note = noteFilter ? `&note_min=${noteFilter.min}&note_max=${noteFilter.max}` : '';
  // Aux zooms larges le serveur répond la grille du monde entier : la clé peut
  // ignorer l'emprise, donc se déplacer ne redéclenche aucune requête.
  const cle = `${z}|${eq}|${note}|${z <= 7 ? 'monde' : bboxStr(b)}`;
  if (cle === lastAggKey) return;
  lastAggKey = cle;
  // Une requête plus récente prend la main : la précédente est abandonnée pour
  // de bon (le serveur ne la calcule plus), pas seulement ignorée à l'arrivée.
  if (aggAbort) aggAbort.abort();
  const ctrl = aggAbort = new AbortController();

  const url = `/api/lieux/clusters?zoom=${z}&bbox=${bboxStr(b)}` +
    `&source=${LAZY_SOURCE_PARAM}${eq ? `&eq=${encodeURIComponent(eq)}` : ''}${note}`;
  try {
    const data = await fetchLieux(url, ctrl.signal);
    if (ctrl !== aggAbort) return;                   // doublée pendant l'attente
    aggAbort = null;
    // Le garde-fou du haut est testé AVANT l'attente : au boot, cet appel part
    // pendant que l'itinéraire de l'URL est encore chez OSRM, et l'effacement
    // fait par `updateMarkers()` à son arrivée serait annulé ici. On revalide
    // donc l'état après la réponse — trajet tracé ou zoom repassé au-dessus du
    // seuil, on jette la réponse.
    if (zoomEntier() >= OSM_MIN_ZOOM || selectedRouteLine) { lastAggKey = null; return; }
    if (!couchesPretes) { lastAggKey = null; return; }
    // Le clic (câblé sur la couche `agg`) zoome sur la cellule : c'est le seul
    // moyen d'atteindre les points, qui ne se chargent qu'à partir d'OSM_MIN_ZOOM.
    map.getSource('agg').setData({
      type: 'FeatureCollection',
      features: (data.clusters || []).map((c) => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [c.lon, c.lat] },
        properties: { tip: `${c.n.toLocaleString('fr')} lieux — cliquez pour zoomer` },
      })),
    });
  } catch (err) {
    // Une requête abandonnée n'est pas un échec : la suivante est déjà partie,
    // et c'est elle qui porte la clé courante — on ne touche donc à rien.
    if (ctrl.signal.aborted) return;
    console.warn('Chargement des agrégats échoué', err);
    lastAggKey = null;
  }
}

/** Charge les pseudo-aires OSM de la vue courante (au-delà du zoom seuil). */
async function loadOsmForView() {
  if (zoomEntier() < OSM_MIN_ZOOM) return;       // vue trop large : agrégats seuls
  const b = map.getBounds();
  if (bboxContains(lastOsmBbox, b)) return;      // déjà couvert par un chargement précédent
  lastOsmBbox = { w: b.getWest(), s: b.getSouth(), e: b.getEast(), n: b.getNorth() };
  // Même politique que les agrégats : la vue précédente n'intéresse plus
  // personne, sa requête est annulée plutôt que laissée courir.
  if (osmAbort) osmAbort.abort();
  const ctrl = osmAbort = new AbortController();
  try {
    const data = await fetchLieux(`/api/lieux?source=${LAZY_SOURCE_PARAM}&bbox=${bboxStr(b)}`, ctrl.signal);
    if (ctrl !== osmAbort) return;
    osmAbort = null;
    addLieux(data.lieux || []);
  } catch (err) {
    if (ctrl.signal.aborted) return;             // la requête suivante a pris la main
    console.warn('Chargement OSM (bbox) échoué', err);
    lastOsmBbox = null;                          // autorise un nouvel essai au prochain déplacement
  }
}
// Déclaré ici, après `AGG_DEBOUNCE` et `loadOsmForView` : `refreshView()` n'est
// appelé qu'au boot, mais cette ligne-ci s'exécute à l'évaluation du module.
const scheduleOsmForView = debounce(loadOsmForView, AGG_DEBOUNCE);

/** Charge les pseudo-aires OSM le long d'un itinéraire (couloir hors écran). */
async function loadOsmForRoute(line) {
  if (!line) return;
  const [w, s, e, n] = turf.bbox(line);
  const padLat = distKm / 111, padLon = distKm / 65;
  const bbox = [w - padLon, s - padLat, e + padLon, n + padLat].map((x) => x.toFixed(5)).join(',');
  try {
    const data = await fetchLieux(`/api/lieux?source=${LAZY_SOURCE_PARAM}&bbox=${bbox}`);
    if (addLieux(data.lieux || [])) { recomputeRouteCandidates(); updateMarkers(); }
  } catch (err) {
    console.warn('Chargement OSM (itinéraire) échoué', err);
  }
}

function passesFilters(lieu) {
  // Une étape choisie reste toujours visible (elle fait partie du trajet).
  if (isVia(lieu.id)) return true;
  // Aire de jeux OSM doublonnant une aire pique-nique.info : pas de 2e épingle.
  if (lieu.dupPicnic) return false;
  // Membre d'un groupe : c'est le meneur qui porte l'épingle, au barycentre.
  if (lieu.groupeMasque) return false;
  // Toggle « voir les lieux à proximité » : sur un trajet, ne garder que les étapes.
  if (selectedRouteLine && !showNearby) return false;
  // Équipements (AND) — test bon marché
  for (const eq of activeEq) {
    if (!lieu.equipements.includes(eq)) return false;
  }
  // Note — test bon marché
  if (noteFilter) {
    if (lieu.note_avg == null) return false;
    if (lieu.note_avg < noteFilter.min || lieu.note_avg > noteFilter.max) return false;
  }
  // Itinéraire (I10) : appartenance au couloir pré-calculé (O(1)), pas de
  // calcul turf par marker → les filtres d'attributs restent instantanés.
  if (routeCandidateIds && !routeCandidateIds.has(lieu.id)) return false;
  return true;
}

/**
 * Recalcule l'ensemble des lieux du couloir de l'itinéraire (à ≤ distKm de la
 * ligne). Coûteux mais appelé uniquement quand le trajet ou la distance
 * changent — jamais sur un simple toggle de filtre. Pré-filtre par
 * bounding-box + ligne simplifiée pour aller vite.
 */
function recomputeRouteCandidates() {
  if (!selectedRouteLine) { routeCandidateIds = null; return; }
  const ids = new Set();
  const line = simplifiedRouteLine || selectedRouteLine;
  const [minLon, minLat, maxLon, maxLat] = turf.bbox(line);
  const padLat = distKm / 111;           // ~ km par degré de latitude
  const padLon = distKm / 65;            // marge généreuse en longitude (France ~74)
  for (const l of lieux) {
    if (typeof l.lat !== 'number') continue;
    if (l.lon < minLon - padLon || l.lon > maxLon + padLon ||
        l.lat < minLat - padLat || l.lat > maxLat + padLat) continue; // rejet bbox bon marché
    if (turf.pointToLineDistance(turf.point([l.lon, l.lat]), line, { units: 'kilometers' }) <= distKm) {
      ids.add(l.id);
    }
  }
  routeCandidateIds = ids;
}

/**
 * Republie les épingles après un changement de filtre, d'étape ou de trajet.
 * La popup ouverte, elle, survit : GL ne la rattache à aucun symbole, donc
 * reconstruire la source ne la ferme pas — tout le va-et-vient de réouverture
 * qu'imposait markercluster (`pendingReopenId`, attente du rendu du marker)
 * disparaît avec Leaflet.
 */
function updateMarkers() {
  // Trajet tracé → épingles individuelles (le couloir a déjà réduit le nombre
  // d'aires) ; sinon regroupement classique.
  setClustering(!selectedRouteLine);
  rebuildPins();
  // Les agrégats suivent l'état du trajet : ils disparaissent dès qu'un
  // itinéraire est tracé et reviennent quand on l'efface. Sans cet appel, il
  // fallait attendre un déplacement de carte pour que ça se voie. L'effacement
  // est immédiat, seul le rechargement est différé.
  syncClusters();
}

/* --------------------------- Popup ------------------------------------- */
function buildPopupHTML(lieu) {
  const el = document.createElement('div');
  el.className = 'popup';

  const isOsm = isOsmLieu(lieu);
  const isPseudo = isPseudoLieu(lieu);
  const sv = `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${lieu.lat},${lieu.lon}`;

  // Lien « fiche » : OSM pour les pseudo-aires OSM, pique-nique.info pour les
  // aires du site. Les stations prix-carburants et les aires IGN n'ont pas de
  // page publique par objet → pas de lien (titre en texte simple).
  let detail = null;
  if (isOsm) {
    const t = { n: 'node', w: 'way', r: 'relation' }[lieu.id.charAt(4)] || 'node';
    detail = `https://www.openstreetmap.org/${t}/${lieu.id.slice(5)}`;
  } else if (!isPseudo) {
    detail = `https://www.pique-nique.info/AireDetail.php?lieu=${encodeURIComponent(lieu.id)}`;
  }

  const photo = galleryHTML(galleryItems(lieu));
  const eq = lieu.equipements && lieu.equipements.length
    ? `<div class="popup-eq">${lieu.equipements.join(', ')}</div>`
    : '';
  // Badge de provenance pour les pseudo-aires ; bloc notation réservé aux aires
  // pique-nique.info (les pseudo-aires n'ont pas d'avis).
  const badge = isPseudo && PSEUDO_META[lieu.kind]
    ? `<div class="popup-source">${PSEUDO_META[lieu.kind].label} · ${LAZY_SOURCES[lieu.source] || lieu.source}</div>`
    : '';
  const notation = isPseudo ? '' : '<div class="notation" data-notation>…</div>';
  // Bouton d'étape : uniquement quand un trajet est en cours (départ + arrivée).
  const etapeBtn = hasItinerary()
    ? `<button class="mini-btn etape-btn${isVia(lieu.id) ? ' on' : ''}" data-etape-btn>${etapeBtnLabel(lieu.id)}</button>`
    : '';

  // Barre de liens : Street View + la fiche à la source (pique-nique.info ou
  // OpenStreetMap), en boutons accolés portant le favicon de chaque service.
  // Sans fiche à la source (stations, aires IGN), seul Street View reste.
  const sourceIcon = isOsm
    ? { src: 'https://www.openstreetmap.org/favicon.ico', title: 'Voir sur OpenStreetMap' }
    : { src: 'https://www.pique-nique.info/favicon.ico', title: 'Voir la fiche sur pique-nique.info' };
  const detailLink = detail
    ? `<a class="addon-btn" href="${detail}" target="_blank" rel="noopener" title="${sourceIcon.title}">
        <img src="${sourceIcon.src}" alt="" width="16" height="16" />
      </a>`
    : '';
  // Copie de l'identifiant : c'est la clé qu'attendent les outils en ligne de
  // commande (`npm run grab -- --lieu=…`, data/coords-overrides.json…), et elle
  // n'est visible nulle part ailleurs dans l'interface.
  const idAttr = escapeHtml(String(lieu.id));
  const copyBtn = `<button class="addon-btn" data-copy-id="${idAttr}"
        title="Copier l'identifiant du lieu (${idAttr})" aria-label="Copier l'identifiant du lieu">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor"
             stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="9" y="9" width="12" height="12" rx="2"></rect>
          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
        </svg>
      </button>`;
  const links = `<div class="btn-addons popup-actions">
      <a class="addon-btn" href="${sv}" target="_blank" rel="noopener" title="Voir en Street View">
        <img src="https://maps.gstatic.com/favicon.ico" alt="Street View" width="16" height="16" />
      </a>
      ${detailLink}
      ${copyBtn}
    </div>`;

  el.innerHTML = `
    <div class="popup-title">${detail
      ? `<a href="${detail}" target="_blank" rel="noopener">${escapeHtml(nomAffiche(lieu))}</a>`
      : escapeHtml(nomAffiche(lieu))}</div>
    ${badge}
    ${photo}
    ${eq}
    ${links}
    <div class="popup-etape" data-etape hidden></div>
    ${etapeBtn}
    ${notation}
  `;
  return el;
}

/* --------------------------- Galerie de la fiche ----------------------- */
/**
 * Photos de la galerie, par ordre d'intérêt décroissant :
 *  1. les vues « niveau rue » (Panoramax/Mapillary) — cadrées sur le lieu et
 *     récentes, c'est la meilleure illustration quand elle existe ;
 *  2. les photos de la fiche d'origine ;
 *  3. la vue aérienne — toujours présente, donc jamais principale tant qu'une
 *     vraie photo du lieu est disponible.
 */
function galleryItems(lieu) {
  const views = lieu.photos_street && lieu.photos_street.length
    ? lieu.photos_street.map((p) => ({ src: p.url, credit: p.credit, provider: p.provider }))
    : (lieu.photo_street
      ? [{ src: lieu.photo_street, credit: lieu.photo_street_credit || 'Panoramax' }]
      : []);
  const isAerial = (v) => v.provider === 'aerien';

  return [
    ...views.filter((v) => !isAerial(v)),
    ...(lieu.photos || []).filter(Boolean).map((src) => ({ src, credit: 'pique-nique.info' })),
    ...views.filter(isAerial),
  ];
}

/** Carrousel : défilement horizontal avec accroche (une photo à la fois). */
function galleryHTML(items) {
  if (!items.length) return '';
  const slides = items.map((it) => `<figure class="pg-slide">` +
    `<img src="${escapeHtml(it.src)}" alt="" loading="lazy" />` +
    (it.credit ? `<figcaption>${escapeHtml(it.credit)}</figcaption>` : '') +
    `</figure>`).join('');
  const nav = items.length > 1
    ? `<button class="pg-nav pg-prev" data-pg="-1" aria-label="Photo précédente">‹</button>` +
      `<button class="pg-nav pg-next" data-pg="1" aria-label="Photo suivante">›</button>` +
      `<div class="pg-dots">${items.map((_, i) => `<span data-i="${i}"></span>`).join('')}</div>`
    : '';
  return `<div class="popup-gallery" data-gallery><div class="pg-track">${slides}</div>${nav}</div>`;
}

/** Branche flèches, pastilles et suivi de position sur une galerie ouverte. */
function setupGallery(root) {
  const g = root && root.querySelector('[data-gallery]');
  if (!g) return;
  const track = g.querySelector('.pg-track');
  const dots = [...g.querySelectorAll('.pg-dots span')];
  const prev = g.querySelector('.pg-prev');
  const next = g.querySelector('.pg-next');

  const paint = () => {
    const step = Math.max(1, track.clientWidth);
    const i = Math.round(track.scrollLeft / step);
    dots.forEach((d, k) => d.classList.toggle('on', k === i));
    if (prev) prev.disabled = i <= 0;
    if (next) next.disabled = i >= dots.length - 1;
  };
  const goTo = (px) => track.scrollTo({ left: px, behavior: 'smooth' });

  g.querySelectorAll('.pg-nav').forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation();
    goTo(track.scrollLeft + Number(b.dataset.pg) * track.clientWidth);
  }));
  dots.forEach((d) => d.addEventListener('click', (e) => {
    e.stopPropagation();
    goTo(Number(d.dataset.i) * track.clientWidth);
  }));
  // `scrollend` n'est pas partout : on débounce le scroll.
  track.addEventListener('scroll', () => {
    clearTimeout(track._pgT);
    track._pgT = setTimeout(paint, 60);
  });
  paint();
}

function escapeHtml(s) {
  return (s || '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// (l'ouverture d'une fiche est câblée dans `ouvrirPopupLieu`, plus haut : GL
// n'émet pas d'événement `popupopen` global, c'est nous qui ouvrons la popup.)

// Fiches déjà signalées dans cette session : rouvrir une popup ne doit pas
// re-solliciter le serveur.
const photoSignalled = new Set();

/**
 * Signale au serveur qu'une fiche vient d'être ouverte : il empile le lieu dans
 * la file Redis des photos, qu'un cron vide chaque minute. C'est le seul moyen
 * réaliste de photographier une base de 120 000 lieux — on ne traite que ce que
 * quelqu'un a réellement regardé. Silencieux et sans attente : la photo, si elle
 * arrive, sera là à la prochaine ouverture.
 */
function signalPhotoNeed(id) {
  if (photoSignalled.has(id)) return;
  photoSignalled.add(id);
  fetch(`/api/lieux/${encodeURIComponent(id)}/photos`, { method: 'POST' }).catch(() => {});
}

/**
 * Bouton « copier l'identifiant » d'une popup : coche verte ~1,4 s en retour,
 * l'icône d'origine étant restaurée ensuite (la popup peut rester ouverte).
 */
function setupCopyId(btn) {
  if (!btn) return;
  const original = btn.innerHTML;
  let restore = null;
  btn.addEventListener('click', async () => {
    const ok = await copyToClipboard(btn.dataset.copyId);
    clearTimeout(restore);
    btn.classList.toggle('copied', ok);
    btn.innerHTML = ok
      ? '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" ' +
        'stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
        '<polyline points="4 12 9 17 20 6"></polyline></svg>'
      : original;
    if (!ok) btn.title = 'Copie impossible — identifiant : ' + btn.dataset.copyId;
    restore = setTimeout(() => { btn.innerHTML = original; btn.classList.remove('copied'); }, 1400);
  });
}
// C6 — restauration du lieu ouvert au chargement. Plus d'attente du rendu :
// la fiche ne dépend plus d'un marker posé par le cluster, seulement du lieu.
async function restoreOpenLieu() {
  const id = initialParams.get('lieu');
  if (!id) return;
  let lieu = lieuById.get(id);
  // Lieu pas encore chargé : c'est le cas courant des pseudo-aires OSM, qui
  // n'arrivent que par bbox une fois la carte positionnée. On va chercher la
  // fiche pour pouvoir rouvrir la popup tout de suite.
  if (!lieu) {
    try {
      const res = await fetch(`/api/lieux/${encodeURIComponent(id)}`);
      if (res.ok) { addLieux([await res.json()]); lieu = lieuById.get(id); }
    } catch { /* hors ligne : on retentera au prochain chargement */ }
  }
  if (lieu) showLieu(id);
}

/* --------------------------- Notation ---------------------------------- */
async function loadNotation(id, node) {
  if (!node) return;
  try {
    const res = await fetch(`/api/lieux/${encodeURIComponent(id)}/notes`);
    renderNotation(node, id, await res.json());
  } catch {
    node.textContent = '';
  }
}
function starString(avg) {
  const full = Math.round(avg || 0);
  return '★'.repeat(full) + '☆'.repeat(5 - full);
}
function renderNotation(node, id, data) {
  const avg = data.average;
  const summary = avg == null
    ? 'pas encore d\'avis'
    : `${avg}/5 (${data.count} avis)`;
  node.innerHTML = `
    <div class="stars">${starString(avg)}</div>
    <div class="note-summary">${summary}</div>
    <div class="rate-stars" title="Votre note">
      ${[1, 2, 3, 4, 5].map((n) => `<span data-n="${n}">★</span>`).join('')}
    </div>`;
  const rate = node.querySelector('.rate-stars');
  const spans = [...rate.querySelectorAll('span')];
  const paint = (k) => spans.forEach((s, i) => s.classList.toggle('hot', i < k));
  spans.forEach((s) => {
    s.addEventListener('mouseenter', () => paint(Number(s.dataset.n)));
    s.addEventListener('click', () => vote(id, Number(s.dataset.n), node));
  });
  rate.addEventListener('mouseleave', () => paint(0));
}
async function vote(id, n, node) {
  try {
    const res = await fetch(`/api/lieux/${encodeURIComponent(id)}/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: n }),
    });
    const data = await res.json();
    renderNotation(node, id, data);
    // Met à jour le cache local pour le filtre note.
    const lieu = lieux.find((l) => l.id === id);
    if (lieu) { lieu.note_avg = data.average; lieu.note_count = data.count; }
  } catch (err) {
    console.error('vote échoué', err);
  }
}

/* --------------------------- Étape (OSRM) ------------------------------ */
async function loadEtape(lieu, node) {
  if (!node || !fromPt) return;
  node.hidden = false;
  const key = `${lieu.id}|${fromPt.lat},${fromPt.lon}|${travelMode}`;
  if (etapeCache.has(key)) { node.textContent = etapeCache.get(key); return; }
  node.textContent = '🚗 calcul de l\'étape…';
  const profile = travelMode === 'bike' ? 'cycling' : 'driving';
  const coords = `${fromPt.lon},${fromPt.lat};${lieu.lon},${lieu.lat}`;
  let data = await osrm(profile, coords);
  if (!data && profile !== 'driving') data = await osrm('driving', coords);
  if (!data || !data.routes?.length) { node.hidden = true; return; }
  const r = data.routes[0];
  const text = `Étape : ${fmtKm(r.distance)} · ${fmtDuration(r.duration * DURATION_FACTOR())} depuis le départ`;
  etapeCache.set(key, text);
  node.textContent = text;
}

/* --------------------------- Étapes du trajet -------------------------- */
// Un trajet « en cours » = un départ ET une arrivée renseignés.
const hasItinerary = () => !!(fromPt && toPt);
const isVia = (id) => viaLieux.some((v) => v.id === id);
// Signature du trajet (points + ordre) : sert à ne montrer les temps par tronçon
// que s'ils correspondent bien à la liste affichée (sinon ils sont périmés le
// temps qu'OSRM réponde).
const etapesKey = () =>
  [fromPt && coordStr(fromPt), ...viaLieux.map((v) => v.id), toPt && coordStr(toPt)].join('|');
// Le détour se mesure par rapport au trajet direct : sa signature ne dépend que
// des extrémités et du mode de déplacement.
const baseKey = () =>
  [fromPt && coordStr(fromPt), toPt && coordStr(toPt), travelMode].join('|');

/**
 * Trajet direct départ → arrivée (sans étape), mis en cache : il sert de
 * référence pour chiffrer le surcoût des étapes. Renvoie null si OSRM échoue.
 */
async function ensureBaseRoute() {
  if (!fromPt || !toPt) return null;
  if (baseRoute && baseRouteKey === baseKey()) return baseRoute;
  const profile = travelMode === 'bike' ? 'cycling' : 'driving';
  const coords = `${fromPt.lon},${fromPt.lat};${toPt.lon},${toPt.lat}`;
  let data = await osrm(profile, coords);
  if (!data && profile !== 'driving') data = await osrm('driving', coords);
  if (!data || !data.routes.length) return null;
  baseRoute = { distance: data.routes[0].distance, duration: data.routes[0].duration };
  baseRouteKey = baseKey();
  return baseRoute;
}
const etapeBtnLabel = (id) => (isVia(id) ? '➖ Retirer du trajet' : '➕ Ajouter au trajet');

/** Clic sur le bouton d'étape d'une popup : bascule l'appartenance au trajet. */
function toggleEtape(lieu, btn) {
  if (isVia(lieu.id)) removeEtape(lieu.id);
  else addEtape(lieu);
  if (btn) {
    btn.textContent = etapeBtnLabel(lieu.id);
    btn.classList.toggle('on', isVia(lieu.id));
  }
}

/**
 * Position d'insertion d'une nouvelle étape : on la place selon son avancement
 * le long du tracé courant (projection turf), pour que l'ordre proposé suive
 * naturellement le sens de la route. L'utilisateur peut ensuite réordonner.
 */
function insertIndexFor(entry) {
  const line = simplifiedRouteLine || selectedRouteLine;
  if (!line) return viaLieux.length;
  const locOf = (p) => turf.nearestPointOnLine(line, turf.point([p.lon, p.lat])).properties.location;
  const loc = locOf(entry);
  const idx = viaLieux.findIndex((v) => locOf(v) > loc);
  return idx === -1 ? viaLieux.length : idx;
}

function addEtape(lieu) {
  if (!hasItinerary() || isVia(lieu.id)) return;
  const entry = { id: lieu.id, nom: lieu.nom, lat: lieu.lat, lon: lieu.lon };
  viaLieux.splice(insertIndexFor(entry), 0, entry);
  applyEtapes();
}

function removeEtape(id) {
  const before = viaLieux.length;
  viaLieux = viaLieux.filter((v) => v.id !== id);
  if (viaLieux.length !== before) applyEtapes();
}

/**
 * Répercute un changement d'étapes : liste, pins numérotés, URL, puis recalcul
 * du trajet (distance/durée mises à jour) sans recadrer la carte.
 */
function applyEtapes() {
  renderEtapes();
  refreshEtapeIcons();
  etapeCache.clear();          // les distances « depuis le départ » changent
  updateMarkers();             // une étape reste visible même hors filtres
  syncURL();
  if (hasItinerary()) computeRoute({ fit: false });
}

/**
 * Repeint les épingles des étapes en goutte orange numérotée. L'icône est une
 * propriété de la donnée (`iconFor` lit `viaLieux`) : il suffit de republier.
 */
function refreshEtapeIcons() {
  rebuildPins();
}

/** Liste départ → étapes (réordonnables) → arrivée, sous les tracés proposés. */
function renderEtapes() {
  const box = $('etapesBox');
  if (!hasItinerary()) { box.hidden = true; return; }
  box.hidden = false;

  const short = (pt) => escapeHtml((pt.label || '').split(',')[0].trim() || '?');
  // Tronçons (départ→ét.1, …, dernière ét.→arrivée) : affichés seulement s'ils
  // proviennent bien du trajet listé ici.
  const legs = routeLegsKey === etapesKey() && routeLegs.length === viaLieux.length + 1
    ? routeLegs : null;
  const legRow = (i) => (legs
    ? `<li class="etape-leg">${fmtKm(legs[i].distance)} · ${fmtDuration(legs[i].duration * DURATION_FACTOR())}</li>`
    : '');

  const rows = [`<li class="etape-fixed">🚩<span class="etape-name">${short(fromPt)}</span></li>`];
  viaLieux.forEach((v, i) => {
    rows.push(legRow(i));
    rows.push(
      `<li class="etape-item" data-id="${escapeHtml(v.id)}" title="${escapeHtml(v.nom || v.id)}">` +
      `<span class="etape-grip">⠿</span><span class="etape-num">${i + 1}</span>` +
      `<span class="etape-name">${escapeHtml(v.nom || v.id)}</span>` +
      `<button class="etape-del" title="Retirer cette étape">×</button></li>`);
  });
  rows.push(legRow(viaLieux.length));
  rows.push(`<li class="etape-fixed">🏁<span class="etape-name">${short(toPt)}</span></li>`);

  const ul = $('etapeList');
  ul.innerHTML = rows.join('');
  renderEtapeRecap(legs ? routes[selectedRouteIndex] : null);
  $('etapesHint').textContent = viaLieux.length
    ? 'Glissez une étape pour changer l’ordre.'
    : 'Ajoutez une étape depuis la fiche d’un lieu (bouton ➕).';

  ul.querySelectorAll('.etape-item').forEach((li) => {
    li.querySelector('.etape-del').addEventListener('click', (ev) => {
      ev.stopPropagation();
      removeEtape(li.dataset.id);
    });
    li.addEventListener('pointerdown', (ev) => startEtapeDrag(ev, li));
  });
}

/**
 * Récapitulatif sous la liste : total du trajet choisi et, s'il y a des étapes,
 * le surcoût par rapport au trajet direct (`baseRoute`).
 * @param {object|null} route tracé sélectionné, ou null si les chiffres sont périmés
 */
function renderEtapeRecap(route) {
  const box = $('etapeRecap');
  if (!route) { box.hidden = true; return; }
  const f = DURATION_FACTOR();
  // Le total inclut l'arrêt forfaitaire à chaque étape : c'est le temps du
  // voyage, pas celui du volant — et c'est ce que racontent déjà les jalons.
  const pauses = (route.legs ? Math.max(0, route.legs.length - 1) : viaLieux.length) * PAUSE_ETAPE;
  let html = `<div class="recap-total">Total : ${fmtKm(route.distance)} · ${fmtDuration(route.duration * f + pauses)}` +
    (pauses ? ` <span class="recap-pause">dont ${fmtDuration(pauses)} d’arrêt</span>` : '') + '</div>';
  if (viaLieux.length && baseRoute && baseRouteKey === baseKey()) {
    const dKm = route.distance - baseRoute.distance;
    const dSec = (route.duration - baseRoute.duration) * f + pauses;
    const n = viaLieux.length;
    html += `<div class="recap-delta">${fmtDeltaKm(dKm)} · ${fmtDeltaDuration(dSec)} ` +
      `pour ${n > 1 ? `les ${n} étapes` : 'l’étape'} (trajet direct : ` +
      `${fmtKm(baseRoute.distance)} · ${fmtDuration(baseRoute.duration * f)})</div>`;
  }
  box.innerHTML = html;
  box.hidden = false;
}

/**
 * Glisser-déposer maison (pointer events → fonctionne à la souris ET au doigt,
 * contrairement au DnD HTML5). L'élément suit le curseur en `transform` et est
 * déplacé dans le DOM dès qu'il croise le milieu d'un voisin ; `startY` est
 * recalé du décalage de layout pour que le rendu ne saute pas.
 * Un appui sans déplacement vaut « clic » → recentrage sur l'étape.
 */
function startEtapeDrag(e, li) {
  if (e.button > 0 || e.target.closest('.etape-del')) return;
  const ul = li.parentElement;
  li.setPointerCapture(e.pointerId);
  li.classList.add('dragging');
  let startY = e.clientY;
  let lastY = e.clientY;
  let moved = false;

  const paint = () => { li.style.transform = `translateY(${lastY - startY}px)`; };

  const onMove = (ev) => {
    lastY = ev.clientY;
    if (Math.abs(lastY - startY) > 3) moved = true;
    paint();
    const rect = li.getBoundingClientRect();
    const mid = rect.top + rect.height / 2;
    for (const other of ul.querySelectorAll('.etape-item')) {
      if (other === li) continue;
      const r = other.getBoundingClientRect();
      const oMid = r.top + r.height / 2;
      const liIsAfter = !!(other.compareDocumentPosition(li) & Node.DOCUMENT_POSITION_FOLLOWING);
      if ((liIsAfter && mid < oMid) || (!liIsAfter && mid > oMid)) {
        const top0 = rect.top;
        ul.insertBefore(li, liIsAfter ? other : other.nextSibling);
        startY += li.getBoundingClientRect().top - top0;  // compense le saut de layout
        paint();
        break;
      }
    }
  };

  const onUp = () => {
    li.removeEventListener('pointermove', onMove);
    li.removeEventListener('pointerup', onUp);
    li.removeEventListener('pointercancel', onUp);
    li.classList.remove('dragging');
    li.style.transform = '';
    if (!moved) { renderEtapes(); focusEtape(li.dataset.id); return; }
    const order = [...ul.querySelectorAll('.etape-item')].map((n) => n.dataset.id);
    const changed = order.some((id, i) => !viaLieux[i] || viaLieux[i].id !== id);
    if (!changed) { renderEtapes(); return; }
    viaLieux = order.map((id) => viaLieux.find((v) => v.id === id)).filter(Boolean);
    applyEtapes();
  };

  li.addEventListener('pointermove', onMove);
  li.addEventListener('pointerup', onUp);
  li.addEventListener('pointercancel', onUp);
}

/** Recentre la carte sur une étape et ouvre sa popup (si son marker existe). */
function focusEtape(id) {
  const v = viaLieux.find((x) => x.id === id);
  showLieu(id, v && [v.lat, v.lon], 15);
}

/**
 * Restaure les étapes du permalink (?via=id1,id2) : un lieu déjà chargé est
 * repris tel quel, sinon on interroge /api/lieux/:id (les pseudo-aires OSM ne
 * sont chargées que par bbox) et on l'intègre à la carte.
 */
async function restoreVia(raw) {
  const ids = (raw || '').split(',').filter(Boolean);
  if (!ids.length) return;
  const items = await Promise.all(ids.map(async (id) => {
    const known = lieux.find((l) => l.id === id);
    if (known) return known;
    try {
      const res = await fetch(`/api/lieux/${encodeURIComponent(id)}`);
      if (!res.ok) return null;
      const item = await res.json();
      addLieux([item]);
      return item;
    } catch { return null; }
  }));
  viaLieux = items.filter(Boolean).map((l) => ({ id: l.id, nom: l.nom, lat: l.lat, lon: l.lon }));
}

/* --------------------------- Recherche --------------------------------- */
async function photonSearch(q) {
  try {
    const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&lang=fr&limit=8`;
    const d = await fetch(url).then((r) => r.json());
    return (d.features || [])
      .filter((f) => f.properties && f.properties.country === 'France')
      .slice(0, 5)
      .map((f) => ({
        type: 'city',
        lat: f.geometry.coordinates[1],
        lon: f.geometry.coordinates[0],
        label: photonLabel(f.properties),
      }));
  } catch { return []; }
}
function photonLabel(p) {
  const postcode = p.postcode ? String(p.postcode).split(';')[0] : null; // Photon peut en lister plusieurs
  const bits = [p.name, p.city && p.city !== p.name ? p.city : null, p.state, postcode];
  return bits.filter(Boolean).join(', ');
}
function localSearch(q) {
  const n = normaliser(q);
  return lieux
    // Un nom DÉRIVÉ (fabriqué à partir du toponyme voisin, `nom_source:'toponyme'`)
    // s'affiche mais ne se cherche pas : proposer « Table de pique-nique du Parc
    // de l'Arsenal » ferait chercher un lieu qui n'existe sous ce nom nulle part.
    .filter((l) => !l.dupPicnic && !l.groupeMasque && l.nom_source !== 'toponyme' &&
      normaliser(l.nom).includes(n))
    .slice(0, 5)
    .map((l) => ({ type: 'lieu', id: l.id, lat: l.lat, lon: l.lon, label: l.nom }));
}

// Reverse-geocoding (Nominatim) : retrouve un nom lisible depuis lat/lon.
async function reverseGeocode(lat, lon) {
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lon}` +
      `&format=json&zoom=12&accept-language=fr`;
    const d = await fetch(url).then((r) => r.json());
    if (!d) return null;
    const a = d.address || {};
    return a.city || a.town || a.village || a.municipality || a.county ||
      (d.display_name ? d.display_name.split(',')[0] : null);
  } catch { return null; }
}

// Résout le nom d'un point restauré en coordonnées seules, puis met à jour l'input,
// le résumé et le permalink (pour que le nom soit persistant aux rechargements suivants).
async function resolveLabel(pt, inputId) {
  const name = await reverseGeocode(pt.lat, pt.lon);
  if (!name) return;
  const wasCoord = pt.label === coordStr(pt);
  pt.label = name;
  if ($(inputId).value === '' || wasCoord || $(inputId).value === coordStr(pt)) {
    $(inputId).value = name;
  }
  if (!$('itinSummary').hidden) updateItinSummary();
  syncURL();
}

/**
 * Autocomplete générique sur un input. `includeLocal` ajoute les lieux locaux
 * (préfixe 🍽️). `onPick(item)` traite la sélection. `onFreeText(value)` gère la
 * validation clavier sans suggestion (S5), optionnel.
 */
function setupAutocomplete(input, suggEl, { includeLocal, onPick, onFreeText }) {
  let items = [];
  let active = -1;

  const close = () => { suggEl.classList.remove('open'); active = -1; };
  const render = () => {
    suggEl.innerHTML = items
      .map((it, i) => {
        const icon = it.type === 'lieu' ? '🍽️' : '🏙️';
        return `<li data-i="${i}" class="${i === active ? 'active' : ''}">${icon} ${escapeHtml(it.label)}</li>`;
      })
      .join('');
    suggEl.classList.toggle('open', items.length > 0);
    suggEl.querySelectorAll('li').forEach((li) => {
      li.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        pick(items[Number(li.dataset.i)]);
      });
    });
  };
  const pick = (it) => {
    if (!it) return;
    input.value = it.label;
    close();
    onPick(it);
  };

  const run = debounce(async (q) => {
    const parts = [];
    if (includeLocal) parts.push(...localSearch(q));
    parts.push(...(await photonSearch(q)));
    items = parts;
    active = -1;
    render();
  }, 300);

  input.addEventListener('input', () => {
    const q = input.value.trim();
    if (q.length < 2) { items = []; close(); return; }
    run(q);
  });

  input.addEventListener('keydown', (e) => {
    if (!suggEl.classList.contains('open') || !items.length) {
      if (e.key === 'Enter' && onFreeText) { e.preventDefault(); onFreeText(input.value.trim()); }
      return;
    }
    if (e.key === 'ArrowDown') { e.preventDefault(); active = (active + 1) % items.length; render(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); active = (active - 1 + items.length) % items.length; render(); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      if (active >= 0) pick(items[active]);
      else if (onFreeText) onFreeText(input.value.trim());
    } else if (e.key === 'Escape') { close(); }
  });

  input.addEventListener('blur', () => setTimeout(close, 150));
}

/* --- Recherche de lieu/ville (mode Lieu) --- */
setupAutocomplete($('searchInput'), $('searchSuggestions'), {
  includeLocal: true,
  onPick: (it) => {
    if (it.type === 'lieu' && lieuById.has(it.id)) { showLieu(it.id, [it.lat, it.lon], 14); return; }
    // Ville (ou lieu introuvable) : recentre + popup avec bouton itinéraire (S4).
    setVue(it.lat, it.lon, 14);
    openCityPopup(it);
  },
  onFreeText: (q) => validateFreeText(q),  // S5
});

// S5 — validation clavier sans suggestion.
async function validateFreeText(q) {
  if (!q) return;
  const local = localSearch(q)[0];
  if (local) { showLieu(local.id, [local.lat, local.lon], 15); return; }
  // Repli Nominatim. PAS de `countrycodes` : la carte couvre l'Europe, et un
  // filtre France faisait répondre « Ville non trouvée » sur Esch-sur-Sûre.
  // `viewbox` (sans `bounded`) privilégie simplement ce que l'utilisateur
  // regarde, sans exclure le reste.
  try {
    const b = map.getBounds();
    const vb = [b.getWest(), b.getNorth(), b.getEast(), b.getSouth()].map((n) => n.toFixed(4)).join(',');
    const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}` +
      `&format=json&limit=1&viewbox=${vb}`;
    const d = await fetch(url).then((r) => r.json());
    if (d && d.length) {
      const lat = parseFloat(d[0].lat), lon = parseFloat(d[0].lon);
      setVue(lat, lon, 13);
      openCityPopup({ lat, lon, label: d[0].display_name });
      return;
    }
  } catch { /* ignore */ }
  alert('Ville non trouvée');
}

// S4 — popup au point avec « Itinéraire depuis ici ».
let cityPopup = null;
function openCityPopup(it) {
  const el = document.createElement('div');
  el.innerHTML = `<div class="popup-title">${escapeHtml(it.label)}</div>
    <button class="pop-itin mini-btn" style="margin-top:6px">🧭 Itinéraire depuis ici</button>`;
  fermerPopupVille();
  cityPopup = new maplibregl.Popup({ maxWidth: '220px', offset: 12 })
    .setLngLat([it.lon, it.lat]).setDOMContent(el).addTo(map);
  cityPopup.on('close', () => { cityPopup = null; });
  el.querySelector('.pop-itin').addEventListener('click', () => {
    switchMode('itineraire');
    setDeparture({ lat: it.lat, lon: it.lon, label: it.label });
    fermerPopupVille();
  });
}
function fermerPopupVille() { if (cityPopup) { cityPopup.remove(); cityPopup = null; } }

/* --------------------------- Départ / Arrivée -------------------------- */
setupAutocomplete($('fromInput'), $('fromSuggestions'), {
  includeLocal: false,
  onPick: (it) => setDeparture({ lat: it.lat, lon: it.lon, label: it.label }),
});
setupAutocomplete($('toInput'), $('toSuggestions'), {
  includeLocal: false,
  onPick: (it) => { toPt = { lat: it.lat, lon: it.lon, label: it.label }; syncURL(); },
});

function setDeparture(pt) {
  fromPt = pt;
  $('fromInput').value = pt.label;
  syncURL();
}

// I2 — swap départ / arrivée.
$('btnSwap').addEventListener('click', () => {
  const a = fromPt, b = toPt;
  fromPt = b; toPt = a;
  $('fromInput').value = b ? b.label : '';
  $('toInput').value = a ? a.label : '';
  viaLieux.reverse();          // le trajet est parcouru en sens inverse
  renderEtapes();
  refreshEtapeIcons();
  if (fromPt && toPt) computeRoute(); else syncURL();
});

// Boutons × (clear) : vident l'input associé et l'état correspondant.
document.querySelectorAll('.clear-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = $(btn.dataset.clear);
    target.value = '';
    if (target.id === 'fromInput') fromPt = null;
    if (target.id === 'toInput') toPt = null;
    if (target.id === 'searchInput') fermerPopupVille(); // « vide » la carte du popup de recherche
    const sugg = target.parentElement.querySelector('.suggestions');
    if (sugg) sugg.classList.remove('open');
    target.focus();
    renderEtapes();   // plus de départ/arrivée → la liste d'étapes se replie
    syncURL();
  });
});

// I4 — mode voiture/vélo : recalcule si départ + arrivée.
document.querySelectorAll('input[name="travelMode"]').forEach((r) => {
  r.addEventListener('change', () => {
    travelMode = document.querySelector('input[name="travelMode"]:checked').value;
    updateMapsLink();
    if (fromPt && toPt) computeRoute(); else syncURL();
  });
});

// I5 — révèle les champs heure.
$('toggleTime').addEventListener('click', (e) => {
  e.preventDefault();
  $('timeFields').hidden = !$('timeFields').hidden;
  // Masquer le champ, c'est renoncer à l'heure de départ : les jalons repassent
  // au temps écoulé (et inversement), et le résumé perd sa mention.
  onTimeChange();
});
$('startTime').addEventListener('change', onTimeChange);
function onTimeChange() {
  // L'heure de départ ne sert plus qu'à dater les jalons du trajet (« il sera
  // 12:00 ici ») et à compléter le résumé replié : rien à refiltrer.
  if (routes.length) renderHourMarks(routes[selectedRouteIndex]);
  updateItinSummary();
  syncURL();
}

// Toggle « voir les lieux à proximité » : off → seules les étapes restent visibles.
$('toggleNearby').addEventListener('change', () => {
  showNearby = $('toggleNearby').checked;
  updateMarkers();
  syncURL();
});

// I6 — slider distance.
$('distSlider').addEventListener('input', () => {
  distKm = Number($('distSlider').value);
  updateDistLabel();
  recomputeRouteCandidates();
  updateMarkers();
  syncURL();
});
function updateDistLabel() {
  $('distLabel').textContent = `Aires à moins de ${distKm} km`;
}

// I7 — bouton itinéraire.
$('btnRoute').addEventListener('click', () => {
  if (!fromPt || !toPt) { alert('Renseignez un départ et une arrivée.'); return; }
  computeRoute();
});

/* --------------------------- OSRM -------------------------------------- */
async function osrm(profile, coords) {
  try {
    // `annotations=duration` : la durée de CHAQUE segment de la géométrie, ce qui
    // donne la vitesse réelle tronçon par tronçon (autoroute vs départementale)
    // et permet de poser les jalons horaires au bon endroit. +18 % de charge utile
    // sur un Vareilles → Le Conquet (409 → 483 ko), le seul prix à payer.
    const url = `https://router.project-osrm.org/route/v1/${profile}/${coords}` +
      `?overview=full&geometries=geojson&alternatives=true&steps=false&annotations=duration`;
    const res = await fetch(url);
    if (!res.ok) return null;
    const d = await res.json();
    return d.code === 'Ok' ? d : null;
  } catch { return null; }
}

/**
 * Calcule le trajet départ → étapes → arrivée. `fit` recadre la carte sur le
 * tracé (recherche initiale) ; on l'évite lors d'un simple ajout/réordonnancement
 * d'étape, pour ne pas déplacer la vue sous les pieds de l'utilisateur.
 */
async function computeRoute({ fit = true } = {}) {
  if (!fromPt || !toPt) return;
  const btn = $('btnRoute');
  setBtnLoading(btn, true);
  const profile = travelMode === 'bike' ? 'cycling' : 'driving';
  // Waypoints OSRM : les étapes s'intercalent dans l'ordre de la liste.
  const coords = [fromPt, ...viaLieux, toPt].map((p) => `${p.lon},${p.lat}`).join(';');
  let data = await osrm(profile, coords);
  if (!data && profile !== 'driving') data = await osrm('driving', coords);
  setBtnLoading(btn, false);
  if (!data || !data.routes.length) { alert('Itinéraire introuvable.'); return; }

  routes = data.routes;
  // Alternative à retenir : celle du permalink au premier calcul, sinon la 1re.
  // (OSRM ne renvoie plus d'alternative dès qu'il y a des étapes → index 0.)
  const idx = pendingRouteIndex != null && routes[pendingRouteIndex] ? pendingRouteIndex : 0;
  pendingRouteIndex = null;
  selectedRouteIndex = idx;
  // Sans étape, le tracé retenu EST le trajet direct : il sert de référence
  // (évite un second appel OSRM au premier ajout d'étape).
  if (!viaLieux.length) {
    baseRoute = { distance: routes[idx].distance, duration: routes[idx].duration };
    baseRouteKey = baseKey();
  }
  drawRoutes();
  renderRouteList();
  selectRoute(idx, fit);
  updateMapsLink();
  etapeCache.clear();   // (la liste d'étapes est redessinée par selectRoute)
  collapseItinForm();   // réduit le formulaire en résumé + crayon
  syncURL();
  // Référence du détour : calculée en arrière-plan, puis récap rafraîchi.
  if (viaLieux.length && (await ensureBaseRoute())) renderEtapes();
}

/* --------------------------- Résumé / édition itinéraire --------------- */
function updateItinSummary() {
  const shortLabel = (pt) => (pt ? pt.label.split(',')[0].trim() : '?');
  $('summaryRoute').textContent = `${shortLabel(fromPt)} → ${shortLabel(toPt)}`;
  const modeLabel = travelMode === 'bike' ? '🚲 Vélo' : '🚗 Voiture';
  let sub = `${modeLabel} · aires à moins de ${distKm} km`;
  if (viaLieux.length) sub += ` · ${viaLieux.length} étape${viaLieux.length > 1 ? 's' : ''}`;
  // L'heure de départ est ce qui date les jalons du tracé : elle doit rester
  // lisible une fois le formulaire replié, sans quoi les pastilles « 12:00 »
  // n'ont plus d'origine affichée nulle part.
  if (departMinutes() != null) sub += ` · départ ${$('startTime').value}`;
  $('summarySub').textContent = sub;
}
function collapseItinForm() {
  updateItinSummary();
  $('itinForm').hidden = true;
  $('itinSummary').hidden = false;
}
function expandItinForm() {
  $('itinSummary').hidden = true;
  $('itinForm').hidden = false;
}
$('btnEditItin').addEventListener('click', expandItinForm);

// Efface l'itinéraire en cours et « vide » la carte (retire le tracé, les
// jalons horaires, le filtre couloir) → toutes les aires réapparaissent.
function clearItinerary() {
  fromPt = null; toPt = null;
  $('fromInput').value = ''; $('toInput').value = '';
  viaLieux = [];
  routeLegs = []; routeLegsKey = '';
  baseRoute = null; baseRouteKey = '';
  refreshEtapeIcons();   // rend leurs pins d'origine aux anciennes étapes
  renderEtapes();        // masque la liste (plus de trajet)
  effacerTraces();
  effacerJalons();
  routes = [];
  selectedRouteIndex = 0;
  selectedRouteLine = null;
  simplifiedRouteLine = null;
  routeCandidateIds = null;
  etapeCache.clear();
  $('routeList').innerHTML = '';
  updateEndpointMarkers();   // retire le rond de départ et le drapeau d'arrivée
  $('itinActions').hidden = true;
  $('shareResult').hidden = true;
  // Le trajet effacé, le lien court existant ne doit plus être réutilisé : un
  // nouveau partage créera un nouveau code (l'ancien garde son contenu).
  shareId = null; shareToken = null; lastPushedQuery = null; shareMode = 'lecture';
  expandItinForm();   // repli du résumé → formulaire vide
  updateMarkers();    // plus de filtre couloir : toutes les aires réapparaissent
  syncURL();
}
$('btnClearItin').addEventListener('click', clearItinerary);

/* --------------------------- Chronologie du trajet --------------------- */
// Une étiquette posée sur le tracé à chaque heure de voyage : « 1 h », « 2 h »…
// ou l'heure qu'il sera dès qu'une heure de départ est renseignée.
// Le placement suit la durée réelle de chaque segment (`annotation.duration`) et
// non la distance : deux heures de nationale ne couvrent pas la même longueur
// que deux heures d'autoroute. Mesuré sur un Vareilles → Le Conquet, la première
// heure fait 68 km et la sixième 96 ; un jalon posé au prorata des kilomètres
// tombait 21 km trop loin dès la première heure.
// Les jalons restent des marqueurs DOM : ils sont une poignée, portent du texte
// de longueur variable (« 10 h ») et se recentrent en CSS — un symbole GL
// demanderait un serveur de glyphes pour rien.
let hourMarkers = [];
const effacerJalons = () => { hourMarkers.forEach((m) => m.remove()); hourMarkers = []; };
const HEURE = 3600;
// Arrêt forfaitaire à chaque étape : on ne fait pas que passer devant un lieu de
// pique-nique, on s'y arrête. Sans ce décompte, tous les jalons postérieurs à
// une étape annonceraient une demi-heure trop tôt.
const PAUSE_ETAPE = 30 * 60;

/** Heure de départ saisie (minutes depuis minuit), ou null. */
function departMinutes() {
  return !$('timeFields').hidden && $('startTime').value ? toMin($('startTime').value) : null;
}
/** Secondes depuis minuit → « HH:MM » (le lendemain repasse à 00:00). */
function fmtHeure(sec) {
  const m = Math.round(sec / 60) % (24 * 60);
  return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
}

/**
 * Chronologie du tracé : à chaque instant du voyage (temps AFFICHÉ, facteur
 * `DURATION_FACTOR` et pauses compris) correspond une position sur la ligne.
 * `cum[i]` est l'instant d'arrivée au point i ; une pause s'écoule *avant* de
 * quitter le point (d'où la soustraction dans `at`), sinon elle serait étalée le
 * long du segment suivant et l'étape défilerait pendant l'arrêt.
 * @returns {{total:number, at:(sec:number)=>{lat:number,lon:number}}|null}
 */
function routeChrono(route) {
  const coords = route?.geometry?.coordinates || [];
  const legs = route?.legs || [];
  if (coords.length < 2) return null;
  const roule = route.duration * DURATION_FACTOR();

  // Poids de chaque segment de la géométrie. `annotation.duration` donne la
  // vitesse réelle tronçon par tronçon ; les legs se suivent en partageant leur
  // point de jonction (nœuds = annotation + 1), donc la concaténation s'aligne
  // exactement sur `coords`. À défaut d'annotations : la longueur, c'est-à-dire
  // une vitesse constante.
  const annote = legs.length > 0 && legs.every((l) => l.annotation?.duration);
  let poids = [];
  if (annote) for (const l of legs) poids = poids.concat(l.annotation.duration);
  if (poids.length !== coords.length - 1) {
    poids = coords.slice(1).map((c, i) => Math.hypot(c[0] - coords[i][0], c[1] - coords[i][1]));
  }
  // La somme des segments est un peu inférieure à `route.duration` (pénalités de
  // virage et de waypoint, comptées hors segment) : on la remet à l'échelle du
  // total annoncé, sans quoi le dernier jalon dériverait de quelques kilomètres.
  const somme = poids.reduce((a, b) => a + b, 0);
  const echelle = somme > 0 ? roule / somme : 0;

  const arrets = indexEtapes(legs, poids, annote && poids.length === coords.length - 1);
  const cum = new Float64Array(coords.length);
  for (let i = 0; i < coords.length - 1; i++) {
    cum[i + 1] = cum[i] + (arrets.has(i) ? PAUSE_ETAPE : 0) + poids[i] * echelle;
  }
  const total = cum[coords.length - 1];

  const pointAt = (i, t) => ({ lat: coords[i][1] + (coords[i + 1][1] - coords[i][1]) * t,
                               lon: coords[i][0] + (coords[i + 1][0] - coords[i][0]) * t });
  return {
    total,
    pauses: arrets.size * PAUSE_ETAPE,
    at(sec) {
      const n = coords.length;
      if (!(sec > 0)) return { lat: coords[0][1], lon: coords[0][0] };
      if (sec >= total) return { lat: coords[n - 1][1], lon: coords[n - 1][0] };
      let lo = 0, hi = n - 1;
      while (lo + 1 < hi) { const m = (lo + hi) >> 1; if (cum[m] <= sec) lo = m; else hi = m; }
      const pause = arrets.has(lo) ? PAUSE_ETAPE : 0;
      const roulage = cum[lo + 1] - cum[lo] - pause;
      // Pendant la pause on reste sur place (fraction 0), puis on repart.
      const t = roulage > 0 ? Math.min(1, Math.max(0, (sec - cum[lo] - pause) / roulage)) : 0;
      return pointAt(lo, t);
    },
  };
}

/** Index, dans la géométrie, des points où se trouve une étape (fin de leg). */
function indexEtapes(legs, poids, annote) {
  const idx = new Set();
  if (legs.length < 2) return idx;
  if (annote) {
    let off = 0;
    for (let k = 0; k < legs.length - 1; k++) { off += legs[k].annotation.duration.length; idx.add(off); }
    return idx;
  }
  // Repli sans annotations : l'étape est placée au prorata des longueurs de leg.
  const total = poids.reduce((a, b) => a + b, 0);
  const distTot = legs.reduce((s, l) => s + l.distance, 0) || 1;
  const seuils = [];
  let acc = 0;
  for (let k = 0; k < legs.length - 1; k++) { acc += legs[k].distance; seuils.push((acc / distTot) * total); }
  let cumul = 0, k = 0;
  for (let i = 0; i < poids.length && k < seuils.length; i++) {
    cumul += poids[i];
    if (cumul >= seuils[k]) { idx.add(i + 1); k++; }
  }
  return idx;
}

function renderHourMarks(route) {
  effacerJalons();
  if (!route) return;
  const ch = routeChrono(route);
  if (!ch || ch.total < HEURE) return;
  const depart = departMinutes();
  for (let t = HEURE; t < ch.total; t += HEURE) {
    const p = ch.at(t);
    // Heure de départ connue → l'heure qu'il sera ; sinon le temps écoulé.
    const texte = depart == null ? `${t / HEURE} h` : fmtHeure(depart * 60 + t);
    // Non interactif (`pointer-events` neutralisé en CSS) : un clic doit
    // continuer d'atteindre le tracé (qui change d'alternative) ou la carte,
    // jamais l'étiquette.
    hourMarkers.push(new maplibregl.Marker({
      element: elementMarqueur(`<div class="hour-pill">${texte}</div>`, 'hour-mark'),
      anchor: 'center',
    }).setLngLat([p.lon, p.lat]).addTo(map));
  }
}

/** Publie les tracés dans la source `routes` (un trait par alternative). */
function drawRoutes() {
  if (!couchesPretes) return;
  map.getSource('routes').setData({
    type: 'FeatureCollection',
    features: routes.map((r, i) => ({
      type: 'Feature',
      geometry: r.geometry,
      properties: { idx: i, sel: i === selectedRouteIndex },
    })),
  });
}
const effacerTraces = () => { if (couchesPretes) map.getSource('routes').setData(VIDE); };

function renderRouteList() {
  const ul = $('routeList');
  const f = DURATION_FACTOR();
  ul.innerHTML = routes
    .map((r, i) => `<li data-i="${i}" class="${i === selectedRouteIndex ? 'active' : ''}">
        <span>${fmtKm(r.distance)}</span><span>${fmtDuration(r.duration * f)}</span></li>`)
    .join('');
  ul.querySelectorAll('li').forEach((li) =>
    li.addEventListener('click', () => selectRoute(Number(li.dataset.i), false)));
}

function selectRoute(i, fit) {
  selectedRouteIndex = i;
  drawRoutes();              // l'opacité se lit sur la donnée (`sel`)
  const r = routes[i];
  // Détail par tronçon (un leg entre chaque waypoint) → temps/distance d'étape à étape.
  routeLegs = r.legs || [];
  routeLegsKey = etapesKey();
  renderEtapes();
  selectedRouteLine = turf.lineString(r.geometry.coordinates);
  renderHourMarks(r);        // jalons « 1 h, 2 h… » de l'alternative retenue
  updateEndpointMarkers();   // (après selectedRouteLine, dont il dépend)
  // Ligne simplifiée (tolérance ~0.003° ≈ 300 m) : divise par ~10-50 le nombre de
  // segments, donc autant le coût de pointToLineDistance, sans fausser un filtre ≥ 5 km.
  simplifiedRouteLine = turf.simplify(selectedRouteLine, { tolerance: 0.003, highQuality: false });
  if (fit) {
    const [w, s, e, n] = turf.bbox(selectedRouteLine);
    map.fitBounds([[w, s], [e, n]], { padding: 40, animate: false });
  }
  renderRouteList();
  recomputeRouteCandidates();
  updateMarkers();
  syncURL();   // l'alternative choisie fait partie de l'état partageable
  // Charge les pseudo-aires OSM du couloir (souvent hors écran) puis recalcule.
  loadOsmForRoute(selectedRouteLine);
}

// I9 — lien Google Maps directions.
function updateMapsLink() {
  const link = $('mapsLink');
  // Les deux boutons accolés (Maps + partage) apparaissent/disparaissent ensemble.
  $('itinActions').hidden = !(fromPt && toPt);
  if (!fromPt || !toPt) { $('shareResult').hidden = true; return; }
  const tm = travelMode === 'bike' ? 'bicycling' : 'driving';
  // Les étapes deviennent les `waypoints` Google Maps (mêmes ordre et sens).
  const via = viaLieux.length
    ? '&waypoints=' + encodeURIComponent(viaLieux.map((v) => `${v.lat},${v.lon}`).join('|'))
    : '';
  link.href = `https://www.google.com/maps/dir/?api=1` +
    `&origin=${fromPt.lat},${fromPt.lon}&destination=${toPt.lat},${toPt.lon}${via}&travelmode=${tm}`;
}
$('btnShare').addEventListener('click', shareItinerary);
// Bascule lecture / modification : le code court existe déjà à ce stade (le
// bloc n'est visible qu'après un partage), il n'y a que le lien à recomposer.
on('shareRead', 'click', () => { shareMode = 'lecture'; showShareLink(); });
on('shareWrite', 'click', () => { shareMode = 'edition'; showShareLink(); });

/* --------------------------- Feuille de route (impression) ------------- */
/**
 * Télécharge la feuille de route PDF. Le rendu est fait par le serveur
 * (`POST /api/print/itineraire`) : c'est lui qui assemble les tuiles du fond de
 * carte, va chercher les photos des étapes et compose le document — impossible
 * à faire proprement dans le navigateur sans dépendance lourde.
 *
 * On n'envoie que la géométrie (simplifiée, pour ne pas expédier 10 000 points),
 * les tronçons et les IDS des étapes : le serveur relit les fiches en base.
 */
async function printItinerary() {
  if (!fromPt || !toPt || !routes.length) {
    alert('Calculez d\'abord un itinéraire.');
    return;
  }
  const btn = $('btnPrint');
  btn.classList.add('loading');
  try {
    const route = routes[selectedRouteIndex];
    const line = turf.lineString(route.geometry.coordinates);
    const simplified = turf.simplify(line, { tolerance: 0.0015, highQuality: false });
    const legsOk = routeLegsKey === etapesKey() && routeLegs.length === viaLieux.length + 1;
    // Le titre du PDF pointe sur le lien court : l'imprimer, c'est le solliciter.
    const shareUrl = await ensureShareLink().catch(() => null);

    const res = await fetch('/api/print/itineraire', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: fromPt,
        to: toPt,
        etapes: viaLieux.map((v) => v.id),
        route: {
          distance: route.distance,
          duration: route.duration,
          coordinates: simplified.geometry.coordinates,
        },
        legs: legsOk ? routeLegs.map((l) => ({ distance: l.distance, duration: l.duration })) : [],
        base: viaLieux.length && baseRoute && baseRouteKey === baseKey() ? baseRoute : null,
        mode: travelMode,
        style: styleId(currentBaseName),
        durationFactor: DURATION_FACTOR(),
        shareUrl,
      }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const blob = await res.blob();
    const name = (res.headers.get('Content-Disposition') || '').match(/filename="([^"]+)"/);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name ? name[1] : 'feuille-de-route.pdf';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  } catch (err) {
    console.error('impression échouée', err);
    alert('Génération du PDF impossible pour le moment.');
  } finally {
    btn.classList.remove('loading');
  }
}
$('btnPrint').addEventListener('click', printItinerary);

/* --------------------------- Panneau réduit ---------------------------- */
// Le panneau de recherche mange la carte : dès qu'on la manipule (doigt sur
// petit écran, déplacement à la souris sur grand), il se réduit à une card
// minuscule — onglet actif + résumé de ce qui est cherché + invite à la rouvrir.
// Le comportement était mobile seul ; il vaut désormais partout, la carte étant
// l'objet de la page à toute largeur. Reste la différence d'amorce : sur petit
// écran on démarre réduit, ailleurs le panneau s'ouvre et ne se referme qu'au
// premier geste sur la carte (ou par le bouton dédié).
const isMobileLayout = () => window.matchMedia('(max-width: 640px)').matches;
// Pointeur fin = souris : « cliquez » plutôt que « touchez » dans l'invite.
const isTouchLayout = () => window.matchMedia('(hover: none)').matches;
let panelCollapsed = false;

function miniSummaryText() {
  const short = (pt) => pt.label.split(',')[0].trim();
  if (searchMode === 'itineraire') {
    if (fromPt && toPt) return `${short(fromPt)} → ${short(toPt)}`;
    if (fromPt) return `Départ : ${short(fromPt)}`;
    if (toPt) return `Arrivée : ${short(toPt)}`;
    return 'Aucun itinéraire défini';
  }
  return $('searchInput').value.trim() || 'Aucune recherche';
}

function updateMiniPanel() {
  $('miniTitle').textContent = searchMode === 'itineraire' ? '🧭 Itinéraire' : '🔍 Lieu';
  $('miniSummary').textContent = miniSummaryText();
  $('miniCta').textContent = `${isTouchLayout() ? 'Touchez' : 'Cliquez'} pour rouvrir la recherche`;
}

function setPanelCollapsed(on) {
  if (on === panelCollapsed) return;
  panelCollapsed = on;
  if (on) updateMiniPanel();
  $('panelMini').hidden = !on;
  $('searchPanel').classList.toggle('collapsed', on);
  $('rightStack').classList.toggle('collapsed', on);
}

$('panelMini').addEventListener('click', () => setPanelCollapsed(false));
// Réduction à la demande : le geste sur la carte n'est pas toujours celui qu'on
// veut faire pour dégager la vue (lire ce qu'il y a dessous, faire une capture).
$('btnCollapsePanel').addEventListener('click', () => setPanelCollapsed(true));
// `touchstart` couvre le simple appui comme le début d'un déplacement ; le
// `dragstart` Leaflet rattrape les gestes qui démarrent sur un contrôle et
// porte, à la souris, le déplacement de la carte. Toujours PAS `movestart` :
// il se déclenche aussi sur un `setView` programmé (recherche, fitBounds), qui
// replierait le panneau sans le moindre geste de l'utilisateur.
map.getContainer().addEventListener('touchstart', () => setPanelCollapsed(true), { passive: true });
map.on('dragstart', () => setPanelCollapsed(true));

/* --------------------------- Mode panneau ------------------------------ */
function switchMode(mode) {
  // Revenir à la recherche de lieu efface l'itinéraire. Sinon le filtre couloir
  // (et le toggle « lieux à proximité ») resteraient actifs depuis un panneau
  // qui ne les montre plus : la carte paraîtrait vide, sans moyen de revenir.
  if (mode === 'lieu' && !booting && (fromPt || toPt || selectedRouteLine)) clearItinerary();
  // Un changement de mode déclenché depuis la carte (« Itinéraire depuis ici »)
  // n'a d'intérêt que si le panneau est déplié.
  if (!booting) setPanelCollapsed(false);
  searchMode = mode;
  $('panelLieu').hidden = mode !== 'lieu';
  $('panelItineraire').hidden = mode !== 'itineraire';
  $('tabLieu').classList.toggle('active', mode === 'lieu');
  $('tabItineraire').classList.toggle('active', mode === 'itineraire');
  localStorage.setItem('search-mode', mode);
  syncURL();
}
$('tabLieu').addEventListener('click', () => switchMode('lieu'));
$('tabItineraire').addEventListener('click', () => switchMode('itineraire'));

/* --------------------------- Filtre note (popover) --------------------- */
const notePop = () => $('notePop');
function setNotePop(open) {
  notePop().hidden = open === undefined ? !notePop().hidden : !open;
}
$('btnNote').addEventListener('click', (e) => {
  e.stopPropagation();
  if (noteFilter) { $('noteMin').value = noteFilter.min; $('noteMax').value = noteFilter.max; }
  setNotePop();
});
$('noteApply').addEventListener('click', () => {
  let min = Number($('noteMin').value);
  let max = Number($('noteMax').value);
  if (min > max) { const t = min; min = max; max = t; }        // N2 — réordonne
  min = Math.max(1, Math.min(5, min));
  max = Math.max(1, Math.min(5, max));
  noteFilter = { min, max };
  setNotePop(false);
  updateNoteButtonUI();
  updateMarkers();
});
$('noteClear').addEventListener('click', () => {              // N3 — retire le filtre
  noteFilter = null;
  setNotePop(false);
  updateNoteButtonUI();
  updateMarkers();
});
// Clic hors du popover → ferme.
document.addEventListener('click', (e) => {
  if (!notePop().hidden && !notePop().contains(e.target) && !$('btnNote').contains(e.target)) {
    setNotePop(false);
  }
});
function updateNoteButtonUI() {
  $('btnNote').classList.toggle('active', !!noteFilter);
  const badge = $('noteBadge');
  if (noteFilter) {
    badge.textContent = noteFilter.min === noteFilter.max
      ? String(noteFilter.min)
      : `${noteFilter.min}-${noteFilter.max}`;
    badge.hidden = false;
  } else {
    badge.hidden = true;
  }
}

/* --------------------------- Géolocalisation --------------------------- */
// Icône « cible » en SVG inline (pas d'emoji, pas de dépendance Font Awesome).
const CROSSHAIR_SVG = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <circle cx="12" cy="12" r="7"></circle>
  <line x1="12" y1="1.5" x2="12" y2="4.5"></line>
  <line x1="12" y1="19.5" x2="12" y2="22.5"></line>
  <line x1="1.5" y1="12" x2="4.5" y2="12"></line>
  <line x1="19.5" y1="12" x2="22.5" y2="12"></line>
  <circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"></circle>
</svg>`;

// Icône « layers » (SVG inline) pour le bouton de fond de carte.
const LAYERS_SVG = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <polygon points="12 2 2 7 12 12 22 7 12 2"></polygon>
  <polyline points="2 17 12 22 22 17"></polyline>
  <polyline points="2 12 12 17 22 12"></polyline>
</svg>`;

let layerMenuEl = null;

/**
 * Barre de contrôles maison (zoom, ma position, fond de carte), en bas à gauche.
 * Écrite à la main plutôt qu'assemblée autour du `NavigationControl` de GL :
 * les trois boutons vivaient déjà dans une seule barre du temps de Leaflet, et
 * les greffer sur un contrôle tiers demandait d'aller chercher son conteneur
 * privé. Le balisage reste celui que le CSS de GL habille (`maplibregl-ctrl`).
 */
function bouton(parent, classe, titre, html, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = classe;
  b.title = titre;
  b.setAttribute('aria-label', titre);
  b.innerHTML = html;
  b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
  parent.appendChild(b);
  return b;
}

function addControls() {
  const groupe = document.createElement('div');
  groupe.className = 'maplibregl-ctrl maplibregl-ctrl-group carte-ctrl';
  bouton(groupe, 'ctrl-btn', 'Zoom avant', '<span aria-hidden="true">+</span>', () => map.zoomIn());
  bouton(groupe, 'ctrl-btn', 'Zoom arrière', '<span aria-hidden="true">−</span>', () => map.zoomOut());
  bouton(groupe, 'ctrl-btn ctrl-locate', 'Focus sur ma position', CROSSHAIR_SVG, locateMe);
  bouton(groupe, 'ctrl-btn ctrl-layers', 'Fond de carte (plan, satellite…)', LAYERS_SVG, () => toggleLayerMenu());
  map.addControl({ onAdd: () => groupe, onRemove: () => groupe.remove() }, 'bottom-left');
}

// Construit le menu de choix de fond (posé dans le conteneur carte, en bas-gauche).
function buildLayerMenu() {
  const el = document.createElement('div');
  el.className = 'layer-menu';
  el.style.display = 'none';
  for (const s of BASE_STYLES) {
    const item = document.createElement('button');
    item.className = 'layer-item';
    item.dataset.name = s.key;
    item.title = s.key;
    item.innerHTML =
      `<img class="layer-thumb" src="${previewUrl(s)}" alt="" loading="lazy" />` +
      `<span class="layer-name">${s.short}</span>`;
    item.addEventListener('click', (e) => { e.stopPropagation(); switchBaseLayer(s.key); });
    el.appendChild(item);
  }
  el.addEventListener('click', (e) => e.stopPropagation());
  map.getContainer().appendChild(el);
  layerMenuEl = el;
  renderLayerMenu();
  map.on('click', () => toggleLayerMenu(false)); // clic carte → ferme
}
function renderLayerMenu() {
  if (!layerMenuEl) return;
  layerMenuEl.querySelectorAll('.layer-item').forEach((b) =>
    b.classList.toggle('active', b.dataset.name === currentBaseName));
}
function toggleLayerMenu(force) {
  if (!layerMenuEl) return;
  const show = force === undefined ? layerMenuEl.style.display === 'none' : force;
  layerMenuEl.style.display = show ? 'grid' : 'none'; // 'grid' pour ne pas écraser le CSS
}

function locateMe() {
  if (!navigator.geolocation) { alert('Géolocalisation indisponible.'); return; }
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const { latitude, longitude } = pos.coords;
      setVue(latitude, longitude, 14); // recentrage seul, sans marqueur
    },
    () => alert('Impossible de vous localiser.'),
  );
}

/* --------------------------- Restauration URL -------------------------- */
function restoreFromURL() {
  const p = initialParams;

  // Partage : on ne se réapproprie un code que si le jeton d'écriture est connu
  // (sinon on consulte l'itinéraire de quelqu'un d'autre, en lecture seule).
  const sid = p.get('i');
  if (sid && !shareId) {
    // Jeton porté par l'URL (copier-coller vers un autre navigateur) ou déjà
    // mémorisé localement ; sans lui, on reste en lecture seule.
    const tok = p.get('t') || localStorage.getItem(`share-token:${sid}`);
    if (tok) {
      shareId = sid;
      shareToken = tok;
      localStorage.setItem(`share-token:${sid}`, tok);
    }
  }

  // Fond de carte : lu au chargement du module, mais un lien court peut avoir
  // remplacé les paramètres depuis → on réaligne si besoin.
  const wanted = styleKeyFromId(p.get('style')) || 'Plan (OSM)';
  if (wanted !== currentBaseName) switchBaseLayer(wanted);

  // Carte (C3)
  // `parseFloat` et non `parseInt` : GL zoome en continu et écrit des décimales
  // (un lien venu de la version Leaflet, entier, reste évidemment lisible).
  const lat = parseFloat(p.get('lat')), lon = parseFloat(p.get('lon')), z = parseFloat(p.get('z'));
  if (Number.isFinite(lat) && Number.isFinite(lon) && Number.isFinite(z)) {
    setVue(lat, lon, z);
  }

  // Équipements (E3)
  p.getAll('eq').forEach((e) => activeEq.add(e));
  // Sélection par défaut, uniquement sur une arrivée sans filtre explicite.
  // Un permalien vers un lieu précis (`?lieu=`) y échappe : le lieu partagé
  // serait masqué par un filtre que son auteur n'avait pas posé, et la popup
  // attendue ne s'ouvrirait pas.
  if (!p.has('eq') && !p.has('lieu')) activeEq.add(EQ_DEFAUT);

  // Itinéraire (I13)
  const parseCoord = (s) => {
    if (!s) return null;
    const [a, b] = s.split(',').map(Number);
    return Number.isFinite(a) && Number.isFinite(b) ? { lat: a, lon: b, label: s } : null;
  };
  fromPt = parseCoord(p.get('from'));
  toPt = parseCoord(p.get('to'));
  // Labels stockés dans l'URL (priorité) ; sinon reverse-geocoding depuis lat/lon.
  const fromLabel = p.get('fromLabel');
  const toLabel = p.get('toLabel');
  if (fromPt && fromLabel) fromPt.label = fromLabel;
  if (toPt && toLabel) toPt.label = toLabel;
  if (fromPt) $('fromInput').value = fromPt.label;
  if (toPt) $('toInput').value = toPt.label;
  if (fromPt && !fromLabel) resolveLabel(fromPt, 'fromInput');
  if (toPt && !toLabel) resolveLabel(toPt, 'toInput');

  const mode = p.get('mode');
  if (mode === 'car' || mode === 'bike') {
    travelMode = mode;
    const radio = document.querySelector(`input[name="travelMode"][value="${mode}"]`);
    if (radio) radio.checked = true;
  }
  const dist = parseInt(p.get('dist'), 10);
  if (Number.isFinite(dist)) { distKm = dist; $('distSlider').value = String(dist); }
  if (p.get('near') === '0') { showNearby = false; $('toggleNearby').checked = false; }
  const rIdx = parseInt(p.get('route'), 10);
  if (Number.isFinite(rIdx) && rIdx > 0) pendingRouteIndex = rIdx;

  // `?target` (l'ancien champ « Position à ») est ignoré : les liens partagés
  // avant sa suppression restent valides, ils perdent juste ce paramètre.
  const start = p.get('start');
  if (start) {
    $('timeFields').hidden = false;
    $('startTime').value = start;
  }
  updateDistLabel();
  updateMapsLink();

  // Mode panneau (§6.1) : ?panel > localStorage > défaut ; from/to force itinéraire.
  let panel = p.get('panel') || localStorage.getItem('search-mode') || 'lieu';
  if (fromPt || toPt) panel = 'itineraire';
  switchMode(panel);
}

/* ------------------------------- Go ------------------------------------ */
addControls();     // zoom + « ma position » + fond de carte (SVG définis ci-dessus)
buildLayerMenu();
boot();
