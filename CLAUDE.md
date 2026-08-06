# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

**v2** of a clickable map of French picnic areas (aires de pique-nique). A single
**Node.js / Express** process serves a REST API under `/api/*`, serves the static
frontend from `./public` at `/`, and hosts an in-process **cron grabber** that
scrapes `pique-nique.info` into **MongoDB** (the source of truth). Full spec:
`v2.md`. The original PHP prototype (`index.php`/`lieux.php`/`note.php` + JSON on
disk) has been replaced; `API.md`/`APP.md` describe superseded variants.

Folder conventions are inspired by `d:\web\sogest-api` (plain JS ESM, root
`db.js`/`server.js`, business logic in `inc/<domain>/`, routers in `routes/`,
scripts in `tools/`).

## Commands

```bash
npm run dev        # nodemon: API + static + cron
npm start          # node server.js
npm run grab       # one-shot full grab of pique-nique.info into MongoDB (~20 min)
npm run import-pbf                    # OSM import from Geofabrik extracts (multi-country)
npm run import-pbf -- --pays=CH       # …one country
npm run pays                          # recompute `pays` on lieux already in the DB
npm run toponymes -- --pays=FR        # build the toponym index (parks, woods, hamlets…)
npm run toponymes -- --bbox=w,s,e,n   # …one area only, via Overpass
npm run nommer -- --dry-run           # derive names for OSM lieux already in the DB
npm run nommer -- --pays=FR --kind=aire-de-jeux
node tools/mesure-osm-pays.js         # OSM volumes + naming rate per country (taginfo)
node tools/build-frontieres.js        # rebuild inc/geo/frontieres.json (one-shot)
npm run import     # one-shot import of OSM "pseudo-aires" via Overpass (8 themes)
npm run import -- --liste             # …list every theme, its OSM tags and its filter
npm run import -- picnic table banc   # …only these themes
npm run photo-queue                   # drain the on-demand photo queue by hand, verbose
npm run photo-queue -- --tout --batch=50
npm run photos-s3 -- --verifier       # test the S3 config (write + public read + delete)
npm run photos-s3                     # one-shot migration of local photos to S3
npm run photos-s3 -- --supprimer      # …and delete the local file once the DB is updated
npm run stations   # stations-service (prix-carburants.gouv.fr) + aires de repos/service (IGN BD TOPO)
npm run stations -- --pop=A           # …motorway stations only
npm run stations -- --aires           # …write only the IGN aires
npm run overrides  # apply manual GPS coordinate overrides (data/coords-overrides.json)
npm run photos     # photos per lieu: street-level (Panoramax→Mapillary) + aerial (Esri)
npm run photos -- --check             # test each provider's credentials
npm run photos -- --all               # query every provider, keep every view
npm run photos -- --lieu=999          # …for a single lieu
npm run grab -- --pays=BE             # …only the 10 Belgian provinces
npm run grab -- --lieu=999            # re-scrape ONE fiche (the full grab skips known ids)
npm run migrate    # import a legacy data/ folder (lieux, coords, notes)
```

**Node ≥ 20 required** (`package.json` `engines`). A `File is not defined` crash
on startup means an old Node (undici needs the `File` global from Node 20+); use
nvm's Node (`source ~/.nvm/nvm.sh`). Systemd/cron units must point at that binary.

**The app runs under pm2** as `picnic` (port 8421, from `.env`). Don't start a
server to test — `pm2 restart picnic` to pick up changes, then hit
`http://localhost:8421`.

**Scheduling.** Four things run on a schedule, and only four:
- the **pique-nique.info grabber**, *in-process* via node-cron
  (`inc/grabber/cron.js`, `CRON_SCHEDULE`, default `0 4 * * *`) — it lives inside
  `server.js`, so it only runs while the server does;
- the **photo queue**, also in-process (`inc/photos/worker.js`,
  `PHOTO_QUEUE_CRON`, default every minute) — see the on-demand photos note below;
- the **stations/aires import**, in the user's **system crontab** at 4:30 daily:
  `cd /home/renova/allweb/Pique-Nique-Finder && <nvm>/bin/node tools/import-stations.js >> logs/import-stations.log 2>&1`.
  The `cd` matters (dotenv reads `./.env`) and so does the absolute nvm node path
  (cron has no profile). `logs/` is gitignored via `*.log`; the file only grows —
  add logrotate if it ever matters;
- the **OSM/Overpass import**, also in the system crontab, **weekly** on Sunday at
  3:00 (`tools/import-osm.js >> logs/import-osm.log`). Weekly and not daily
  because a full sweep is 137 Overpass cells and ~2 h wall-clock — most of it
  spent backing off 429/504 from a free public service. It is deliberately *not*
  in node-cron: two hours inside the web server process would compete with real
  requests. Idempotent (upsert by `_id`), so a failed run is caught by the next.

`npm run photos` and `npm run overrides` are **manual**, never scheduled.

No build step, no test suite. JS deps for the frontend load from unpkg CDNs
(Leaflet 1.9.4, leaflet.markercluster 1.5.3, Turf 6.5.0). Backend deps: express,
mongodb, redis, cheerio, node-cron, cors, helmet, express-rate-limit, dotenv,
pdfkit, sharp.

## ⚠️ Branch `maplibre` — the map layer is MapLibre GL JS, not Leaflet

This branch exists to **compare** the two renderers; `master` is the Leaflet
version and stays the reference. Only the map layer changed — API, business
logic, filters, itinerary, share links, PDF sheet are untouched, and the
permalink format is deliberately **interchangeable between the two branches**.
Every bullet below that mentions Leaflet, markercluster, `L.marker` or
`bindPopup` describes `master`; here is what replaces it:

- **CDN**: `maplibre-gl@5.24.0` (js + css), Leaflet and markercluster dropped.
  **Version 5, not 6**: 6.0 ships ESM-only (no UMD bundle), which would force
  `app.js` to become a module.
- **Zoom convention**: a GL tile is 512 px where Leaflet's is 256, so **GL zoom =
  Leaflet zoom − 1** at equal scale. The permalink, the aggregate API
  (`tailleCellule`) and every threshold in the file reason in 256 px zoom.
  `zoomCarte()` translates one way, `setVue()` the other, and **nothing else
  calls `map.getZoom()`** — otherwise a link shared between the two branches
  would no longer point at the same view. `zoomEntier()` rounds it: GL zooms
  continuously, and a fractional zoom would mint a new aggregate cache key at
  every notch of the wheel.
- **Pins are images, not DOM nodes**: `map.addImage()` registers an atlas
  (`ajouterPin`, drawn at 2× with `pixelRatio: 2`), and a lieu carries the
  *name* of its icon in `properties.icon`. The drop shadow is **baked into the
  texture** — GL cannot apply a CSS `drop-shadow` to a symbol. The ~8 px of
  transparent padding under the tip of the PNG gabarit is cropped at
  registration (`rogne`), which is what `iconAnchor [13.5, 38]` did in Leaflet.
- **Two GeoJSON sources instead of two layer groups**: `lieux-groupes`
  (`cluster: true`, GL clusters in a worker) and `lieux-nus`. A source's cluster
  options are frozen at creation, so switching = emptying one and filling the
  other — exactly what `clusterGroup`/`plainGroup` did. `rebuildPins()` is the
  single publication point; it replaces both `updateMarkers()`'s full rebuild and
  markercluster's incremental `addLayers`.
- **Popups**: GL attaches nothing to a symbol, so the layer's `click` handler
  opens `ouvrirPopupLieu()`, one at a time. The whole reopen dance
  (`pendingReopenId`, waiting for the marker to render) **disappears** — a popup
  survives a `setData`. Tooltips (`bindTooltip`) become a frameless hover popup
  fed by `properties.tip`, set only on group leaders and aggregates.
- **Routes**: one `routes` source, one line layer, the selected alternative
  distinguished by a data-driven `line-opacity` (`['case', ['boolean', ['get',
  'sel'], …]]`). Selecting = `setData`, not rebuilding a layer.
- **Still DOM markers** (`maplibregl.Marker`): the two route endpoints and the
  hour marks — a handful of objects, with variable-width text that would
  otherwise need a glyph server. The style declares **no `glyphs`** on purpose:
  no layer draws text.
- **Rotation is off** (`dragRotate`, `pitchWithRotate`, `touchPitch`,
  `touchZoomRotate.disableRotation()`): the corridor filter, the bboxes and the
  hour marks all assume a north-up view.
- **Controls** are hand-written (`addControls`): zoom ±, locate, basemap, in one
  `maplibregl-ctrl-group`. The six basemaps are **all declared in the style**,
  one visible — switching is a `setLayoutProperty`, where `setStyle()` would
  destroy every source, layer and image.
- **Smoke test**: `public/app.js` was exercised under jsdom with a stubbed
  MapLibre (module evaluation, boot, grouping, popup click, route computation).
  It is not committed — a real browser is the only meaningful test of the
  rendering itself.

## Architecture notes

- **MongoDB is the database** (`db.js` connects, pings, `process.exit(1)` on
  failure, creates indexes). Collections: `lieux` (denormalized), `notes` (one
  doc per rating, source of truth), `departements` (grabber Phase-1 cache, 7-day
  TTL), `toponymes` (naming index, see below). No JSON-on-disk at runtime;
  `data/` only feeds `tools/migrate.js`.
- **Redis is optional** (`inc/core/redis.js`, `REDIS_URL`): it carries nothing but
  the photo queue. `getRedis()` returns `null` when it's unreachable and refuses
  to retry for 30 s, so an outage silently disables the queue instead of taking
  the site down — the opposite of the Mongo policy (`process.exit(1)`). The
  `client.on('error')` handler is **load-bearing**: without a listener node-redis
  turns a connection error into an uncaught exception that kills the process.
- **Equipment contract** — `inc/core/equipements.js` (`EQUIPEMENTS`, **11**
  keys + emoji, order matters) is shared by the grabber, the normalizer, and the
  frontend (via `GET /api/equipements`). `Logo Pinterest` is excluded from
  `equipementsActifs`; the 11 keys are forced onto every lieu. The first 9 come
  from the PHP prototype and stay frozen in that order; `Carburant` (⛽) was
  appended by the stations import, `Abri` (🛖) by the OSM shelter theme.
  **New keys append at the end** — the order
  drives the toolbar, and docs already in Mongo simply lack the key until
  rewritten (harmless: a lieu without it in `equipementsActifs` never matches
  the filter, no migration needed).
  `Table & banc` is **pre-selected on arrival** (`EQ_DEFAUT` in `public/app.js`):
  it is what the site is about, and without it a dense view shows mostly
  benches, shelters and fuel stations. It applies only when the URL carries no
  `eq` at all, and never on a `?lieu=` permalink — the shared lieu would be
  hidden by a filter its author never set. Cost: 235 pique-nique.info aires out
  of 6 151, those whose fiche mentions no table.
- **Normalization** (`inc/lieux/normalize.js`) runs at write time
  (grab/import/migrate/overrides): coords = override else scraped → number,
  `location` GeoJSON `[lon,lat]`,
  `equipementsActifs` sorted A→Z, `valid:false` when coords unusable (excluded
  from list responses), `nomSource` recording where the name comes from (see
  *Deriving a name* below). `noteAvg`/`noteCount` are denormalized onto `lieux` from
  the `notes` collection on every vote (`inc/lieux/notes.js`).
- **Route auto-mounting**: each `routes/*.js` exports `default` (an Express
  Router) + `routePath`; `server.js` mounts them at `/api${routePath}`. `lieux`
  and `notes` both mount on `/lieux` (paths `/:id` vs `/:id/notes` don't overlap).
  Handlers use the `handleResponse` wrapper from `inc/core/response.js`.
- **Frontend is decoupled** (`public/`): `app.js` boots by fetching
  `/api/lieux?source=pique-nique.info` + `/api/equipements`, then all logic is
  client-side (Leaflet + markercluster, Turf `pointToLineDistance` for the 10 km
  route filter, autocomplete via Photon/Nominatim, OSRM routing). Filter/route
  state lives in the URL via `history.replaceState`.
- **Hybrid map loading** (scales to 50k+ OSM points): pique-nique.info aires
  (~6k) are loaded **eagerly** at boot (so name-autocomplete and the route
  corridor stay complete for them); every other source (`LAZY_SOURCES`: OSM,
  prix-carburants, IGN BD TOPO) is loaded **lazily by bbox**
  — `loadOsmForView()` on `moveend` (debounced) above `OSM_MIN_ZOOM` (11), plus
  `loadOsmForRoute()` along the itinerary. `addLieux()` dedups by id (`loadedIds`),
  creates markers, and adds only new ones to the cluster (no full rebuild on pan);
  `updateMarkers()` is the full rebuild, reserved for filter changes. `lastOsmBbox`
  skips refetching a contained view. Below zoom 11 only pique-nique pins show.
  Clustering stops at `NO_CLUSTER_ZOOM` (10, `disableClusteringAtZoom`): from
  there every pin is drawn individually. Note the two thresholds don't coincide
  — at zoom 10 the pique-nique pins are already unclustered while the lazy
  sources haven't loaded yet.
- **One scheduler for every view load** (`refreshView()` in `public/app.js`):
  boot and `moveend` go through the *same* entry point, and both the bbox load
  (`scheduleOsmForView`, `debounce`) and the aggregates (`syncClusters()`, its own
  `AGG_DEBOUNCE` timer) **defer their request by 300 ms**. The delay is not
  comfort: restoring `?lat/lon/z` calls an animated `setView`, which only
  publishes the new zoom on the *next frame* — an immediate call therefore fired
  on the default view (France at zoom 6) and the animation's `moveend` fired a
  second one on the requested view, two aggregate requests for one page load.
  Same story on a fast zoom burst, where every notch used to stack its request.
  What the debounce lets through, an `AbortController` cancels: a newer request
  **aborts** the one in flight (`aggAbort`, `osmAbort`) instead of merely
  discarding its answer, so the server stops computing it. `syncClusters()` is
  the single entry point on purpose — the *clearing* (route drawn, zoom back
  above the threshold) stays synchronous, only the fetch is deferred.
- **Loading indicator** (`#loadIndicator`, floating bottom-right, no frame): lit while
  any lieux request is in flight — boot, bbox, aggregates, route corridor — via
  the `fetchLieux()` wrapper. A **counter**, not a boolean: several loads overlap
  when crossing the zoom threshold and the first one to finish would switch off
  the others' indicator. Shown after `LOAD_DELAI` (200 ms) so a cached answer
  doesn't make it flash. It floats over the map with no card behind it, so its
  contrast comes from a white `drop-shadow` halo, and `pointer-events: none`
  keeps it from swallowing gestures. On mobile it shifts left of the filter
  rail, which owns that corner.
- **Pins & popup by source**: `isPseudoLieu(l)` (any source other than
  `pique-nique.info`, or an id prefixed `osm:`/`fuel:`/`ign:`) drives both, via
  `iconFor()`. pique-nique.info → `PICNIC_ICON` (`marker-picnic.png`); every
  other source is keyed by `kind` in `KIND_ICONS` — `station-service` →
  `pin-station.png`, `aire-de-jeux` → `pin-parc.png`, `aire-de-repos` →
  `pin-repos.png`, `table-de-pique-nique` → `marker-picnic.png` (the same pin as
  pique-nique.info: it *is* the same object on the ground, and the popup is what
  states the provenance); anything with no entry falls back to the default
  **blue** Leaflet pin. A **group carries the same pin as a lone lieu** of its
  kind — the numbered teardrop it used to wear read as one more category, where
  the pictogram says what is actually there; the count lives in the popup title
  and the leader's tooltip. All of them go through `makeImagePin()`, which assumes the shared
  gabarit of `public/icons/pin-*.png`: **102×150 with ~8 px of transparent
  padding below the tip**, hence `iconSize [27,40]` but `iconAnchor [13.5,38]` —
  anchoring at 40 would float every pin two pixels above its coordinate. A new
  PNG must match that gabarit or carry its own size. `makePinIcon()` (coloured
  SVG teardrop) survives only for route étapes, the one pin that must carry a
  number. Adding a drawn pin = drop a PNG in `public/icons` + one line in
  `KIND_ICONS`.
  Pseudo-aire popups show a provenance badge
  (`PSEUDO_META[kind].label` + `LAZY_SOURCES[source]`) and omit the rating block
  (no notes); pique-nique.info popups link to `AireDetail.php` and keep ratings.
  Only OSM has a per-object public page (`openstreetmap.org/<type>/<id>`) —
  stations and IGN aires have none, so their popup title is plain text and the
  source button disappears (`detail === null`). The popup's `.btn-addons` bar
  always ends with a **copy-id** button (`data-copy-id`, wired by `setupCopyId()`
  on `popupopen`): the id is what the CLI tools want (`npm run grab -- --lieu=`,
  `data/coords-overrides.json`) and it appears nowhere else in the UI. The list API exposes `source` +
  `kind` on every item (`toListItem`), and `GET /api/lieux?source=` accepts a
  **comma-separated list** (`$in`), which is how one bbox request pulls all three
  lazy sources.
- **Deriving a name** (`inc/geo/toponymes.js` + `inc/lieux/nommage.js` +
  `tools/import-toponymes.js` + `tools/nommer.js`, collection `toponymes`):
  measured on the base, **99.5 % of `leisure=picnic_table` and 89 % of
  `leisure=playground` carry no `name` tag** — without treatment the map shows
  hundreds of thousands of identical « Table de pique-nique » pins. A lieu with
  no OSM name is therefore named after the **nearest toponym**: « Aire de jeux du
  Square des Billetottes ». Four classes, each with the radius beyond which it
  stops describing the place (`parc` 250 m, `naturel` 600 m, `lieudit` 1500 m,
  `localite` 6000 m); a **bbox containment** test wins over distance and the
  *smallest* containing bbox wins, which is what picks the square over the
  forest. The index is the same ~cell-per-radius hash grid used everywhere else
  (`refGrid`, the stations/aires join). **Mass Nominatim reverse geocoding is
  excluded** — its usage policy forbids it and 1 req/s over 470 000 lieux is five
  days. `nomSource` ('officiel'|'osm'|'toponyme'|'absent') is set by
  `normalizeLieu` and exposed as `nom_source`: a derived name **displays but is
  not searchable** (`localSearch` skips it), else the user would search a name
  that exists nowhere. Toponyms come from the **same Geofabrik extract** as the
  lieux (`exporterGeojson`, a second `osmium tags-filter` pass — run
  `npm run toponymes` right after `import-pbf -- --garder` and the download is
  paid once) or, for one area, from Overpass (`out bb`, *not* `out center`: the
  emprise is what makes containment possible). Both OSM importers pass the index
  to `elementToRaw` and name at write time; `npm run nommer` replays it over
  lieux already stored, **country by country** because the index is in memory.
- **Duplicate pins across sources** (`DUP_RULES` in `public/app.js`): imports
  overlap — an OSM playground often *is* an aire already described by
  pique-nique.info, an OSM rest area *is* an emprise the IGN has named. A lieu
  whose `kind` has a rule is hidden when a lieu of **any** of the rule's
  reference names sits within its radius. A reference name is either a source
  (`pique-nique.info`, `ign-bdtopo`) or a kind (`kind:aire-de-pique-nique`) —
  the kind form exists because the OSM themes overlap *each other*: a picnic
  table, a bbq or a shelter almost always sits inside a `tourism=picnic_site`
  that already describes it. Radii: 100 m against pique-nique.info /
  picnic_site, 300 m for aire-de-repos / aire-de-service against ign-bdtopo (a
  polygon centroid is coarser than a point). Hidden = `dupPicnic`, read by
  `passesFilters()` (**after** the `isVia`
  bypass, so an étape stays visible) and by `localSearch()`. The reference index
  is a ~1.1 km hash grid (`refGrid`, 3×3 neighbourhood, keyed by reference name);
  `addLieux()` indexes the
  references of a batch **before** testing that batch's OSM lieux, since a bbox
  response is ordered by Mongo, not by source. Nothing is deleted — the doc stays
  reachable via `GET /api/lieux/:id`.
- **Merging repeated objects** (`GROUPES` in `public/app.js`): OSM maps every
  picnic table individually, so a ten-table area is ten stacked pins — 178 000
  tables for 99 000 distinct spots (**−44 % of pins**, −64 % inside Paris).
  A `kind` listed in `GROUPES` merges into **one pin at the barycentre**, with
  the count in the leader's tooltip (`majMeneur`, rebuilt at every new member —
  the pin itself carries no number) and a plural title that keeps the toponym
  (« 3 tables de pique-nique du Parc de l'Arsenal », `nomAffiche()`). Only
  **leaders** are indexed in `groupeGrid` — a follower never is, so a group can
  never grow by chaining and its radius stays bounded by `rayon` around the
  leader (chaining would have merged a 2 km riverbank into one pin). The leader
  is whoever arrived first (Mongo order), which is why the pin sits on the
  barycentre and not on the leader. Followers are `groupeMasque`, read by
  `passesFilters()` **after** the `isVia` bypass and by `localSearch()`, exactly
  like `dupPicnic`; nothing is deleted. Only `table-de-pique-nique` is enabled —
  extending is one line, measured gains for the others: barbecue −18 %, foyer
  −13 %, abri −12 %, aire de jeux −15 %.
- **Route waypoints ("étapes")**: when a departure *and* an arrival are set,
  every lieu popup gets an *Ajouter/Retirer du trajet* button (`viaLieux`, an
  ordered `[{id,nom,lat,lon}]`). Étapes are injected as OSRM waypoints
  (`from;via…;to` — OSRM then returns a single route, no alternatives) and as
  Google Maps `waypoints`; distance/durée in `#routeList` refresh automatically.
  The étape list also shows **per-leg** distance/duration between consecutive
  points, read from the selected route's OSRM `legs` (`routeLegs`, refreshed in
  `selectRoute`); `routeLegsKey` (a signature of from/via-ids/to) hides them
  while they are stale, i.e. between a reorder and OSRM's answer.
  Insertion position is guessed from `turf.nearestPointOnLine` along the current
  track, then reorderable by drag & drop in `#etapesBox` (pointer-event based, so
  it works on touch too — `touch-action:none` is required on the rows). Étapes
  are persisted in the permalink as `?via=id1,id2` and restored via
  `GET /api/lieux/:id` (an OSM étape may not be in the current bbox load), they
  bypass `passesFilters`, and their markers get an orange numbered pin.
  `updateMarkers()` reopens the popup it closed (`reopenPopup`) so adding an
  étape from a popup doesn't dismiss it. Under the list, `#etapeRecap` shows the
  total plus the **detour cost** vs the direct trip (`baseRoute`, cached per
  `baseKey()` = from|to|mode; seeded for free from the no-étape route, otherwise
  one extra OSRM call). A `#toggleNearby` checkbox (`showNearby`, `?near=0`)
  hides everything but the étapes while a route is drawn.
- **Hour marks along the route** (`routeChrono`/`renderHourMarks` in
  `public/app.js`): a blue pill on the track at every hour of travel — « 1 h »,
  « 2 h »… or **the time it will be** (« 12:00 ») as soon as a departure time is
  filled in (`#startTime`, `?start=`, echoed in the collapsed `#itinSummary`).
  Placement is driven by `annotation.duration`, the **per-segment** duration
  OSRM returns when the request asks for it (`&annotations=duration`, +18 % of
  payload): a mark placed pro rata of the *kilometres* lands ~25 km off, because
  the first hour out of a village covers 68 km where a motorway hour covers 96.
  The legs share their junction node (nodes = annotation + 1), so concatenating
  the annotations aligns exactly on the geometry. Two corrections matter: the
  per-segment sum falls ~1 % short of `route.duration` (turn and waypoint
  penalties are counted outside the segments) and is rescaled onto the announced
  total; and **each étape costs a flat `PAUSE_ETAPE` (30 min)** — an étape is a
  place you stop at, not a waypoint you drive past. The pause elapses *before*
  leaving the point (`cum[i+1] = cum[i] + pause + segment`), otherwise it would
  be smeared over the next segment and the position would drift during the
  stop. Same constant, duplicated on purpose in `inc/print/routesheet.js`, so the
  PDF and the screen never announce two different durations for one trip.
  `routeChrono(route).at(sec)` is the single entry point (binary search over the
  cumulative array) — anything needing « where am I at T » goes through it.
- **Route display mode**: as soon as a route is drawn, markers leave the cluster
  for `plainGroup` (a plain `L.layerGroup`) so every pin shows individually —
  `unclustered` + `setClustering()` switch the layer, `addMarkers()`/`showMarker()`
  hide the API differences (`addLayers`/`zoomToShowLayer` are markercluster-only).
  The corridor filter is what keeps the count sane; without a route the cluster
  comes back. Endpoints get their own markers (`ORIGIN_ICON` white dot,
  `FINISH_ICON` checkered flag) via `updateEndpointMarkers()`.
- **Short share links** (`inc/itineraires/`, `routes/itineraires.js`, collection
  `itineraires`): the 🔗 button stores the current permalink query string under an
  8-char code and copies `/i/<code>`. **Nothing is stored until the button is
  used.** Creation returns a `token` kept in `localStorage` (`share-token:<code>`)
  and required by `PUT` — the code alone is read-only. While the owner has the
  token, every `syncURL()` debounce-pushes the new state, so a link already sent
  always resolves to the latest version; `clearItinerary()` drops the code so a
  new trip gets a new link. `/i/:id` serves `index.html` (hence the **absolute**
  asset paths in it), and `resolveShortLink()` swaps `initialParams` for the
  stored query before any restoration, then rewrites the URL to the long form.
  **Sharing the edit right** = sharing the token, and the only carrier is the
  link: the share box offers *Lecture seule* (`/i/<code>`) or *Modifiable*
  (`/i/<code>?t=<token>`, `shareMode`/`shareLinkUrl()`). Whoever opens the second
  form stores the token in their own `localStorage` and their `syncURL()` pushes
  under the same code from then on — several people edit one itinerary, last
  write wins, and there is **no revocation** (the token is the only secret; undo
  means creating a new link). `resolveShortLink()` reads `?t=` **before** the
  `replaceState` that swaps the query string for the stored state, else the token
  would be erased on arrival. `ensureShareLink()` deliberately returns the
  read-only form — it is what the PDF route sheet prints, and a write token has
  no business on a sheet of paper that circulates.
- **Unified two-mode search panel** (v2 UX change, `v2.md` §6.1): a segmented
  control toggles between *Lieu* and *Itinéraire*; only one form is visible at a
  time. Mode persists in `localStorage 'search-mode'` and the `?panel=` permalink;
  `from`/`to` in the URL force Itinéraire mode.
- **Collapsed panel** (all widths): the panel re-collapses on any `touchstart` on
  the map container and on Leaflet `dragstart` (which is what carries a
  mouse-drag on desktop) — deliberately *not* `movestart`, which also fires on
  programmatic `setView` (search, fitBounds) and would collapse without a
  gesture. It can also be folded on demand from `#btnCollapsePanel`, the chevron
  at the bottom right of the card: dragging the map is not always the gesture one
  wants in order to read what sits underneath. Collapsed,
  `#searchPanel` shows only `#panelMini`: active tab + a summary of what is being
  searched (`miniSummaryText()`: the `#searchInput` value, or `Départ → Arrivée`)
  + a "touchez/cliquez pour rouvrir" CTA (`isTouchLayout()` picks the verb).
  `syncURL()` refreshes that summary while collapsed. Only the **boot** state
  still depends on width: `isMobileLayout()` (≤ 640 px) starts collapsed, a wide
  screen starts open — that is where a search begins. The brand bar stays,
  logo-only on mobile (tagline hidden). `switchMode()` re-expands (a popup's
  "Itinéraire depuis ici" switches mode from the map).
- **Permalink gotcha**: `syncURL()` rewrites the URL early during boot, so
  restoration reads a captured `initialParams` snapshot (not live
  `location.search`) — otherwise `?lieu` is stripped before it's restored.
- **markercluster timing**: `chunkedLoading` adds markers asynchronously;
  `restoreOpenLieu()` waits for the marker's `_icon`/`__parent` before calling
  `zoomToShowLayer`, else the popup never opens.
- **Scraping is fragile by design** (`inc/grabber/scrape.js`, cheerio port of the
  PHP XPath parser): keys off text labels ("Latitude", "Description",
  "Equipements"). A failed fetch returns `null` → the lieu is skipped, never
  partially written. Throttled 200 ms between detail fetches.
- **Grab flow** (`inc/grabber/index.js`, `runGrab`, in-process lock `isGrabbing`):
  *Phase 1* collects ids per **zone** (`getZones`/`collectIds`, 7-day Mongo cache
  in `departements`, returns `{ids, source}` where source ∈ cache/fetched/fallback).
  *Phase 2* is **incremental** — a lieu already present in `lieux` is skipped
  (existence = skip), unknown ids are scraped + upserted. Returns
  `{discovered, inserted, skipped, failed}`. `runGrab({verbose})` logs one line per
  zone and per lieu; `tools/grab.js` (`npm run grab`) passes `verbose:true`,
  while cron/boot/admin stay quiet. Because Phase 2 skips existing lieux, editing a
  lieu already in the DB requires the overrides script, not a re-grab.
- **France + Belgium** (`inc/grabber/departements.js`, `PAYS`): a zone is a
  French department (01..95, 2A/2B, 971..976) or a Belgian province (**400..409**,
  no Brussels-Capital). Belgium is listed under `/BE/AireRecherche.php?departement=`
  but its **fiches are served by the root** — `/BE/AireDetail.php?lieu=5067`
  returns an empty shell while `/AireDetail.php?lieu=5067` returns the real page,
  so Phase 2 and `scrape.js` are untouched. Lieu ids share one global namespace
  (no FR/BE collision). Zone cache keys are prefixed only for non-FR countries
  (`BE-400`), so the existing `departements` entries stay valid. Each lieu carries
  `pays` ('FR'|'BE'), set by Phase 1 — the fiche itself never says which country
  it is in — and absent from OSM/station imports. `runGrab({pays})` /
  `npm run grab -- --pays=BE` restricts the sweep. 56 Belgian aires at first
  import, 7 of them with `valid:false` because the *source* publishes no
  coordinates for them (same gap as the 33 French ones — not a scraper bug).
- **Country of a lieu** (`inc/geo/pays.js` + `inc/geo/frontieres.json`): `pays`
  (ISO 3166-1 alpha-2) is computed by **point-in-polygon on the coordinates** in
  `normalizeLieu`, never from the import zone — grids and extracts overlap at
  borders, so a zone-derived country would depend on the order of runs. The
  boundaries are Natural Earth 1:10m, simplified by `tools/build-frontieres.js`
  with a tolerance **proportional to each ring's extent**: a flat 0.01° cut
  Réunion down to 23 points and put Saint-Pierre "outside France". They live in
  `inc/geo/` and **not** in `data/`, which is gitignored while the code depends
  on the file at runtime. A **coastal fallback** attaches a point not inside any
  polygon to the nearest border within 12 km: Ajaccio, Saint-Pierre and
  Mamoudzou are at sea in the raw Natural Earth data — that is the source's
  coastline, not the simplification. `npm run pays` recomputes the field on
  lieux already stored; it revealed that only **43 %** of the base was actually
  in France (98 556 objects in Germany, 38 461 in Switzerland…), the bbox sweep
  having spilled massively across borders.
- **OSM import from extracts** (`inc/grabber/pbf.js` + `tools/import-osm-pbf.js`,
  `npm run import-pbf`): downloads the Geofabrik `.osm.pbf` per country,
  `osmium tags-filter` on the themes, `osmium export -f geojsonseq`, then upserts.
  **~1 min per country** against ~2 h for France alone via Overpass. Overpass
  stays for targeted refreshes — this adds a path, it doesn't remove one, and
  the two produce **identical documents** (verified: 4000/4000 Swiss lieux
  unchanged on nom/kind/lat/lon/equipementsActifs after re-import).
  Three traps, all of which cost real objects:
  * `--geometry-types=point,polygon` is mandatory — by default osmium emits every
    closed way **twice**, as linestring then polygon;
  * `--add-unique-id=type_id` numbers polygons with **area** ids (`a8772666`),
    not `w`/`r`. Undecoded, 40 % of objects vanish silently. libosmium's rule:
    area = way×2, or relation×2+1 (verified against the OSM API);
  * geojsonseq (RFC 8142) prefixes each record with an **RS byte** (0x1e) —
    `JSON.parse` fails on the first line without stripping it.
  Ways/relations are reduced to their **bbox centre**, which is what Overpass
  `out center` computes — an area centroid would move every existing pin.
  Strictly **sequential by design**: the six extracts weigh 14.8 GB for ~9 GB
  free; download, filter, write, delete, next country. `osmium-tool` is a
  **system** dependency (`apt install osmium-tool`), not an npm module.
- **OSM pseudo-aires import** (`inc/grabber/overpass.js` + `tools/import-osm.js`,
  `npm run import`): loads OSM themes via the **Overpass API**. These are **not**
  from pique-nique.info: `source:'openstreetmap'`, `_id` prefixed
  `osm:<n|w|r><id>` (no collision with numeric ids), `noteAvg/noteCount` never set.
  Ten themes are declared in `KINDS`, each pairing an Overpass `filter` with an
  equivalent JS `match` (one query returns every theme mixed, so each element has
  to be re-attributed) and a `base` equipment set — **`base` is the link between
  an OSM tag and the frontend filter**, on top of which `equipementsFromTags`
  enriches from the element's own tags (`bbq=yes`, `toilets=yes`, `shelter=yes`,
  `fireplace=yes`…). Themes: `leisure=playground`, `highway=rest_area`,
  `highway=services`, `tourism=picnic_site`, `leisure=picnic_table`,
  `amenity=bbq`, `leisure=firepit`, `amenity=shelter`, plus `amenity=bench` and
  `amenity=drinking_water`. `amenity=shelter` **excludes
  `shelter_type=public_transport`**, else the import is mostly bus stops
  (111 314 shelters in France, a majority of them abribus).
  `DEFAUT` (the 8 first) is what a bare `npm run import` sweeps: a bench or a
  drinking fountain is not a place to picnic, and `amenity=bench` is so large
  that Overpass times out merely **counting** it. Both stay importable by name
  (`npm run import -- banc eau`); `--liste` prints the table.
  The territory is swept as a **bbox grid** (`franceCells`,
  metropole + Corsica + DROM; raw bbox, so border countries spill in — accepted);
  each cell POSTs all requested themes in one query with a fallback endpoint +
  retries; `out center tags` yields a point even for ways/relations. Idempotent
  upsert by `_id` (re-run to refresh), throttled 1.5 s/cell.
  **Weekly** in the system crontab (Sunday 3:00) — see *Scheduling* above.
- **Stations-service & aires d'autoroute** (`inc/grabber/carburants.js` +
  `inc/grabber/bdtopo.js` + `tools/import-stations.js`, `npm run stations`) —
  the **only scheduled import** (daily crontab at 4:30, see below). Two official
  sources, deliberately separate because neither covers the other:
  * *Fuel stations* — the « Prix des carburants en France » flux
    (prix-carburants.gouv.fr via data.economie.gouv.fr's Opendatasoft API),
    ~9 800 points of sale. `source:'prix-carburants.gouv.fr'`,
    `kind:'station-service'`, `_id` prefixed `fuel:`. Fetched through
    `/exports/json`, **not** `/records`: the latter caps `offset+limit` at
    10 000, barely above the station count. **Prices are deliberately dropped**
    (volatile, useless here); the description keeps address, `pop` (A =
    motorway / R = road), available fuel types and services. Two services map
    onto the contract (`Toilettes publiques`→`Wc`,
    `Aire de camping-cars`→`Camping-car`); `Carburant` is always true.
  * *Rest / service areas* — IGN **BD TOPO®** `equipement_de_transport` where
    `nature = 'Aire de repos ou de service'`, over the Géoplateforme WFS (~1 430
    emprises, paged 1 000 at a time). `source:'ign-bdtopo'`, `kind` from
    `nature_detaillee`, `_id` = `ign:<cleabs>`. It's the only national base that
    *names* and *delimits* aires. The polygon is reduced to a centroid
    (`centroidOf`, signed-area on the largest outer ring, bbox-centre fallback;
    BD TOPO vertices carry a bogus `Z = -1000`). Features not `En service` are
    skipped.
  * *Spatial join* — an aire gets `Carburant` **only** when a station of the flux
    falls inside one of its rings (ray casting) or within `JOIN_TOLERANCE_M`
    (150 m) of its outline; stations are indexed in a ~1.1 km grid. Fuel on an
    aire is never presumed: last run, 449 of 1 429 aires had one, 980 did not.
    That's the whole point of importing both sets.
  CLI: `--stations` / `--aires` to restrict the write (the fuel flux is
  downloaded either way — it's what the join needs), `--pop=A|R` to restrict to
  motorway or road stations.
- **Photos of a lieu** (`inc/streetlevel/*` + `tools/fetch-photos.js`,
  `npm run photos`): per lieu, a street-level fallback chain **Panoramax →
  Mapillary** queried on the lieu's exact GPS, **plus an aerial view that is
  always fetched** (`aerial.js`, Esri World Imagery at z19 ≈ 0.2 m/px — the max
  served in France, verified via Esri's `tilemap` endpoint). The aerial view is
  deliberately *not* in the chain: it covers the whole territory, so it would
  always win; for isolated aires it is often the only image available. Every
  street-level provider exposes the same `available()/find()/fetchImage()`
  contract, so a stage can be added or dropped without touching the rest; a stage
  that throws is skipped, never fatal. Mapillary needs `MAPILLARY_TOKEN` (the
  Access Token, `MLY|…` — *not* the Client secret) and is silently omitted
  without it. The camera is on the road and the lieu is beside it, so the heading
  is computed **from the camera position** (`bearing()`), 360° captures are
  cropped to that heading (`cropEquirect`, needs `sharp`), and flat shots are
  rejected when their own azimuth misses the target by more than
  `--max-hors-axe` (they can't be reoriented). The azimuth convention differs per
  provider and both were verified against a landmark: Panoramax's refers to the
  equirect's **left** column, Mapillary's (GPano) to its **center** — hence the
  per-provider `azimuthAt`. Results land in
  `public/photos/street/<id>-<provider>.jpg` + `lieu.photoStreet` (primary) and
  `lieu.photosStreet[]` (all views — `--all` queries every street provider
  instead of stopping at the first hit); a lieu with no street coverage still
  gets its aerial view, and `photoStreetMiss` only records the *street-level*
  miss. `--check` probes every source, `--sans-aerien`/`--zoom-aerien` tune the
  satellite view.
- **Photos on demand** (`inc/photos/*` + `routes/photos.js`): opening a lieu's
  popup fires `POST /api/lieux/:id/photos` (`signalPhotoNeed`, once per id per
  session); the server pushes the id into a Redis **SET** (`picnic:photos:queue`)
  and `inc/photos/worker.js` drains it every minute, `PHOTO_QUEUE_BATCH` lieux at
  a time. A set, not a list: ten clicks on the same pin are one job, and `SPOP`
  removes ids as it hands them out, so overlapping runs never collide — that *is*
  the purge. **The route filters, not the worker**: an id is only queued when the
  lieu exists and has neither `photoStreet` nor `photoStreetMiss`, so the public
  endpoint can't fill Redis with no-ops (`MAX_QUEUE` 1000 caps it anyway). This
  exists because ~120 000 lieux have never been photographed and a full
  `npm run photos` over them is unrealistic — only what someone actually opened
  gets fetched. The per-lieu work lives in `inc/streetlevel/fetch.js`
  (`fetchPhotosForLieu`), shared verbatim with the CLI so both write the same
  document. `routes/photos.js` mounts on `/lieux` and **must be registered before
  `lieux`** in `server.js`, else its `GET /photos-queue` is swallowed by
  `lieux`'s `GET /:id`.
- **Photo storage** (`inc/photos/storage.js`): **one single write point** for
  every photo in the project — `putPhoto(id, provider, buffer)` returns
  `{url, storage}`, and nothing else in the codebase knows where the bytes
  landed. Two modes, chosen by configuration alone: S3-compatible object storage
  when `S3_ENDPOINT` + `S3_BUCKET` + both keys are set, else
  `public/photos/street`. **S3 is optional on purpose** — the app must run on a
  machine with no object storage, and both modes return the same
  `/photos/street/…` URL, so they coexist during a migration. The SDK is
  imported lazily, so an unconfigured install never loads it. `checkStorage()` (`npm run photos-s3 -- --verifier`) writes,
  **re-reads over public HTTP**, then deletes: the common failure is not
  authentication but a private bucket, where the upload succeeds and the image
  never displays.
- **The URL in Mongo is always `/photos/street/<file>`**, never a bucket URL —
  `storage` ('s3'|'local'|'absent') is what records where the bytes are. That
  path is served by **`inc/photos/proxy.js`**, mounted in `server.js` **before
  `express.static`** (a leftover local file would otherwise shadow the bucket).
  It relays the bytes with `GetObjectCommand` — a real proxy, not a 302: the
  bucket name never reaches the browser, and the bucket may stay private. Cache
  headers are one year `immutable`, repeated in `CDN-Cache-Control` and
  `Cloudflare-CDN-Cache-Control` (Cloudflare reads those first, and `.jpg` is
  cached by default), and `If-None-Match` is forwarded to S3 so a 304 costs no
  bytes. The filename is validated against `/^[A-Za-z0-9._-]+\.(jpg|…)$/` — one
  filename, never a path, which blocks both directory traversal and reading an
  arbitrary key. Unknown object or no S3 → `next()`, so the static handler still
  answers. **Why the proxy rather than storing bucket URLs**: the rows in `lieux`
  stay independent of the host — changing bucket, region, or going back to local
  disk no longer means rewriting 42 000 documents.
- **Migrating photos to S3** (`tools/migrate-photos-s3.js`, `npm run photos-s3`):
  uploads every view whose `storage` is not yet `'s3'`, then marks it.
  **Resumability comes from the Mongo update itself** — a migrated view drops out
  of the filter, so a re-run never redoes finished work and an interruption costs
  at most one lieu's uploads (same key, same bytes, the overwrite is idempotent).
  A lieu is written to Mongo only once *all* its views are done, never
  half-migrated. Local files are **kept** unless `--supprimer`, so a bad result
  is recoverable. A view whose local file has vanished is marked
  `storage:'absent'` rather than gaining a dangling S3 reference — and so that it
  stops being re-selected on every run. The script also repairs absolute bucket
  URLs left by its own first version (before the proxy existed), rewriting them
  to `/photos/street/…` without re-uploading. Done once for real: **42 779 lieux,
  61 414 views, 7.52 GB in 22 min**, then `public/photos/street` was emptied
  after a name-by-name diff against the bucket showed 0 local file missing.
- **One photo per fiche** (`inc/grabber/scrape.js`): a pique-nique.info detail
  page also shows thumbnails of *neighbouring* aires ("Aires à proximité"). Those
  are wrapped in `<a>`, the aire's own photo is not — that structural test is the
  discriminator (the `alt` differs only by capitalisation, far too fragile). The
  scraper keeps at most one photo. A one-shot `tools/refresh-photos.js` replayed
  the extraction over the fiches stored by the buggy version; it was deleted once
  the base was clean (0 fiche left with more than one photo). To re-scrape a
  single fiche the incremental grab would skip: `npm run grab -- --lieu=<id>`.
- **Route sheet PDF** (`inc/print/*` + `routes/print.js`): the 🖨 button POSTs to
  `/api/print/itineraire` and **downloads a real PDF** (pdfkit), rendered
  server-side because the sheet needs the actual basemap. `staticmap.js` does the
  slippy-tile math itself, fetches the tiles of the style currently selected in
  the UI (capped at `MAX_TILES`, 4-at-a-time, real User-Agent — these are public
  tile servers), stitches them with sharp and composites an SVG overlay (route +
  D/1..n/A pins). The client sends only a **turf-simplified** geometry, the legs
  and the étape **ids** — the server re-reads the fiches from Mongo for names,
  photos, equipements and notes, so the POST body stays small. Beware: pdfkit's
  standard fonts are **WinAnsi**, so accents are fine but `→`, `−`, `…` are not —
  everything user-visible goes through `wa()` in `routesheet.js`.
- **Lieu card gallery**: every image of a lieu in one scroll-snap carousel
  (`galleryHTML`/`setupGallery`), arrows + dots, one photo at a time. Order is by
  decreasing usefulness — **street-level views → `photos[]` → aerial view** — so
  the satellite shot, which is always present, is never the main image while a
  real photo of the place exists. `routes/print.js` applies the same preference
  for the PDF thumbnails. The popup width is pinned (`minWidth === maxWidth`) because the snap
  step is the track width — a variable width would land between two photos.
- **Toolbar icons**: `EQUIPEMENTS` entries may carry an optional `icon` (a URL
  under `public/`) that overrides the emoji in the filter rail — used for the
  picnic table, which no emoji renders convincingly.
- **Manual coord overrides** (`data/coords-overrides.json` +
  `inc/lieux/overrides.js` + `tools/apply-overrides.js`, `npm run overrides`): a
  single hand-edited JSON `{ "<id>": {latitude, longitude} }` (id = numeric or
  `osm:…`; `_`-prefixed keys and null entries ignored). Feeds `normalizeLieu`'s
  `override` param → `coordsOverride` set, `location`/`valid` recomputed. `npm run
  overrides` applies to lieux **already in the DB** (rebuilds a raw from the doc,
  preserves nom/equipements/photos/source/kind); the grab also applies overrides
  to freshly scraped fiches. Use this to fix bad pique-nique.info coordinates.
- **Third-party services** (Photon, Nominatim, OSRM, OSM tiles) are called
  **directly from the browser**, as in the prototype. Optional `/api` proxies are
  described in `v2.md` §5.6 but not implemented.
```
