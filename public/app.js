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
const markersById = new Map();
const loadedIds = new Set();    // ids déjà intégrés (dédoublonnage des chargements bbox)

const activeEq = new Set();     // filtres équipements (AND)
let showNearby = true;          // afficher les aires du couloir (hors étapes) ?
let noteFilter = null;          // { min, max } ou null
let searchMode = 'lieu';        // 'lieu' | 'itineraire'
let openLieuId = null;          // popup de lieu ouverte
let pendingReopenId = null;     // popup à rouvrir après reconstruction du cluster
let booting = true;             // supprime l'écriture d'URL pendant l'init

// Itinéraire
let fromPt = null;              // { lat, lon, label }
let toPt = null;
let travelMode = 'car';         // 'car' | 'bike'
let distKm = 10;
let routes = [];               // tracés OSRM
let selectedRouteIndex = 0;
let pendingRouteIndex = null;  // alternative demandée par l'URL (?route=), à appliquer au 1er calcul
let routeLayers = [];          // polylines Leaflet
let selectedRouteLine = null;  // turf lineString du tracé sélectionné (pleine résolution)
let simplifiedRouteLine = null;// version simplifiée (rapide) pour le filtrage distance
let routeCandidateIds = null;  // Set<id> des lieux dans le couloir (cache géo), null si pas de trajet
let temporalPoint = null;      // { lat, lon } estimé à l'heure cible, ou null
let temporalMarker = null;
const etapeCache = new Map();  // clé lieuId → { text }

// Étapes intermédiaires du trajet : lieux ajoutés depuis leur popup, dans l'ordre
// de parcours. Persistées dans l'URL (?via=id1,id2) et injectées comme waypoints
// OSRM entre le départ et l'arrivée.
let viaLieux = [];             // [{ id, nom, lat, lon }]
const etapeStyledIds = new Set(); // markers actuellement repeints en pin « étape »
let routeLegs = [];            // tronçons OSRM du tracé choisi (départ→ét.1, ét.1→ét.2, …)
let routeLegsKey = '';         // signature du trajet ayant produit ces tronçons
let baseRoute = null;          // trajet direct départ→arrivée, référence du détour
let baseRouteKey = '';         // signature (départ|arrivée|mode) de cette référence

// Partage : code court (`shareId`) + jeton d'écriture (`shareToken`, connu du
// seul créateur et conservé en localStorage). Rien n'est stocké côté serveur
// tant que le bouton « Partager » n'a pas été utilisé.
let shareId = null;
let shareToken = null;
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
const coordStr = (pt) => `${pt.lat.toFixed(6)},${pt.lon.toFixed(6)}`;

// État « chargement » d'un bouton : spinner CSS (.loading) + désactivation.
function setBtnLoading(btn, on) {
  if (!btn) return;
  btn.classList.toggle('loading', on);
  btn.disabled = on;
}

/* ------------------------------ Carte ---------------------------------- */
const map = L.map('map', { zoomControl: false }).setView([46.5, 2], 6);
// Zoom en bas-gauche : libère le coin haut-gauche pour le rail de filtres.
const zoomControl = L.control.zoom({ position: 'bottomleft' }).addTo(map);
// (le bouton « ma position » est ajouté en bas de fichier, après la déf. de CROSSHAIR_SVG)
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
const baseLayers = {};
for (const s of BASE_STYLES) baseLayers[s.key] = L.tileLayer(s.url, s.opts);
const styleId = (key) => (BASE_STYLES.find((s) => s.key === key) || {}).id;
const styleKeyFromId = (id) => (BASE_STYLES.find((s) => s.id === id) || {}).key;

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
baseLayers[currentBaseName].addTo(map);

// Change de fond de carte (via le menu du bouton « layers » de la barre de zoom).
function switchBaseLayer(name) {
  if (baseLayers[name] && name !== currentBaseName) {
    map.removeLayer(baseLayers[currentBaseName]);
    baseLayers[name].addTo(map);
    currentBaseName = name;
    renderLayerMenu();
    syncURL();
  }
  toggleLayerMenu(false);
}

// À partir de ce zoom, plus aucun regroupement : chaque lieu a son épingle.
const NO_CLUSTER_ZOOM = 10;

const clusterGroup = L.markerClusterGroup({
  chunkedLoading: true,
  showCoverageOnHover: false,
  // Au-delà de NO_CLUSTER_ZOOM on est assez près pour que les épingles ne se
  // marchent plus dessus : markercluster les affiche toutes individuellement.
  disableClusteringAtZoom: NO_CLUSTER_ZOOM,
  // Un groupe s'affiche comme une pin classique (pas de rond avec le nombre).
  // Le clic zoome dessus (comportement markercluster) et le zoom déclusterise :
  // on découvre de plus en plus de lieux au fur et à mesure.
  iconCreateFunction: () => new L.Icon.Default(),
});
map.addLayer(clusterGroup);

// Couche alternative « épingles nues » : dès qu'un itinéraire est tracé, le
// couloir limite déjà fortement le nombre d'aires, et l'utilisateur veut voir
// chaque épingle plutôt que des groupes. `unclustered` dit laquelle est active.
const plainGroup = L.layerGroup();
let unclustered = false;
const activeGroup = () => (unclustered ? plainGroup : clusterGroup);

/** Bascule entre cluster et épingles nues (no-op si déjà dans le bon mode). */
function setClustering(on) {
  if (unclustered === !on) return;
  unclustered = !on;
  map.removeLayer(unclustered ? clusterGroup : plainGroup);
  map.addLayer(unclustered ? plainGroup : clusterGroup);
}

/** Ajoute un lot de markers à la couche active (l'API diffère entre les deux). */
function addMarkers(list) {
  if (!list.length) return;
  if (unclustered) list.forEach((m) => plainGroup.addLayer(m));
  else clusterGroup.addLayers(list);
}

/**
 * Ouvre la popup d'un marker. En mode cluster il faut d'abord dézoomer le
 * groupe qui le contient ; en mode épingles il suffit de recentrer.
 * @param {L.Marker|null} marker
 * @param {[number,number]} [latlng] repli si le marker n'est pas affiché
 */
function showMarker(marker, latlng, zoom) {
  if (unclustered) {
    if (latlng) map.setView(latlng, Math.max(map.getZoom(), zoom || 13));
    if (marker && plainGroup.hasLayer(marker)) marker.openPopup();
    return;
  }
  if (marker && clusterGroup.hasLayer(marker)) clusterGroup.zoomToShowLayer(marker, () => marker.openPopup());
  else if (latlng) map.setView(latlng, zoom || 14);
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
  p.set('z', String(map.getZoom()));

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
    if (timeEnabled()) {
      p.set('start', $('startTime').value);
      p.set('target', $('targetTime').value);
    }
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
  return `${location.origin}/i/${shareId}`;
}

async function shareItinerary() {
  const btn = $('btnShare');
  btn.classList.add('loading');
  try {
    const url = await ensureShareLink();
    $('shareUrl').value = url;
    $('shareResult').hidden = false;
    const copied = await copyToClipboard(url);
    $('shareMsg').textContent = copied
      ? 'Lien copié — il restera à jour si vous modifiez le trajet.'
      : 'Copiez ce lien — il restera à jour si vous modifiez le trajet.';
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
 * comme paramètres initiaux et rétablit une URL normale. Le jeton d'écriture
 * n'est présent que chez le créateur → un visiteur ne modifie pas le lien.
 */
async function resolveShortLink() {
  const m = location.pathname.match(/^\/i\/([A-Za-z0-9]{4,32})\/?$/);
  if (!m) return;
  try {
    const res = await fetch(`/api/itineraires/${m[1]}`);
    if (!res.ok) throw new Error('code inconnu');
    const data = await res.json();
    initialParams = new URLSearchParams(data.query || '');
    shareId = m[1];
    shareToken = localStorage.getItem(`share-token:${shareId}`);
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
    const [lieuxData, eqData] = await Promise.all([
      fetch('/api/lieux?source=pique-nique.info').then((r) => r.json()),
      fetch('/api/equipements').then((r) => r.json()),
    ]);
    base = lieuxData.lieux || [];
    equipements = eqData || [];
  } catch (err) {
    console.error('Chargement API échoué', err);
    alert('Impossible de charger les données.');
    return;
  }

  buildToolbar(equipements);
  // Intègre les aires de base (markers créés, ids marqués « chargés »).
  for (const l of base) { loadedIds.add(l.id); lieux.push(l); indexRefLieu(l); createMarkerFor(l); }

  // Restaure l'état depuis l'URL (synchrone), puis lève le drapeau booting.
  restoreFromURL();
  updateToolbarUI();
  updateNoteButtonUI();
  updateMarkers();

  booting = false;
  // Mobile : on démarre sur la card réduite — la carte est l'objet de la page,
  // le panneau se rouvre d'un toucher (no-op hors petit écran).
  setPanelCollapsed(true);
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

  // Premier chargement OSM de la vue courante, puis à chaque déplacement.
  loadOsmForView();
  map.on('moveend', debounce(loadOsmForView, 350));
}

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

/**
 * Icône « goutte » colorée (divIcon SVG), même gabarit que le pin par défaut.
 * `label` (optionnel) inscrit un numéro dans la pastille blanche — utilisé pour
 * les étapes du trajet.
 */
function makePinIcon(color, label) {
  const inner = label
    ? `<circle cx="13" cy="13" r="6.6" fill="#fff"/>` +
      `<text x="13" y="13.4" text-anchor="middle" dominant-baseline="middle" ` +
      `font-family="system-ui,sans-serif" font-size="9" font-weight="700" fill="${color}">${label}</text>`
    : `<circle cx="13" cy="13" r="4.6" fill="#fff"/>`;
  const svg =
    `<svg width="26" height="38" viewBox="0 0 26 38" xmlns="http://www.w3.org/2000/svg">` +
    `<path d="M13 0C5.8 0 0 5.8 0 13c0 9.4 11.1 23 12.4 24.5a.8.8 0 0 0 1.2 0C14.9 36 26 22.4 26 13 26 5.8 20.2 0 13 0z" ` +
    `fill="${color}" stroke="#fff" stroke-width="1.6"/>${inner}</svg>`;
  return L.divIcon({
    className: 'pseudo-pin',
    html: svg,
    iconSize: [26, 38],
    iconAnchor: [13, 38],
    popupAnchor: [0, -34],
  });
}

/**
 * Épingle dessinée du dossier `public/icons`. Les PNG du jeu partagent le même
 * gabarit — 102×150 avec ~8 px transparents sous la pointe — d'où une taille et
 * un ancrage communs : réduits à 27×40, la pointe tombe à 38 px, pas à 40, sinon
 * chaque épingle flotterait deux pixels au-dessus de sa coordonnée.
 */
function makeImagePin(file) {
  return L.icon({
    iconUrl: `/icons/${file}`,
    className: 'picnic-pin',
    iconSize: [27, 40],
    iconAnchor: [13.5, 38],
    popupAnchor: [0, -34],
  });
}

// Épingle de pique-nique.info : la table dessinée dedans dit la nature du lieu
// mieux qu'une couleur. Les étapes gardent la goutte SVG (`makePinIcon`), seule
// à savoir porter un numéro.
const PICNIC_ICON = makeImagePin('marker-picnic.png');

// Épingles par type de lieu : une station-service, une aire de jeux ou une aire
// de repos se reconnaissent au pictogramme, sans ouvrir la popup.
const KIND_ICONS = {
  'station-service': makeImagePin('pin-station.png'),
  'aire-de-jeux': makeImagePin('pin-parc.png'),
  'aire-de-repos': makeImagePin('pin-repos.png'),
};

// Repères des extrémités du trajet : rond blanc au départ, drapeau à damier à
// l'arrivée (le mât est planté sur le point, le damier flotte à côté).
const ORIGIN_ICON = L.divIcon({
  className: 'route-endpoint',
  html: `<svg width="20" height="20" viewBox="0 0 20 20" xmlns="http://www.w3.org/2000/svg">` +
    `<circle cx="10" cy="10" r="7" fill="#fff" stroke="#374151" stroke-width="3"/></svg>`,
  iconSize: [20, 20],
  iconAnchor: [10, 10],
  popupAnchor: [0, -10],
});
const FINISH_ICON = L.divIcon({
  className: 'route-endpoint',
  html: `<svg width="26" height="32" viewBox="0 0 26 32" xmlns="http://www.w3.org/2000/svg">` +
    `<rect x="4" y="2" width="18" height="12" fill="#fff"/>` +
    `<rect x="4" y="2" width="6" height="6" fill="#111"/>` +
    `<rect x="16" y="2" width="6" height="6" fill="#111"/>` +
    `<rect x="10" y="8" width="6" height="6" fill="#111"/>` +
    `<rect x="4" y="2" width="18" height="12" fill="none" stroke="#111" stroke-width="1"/>` +
    `<path d="M3.5 1.5V31" stroke="#111" stroke-width="2.5" stroke-linecap="round"/></svg>`,
  iconSize: [26, 32],
  iconAnchor: [3.5, 31],
  popupAnchor: [6, -28],
});
let fromMarker = null;
let toMarker = null;

/** (Re)pose les repères départ/arrivée — uniquement quand un trajet est tracé. */
function updateEndpointMarkers() {
  if (fromMarker) { map.removeLayer(fromMarker); fromMarker = null; }
  if (toMarker) { map.removeLayer(toMarker); toMarker = null; }
  if (!selectedRouteLine) return;
  const place = (pt, icon, prefix) => L.marker([pt.lat, pt.lon], { icon, zIndexOffset: 1000 })
    .bindTooltip(`${prefix} ${pt.label || ''}`.trim(), { direction: 'top' })
    .addTo(map);
  if (fromPt) fromMarker = place(fromPt, ORIGIN_ICON, 'Départ :');
  if (toPt) toMarker = place(toPt, FINISH_ICON, 'Arrivée :');
}

// Un lieu est une pseudo-aire OSM si sa provenance l'indique OU si son id porte
// le préfixe `osm:` (robuste même si l'API ne renvoie pas encore `source`).
const isOsmLieu = (l) => l.source === 'openstreetmap' || String(l.id).startsWith('osm:');
// Pseudo-aire = tout ce qui ne vient pas de pique-nique.info (OSM, stations
// prix-carburants, aires IGN) : pas de notes, pas de fiche pique-nique.info.
const isPseudoLieu = (l) =>
  (!!l.source && l.source !== 'pique-nique.info') || /^(osm|fuel|ign):/.test(String(l.id));

/**
 * Icône du pin : épingle pique-nique.info, épingle dessinée du `kind` (station,
 * aire de jeux), sinon `null` = pin bleue Leaflet par défaut.
 */
const iconFor = (l) => (isPseudoLieu(l) ? (KIND_ICONS[l.kind] || null) : PICNIC_ICON);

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

/** Crée (sans l'ajouter au cluster) le marker d'un lieu et l'indexe. */
function createMarkerFor(lieu) {
  if (typeof lieu.lat !== 'number' || typeof lieu.lon !== 'number') return null;
  // pique-nique.info → épingle « table » ; station-service → ambre ; reste → bleue.
  const icon = iconFor(lieu);
  const marker = icon ? L.marker([lieu.lat, lieu.lon], { icon }) : L.marker([lieu.lat, lieu.lon]);
  marker.lieu = lieu;
  // Largeur fixée : la galerie s'accroche sur la largeur de la piste, qui doit
  // donc être stable (sinon le snap tombe entre deux photos).
  marker.bindPopup(() => buildPopupHTML(lieu), { minWidth: 250, maxWidth: 250 });
  markersById.set(lieu.id, marker);
  return marker;
}

/**
 * Fusionne un lot de lieux fraîchement chargés (boot ou bbox OSM) : ignore les
 * ids déjà connus (dédoublonnage), crée les markers manquants et ajoute au
 * cluster ceux qui passent les filtres courants — SANS reconstruire tout le
 * cluster (pan fluide). Renvoie le nombre de nouveaux lieux intégrés.
 * @param {object[]} newLieux items « format liste » de /api/lieux
 */
function addLieux(newLieux) {
  const freshMarkers = [];
  // Deux passes : les lieux de référence (IGN…) doivent être indexés AVANT que
  // les lieux OSM du même lot ne leur soient confrontés — le lot arrive dans
  // l'ordre de Mongo, pas par provenance.
  const fresh = newLieux.filter((l) => !loadedIds.has(l.id));
  for (const l of fresh) if (isRefSource(l)) indexRefLieu(l);
  for (const l of fresh) {
    if (loadedIds.has(l.id)) continue;   // doublon à l'intérieur du lot
    loadedIds.add(l.id);
    lieux.push(l);
    if (isOsmLieu(l)) flagDuplicate(l);
    const m = createMarkerFor(l);
    if (m && passesFilters(l)) freshMarkers.push(m);
  }
  addMarkers(freshMarkers);
  return newLieux.length ? freshMarkers.length : 0;
}

// --- Chargement par bbox des pseudo-aires OSM (potentiellement 50k+) ---
const OSM_MIN_ZOOM = 11;          // en-deçà : trop de points → on ne charge pas l'OSM
let lastOsmBbox = null;           // dernière emprise chargée (évite les refetch inutiles)

const bboxStr = (b) => [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()].map((x) => x.toFixed(5)).join(',');
const bboxContains = (o, b) =>
  o && b.getWest() >= o.w && b.getSouth() >= o.s && b.getEast() <= o.e && b.getNorth() <= o.n;

/** Charge les pseudo-aires OSM de la vue courante (au-delà du zoom seuil). */
async function loadOsmForView() {
  if (map.getZoom() < OSM_MIN_ZOOM) return;      // vue trop large : pique-nique seules
  const b = map.getBounds();
  if (bboxContains(lastOsmBbox, b)) return;      // déjà couvert par un chargement précédent
  lastOsmBbox = { w: b.getWest(), s: b.getSouth(), e: b.getEast(), n: b.getNorth() };
  try {
    const data = await fetch(`/api/lieux?source=${LAZY_SOURCE_PARAM}&bbox=${bboxStr(b)}`).then((r) => r.json());
    addLieux(data.lieux || []);
  } catch (err) {
    console.warn('Chargement OSM (bbox) échoué', err);
    lastOsmBbox = null;                          // autorise un nouvel essai au prochain déplacement
  }
}

/** Charge les pseudo-aires OSM le long d'un itinéraire (couloir hors écran). */
async function loadOsmForRoute(line) {
  if (!line) return;
  const [w, s, e, n] = turf.bbox(line);
  const padLat = distKm / 111, padLon = distKm / 65;
  const bbox = [w - padLon, s - padLat, e + padLon, n + padLat].map((x) => x.toFixed(5)).join(',');
  try {
    const data = await fetch(`/api/lieux?source=${LAZY_SOURCE_PARAM}&bbox=${bbox}`).then((r) => r.json());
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
  // Itinéraire (I10/I11) : appartenance au couloir pré-calculé (O(1)), pas de
  // calcul turf par marker → les filtres d'attributs restent instantanés.
  if (routeCandidateIds && !routeCandidateIds.has(lieu.id)) return false;
  return true;
}

/**
 * Recalcule l'ensemble des lieux du couloir de l'itinéraire (à ≤ distKm de la
 * ligne, ou du point temporel). Coûteux mais appelé uniquement quand le trajet,
 * la distance ou le filtre temporel changent — jamais sur un simple toggle de
 * filtre. Pré-filtre par bounding-box + ligne simplifiée pour aller vite.
 */
function recomputeRouteCandidates() {
  if (!selectedRouteLine) { routeCandidateIds = null; return; }
  const ids = new Set();

  if (temporalPoint) {
    const tp = turf.point([temporalPoint.lon, temporalPoint.lat]);
    for (const l of lieux) {
      if (typeof l.lat !== 'number') continue;
      if (turf.distance(turf.point([l.lon, l.lat]), tp, { units: 'kilometers' }) <= distKm) ids.add(l.id);
    }
  } else {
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
  }
  routeCandidateIds = ids;
}

function updateMarkers() {
  // `clearLayers` ferme la popup ouverte (Leaflet ferme la popup d'un layer
  // retiré) : on mémorise le lieu pour la rouvrir juste après. `pendingReopenId`
  // couvre le cas de deux reconstructions rapprochées (ajout d'étape → recalcul
  // du trajet), la seconde survenant avant que la première n'ait pu rouvrir.
  const reopenId = openLieuId || pendingReopenId;
  // Trajet tracé → épingles individuelles (le couloir a déjà réduit le nombre
  // d'aires) ; sinon regroupement classique.
  setClustering(!selectedRouteLine);
  clusterGroup.clearLayers();
  plainGroup.clearLayers();
  const visible = [];
  for (const lieu of lieux) {
    const marker = markersById.get(lieu.id);
    if (marker && passesFilters(lieu)) visible.push(marker);
  }
  addMarkers(visible);
  if (reopenId) { pendingReopenId = reopenId; reopenPopup(reopenId); }
}

/**
 * Rouvre la popup fermée par une reconstruction du cluster (ex. ajout d'une
 * étape depuis la popup elle-même). `chunkedLoading` ajoutant les markers de
 * façon asynchrone, on attend que celui-ci soit rendu (`_icon`) — s'il finit
 * clusterisé ou filtré, on renonce silencieusement.
 */
function reopenPopup(id, attempt = 0) {
  if (pendingReopenId !== id) return;      // une autre popup a pris la main
  const m = markersById.get(id);
  if (m && !m._icon && !m.__parent && attempt < 20) {
    setTimeout(() => reopenPopup(id, attempt + 1), 50);
    return;
  }
  pendingReopenId = null;
  if (m && m._icon && activeGroup().hasLayer(m)) m.openPopup();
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
      ? `<a href="${detail}" target="_blank" rel="noopener">${escapeHtml(lieu.nom)}</a>`
      : escapeHtml(lieu.nom)}</div>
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

map.on('popupopen', (e) => {
  const marker = e.popup._source;
  if (!marker || !marker.lieu) return; // popups « ville » gérées à part
  const lieu = marker.lieu;
  openLieuId = lieu.id;                 // C5
  syncURL();
  const root = e.popup.getElement();
  setupGallery(root);
  loadNotation(lieu.id, root.querySelector('[data-notation]'));
  if (selectedRouteLine) loadEtape(lieu, root.querySelector('[data-etape]'));
  const btn = root.querySelector('[data-etape-btn]');
  if (btn) btn.addEventListener('click', () => toggleEtape(lieu, btn));
  setupCopyId(root.querySelector('[data-copy-id]'));
  signalPhotoNeed(lieu.id);
});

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
map.on('popupclose', (e) => {
  const marker = e.popup._source;
  if (marker && marker.lieu && marker.lieu.id === openLieuId) {
    openLieuId = null;                  // C5
    syncURL();
  }
});

// C6 — restauration du lieu ouvert au chargement.
// `chunkedLoading` ajoute les markers au cluster de façon asynchrone : on attend
// que le marker soit intégré avant de dézoomer dessus.
async function restoreOpenLieu(attempt = 0) {
  const id = initialParams.get('lieu');
  if (!id) return;
  let marker = markersById.get(id);
  // Lieu pas encore chargé : c'est le cas courant des pseudo-aires OSM, qui
  // n'arrivent que par bbox une fois la carte positionnée. On va chercher la
  // fiche pour pouvoir rouvrir la popup tout de suite.
  if (!marker && attempt === 0) {
    try {
      const res = await fetch(`/api/lieux/${encodeURIComponent(id)}`);
      if (res.ok) { addLieux([await res.json()]); marker = markersById.get(id); }
    } catch { /* hors ligne : on retentera au prochain chargement */ }
  }
  if (!marker) return;
  // Le lieu peut être masqué par un filtre actif : on l'affiche quand même,
  // c'est lui que l'URL demande explicitement.
  if (!activeGroup().hasLayer(marker)) addMarkers([marker]);
  // `zoomToShowLayer` a besoin que le marker soit rendu (_icon) ou déjà clusterisé
  // (__parent). Avec chunkedLoading, ces champs n'existent qu'après traitement du
  // chunk — sinon zoomToShowLayer pose un listener `moveend` qui ne se déclenche
  // jamais et la popup ne s'ouvre pas.
  if (!marker._icon && !marker.__parent && attempt < 50) {
    setTimeout(() => restoreOpenLieu(attempt + 1), 100);
    return;
  }
  showMarker(marker);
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

/** Repeint les markers des étapes en pin orange numéroté, restaure les autres. */
function refreshEtapeIcons() {
  for (const id of etapeStyledIds) {
    const m = markersById.get(id);
    if (m && m.lieu) m.setIcon(iconFor(m.lieu) || new L.Icon.Default());
  }
  etapeStyledIds.clear();
  viaLieux.forEach((v, i) => {
    const m = markersById.get(v.id);
    if (m) { m.setIcon(makePinIcon('#ea580c', String(i + 1))); etapeStyledIds.add(v.id); }
  });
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
  let html = `<div class="recap-total">Total : ${fmtKm(route.distance)} · ${fmtDuration(route.duration * f)}</div>`;
  if (viaLieux.length && baseRoute && baseRouteKey === baseKey()) {
    const dKm = route.distance - baseRoute.distance;
    const dSec = (route.duration - baseRoute.duration) * f;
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
  showMarker(markersById.get(id), v && [v.lat, v.lon], 15);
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
    .filter((l) => !l.dupPicnic && normaliser(l.nom).includes(n))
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
    if (it.type === 'lieu') {
      const marker = markersById.get(it.id);
      if (marker) {
        map.setView([it.lat, it.lon], 14);
        showMarker(marker);
        return;
      }
    }
    // Ville (ou lieu introuvable) : recentre + popup avec bouton itinéraire (S4).
    map.setView([it.lat, it.lon], 14);
    openCityPopup(it);
  },
  onFreeText: (q) => validateFreeText(q),  // S5
});

// S5 — validation clavier sans suggestion.
async function validateFreeText(q) {
  if (!q) return;
  const local = localSearch(q)[0];
  if (local) {
    const marker = markersById.get(local.id);
    map.setView([local.lat, local.lon], 15);
    showMarker(marker);
    return;
  }
  // Fallback Nominatim (France).
  try {
    const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(q)}&format=json&countrycodes=fr&limit=1`;
    const d = await fetch(url).then((r) => r.json());
    if (d && d.length) {
      const lat = parseFloat(d[0].lat), lon = parseFloat(d[0].lon);
      map.setView([lat, lon], 13);
      openCityPopup({ lat, lon, label: d[0].display_name });
      return;
    }
  } catch { /* ignore */ }
  alert('Ville non trouvée');
}

// S4 — popup au point avec « Itinéraire depuis ici ».
function openCityPopup(it) {
  const html = `<div class="popup-title">${escapeHtml(it.label)}</div>
    <button class="pop-itin mini-btn" style="margin-top:6px">🧭 Itinéraire depuis ici</button>`;
  const popup = L.popup({ minWidth: 180 }).setLatLng([it.lat, it.lon]).setContent(html).openOn(map);
  setTimeout(() => {
    const btn = popup.getElement()?.querySelector('.pop-itin');
    if (btn) btn.addEventListener('click', () => {
      switchMode('itineraire');
      setDeparture({ lat: it.lat, lon: it.lon, label: it.label });
      map.closePopup(popup);
    });
  }, 0);
}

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
    if (target.id === 'searchInput') map.closePopup(); // « vide » la carte du popup de recherche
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
  updateDistLabel();
});
$('startTime').addEventListener('change', onTimeChange);
$('targetTime').addEventListener('change', onTimeChange);
function timeEnabled() {
  return !$('timeFields').hidden && $('startTime').value && $('targetTime').value;
}
function onTimeChange() {
  computeTemporal();
  updateDistLabel();
  recomputeRouteCandidates();
  updateMarkers();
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
  let txt = `Aires à moins de ${distKm} km`;
  if (timeEnabled()) txt += ` de ma position à ${$('targetTime').value}`;
  $('distLabel').textContent = txt;
}

// I7 — bouton itinéraire.
$('btnRoute').addEventListener('click', () => {
  if (!fromPt || !toPt) { alert('Renseignez un départ et une arrivée.'); return; }
  computeRoute();
});

/* --------------------------- OSRM -------------------------------------- */
async function osrm(profile, coords) {
  try {
    const url = `https://router.project-osrm.org/route/v1/${profile}/${coords}` +
      `?overview=full&geometries=geojson&alternatives=true&steps=false`;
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
  if (timeEnabled()) sub += ` · départ ${$('startTime').value}`;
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

// Efface l'itinéraire en cours et « vide » la carte (retire le tracé, le filtre
// couloir, le marqueur temporel) → toutes les aires réapparaissent.
function clearItinerary() {
  fromPt = null; toPt = null;
  $('fromInput').value = ''; $('toInput').value = '';
  viaLieux = [];
  routeLegs = []; routeLegsKey = '';
  baseRoute = null; baseRouteKey = '';
  refreshEtapeIcons();   // rend leurs pins d'origine aux anciennes étapes
  renderEtapes();        // masque la liste (plus de trajet)
  routeLayers.forEach((l) => map.removeLayer(l));
  routeLayers = [];
  routes = [];
  selectedRouteIndex = 0;
  selectedRouteLine = null;
  simplifiedRouteLine = null;
  routeCandidateIds = null;
  if (temporalMarker) { map.removeLayer(temporalMarker); temporalMarker = null; }
  temporalPoint = null;
  etapeCache.clear();
  $('routeList').innerHTML = '';
  updateEndpointMarkers();   // retire le rond de départ et le drapeau d'arrivée
  $('itinActions').hidden = true;
  $('shareResult').hidden = true;
  // Le trajet effacé, le lien court existant ne doit plus être réutilisé : un
  // nouveau partage créera un nouveau code (l'ancien garde son contenu).
  shareId = null; shareToken = null; lastPushedQuery = null;
  expandItinForm();   // repli du résumé → formulaire vide
  updateMarkers();    // plus de filtre couloir : toutes les aires réapparaissent
  syncURL();
}
$('btnClearItin').addEventListener('click', clearItinerary);

function drawRoutes() {
  routeLayers.forEach((l) => map.removeLayer(l));
  routeLayers = routes.map((r) =>
    L.geoJSON(r.geometry, { style: { color: '#2563eb', weight: 5, opacity: 0.25 } }).addTo(map));
  routeLayers.forEach((layer, i) => layer.on('click', () => selectRoute(i, false)));
}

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
  routeLayers.forEach((layer, k) =>
    layer.setStyle({ opacity: k === i ? 0.9 : 0.25 }));
  const r = routes[i];
  // Détail par tronçon (un leg entre chaque waypoint) → temps/distance d'étape à étape.
  routeLegs = r.legs || [];
  routeLegsKey = etapesKey();
  renderEtapes();
  selectedRouteLine = turf.lineString(r.geometry.coordinates);
  updateEndpointMarkers();   // (après selectedRouteLine, dont il dépend)
  // Ligne simplifiée (tolérance ~0.003° ≈ 300 m) : divise par ~10-50 le nombre de
  // segments, donc autant le coût de pointToLineDistance, sans fausser un filtre ≥ 5 km.
  simplifiedRouteLine = turf.simplify(selectedRouteLine, { tolerance: 0.003, highQuality: false });
  if (fit) map.fitBounds(routeLayers[i].getBounds(), { padding: [40, 40] });
  renderRouteList();
  computeTemporal();
  recomputeRouteCandidates();
  updateMarkers();
  syncURL();   // l'alternative choisie fait partie de l'état partageable
  // Charge les pseudo-aires OSM du couloir (souvent hors écran) puis recalcule.
  loadOsmForRoute(selectedRouteLine);
}

// I11 — filtre temporel : position estimée sur le trajet à l'heure cible.
function computeTemporal() {
  if (temporalMarker) { map.removeLayer(temporalMarker); temporalMarker = null; }
  temporalPoint = null;
  if (!timeEnabled() || !routes.length) return;

  const r = routes[selectedRouteIndex];
  const totalDur = r.duration * DURATION_FACTOR();
  let elapsed = (toMin($('targetTime').value) - toMin($('startTime').value)) * 60;
  if (elapsed < 0) elapsed += 24 * 3600;
  const frac = totalDur > 0 ? Math.max(0, Math.min(1, elapsed / totalDur)) : 0;

  const line = turf.lineString(r.geometry.coordinates);
  const pt = turf.along(line, frac * (r.distance / 1000), { units: 'kilometers' });
  const [lon, lat] = pt.geometry.coordinates;
  temporalPoint = { lat, lon };
  temporalMarker = L.marker([lat, lon], {
    icon: L.divIcon({
      className: 'time-marker',
      html: `<div style="background:#111;color:#fff;padding:2px 6px;border-radius:8px;font-size:12px;white-space:nowrap">📍 ${$('targetTime').value}</div>`,
      iconAnchor: [20, 10],
    }),
  }).addTo(map);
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

/* --------------------------- Panneau réduit (mobile) ------------------- */
// Sur petit écran le panneau de recherche mange la carte : dès que le doigt la
// touche (tap ou déplacement), il se réduit à une card minuscule — onglet actif
// + résumé de ce qui est cherché + invite à la rouvrir.
const isMobileLayout = () => window.matchMedia('(max-width: 640px)').matches;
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
}

function setPanelCollapsed(on) {
  if (on && (!isMobileLayout() || panelCollapsed)) return;
  panelCollapsed = on;
  if (on) updateMiniPanel();
  $('panelMini').hidden = !on;
  $('searchPanel').classList.toggle('collapsed', on);
  $('rightStack').classList.toggle('collapsed', on);
}

$('panelMini').addEventListener('click', () => setPanelCollapsed(false));
// `touchstart` couvre le simple appui comme le début d'un déplacement ; le
// `dragstart` Leaflet rattrape les gestes qui démarrent sur un contrôle.
map.getContainer().addEventListener('touchstart', () => setPanelCollapsed(true), { passive: true });
map.on('dragstart', () => setPanelCollapsed(true));
// Retour à une largeur desktop : la card réduite n'a plus lieu d'être.
window.addEventListener('resize', () => { if (panelCollapsed && !isMobileLayout()) setPanelCollapsed(false); });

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

// Ajoute un bouton « ma position » dans la même barre que le zoom.
function addLocateButton(zoomCtrl) {
  const container = zoomCtrl.getContainer(); // .leaflet-control-zoom.leaflet-bar
  const btn = L.DomUtil.create('a', 'leaflet-control-zoom-locate', container);
  btn.href = '#';
  btn.title = 'Focus sur ma position';
  btn.setAttribute('role', 'button');
  btn.setAttribute('aria-label', 'Focus sur ma position');
  btn.innerHTML = CROSSHAIR_SVG;
  L.DomEvent.disableClickPropagation(btn);
  L.DomEvent.on(btn, 'click', (e) => { L.DomEvent.stop(e); locateMe(); });
}

// Icône « layers » (SVG inline) pour le bouton de fond de carte.
const LAYERS_SVG = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <polygon points="12 2 2 7 12 12 22 7 12 2"></polygon>
  <polyline points="2 17 12 22 22 17"></polyline>
  <polyline points="2 12 12 17 22 12"></polyline>
</svg>`;

let layerMenuEl = null;
// Ajoute le bouton « fond de carte » dans la barre de zoom (à la suite du zoom + cible).
function addLayersButton(zoomCtrl) {
  const btn = L.DomUtil.create('a', 'leaflet-control-zoom-layers', zoomCtrl.getContainer());
  btn.href = '#';
  btn.title = 'Fond de carte (plan, satellite…)';
  btn.setAttribute('role', 'button');
  btn.setAttribute('aria-label', 'Fond de carte');
  btn.innerHTML = LAYERS_SVG;
  L.DomEvent.disableClickPropagation(btn);
  L.DomEvent.on(btn, 'click', (e) => { L.DomEvent.stop(e); toggleLayerMenu(); });
}
// Construit le menu de choix de fond (posé dans le conteneur carte, en bas-gauche).
function buildLayerMenu() {
  const el = L.DomUtil.create('div', 'layer-menu', map.getContainer());
  el.style.display = 'none';
  for (const s of BASE_STYLES) {
    const item = L.DomUtil.create('button', 'layer-item', el);
    item.dataset.name = s.key;
    item.title = s.key;
    item.innerHTML =
      `<img class="layer-thumb" src="${previewUrl(s)}" alt="" loading="lazy" />` +
      `<span class="layer-name">${s.short}</span>`;
    L.DomEvent.on(item, 'click', (e) => { L.DomEvent.stop(e); switchBaseLayer(s.key); });
  }
  L.DomEvent.disableClickPropagation(el);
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
      map.setView([latitude, longitude], 14); // recentrage seul, sans marqueur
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
  const lat = parseFloat(p.get('lat')), lon = parseFloat(p.get('lon')), z = parseInt(p.get('z'), 10);
  if (Number.isFinite(lat) && Number.isFinite(lon) && Number.isFinite(z)) {
    map.setView([lat, lon], z);
  }

  // Équipements (E3)
  p.getAll('eq').forEach((e) => activeEq.add(e));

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

  const start = p.get('start'), target = p.get('target');
  if (start && target) {
    $('timeFields').hidden = false;
    $('startTime').value = start;
    $('targetTime').value = target;
  }
  updateDistLabel();
  updateMapsLink();

  // Mode panneau (§6.1) : ?panel > localStorage > défaut ; from/to force itinéraire.
  let panel = p.get('panel') || localStorage.getItem('search-mode') || 'lieu';
  if (fromPt || toPt) panel = 'itineraire';
  switchMode(panel);
}

/* ------------------------------- Go ------------------------------------ */
addLocateButton(zoomControl); // CROSSHAIR_SVG est défini à ce stade
addLayersButton(zoomControl); // bouton « fond de carte » dans la barre de zoom
buildLayerMenu();
boot();
