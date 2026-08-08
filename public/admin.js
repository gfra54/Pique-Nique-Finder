/* Tableau de bord d'administration.
 *
 * Page autonome, sans rien de la carte : elle ne partage avec app.js ni état ni
 * code, seulement le cookie de session. Tout ce qu'elle affiche vient de
 * `/api/admin/*`, qui exige le rôle ; la page, elle, ne protège rien et ne
 * prétend pas le faire — si l'API dit non, elle n'affiche que le refus.
 */
'use strict';

const $ = (id) => document.getElementById(id);

const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const dateFr = (d) => (d ? new Date(d).toLocaleDateString('fr-FR', {
  day: '2-digit', month: '2-digit', year: 'numeric',
}) : '—');

/** Appel de l'API d'administration. Lève une Error portant le message serveur. */
async function api(chemin, options = {}) {
  const res = await fetch(`/api/admin${chemin}`, {
    credentials: 'same-origin',                    // le cookie de session est httpOnly
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

/** Appel JSON (corps sérialisé + en-tête), le cas courant des écritures. */
const apiJSON = (chemin, methode, corps) => api(chemin, {
  method: methode,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(corps || {}),
});

/** Retarde un appel tant que la frappe continue (recherche au clavier). */
function debounce(fn, ms) {
  let t = null;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

const PAGE = 50;

/* ============================== Démarrage ============================== */

(async function demarrer() {
  try {
    const { user } = await api('/ping');
    $('quiSuisJe').textContent = user.email;
    $('chargement').hidden = true;
    $('dash').hidden = false;
    // `?lieu=<id>` : le bouton ✏️ des fiches de la carte arrive par là. On ouvre
    // directement le lieu demandé plutôt que la liste des comptes, sinon il
    // faudrait le retrouver à la main juste après avoir cliqué dessus.
    const cible = new URLSearchParams(location.search).get('lieu');
    if (cible) {
      // `false` : la vue est marquée chargée juste après, sinon `activerOnglet`
      // lancerait sa propre requête et on en ferait deux pour un seul écran.
      activerOnglet('lieux', false);
      vueChargee.lieux = true;
      $('qLieu').value = cible;
      chargerLieux(true);
      ouvrirLieu(cible);
    } else {
      chargerComptes(true);
    }
  } catch (err) {
    // 401 (personne) et 404 (connecté mais sans le rôle) mènent au même écran :
    // l'un et l'autre n'ont rien à faire ici, et détailler lequel c'est
    // apprendrait à un curieux que l'adresse existe bel et bien.
    $('chargement').hidden = true;
    $('refus').hidden = false;
    console.warn('accès refusé :', err.message);
  }
})();

/* ================================ Onglets ============================== */

const VUES = { comptes: 'vueComptes', anonymes: 'vueAnonymes', lieux: 'vueLieux' };
let vueChargee = { anonymes: false, lieux: false };

/**
 * Montre une vue et une seule. Point d'entrée unique : les onglets ET l'arrivée
 * sur `?lieu=` passent par ici, sinon l'un des deux oublierait un jour le
 * chargement paresseux ou la classe `actif`.
 */
function activerOnglet(vue, chargerSiVide = true) {
  document.querySelectorAll('.onglet').forEach((o) => o.classList.toggle('actif', o.dataset.vue === vue));
  for (const [nom, id] of Object.entries(VUES)) $(id).hidden = nom !== vue;
  // Chargement paresseux : on ne demande la liste des lieux qu'à qui l'ouvre.
  if (!chargerSiVide) return;
  if (vue === 'anonymes' && !vueChargee.anonymes) { vueChargee.anonymes = true; chargerAnonymes(true); }
  if (vue === 'lieux' && !vueChargee.lieux) { vueChargee.lieux = true; chargerLieux(true); }
}

document.querySelectorAll('.onglet').forEach((b) =>
  b.addEventListener('click', () => activerOnglet(b.dataset.vue)));

/* ================================ Comptes ============================== */

let comptesSkip = 0;

/**
 * Vignette d'un compte : photo si elle charge, sinon l'initiale.
 * La chaîne est parcourue PAR L'ÉCHEC de chargement, comme sur la carte :
 * Gravatar est interrogé avec `d=404`, donc une adresse sans avatar inscrit
 * renvoie une erreur au lieu de la même silhouette anonyme pour tout le monde.
 */
function avatarHTML(u) {
  const initiale = esc((u.nom || u.email || '?').trim().charAt(0).toUpperCase());
  if (!u.avatar) return `<span class="avatar">${initiale}</span>`;
  return `<img class="avatar" src="${esc(u.avatar)}" alt="" data-ini="${initiale}" onerror="avatarRepli(this)" />`;
}

/** Remplace une vignette qui n'a pas chargé par l'initiale du compte. */
function avatarRepli(img) {
  const span = document.createElement('span');
  span.className = 'avatar';
  span.textContent = img.dataset.ini || '?';
  img.replaceWith(span);
}

async function chargerComptes(reinit) {
  if (reinit) { comptesSkip = 0; $('listeComptes').innerHTML = ''; }
  const q = encodeURIComponent($('qCompte').value.trim());
  $('compteInfo').textContent = 'Chargement…';
  try {
    const r = await api(`/utilisateurs?q=${q}&limite=${PAGE}&skip=${comptesSkip}`);
    if (!r.utilisateurs.length && !comptesSkip) {
      $('listeComptes').innerHTML = '<div class="ligne-vide">Aucun compte.</div>';
    }
    $('listeComptes').insertAdjacentHTML('beforeend', r.utilisateurs.map(ligneCompte).join(''));
    comptesSkip += r.utilisateurs.length;
    $('plusComptes').hidden = !r.suite;
    $('compteInfo').textContent = `${comptesSkip} compte(s) affiché(s)`;
  } catch (err) {
    $('compteInfo').textContent = err.message;
  }
}

const ligneCompte = (u) => `
  <div class="ligne cliquable" data-compte="${esc(u.id)}" data-nom="${esc(u.nom || u.email)}">
    ${avatarHTML(u)}
    <div class="ligne-corps">
      <div class="ligne-titre">${esc(u.email)}${u.admin ? '<span class="puce vert">admin</span>' : ''}</div>
      <div class="ligne-sous">${u.nom ? `${esc(u.nom)} · ` : ''}connexion ${esc(u.methodes.join(' + ') || '—')}</div>
    </div>
    <div class="ligne-fin">
      ${u.itineraires} itinéraire(s)<br />inscrit le ${dateFr(u.createdAt)}
    </div>
  </div>`;

$('qCompte').addEventListener('input', debounce(() => chargerComptes(true), 250));
$('plusComptes').addEventListener('click', () => chargerComptes(false));

/* --------------------- Itinéraires d'un compte -------------------------- */

let compteOuvert = null;
let itinSkip = 0;

$('listeComptes').addEventListener('click', (e) => {
  const ligne = e.target.closest('[data-compte]');
  if (!ligne) return;
  document.querySelectorAll('#listeComptes .ligne').forEach((l) => l.classList.toggle('active', l === ligne));
  compteOuvert = ligne.dataset.compte;
  $('itinTitre').textContent = `Itinéraires de ${ligne.dataset.nom}`;
  $('itinerairesCompte').hidden = false;
  chargerItinCompte(true);
  $('itinerairesCompte').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
});

$('itinFermer').addEventListener('click', () => {
  $('itinerairesCompte').hidden = true;
  compteOuvert = null;
  document.querySelectorAll('#listeComptes .ligne').forEach((l) => l.classList.remove('active'));
});

async function chargerItinCompte(reinit) {
  if (!compteOuvert) return;
  if (reinit) { itinSkip = 0; $('listeItinCompte').innerHTML = ''; }
  try {
    const r = await api(`/utilisateurs/${compteOuvert}/itineraires?limite=${PAGE}&skip=${itinSkip}`);
    if (!r.itineraires.length && !itinSkip) {
      $('listeItinCompte').innerHTML = '<div class="ligne-vide">Aucun itinéraire pour ce compte.</div>';
    }
    $('listeItinCompte').insertAdjacentHTML('beforeend', r.itineraires.map(ligneItineraire).join(''));
    itinSkip += r.itineraires.length;
    $('plusItinCompte').hidden = !r.suite;
  } catch (err) {
    $('listeItinCompte').innerHTML = `<div class="ligne-vide">${esc(err.message)}</div>`;
  }
}
$('plusItinCompte').addEventListener('click', () => chargerItinCompte(false));

/** Un itinéraire se reconnaît à son départ et son arrivée, pas à son code. */
function resumeItin(r) {
  if (r.depart || r.arrivee) {
    const etapes = r.etapes ? ` · ${r.etapes} étape(s)` : '';
    return `${esc(r.depart || '?')} → ${esc(r.arrivee || '?')}${etapes}`;
  }
  if (r.lieu) return `Fiche du lieu ${esc(r.lieu)}`;
  return '<em>vue de carte</em>';
}

const ligneItineraire = (it) => `
  <div class="ligne">
    <div class="ligne-corps">
      <div class="ligne-titre">${resumeItin(it.resume)}</div>
      <div class="ligne-sous">
        <a class="lien-itin" href="/i/${esc(it.id)}" target="_blank" rel="noopener">/i/${esc(it.id)}</a>
        ${it.resume.mode ? ` · ${esc(it.resume.mode)}` : ''}
      </div>
    </div>
    <div class="ligne-fin">créé le ${dateFr(it.createdAt)}<br />modifié le ${dateFr(it.updatedAt)}</div>
  </div>`;

/* ------------------------ Itinéraires anonymes -------------------------- */

let anonSkip = 0;
async function chargerAnonymes(reinit) {
  if (reinit) { anonSkip = 0; $('listeAnonymes').innerHTML = ''; }
  try {
    const r = await api(`/itineraires/anonymes?limite=${PAGE}&skip=${anonSkip}`);
    if (!r.itineraires.length && !anonSkip) {
      $('listeAnonymes').innerHTML = '<div class="ligne-vide">Aucun itinéraire anonyme.</div>';
    }
    $('listeAnonymes').insertAdjacentHTML('beforeend', r.itineraires.map(ligneItineraire).join(''));
    anonSkip += r.itineraires.length;
    $('plusAnonymes').hidden = !r.suite;
  } catch (err) {
    $('listeAnonymes').innerHTML = `<div class="ligne-vide">${esc(err.message)}</div>`;
  }
}
$('plusAnonymes').addEventListener('click', () => chargerAnonymes(false));

/* ================================= Lieux =============================== */

let lieuxSkip = 0;

async function chargerLieux(reinit) {
  if (reinit) { lieuxSkip = 0; $('listeLieux').innerHTML = ''; }
  const params = new URLSearchParams({ limite: String(PAGE), skip: String(lieuxSkip) });
  if ($('qLieu').value.trim()) params.set('q', $('qLieu').value.trim());
  if ($('sourceLieu').value) params.set('source', $('sourceLieu').value);
  if ($('retouches').checked) params.set('modifies', '1');
  $('lieuInfo').textContent = 'Recherche…';
  try {
    const r = await api(`/lieux?${params}`);
    if (!r.lieux.length && !lieuxSkip) {
      $('listeLieux').innerHTML = '<div class="ligne-vide">Aucun lieu.</div>';
    }
    $('listeLieux').insertAdjacentHTML('beforeend', r.lieux.map(ligneLieu).join(''));
    lieuxSkip += r.lieux.length;
    $('plusLieux').hidden = !r.suite;
    $('lieuInfo').textContent = `${lieuxSkip} lieu(x) affiché(s)`;
    // La ligne du lieu ouvert reste surlignée à travers les rechargements de
    // liste : c'est elle qu'on est en train de modifier à droite.
    if (lieuOuvert) {
      const ligne = $('listeLieux').querySelector(`[data-lieu="${CSS.escape(lieuOuvert)}"]`);
      if (ligne) ligne.classList.add('active');
    }
  } catch (err) {
    $('lieuInfo').textContent = err.message;
  }
}

const ligneLieu = (l) => `
  <div class="ligne cliquable" data-lieu="${esc(l.id)}">
    <div class="ligne-corps">
      <div class="ligne-titre">${esc(l.nom || '(sans nom)')}
        ${l.retouche ? '<span class="puce orange">retouché</span>' : ''}
        ${l.valid ? '' : '<span class="puce">coord. invalides</span>'}
      </div>
      <div class="ligne-sous">${esc(l.id)} · ${esc(l.source)}${l.kind ? ` · ${esc(l.kind)}` : ''}</div>
    </div>
    <div class="ligne-fin">${(l.photos_admin || []).length + (l.photos || []).length + (l.photos_street || []).length} photo(s)</div>
  </div>`;

$('qLieu').addEventListener('input', debounce(() => chargerLieux(true), 300));
$('sourceLieu').addEventListener('change', () => chargerLieux(true));
$('retouches').addEventListener('change', () => chargerLieux(true));
$('plusLieux').addEventListener('click', () => chargerLieux(false));

$('listeLieux').addEventListener('click', (e) => {
  const ligne = e.target.closest('[data-lieu]');
  if (!ligne) return;
  document.querySelectorAll('#listeLieux .ligne').forEach((l) => l.classList.toggle('active', l === ligne));
  ouvrirLieu(ligne.dataset.lieu);
});

/* --------------------------- Éditeur de fiche --------------------------- */

let lieuOuvert = null;     // id en cours d'édition
let fiche = null;          // dernière réponse serveur pour ce lieu

async function ouvrirLieu(id) {
  lieuOuvert = id;
  $('editeurLieu').innerHTML = '<p class="editeur-vide">Chargement…</p>';
  try {
    const r = await api(`/lieux/${encodeURIComponent(id)}`);
    fiche = r;
    peindreEditeur(r);
  } catch (err) {
    $('editeurLieu').innerHTML = `<p class="editeur-vide">${esc(err.message)}</p>`;
  }
}

/**
 * Chaque écriture renvoie l'état de la fiche : on repeint avec ce que le serveur
 * dit, jamais avec ce qu'on a supposé. C'est ce qui fait qu'un masquage refusé
 * ou un ordre partiellement appliqué se voit tout de suite.
 */
function majFiche(r) {
  fiche = { ...fiche, ...r };
  peindreEditeur(fiche);
}

// Voir la fiche telle qu'elle est publiée : c'est le seul moyen de vérifier une
// retouche pour de bon. Le permalien ?lieu= ouvre la carte cadrée dessus, popup
// comprise ; la vue satellite sert à juger si l'endroit est bien celui qu'on
// croit avant d'en corriger le nom.
function peindreEditeur(r) {
  const l = r.lieu;
  const meta = r.meta || (fiche && fiche.meta) || {};
  const origine = (v, defaut) => (v
    ? `Source : ${esc(v)}`
    : `<em>${defaut}</em>`);

  $('editeurLieu').innerHTML = `
    <h2>${esc(l.nom || '(sans nom)')}</h2>
    <div class="editeur-meta">
      ${esc(l.id)} · ${esc(meta.source || l.source || '')}${meta.kind ? ` · ${esc(meta.kind)}` : ''}
      · ${Number(l.lat).toFixed(5)}, ${Number(l.lon).toFixed(5)}
    </div>
    <div class="editeur-liens">
      <a class="btn" href="/?lieu=${encodeURIComponent(l.id)}" target="_blank" rel="noopener">Voir sur la carte ↗</a>
      <a class="btn" href="https://www.google.com/maps/place/${l.lat},${l.lon}/@${l.lat},${l.lon},19z/data=!3m1!1e3"
         target="_blank" rel="noopener">Vue satellite ↗</a>
    </div>

    <div class="champ">
      <label for="edNom">Nom affiché</label>
      <input id="edNom" type="text" value="${esc(r.surcharge.nom)}"
             placeholder="${esc(r.origine.nom || 'Nom du lieu')}" />
      <div class="champ-origine">${origine(r.origine.nom, 'la source ne nomme pas ce lieu')}</div>
    </div>

    <div class="champ">
      <label for="edDesc">Description affichée</label>
      <textarea id="edDesc" placeholder="${esc((r.origine.description || 'Description du lieu').slice(0, 120))}">${esc(r.surcharge.description)}</textarea>
      <div class="champ-origine">${origine(r.origine.description, 'la source ne décrit pas ce lieu')}</div>
    </div>

    <div class="actions">
      <button id="edSave" class="btn primaire">Enregistrer</button>
      <button id="edReset" class="btn">Revenir à la source</button>
      <span id="edFlash" class="flash"></span>
    </div>

    <div class="photos-titre">Photos
      <span class="photos-aide">glisser pour réordonner · ✕ retire · ↺ restaure</span>
    </div>
    <div class="photos" id="edPhotos">${(r.photos || []).map(photoHTML).join('')
      || '<p class="editeur-vide" style="grid-column:1/-1">Aucune photo.</p>'}</div>

    <div class="televerser">
      <input id="edCredit" type="text" placeholder="Crédit / auteur (optionnel)" />
      <label class="btn" for="edFichier">Ajouter une photo…</label>
      <input id="edFichier" type="file" accept="image/*" hidden />
      <button id="edFetch" class="btn" title="Panoramax, Mapillary et vue aérienne, maintenant">Récupérer les photos</button>
      <span id="edUpFlash" class="flash"></span>
    </div>`;

  $('edSave').addEventListener('click', enregistrerTextes);
  $('edFetch').addEventListener('click', recupererPhotos);
  $('edReset').addEventListener('click', () => {
    $('edNom').value = '';
    $('edDesc').value = '';
    enregistrerTextes();
  });
  $('edFichier').addEventListener('change', televerser);
  brancherPhotos();
}

/**
 * Une photo de la galerie. `provider` dit d'où elle vient, ce qui explique
 * pourquoi certaines s'effacent vraiment (les nôtres) et les autres se masquent.
 */
const photoHTML = (p) => `
  <div class="photo${p.masquee ? ' masquee' : ''}" data-url="${esc(p.url)}" draggable="false">
    <img src="${esc(p.url)}" alt="" loading="lazy" />
    <div class="photo-pied">
      <span class="photo-poignee" title="Glisser pour réordonner">⠿</span>
      <span class="photo-src" title="${esc(p.credit || p.provider)}">${esc(p.provider)}</span>
      ${p.masquee
        ? '<button class="photo-act" data-act="restaurer" title="Réafficher">↺</button>'
        : `<button class="photo-act" data-act="supprimer" title="${p.admin ? 'Supprimer définitivement' : 'Masquer sur la fiche'}">✕</button>`}
    </div>
  </div>`;

async function enregistrerTextes() {
  const flash = $('edFlash');
  flash.className = 'flash';
  flash.textContent = 'Enregistrement…';
  try {
    const r = await apiJSON(`/lieux/${encodeURIComponent(lieuOuvert)}`, 'PATCH', {
      nom: $('edNom').value, description: $('edDesc').value,
    });
    majFiche(r);
    $('edFlash').textContent = 'Enregistré';
    setTimeout(() => { const f = $('edFlash'); if (f) f.textContent = ''; }, 2500);
    rafraichirLigne();
  } catch (err) {
    flash.className = 'flash erreur';
    flash.textContent = err.message;
  }
}

/** La ligne de la liste doit dire la même chose que l'éditeur juste à côté. */
function rafraichirLigne() {
  const ligne = document.querySelector(`#listeLieux [data-lieu="${CSS.escape(lieuOuvert)}"]`);
  if (!ligne || !fiche) return;
  ligne.querySelector('.ligne-titre').innerHTML =
    `${esc(fiche.lieu.nom || '(sans nom)')}<span class="puce orange">retouché</span>`;
}

/**
 * Téléversement : le corps de la requête EST le fichier. Pas de `multipart`,
 * donc pas d'analyseur de formulaire côté serveur pour une seule photo à la
 * fois ; le serveur ré-encode en JPEG et borne la taille.
 */
async function televerser(e) {
  const fichier = e.target.files && e.target.files[0];
  e.target.value = '';                        // rejouer le même fichier reste possible
  if (!fichier) return;
  const flash = $('edUpFlash');
  flash.className = 'flash';
  flash.textContent = 'Envoi…';
  try {
    const credit = encodeURIComponent($('edCredit').value.trim());
    const r = await api(`/lieux/${encodeURIComponent(lieuOuvert)}/photos?credit=${credit}`, {
      method: 'POST',
      headers: { 'Content-Type': fichier.type || 'application/octet-stream' },
      body: fichier,
    });
    majFiche(r);
  } catch (err) {
    const f = $('edUpFlash');
    if (f) { f.className = 'flash erreur'; f.textContent = err.message; }
  }
}

/**
 * Relance la chaîne street-level + vue aérienne pour ce lieu.
 *
 * L'appel dure quelques secondes (réseau des fournisseurs, recadrage) : le
 * bouton se désactive et le dit, sinon on cliquerait trois fois. Le bilan
 * distingue les trois issues du serveur — des vues trouvées, aucune couverture,
 * une erreur — parce qu'« aucune photo » et « ça a raté » n'appellent pas la
 * même suite.
 */
async function recupererPhotos() {
  const bouton = $('edFetch');
  const flash = $('edUpFlash');
  const id = lieuOuvert;
  bouton.disabled = true;
  bouton.textContent = 'Interrogation des fournisseurs…';
  flash.className = 'flash';
  flash.textContent = '';
  try {
    const r = await api(`/lieux/${encodeURIComponent(id)}/photos/recuperer`, { method: 'POST' });
    // La fiche a pu changer d'onglet pendant les quelques secondes d'attente :
    // on n'écrase l'écran que s'il montre encore le lieu qu'on a interrogé.
    if (lieuOuvert !== id) return;
    majFiche(r);
    const f = $('edUpFlash');
    const bilan = r.recuperation;
    f.className = bilan.status === 'erreur' ? 'flash erreur' : 'flash';
    f.textContent = bilan.status === 'ok'
      ? `${bilan.vues} vue(s) récupérée(s), dont ${bilan.rue} au niveau de la rue`
      : bilan.status === 'vide'
        ? 'Aucune couverture pour ce point'
        : `Échec : ${bilan.erreur || 'fournisseurs injoignables'}`;
  } catch (err) {
    const f = $('edUpFlash');
    if (f) { f.className = 'flash erreur'; f.textContent = err.message; }
    const b = $('edFetch');
    if (b) { b.disabled = false; b.textContent = 'Récupérer les photos'; }
  }
}

/* --- Photos : suppression, restauration, réordonnancement ---------------- */

function brancherPhotos() {
  const grille = $('edPhotos');
  if (!grille) return;

  grille.addEventListener('click', async (e) => {
    const bouton = e.target.closest('[data-act]');
    if (!bouton) return;
    const url = bouton.closest('.photo').dataset.url;
    const chemin = `/lieux/${encodeURIComponent(lieuOuvert)}/photos`;
    try {
      majFiche(bouton.dataset.act === 'restaurer'
        ? await apiJSON(`${chemin}/restaurer`, 'POST', { url })
        : await apiJSON(chemin, 'DELETE', { url }));
    } catch (err) {
      alert(err.message);
    }
  });

  brancherGlisser(grille);
}

/**
 * Glisser-déposer à base d'événements POINTEUR, comme le réordonnancement des
 * étapes de la carte : c'est ce qui le fait marcher à la souris ET au doigt, là
 * où l'API HTML5 `dragstart` ignore le tactile. La tuile déplacée passe en
 * `pointer-events:none` le temps du geste, sinon `elementFromPoint` la
 * retrouverait elle-même à chaque frame.
 */
function brancherGlisser(grille) {
  let tuile = null;

  grille.addEventListener('pointerdown', (e) => {
    const cible = e.target.closest('.photo');
    if (!cible || e.target.closest('[data-act]')) return;
    tuile = cible;
    tuile.setPointerCapture(e.pointerId);
    tuile.classList.add('glisse');
    tuile.style.pointerEvents = 'none';
  });

  grille.addEventListener('pointermove', (e) => {
    if (!tuile) return;
    e.preventDefault();
    const sous = document.elementFromPoint(e.clientX, e.clientY);
    const voisine = sous && sous.closest && sous.closest('.photo');
    if (!voisine || voisine === tuile || voisine.parentElement !== grille) return;
    // Insérer avant ou après selon le sens du déplacement : comparer les
    // positions dans le DOM suffit, la grille est en flux normal.
    const avant = tuile.compareDocumentPosition(voisine) & Node.DOCUMENT_POSITION_FOLLOWING;
    grille.insertBefore(tuile, avant ? voisine.nextSibling : voisine);
  });

  const fin = async () => {
    if (!tuile) return;
    tuile.classList.remove('glisse');
    tuile.style.pointerEvents = '';
    tuile = null;
    const urls = [...grille.querySelectorAll('.photo')].map((p) => p.dataset.url);
    try {
      // L'ordre envoyé est ABSOLU (la galerie entière) : deux réordonnancements
      // concurrents donnent le dernier état envoyé, pas un mélange des deux.
      majFiche(await apiJSON(`/lieux/${encodeURIComponent(lieuOuvert)}/photos/ordre`, 'PUT', { urls }));
    } catch (err) {
      alert(err.message);
    }
  };
  grille.addEventListener('pointerup', fin);
  grille.addEventListener('pointercancel', fin);
}
