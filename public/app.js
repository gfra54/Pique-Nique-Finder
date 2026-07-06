/* =========================================================================
 * Aires de pique-nique — frontend v2
 * Porté depuis index.php : Leaflet + markercluster + Turf, autocomplete
 * combiné (local + Photon), filtres équipements/note, itinéraire OSRM
 * multi-tracés + filtre distance/temporel, permalinks. Les données viennent
 * de l'API (/api/lieux, /api/equipements, /api/lieux/:id/notes).
 * ========================================================================= */

'use strict';

/* ------------------------------- État ---------------------------------- */
let lieux = [];
let equipements = [];
const markersById = new Map();

const activeEq = new Set();     // filtres équipements (AND)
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
let routeLayers = [];          // polylines Leaflet
let selectedRouteLine = null;  // turf lineString du tracé sélectionné (pleine résolution)
let simplifiedRouteLine = null;// version simplifiée (rapide) pour le filtrage distance
let routeCandidateIds = null;  // Set<id> des lieux dans le couloir (cache géo), null si pas de trajet
let temporalPoint = null;      // { lat, lon } estimé à l'heure cible, ou null
let temporalMarker = null;
let youMarker = null;
const etapeCache = new Map();  // clé lieuId → { text }

// Paramètres d'URL capturés au chargement : `syncURL()` réécrit l'URL très tôt
// (et efface p.ex. ?lieu tant qu'aucune popup n'est ouverte), donc les
// restaurations doivent lire cet instantané, pas `location.search` courant.
const initialParams = new URLSearchParams(location.search);

const DURATION_FACTOR = () => (travelMode === 'car' ? 0.9 : 1.0);

/* ------------------------------ Utils ---------------------------------- */
const normaliser = (s) =>
  (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

function fmtKm(m) { return (m / 1000).toFixed(1) + ' km'; }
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

const clusterGroup = L.markerClusterGroup({
  chunkedLoading: true,
  showCoverageOnHover: false,
  // Un groupe s'affiche comme une pin classique (pas de rond avec le nombre).
  // Le clic zoome dessus (comportement markercluster) et le zoom déclusterise :
  // on découvre de plus en plus de lieux au fur et à mesure.
  iconCreateFunction: () => new L.Icon.Default(),
});
map.addLayer(clusterGroup);

// C3 — permalink de l'état carte à chaque moveend.
map.on('moveend', syncURL);

/* --------------------------- Permalink --------------------------------- */
function syncURL() {
  if (booting) return;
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
  if (fromPt || toPt) {
    p.set('mode', travelMode);
    p.set('dist', String(distKm));
    if (timeEnabled()) {
      p.set('start', $('startTime').value);
      p.set('target', $('targetTime').value);
    }
  }
  history.replaceState(null, '', '?' + p.toString());
}

/* --------------------------- Chargement -------------------------------- */
async function boot() {
  try {
    const [lieuxData, eqData] = await Promise.all([
      fetch('/api/lieux').then((r) => r.json()),
      fetch('/api/equipements').then((r) => r.json()),
    ]);
    lieux = lieuxData.lieux || [];
    equipements = eqData || [];
  } catch (err) {
    console.error('Chargement API échoué', err);
    alert('Impossible de charger les données.');
    return;
  }

  buildToolbar(equipements);
  createMarkers();

  // Restaure l'état depuis l'URL (synchrone), puis lève le drapeau booting.
  restoreFromURL();
  updateToolbarUI();
  updateNoteButtonUI();
  updateMarkers();

  booting = false;
  syncURL();

  restoreOpenLieu();
  // Si un itinéraire est présent dans l'URL, il est (re)calculé ici.
  if (fromPt && toPt) computeRoute();
}

/* --------------------------- Toolbar ----------------------------------- */
function buildToolbar(list) {
  const wrap = $('eqButtons');
  wrap.innerHTML = '';
  for (const { key, emoji } of list) {
    const b = document.createElement('button');
    b.className = 'tool-btn';
    b.textContent = emoji;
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
function createMarkers() {
  for (const lieu of lieux) {
    if (typeof lieu.lat !== 'number' || typeof lieu.lon !== 'number') continue;
    const marker = L.marker([lieu.lat, lieu.lon]);
    marker.lieu = lieu;
    marker.bindPopup(() => buildPopupHTML(lieu), { minWidth: 190, maxWidth: 260 });
    markersById.set(lieu.id, marker);
  }
}

function passesFilters(lieu) {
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
  clusterGroup.clearLayers();
  const visible = [];
  for (const lieu of lieux) {
    const marker = markersById.get(lieu.id);
    if (marker && passesFilters(lieu)) visible.push(marker);
  }
  clusterGroup.addLayers(visible);
}

/* --------------------------- Popup ------------------------------------- */
function buildPopupHTML(lieu) {
  const el = document.createElement('div');
  el.className = 'popup';

  const sv = `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${lieu.lat},${lieu.lon}`;
  const detail = `https://www.pique-nique.info/AireDetail.php?lieu=${encodeURIComponent(lieu.id)}`;
  const photo = lieu.photos && lieu.photos[0]
    ? `<img class="popup-photo" src="${lieu.photos[0]}" width="150" alt="" />`
    : '';
  const eq = lieu.equipements && lieu.equipements.length
    ? `<div class="popup-eq">${lieu.equipements.join(', ')}</div>`
    : '';

  el.innerHTML = `
    <div class="popup-title"><a href="${detail}" target="_blank" rel="noopener">${escapeHtml(lieu.nom)}</a></div>
    ${photo}
    ${eq}
    <div class="popup-links"><a href="${sv}" target="_blank" rel="noopener">📷 Street View</a></div>
    <div class="popup-etape" data-etape hidden></div>
    <div class="notation" data-notation>…</div>
  `;
  return el;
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
  loadNotation(lieu.id, root.querySelector('[data-notation]'));
  if (selectedRouteLine) loadEtape(lieu, root.querySelector('[data-etape]'));
});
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
function restoreOpenLieu(attempt = 0) {
  const id = initialParams.get('lieu');
  if (!id) return;
  const marker = markersById.get(id);
  if (!marker) return;
  // `zoomToShowLayer` a besoin que le marker soit rendu (_icon) ou déjà clusterisé
  // (__parent). Avec chunkedLoading, ces champs n'existent qu'après traitement du
  // chunk — sinon zoomToShowLayer pose un listener `moveend` qui ne se déclenche
  // jamais et la popup ne s'ouvre pas.
  if (!marker._icon && !marker.__parent && attempt < 50) {
    setTimeout(() => restoreOpenLieu(attempt + 1), 100);
    return;
  }
  clusterGroup.zoomToShowLayer(marker, () => marker.openPopup());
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
    .filter((l) => normaliser(l.nom).includes(n))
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
        clusterGroup.zoomToShowLayer(marker, () => marker.openPopup());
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
    if (marker) clusterGroup.zoomToShowLayer(marker, () => marker.openPopup());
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

async function computeRoute() {
  if (!fromPt || !toPt) return;
  const btn = $('btnRoute');
  setBtnLoading(btn, true);
  const profile = travelMode === 'bike' ? 'cycling' : 'driving';
  const coords = `${fromPt.lon},${fromPt.lat};${toPt.lon},${toPt.lat}`;
  let data = await osrm(profile, coords);
  if (!data && profile !== 'driving') data = await osrm('driving', coords);
  setBtnLoading(btn, false);
  if (!data || !data.routes.length) { alert('Itinéraire introuvable.'); return; }

  routes = data.routes;
  selectedRouteIndex = 0;
  drawRoutes();
  renderRouteList();
  selectRoute(0, true);
  updateMapsLink();
  etapeCache.clear();
  collapseItinForm();   // réduit le formulaire en résumé + crayon
  syncURL();
}

/* --------------------------- Résumé / édition itinéraire --------------- */
function updateItinSummary() {
  const shortLabel = (pt) => (pt ? pt.label.split(',')[0].trim() : '?');
  $('summaryRoute').textContent = `${shortLabel(fromPt)} → ${shortLabel(toPt)}`;
  const modeLabel = travelMode === 'bike' ? '🚲 Vélo' : '🚗 Voiture';
  let sub = `${modeLabel} · aires à moins de ${distKm} km`;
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
  $('mapsLink').hidden = true;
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
  selectedRouteLine = turf.lineString(r.geometry.coordinates);
  // Ligne simplifiée (tolérance ~0.003° ≈ 300 m) : divise par ~10-50 le nombre de
  // segments, donc autant le coût de pointToLineDistance, sans fausser un filtre ≥ 5 km.
  simplifiedRouteLine = turf.simplify(selectedRouteLine, { tolerance: 0.003, highQuality: false });
  if (fit) map.fitBounds(routeLayers[i].getBounds(), { padding: [40, 40] });
  renderRouteList();
  computeTemporal();
  recomputeRouteCandidates();
  updateMarkers();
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
  if (!fromPt || !toPt) { link.hidden = true; return; }
  const tm = travelMode === 'bike' ? 'bicycling' : 'driving';
  link.href = `https://www.google.com/maps/dir/?api=1` +
    `&origin=${fromPt.lat},${fromPt.lon}&destination=${toPt.lat},${toPt.lon}&travelmode=${tm}`;
  link.hidden = false;
}

/* --------------------------- Mode panneau ------------------------------ */
function switchMode(mode) {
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
      map.setView([latitude, longitude], 14);
      if (youMarker) map.removeLayer(youMarker);
      youMarker = L.marker([latitude, longitude], {
        icon: L.divIcon({
          className: 'you-marker',
          html: '<div style="font-size:22px">📍</div>',
          iconAnchor: [11, 22],
        }),
      }).addTo(map).bindPopup('📍 Vous êtes ici').openPopup();
    },
    () => alert('Impossible de vous localiser.'),
  );
}

/* --------------------------- Restauration URL -------------------------- */
function restoreFromURL() {
  const p = initialParams;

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
