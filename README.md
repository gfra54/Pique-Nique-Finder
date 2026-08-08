# Pique-nique Finder : v2

Carte des aires de pique-nique françaises. **v2** : un serveur **Node.js / Express**
unique + **MongoDB** (source de vérité), API REST sous `/api`, frontend statique
servi depuis `./public`, et un **grabber** planifié qui alimente la base depuis
`pique-nique.info`.

Refonte du prototype PHP « deux scripts + JSON sur disque ». Spécification
complète : [`v2.md`](./v2.md).

## Architecture

Structure inspirée de `sogest-api` (JS ESM, `db.js`/`server.js` à la racine,
logique métier dans `inc/<domaine>/`, routers dans `routes/`, scripts dans `tools/`).

```
.
├── server.js              # bootstrap Express : /api/* + static ./public + cron
├── db.js                  # connexion MongoDB + création des index
├── public/                # frontend (servi à la racine "/")
│   ├── index.html
│   ├── app.js             # Leaflet + markercluster + Turf, fetch('/api/...')
│   └── styles.css
├── inc/
│   ├── core/              # config, equipements (contrat figé), http, response
│   ├── lieux/             # normalize, store (doc→liste), notes (dénormalisation)
│   └── grabber/           # departements, scrape (cheerio), index (runGrab), cron
├── routes/                # lieux, notes, equipements, admin
└── tools/                 # grab.js (grab manuel), migrate.js (import data/ legacy)
```

## Prérequis

- **Node.js ≥ 20** (fetch natif)
- **MongoDB** en écoute sur `MONGO_URI` (défaut `mongodb://localhost:27017/picnic`)

## Installation & lancement

```bash
npm install
cp .env.modele .env          # ajuster si besoin

# MongoDB (exemple docker) :
docker run -d -p 27017:27017 --name picnic-mongo mongo:7

npm run dev                  # serveur + API + static + cron (nodemon)
# ou : npm start
# → http://localhost:3000/            (frontend)
#   http://localhost:3000/api/lieux   (API)
```

## Remplir la base

```bash
npm run grab                 # grab complet one-shot (~20 min : 6045 fiches × 200 ms)
npm run migrate              # importe un ancien dossier data/ (lieux, coords, notes)
```

Le grabber tourne aussi automatiquement via cron (`CRON_SCHEDULE`, défaut 4h).
`GRAB_ON_EMPTY=true` lance un grab au démarrage si la base est vide.
`POST /api/admin/grab` (header `X-Admin-Token`) déclenche un grab manuel si
`ADMIN_TOKEN` est configuré.

## Dimensionnement OSM par pays

Mesures du **2026-08-04** (`node tools/mesure-osm-pays.js`), source : instances
régionales de taginfo. Elles conditionnent l'extension internationale
(`.tmp/EXTENSION-INTERNATIONALE.md`, lot 1.3) : seuils de zoom du chargement
lazy, et stratégie de nommage.

**Volumes** : nombre d'objets OSM par pays :

| thème | FR | BE | ES | IT | DE | CH | total |
|---|---:|---:|---:|---:|---:|---:|---:|
| aire-de-jeux | 45 632 | 7 757 | 37 008 | 23 983 | 135 869 | 14 370 | 264 619 |
| aire-de-repos | 2 432 | 145 | 1 091 | 2 291 | 2 960 | 199 | 9 118 |
| aire-de-service | 701 | 77 | 995 | 2 907 | 822 | 64 | 5 566 |
| aire-de-pique-nique | 14 846 | 994 | 7 151 | 8 019 | 32 311 | 5 696 | 69 017 |
| table-de-pique-nique | 66 082 | 11 113 | 12 385 | 17 252 | 59 043 | 8 926 | 174 801 |
| barbecue | 1 784 | 338 | 1 847 | 1 843 | 5 459 | 3 626 | 14 897 |
| foyer | 414 | 111 | 115 | 298 | 4 092 | 4 184 | 9 214 |
| abri | 46 993 | 17 422 | 6 472 | 11 393 | 99 251 | 7 068 | 188 599 |
| **lot par défaut (8 thèmes)** | **178 884** | **37 957** | **67 064** | **67 986** | **339 807** | **44 133** | **735 831** |
| banc *(hors lot)* | 296 884 | 66 013 | 124 436 | 143 147 | 836 964 | 105 158 | 1 572 602 |
| point-eau *(hors lot)* | 25 789 | 1 045 | 43 508 | 68 151 | 8 795 | 14 866 | 162 154 |

**Taux de nommage** : part des objets portant un tag `name` :

| thème | FR | BE | ES | IT | DE | CH |
|---|---:|---:|---:|---:|---:|---:|
| aire-de-jeux | 8 % | 18 % | 6 % | 10 % | 16 % | 11 % |
| aire-de-repos | 45 % | 0 % | 0 % | 11 % | 53 % | 0 % |
| aire-de-service | 0 % | 0 % | 0 % | 28 % | 0 % | 0 % |
| aire-de-pique-nique | 7 % | 0 % | 27 % | 13 % | 11 % | 15 % |
| table-de-pique-nique | 0 % | 0 % | 0 % | 0 % | 1 % | 0 % |
| barbecue | 0 % | 0 % | 0 % | 0 % | 16 % | 10 % |
| foyer | 0 % | 0 % | 0 % | 0 % | 6 % | 8 % |
| abri | 17 % | 1 % | 30 % | 24 % | 11 % | 11 % |

Ce qu'il faut en retenir :

- **L'Allemagne pèse 46 %** du lot par défaut à elle seule (339 807 objets).
  C'est elle, et non la somme des cinq autres, qui dimensionne le front.
- **Le nommage est un vrai problème, chiffré** : `table-de-pique-nique`, le
  deuxième thème en volume (174 801), est nommé à **0–1 % partout**. Sans le
  lot 2, ce sont 175 000 épingles « Table de pique-nique » indiscernables.
- Seules les aires de repos FR/DE (45 %, 53 %) et les abris ES/IT (30 %, 24 %)
  sont correctement nommés dans OSM.
- Les tags hors lot par défaut confirment leur exclusion : `amenity=bench` seul
  représente 1,57 M d'objets, plus du double du lot entier.

## API REST (`/api`)

| Méthode | Route | Rôle |
|---|---|---|
| GET | `/api/lieux` | Liste normalisée. Params : `bbox`, `eq` (répétable, AND), `note_min`, `note_max`, `updated_since` |
| GET | `/api/lieux/:id` | Détail (ajoute `description`), `404` si inconnu |
| GET | `/api/lieux/:id/notes` | Moyenne + nombre d'avis |
| POST | `/api/lieux/:id/notes` | Ajoute un avis `{ note: 1..5 }`, renvoie moyenne recalculée |
| GET | `/api/equipements` | Contrat des 9 équipements (emoji + clé) |
| POST | `/api/admin/grab` | Déclenche un grab (protégé par `ADMIN_TOKEN`) |

## Configuration (`.env`)

Voir [`.env.modele`](./.env.modele) : `PORT`, `MONGO_URI`, `CRON_SCHEDULE`,
`GRAB_ON_EMPTY`, `DEP_TTL_DAYS`, `GRAB_THROTTLE_MS`, `CORS_ORIGIN`, `ADMIN_TOKEN`.

## Modèle de données

Trois collections (cf. `v2.md` §3) : `lieux` (dénormalisée : coords effectives,
`equipementsActifs` triés, `noteAvg`/`noteCount`), `notes` (un doc par avis,
source de vérité), `departements` (cache Phase 1 du grabber, TTL 7 j).

Le **contrat des 9 équipements** (`inc/core/equipements.js`) est figé et partagé
backend/frontend ; `Logo Pinterest` est exclu de `equipementsActifs`.
