import { MongoClient } from 'mongodb';
import { config } from './inc/core/config.js';

// Client Mongo unique (pool interne géré par le driver).
export const client = new MongoClient(config.mongoUri);

// `db` est assignée après `connect()`. Grâce aux live bindings ESM, tout module
// qui importe `db` voit la valeur une fois la connexion établie. Les helpers de
// collection ci-dessous étant des fonctions, ils lisent `db` à l'appel (lazy),
// donc jamais avant que `connect()` ait renseigné la variable.
export let db = null;

/** Accès aux collections (à n'appeler qu'après `connect()`). */
export const lieuxCol = () => db.collection('lieux');
export const notesCol = () => db.collection('notes');
export const departementsCol = () => db.collection('departements');
// Itinéraires partagés : créés à la demande (bouton « Partager »), _id = code court.
export const itinerairesCol = () => db.collection('itineraires');
// Toponymes (parcs, bois, lieux-dits, communes) servant à nommer les objets OSM
// anonymes : alimentée par `npm run toponymes`, lue par `npm run nommer`.
export const toponymesCol = () => db.collection('toponymes');
// Comptes et sessions (inc/auth/) : une session est une ligne, pas un JWT,
// c'est ce qui permet de la révoquer (déconnexion, compte compromis).
export const usersCol = () => db.collection('users');
export const sessionsCol = () => db.collection('sessions');
// Voyages (projets) et leurs dossiers : le rangement de « Mes itinéraires ».
export const voyagesCol = () => db.collection('voyages');

/**
 * Établit la connexion MongoDB, la teste (ping) et crée les index.
 * Sur échec : log + `process.exit(1)` (comme le prototype sogest-api), car le
 * serveur n'a aucun intérêt à tourner sans base.
 * @returns {Promise<import('mongodb').Db>}
 */
export async function connect() {
  try {
    await client.connect();
    db = client.db(); // base indiquée dans l'URI (…/picnic)
    await db.command({ ping: 1 });
    console.log('✅ MongoDB connection established.');
    await ensureIndexes();
    return db;
  } catch (err) {
    console.error('❌ MongoDB connection failed!', err.message);
    process.exit(1);
  }
}

/** Ferme proprement la connexion (arrêt du process, tests, scripts one-shot). */
export async function close() {
  await client.close();
}

/** Crée les index décrits au §3.1 / §3.2 de v2.md (idempotent). */
async function ensureIndexes() {
  await Promise.all([
    lieuxCol().createIndex({ location: '2dsphere' }),   // bbox / near
    lieuxCol().createIndex({ equipementsActifs: 1 }),   // filtre équipements
    lieuxCol().createIndex({ noteAvg: 1 }),             // filtre note
    lieuxCol().createIndex({ updatedAt: 1 }),           // sync incrémentale
    lieuxCol().createIndex({ valid: 1 }),               // exclusion des lieux invalides
    // Agrégats par cellule (inc/lieux/clusters.js) : le `$match` porte sur des
    // intervalles lat/lon bruts, que l'index 2dsphere ne sert pas. Composé, il
    // évite le scan de la collection entière sur les vues serrées.
    lieuxCol().createIndex({ latitude: 1, longitude: 1 }),
    // Recherche par nom du tableau de bord (`^saisie`, cf. routes/admin.js).
    // Sans lui, chaque frappe balaierait la collection entière ; avec lui, c'est
    // un balayage d'index, seul le premier démarrage paie la construction.
    lieuxCol().createIndex({ nom: 1 }),
    // Les lieux retouchés à la main : une poignée de documents dans un million,
    // d'où l'index clairsemé, qui ne contient que ceux-là.
    lieuxCol().createIndex({ 'admin.majLe': 1 }, { sparse: true }),
    notesCol().createIndex({ lieuId: 1 }),
    itinerairesCol().createIndex({ updatedAt: 1 }),
    toponymesCol().createIndex({ location: '2dsphere' }), // chargement de l'index par bbox
    toponymesCol().createIndex({ pays: 1 }),              // …ou par pays
    // L'adresse identifie le compte, quelle que soit la méthode de connexion :
    // l'unicité est ce qui empêche de fabriquer deux comptes pour une personne.
    usersCol().createIndex({ email: 1 }, { unique: true }),
    usersCol().createIndex({ googleId: 1 }, { sparse: true }),
    // Mongo purge les sessions expirées tout seul, aucun ménage à écrire.
    sessionsCol().createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    sessionsCol().createIndex({ userId: 1 }),
    // « Mes itinéraires » : ceux que j'ai créés OU modifiés, les plus récents
    // d'abord. Index partiel, la grande majorité des itinéraires est anonyme.
    itinerairesCol().createIndex({ editeurs: 1, updatedAt: -1 }),
    voyagesCol().createIndex({ userId: 1, createdAt: -1 }),
  ]);
}
