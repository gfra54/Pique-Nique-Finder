// Balises Open Graph / Twitter injectées côté SERVEUR dans index.html.
//
// Pourquoi côté serveur : les robots des réseaux sociaux (Facebook, LinkedIn,
// WhatsApp, Slack, Discord, X) n'exécutent PAS JavaScript. Ils lisent le HTML
// brut et s'arrêtent là. Poser `document.title` ou injecter des `<meta>` depuis
// app.js ne change donc rien à l'aperçu partagé : c'est la raison pour laquelle
// une application monopage n'a jamais de carte correcte sans rendu serveur.
//
// Trois contextes, reconnus aux paramètres de l'URL :
//   ?lieu=<id>          → la fiche d'un lieu
//   ?from=…&to=…        → un itinéraire
//   /i/<code>           → un lien court, dont la requête stockée redonne l'un des deux
import { lieuxCol } from '../../db.js';
import { config } from '../core/config.js';
import { adminDe, nomEffectif, descriptionEffective } from '../lieux/admin.js';

// Le nom de l'application ouvre le titre : c'est lui que cherchent les moteurs
// et l'examen OAuth de Google, qui exige que le nom déclaré se retrouve à
// l'identique sur la page d'accueil.
const TITRE_DEFAUT = 'Pique-Nique Finder : les aires de pique-nique en Europe';
const DESC_DEFAUT = 'Trouvez le spot parfait pour votre pique-nique : plus d\'un million '
  + 'de tables, aires et coins de nature en Europe, avec photos et itinéraires.';

const echapper = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** Coupe proprement sur un mot. */
function couper(texte, max) {
  const t = String(texte || '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const bout = t.slice(0, max - 1);
  return `${bout.slice(0, bout.lastIndexOf(' ')) || bout}…`;
}

/**
 * Base publique absolue. `og:image` avec un chemin relatif est ignoré par tous
 * les robots ; il faut une URL complète. `PUBLIC_BASE_URL` a le dernier mot,
 * sinon on la déduit de la requête : ce qui marche tant que le reverse-proxy
 * pose correctement `X-Forwarded-Proto`.
 */
export function baseUrl(req) {
  if (config.publicBaseUrl) return config.publicBaseUrl;
  const proto = req.protocol || 'https';
  return `${proto}://${req.get('host')}`;
}

/**
 * Visuel d'un lieu pour la carte de partage.
 *
 * L'ordre diffère VOLONTAIREMENT de celui de la galerie du site (qui montre le
 * niveau rue en premier) : un aperçu social est une vitrine, pas un outil de
 * repérage. La photo de pique-nique.info a été prise par quelqu'un qui trouvait
 * l'endroit joli ; la vue satellite montre le site entier ; le niveau rue, lui,
 * cadre le plus souvent une route et une haie : utile pour se garer, médiocre
 * pour donner envie. Il ne sert donc que de dernier recours, un aperçu sans
 * image valant moins qu'un aperçu imparfait.
 */
export function photoDe(doc) {
  // Une photo téléversée depuis le tableau de bord passe devant tout : quelqu'un
  // l'a choisie pour cette fiche. Les photos masquées, elles, ne sortent nulle
  // part, et surtout pas sur une vitrine.
  const a = adminDe(doc);
  const masquees = new Set(a.photosMasquees || []);
  const ok = (u) => !!u && !masquees.has(u);
  const ajoutee = (a.photosAjoutees || []).map((p) => p && p.url).find(ok);
  if (ajoutee) return ajoutee;
  const propre = (doc.photos || []).find(ok);
  if (propre) return propre;
  const vues = (doc.photosStreet || []).filter((p) => p && ok(p.url));
  const aerien = vues.find((p) => p.provider === 'aerien');
  if (aerien) return aerien.url;
  const rue = vues.find((p) => p.provider !== 'aerien');
  return rue ? rue.url : null;
}

// Seuls ces paramètres changent le CONTENU de la page (titre, description,
// image). Tous les autres (lat, lon, z, eq, panel, dist, near) ne décrivent
// que l'état de la carte : deux visiteurs qui regardent la même fiche depuis des
// zooms différents doivent obtenir le même document.
//
// Les inscrire dans `canonical` fabriquait une URL unique par déplacement de
// carte : une infinité de doublons pour les moteurs de recherche, et un cache
// CDN condamné à ne jamais rien réutiliser.
const PARAMS_CONTENU = ['lieu', 'from', 'fromLabel', 'to', 'toLabel', 'via', 'mode', 'style'];

/**
 * URL canonique : la même page pour tous les états de carte qui la montrent.
 * @param {string} base origine absolue
 * @param {URLSearchParams} params
 * @param {string|null} [codeCourt] pour /i/<code>, dont l'identité EST le code
 */
export function urlCanonique(base, params, codeCourt = null) {
  if (codeCourt) return `${base}/i/${encodeURIComponent(codeCourt)}`;
  const garde = new URLSearchParams();
  for (const cle of PARAMS_CONTENU) {
    const v = params.get(cle);
    if (v) garde.set(cle, v);
  }
  const q = garde.toString();
  return q ? `${base}/?${q}` : `${base}/`;
}

/** Contexte de partage déduit des paramètres d'URL. */
export async function contexte(params) {
  const lieuId = params.get('lieu');
  if (lieuId) {
    const doc = await lieuxCol().findOne(
      { _id: String(lieuId) },
      { projection: { nom: 1, description: 1, photos: 1, photosStreet: 1, equipementsActifs: 1, noteAvg: 1, noteCount: 1, admin: 1 } },
    );
    if (doc) {
      const equip = (doc.equipementsActifs || []).slice(0, 4).join(' · ');
      const note = doc.noteCount ? `Noté ${doc.noteAvg?.toFixed(1)}/5 (${doc.noteCount} avis). ` : '';
      return {
        type: 'lieu',
        id: String(lieuId),
        titre: nomEffectif(doc) || 'Aire de pique-nique',
        description: couper(note + descriptionEffective(doc) || equip || DESC_DEFAUT, 200),
        photo: photoDe(doc),
      };
    }
  }

  const label = (cle) => params.get(`${cle}Label`) || params.get(cle);
  const depart = label('from');
  const arrivee = label('to');
  if (depart && arrivee) {
    const court = (s) => String(s).split(',')[0].trim();
    return {
      type: 'itineraire',
      titre: `${court(depart)} → ${court(arrivee)}`,
      description: couper(
        `Où pique-niquer entre ${court(depart)} et ${court(arrivee)} ? `
        + 'Les aires, tables et coins de nature le long du trajet.', 200),
      from: params.get('from'),
      to: params.get('to'),
      via: params.get('via'),
      mode: params.get('mode'),
      style: params.get('style'),
      photo: null,
    };
  }

  return { type: 'defaut', titre: TITRE_DEFAUT, description: DESC_DEFAUT, photo: null };
}

/**
 * Bloc de balises à insérer dans `<head>`.
 * @param {object} ctx contexte issu de `contexte()`
 * @param {string} base URL absolue du site
 * @param {string} url URL canonique de la page
 * @param {string|null} image URL absolue de l'image (déjà résolue)
 */
export function balises(ctx, base, url, image) {
  const titre = ctx.type === 'defaut' ? ctx.titre : `${ctx.titre}, Pique-Nique Finder`;
  const t = echapper(titre);
  const d = echapper(ctx.description);
  const u = echapper(url);

  const lignes = [
    `<title>${t}</title>`,
    `<meta name="description" content="${d}" />`,
    `<link rel="canonical" href="${u}" />`,
    `<meta property="og:type" content="${ctx.type === 'lieu' ? 'place' : 'website'}" />`,
    `<meta property="og:site_name" content="Pique Nique Finder" />`,
    `<meta property="og:locale" content="fr_FR" />`,
    `<meta property="og:title" content="${t}" />`,
    `<meta property="og:description" content="${d}" />`,
    `<meta property="og:url" content="${u}" />`,
  ];
  if (image) {
    const i = echapper(image);
    lignes.push(
      `<meta property="og:image" content="${i}" />`,
      // Les dimensions évitent au robot d'aller chercher l'image pour les
      // déduire, et garantissent le grand format plutôt que la vignette.
      `<meta property="og:image:width" content="1200" />`,
      `<meta property="og:image:height" content="630" />`,
      `<meta name="twitter:card" content="summary_large_image" />`,
      `<meta name="twitter:image" content="${i}" />`,
    );
  } else {
    lignes.push('<meta name="twitter:card" content="summary" />');
  }
  lignes.push(
    `<meta name="twitter:title" content="${t}" />`,
    `<meta name="twitter:description" content="${d}" />`,
  );
  return lignes.map((l) => `  ${l}`).join('\n');
}
