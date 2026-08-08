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
npm run admin -- --liste              # list the administrator accounts
npm run admin -- alice@example.com    # grant the role (the account must exist)
npm run admin -- --retirer alice@example.com
```

**Node ≥ 20 required** (`package.json` `engines`). A `File is not defined` crash
on startup means an old Node (undici needs the `File` global from Node 20+); use
nvm's Node (`source ~/.nvm/nvm.sh`). Systemd/cron units must point at that binary.

**The app runs under pm2** as `picnic` (port 8421, from `.env`). Don't start a
server to test : `pm2 restart picnic` to pick up changes, then hit
`http://localhost:8421`.

**Scheduling.** Four things run on a schedule, and only four:
- the **pique-nique.info grabber**, *in-process* via node-cron
  (`inc/grabber/cron.js`, `CRON_SCHEDULE`, default `0 4 * * *`) : it lives inside
  `server.js`, so it only runs while the server does;
- the **photo queue**, also in-process (`inc/photos/worker.js`,
  `PHOTO_QUEUE_CRON`, default every minute) : see the on-demand photos note below;
- the **stations/aires import**, in the user's **system crontab** at 4:30 daily:
  `cd /home/renova/allweb/Pique-Nique-Finder && <nvm>/bin/node tools/import-stations.js >> logs/import-stations.log 2>&1`.
  The `cd` matters (dotenv reads `./.env`) and so does the absolute nvm node path
  (cron has no profile). `logs/` is gitignored via `*.log`; the file only grows,
  add logrotate if it ever matters;
- the **OSM/Overpass import**, also in the system crontab, **weekly** on Sunday at
  3:00 (`tools/import-osm.js >> logs/import-osm.log`). Weekly and not daily
  because a full sweep is 137 Overpass cells and ~2 h wall-clock, most of it
  spent backing off 429/504 from a free public service. It is deliberately *not*
  in node-cron: two hours inside the web server process would compete with real
  requests. Idempotent (upsert by `_id`), so a failed run is caught by the next.

`npm run photos` and `npm run overrides` are **manual**, never scheduled.

No build step, no test suite. JS deps for the frontend load from unpkg CDNs
(Leaflet 1.9.4, leaflet.markercluster 1.5.3, Turf 6.5.0). Backend deps: express,
mongodb, redis, cheerio, node-cron, cors, helmet, express-rate-limit, dotenv,
pdfkit, sharp.

## ⚠️ Branch `maplibre` : the map layer is MapLibre GL JS, not Leaflet

This branch exists to **compare** the two renderers; `master` is the Leaflet
version and stays the reference. Only the map layer changed, API, business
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
  calls `map.getZoom()`** : otherwise a link shared between the two branches
  would no longer point at the same view. `zoomEntier()` rounds it: GL zooms
  continuously, and a fractional zoom would mint a new aggregate cache key at
  every notch of the wheel.
- **Pins are images, not DOM nodes**: `map.addImage()` registers an atlas
  (`ajouterPin`, drawn at 2× with `pixelRatio: 2`), and a lieu carries the
  *name* of its icon in `properties.icon`. The drop shadow is **baked into the
  texture** : GL cannot apply a CSS `drop-shadow` to a symbol. The ~8 px of
  transparent padding under the tip of the PNG gabarit is cropped at
  registration (`rogne`), which is what `iconAnchor [13.5, 38]` did in Leaflet.
- **Two GeoJSON sources instead of two layer groups**: `lieux-groupes`
  (`cluster: true`, GL clusters in a worker) and `lieux-nus`. A source's cluster
  options are frozen at creation, so switching = emptying one and filling the
  other : exactly what `clusterGroup`/`plainGroup` did. `rebuildPins()` is the
  single publication point; it replaces both `updateMarkers()`'s full rebuild and
  markercluster's incremental `addLayers`.
- **Popups**: GL attaches nothing to a symbol, so the layer's `click` handler
  opens `ouvrirPopupLieu()`, one at a time. The whole reopen dance
  (`pendingReopenId`, waiting for the marker to render) **disappears** : a popup
  survives a `setData`. Tooltips (`bindTooltip`) become a frameless hover popup
  fed by `properties.tip`, set only on group leaders and aggregates.
- **Routes**: one `routes` source, one line layer, the selected alternative
  distinguished by a data-driven `line-opacity` (`['case', ['boolean', ['get',
  'sel'], …]]`). Selecting = `setData`, not rebuilding a layer.
- **Still DOM markers** (`maplibregl.Marker`): the two route endpoints and the
  hour marks, a handful of objects, with variable-width text that would
  otherwise need a glyph server. The style declares **no `glyphs`** on purpose:
  no layer draws text.
- **Rotation is off** (`dragRotate`, `pitchWithRotate`, `touchPitch`,
  `touchZoomRotate.disableRotation()`): the corridor filter, the bboxes and the
  hour marks all assume a north-up view.
- **Controls** are hand-written (`addControls`): zoom ±, locate, basemap, in one
  `maplibregl-ctrl-group`. The six basemaps are **all declared in the style**,
  one visible : switching is a `setLayoutProperty`, where `setStyle()` would
  destroy every source, layer and image.
- **Smoke test**: `public/app.js` was exercised under jsdom with a stubbed
  MapLibre (module evaluation, boot, grouping, popup click, route computation).
  It is not committed : a real browser is the only meaningful test of the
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
  the site down : the opposite of the Mongo policy (`process.exit(1)`). The
  `client.on('error')` handler is **load-bearing**: without a listener node-redis
  turns a connection error into an uncaught exception that kills the process.
- **Equipment contract** : `inc/core/equipements.js` (`EQUIPEMENTS`, **11**
  keys + emoji, order matters) is shared by the grabber, the normalizer, and the
  frontend (via `GET /api/equipements`). `Logo Pinterest` is excluded from
  `equipementsActifs`; the 11 keys are forced onto every lieu. The first 9 come
  from the PHP prototype and stay frozen in that order; `Carburant` (⛽) was
  appended by the stations import and `Café` (☕) by the OSM food & drink themes
 : one key for all seven of them (see the OSM import bullet). An earlier 11th,
  `Abri` (🛖), existed for the OSM
  shelter theme and **was removed with it** (see the OSM import bullet) : it was
  the last key, so nothing else shifted; the base was cleaned in place (`$pull`
  on `equipementsActifs`, `$unset` on `equipements.Abri`) because the popup
  prints that array verbatim.
  **New keys append at the end** : the order
  drives the toolbar, and docs already in Mongo simply lack the key until
  rewritten (harmless: a lieu without it in `equipementsActifs` never matches
  the filter, no migration needed).
  `Table & banc` is **pre-selected on arrival** (`EQ_DEFAUT` in `public/app.js`):
  it is what the site is about, and without it a dense view shows mostly
  benches and fuel stations. It applies only when the URL carries no
  `eq` at all, and never on a `?lieu=` permalink : the shared lieu would be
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
 : `loadOsmForView()` on `moveend` (debounced) above `OSM_MIN_ZOOM` (14), plus
  `loadOsmForRoute()` along the itinerary. `addLieux()` dedups by id (`loadedIds`),
  creates markers, and adds only new ones to the cluster (no full rebuild on pan);
  `updateMarkers()` is the full rebuild, reserved for filter changes. `lastOsmBbox`
  skips refetching a contained view. Below `OSM_MIN_ZOOM` only pique-nique pins
  show, plus the server-side aggregates.
  Clustering stops at `NO_CLUSTER_ZOOM` (10, `disableClusteringAtZoom`): from
  there every pin is drawn individually. Note the two thresholds don't coincide
 : at zoom 10 the pique-nique pins are already unclustered while the lazy
  sources haven't loaded yet.
  **The route corridor is loaded segment by segment, never as one bbox**
  (`boitesCouloir()` + `loadOsmForRoute()`): one bbox for a whole trip asks for a
  rectangle where the corridor is a ribbon. Measured on a Metz → Vareilles
  (675 km, 15 km corridor): the global bbox covers 95 336 km² and returns
  **34 560 lieux / 18.5 MB**, nearly all of them hundreds of km off the track;
  the same corridor cut into 40 km segments is 32 181 km², **4 343 distinct lieux
  over 17 requests / 3.0 MB**. The split follows the track's *real* length, not
  its point count (OSRM geometry is dense in towns, sparse on motorways), and
  consecutive segments share their junction point so no gap opens between their
  bboxes. Three requests at a time, a `corridorRun` token drops the results of a
  superseded route, a failed segment is retried once, and the corridor
  recomputation is coalesced (`planifierMajCouloir`) so 17 batches cost one turf
  pass, not 17. This is also what made the failure mode survivable: one 18 MB
  request that dies leaves the map permanently short of lieux, and **nothing
  reloads a corridor** : neither the equipment filters nor *voir les lieux à
  proximité*, which only re-sort what is already in memory.
- **Clicking an aggregate reframes on its extent** (`zoomerAgregat`): the
  server returns, per cell, the **bbox of that cell's lieux** (`$min`/`$max`
  inside the `$group` that was already running : no extra cost) and the click
  does a `fitBounds` on it. It used to zoom +3 fixed steps onto the cell's
  barycentre, which lands in the middle of nothing as soon as a cell holds two
  distant clumps : the view arrived **empty** right after a badge announcing
  thousands of lieux. `maxZoom` bounds the degenerate case (all lieux on one
  spot ⇒ zero-size bbox ⇒ `fitBounds` goes to max zoom) and sits above
  `OSM_MIN_ZOOM` so points load on arrival. The Redis cache key is versioned
  (`clusters:v2:`), without it, entries already stored would keep answering
  without the extent for their whole TTL.
- **Keyboard zoom**: Ctrl/⌘ + `+`/`=`/`−`/`_` zoom the **map** and cancel the
  browser's own zoom, on a full-screen map, browser zoom only enlarges the
  buttons. Disabled inside inputs, where those keys are typing. Ctrl+wheel is
  untouched (a system gesture, not cancellable) and the map already handles it.
- **One scheduler for every view load** (`refreshView()` in `public/app.js`):
  boot and `moveend` go through the *same* entry point, and both the bbox load
  (`scheduleOsmForView`, `debounce`) and the aggregates (`syncClusters()`, its own
  `AGG_DEBOUNCE` timer) **defer their request by 300 ms**. The delay is not
  comfort: restoring `?lat/lon/z` calls an animated `setView`, which only
  publishes the new zoom on the *next frame*, an immediate call therefore fired
  on the default view (France at zoom 6) and the animation's `moveend` fired a
  second one on the requested view, two aggregate requests for one page load.
  Same story on a fast zoom burst, where every notch used to stack its request.
  What the debounce lets through, an `AbortController` cancels: a newer request
  **aborts** the one in flight (`aggAbort`, `osmAbort`) instead of merely
  discarding its answer, so the server stops computing it. `syncClusters()` is
  the single entry point on purpose : the *clearing* (route drawn, zoom back
  above the threshold) stays synchronous, only the fetch is deferred.
- **Loading indicator** (`#loadIndicator`, in the filter rail's axis, no frame): lit while
  any lieux request is in flight (boot, bbox, aggregates, route corridor) via
  the `fetchLieux()` wrapper. A **counter**, not a boolean: several loads overlap
  when crossing the zoom threshold and the first one to finish would switch off
  the others' indicator. Shown after `LOAD_DELAI` (200 ms) so a cached answer
  doesn't make it flash. It is a **child of `#toolbar` but positioned out of its
  card** (`position:absolute; top:100%`), so it reads as the rail's next icon
  while carrying neither the white background nor the border of a `.tool-btn`,
  it is a status, not a control. Being out of flow it never changes the rail's
  height, and `top:100%` keeps it glued to the bottom whatever the number of
  filters (which comes from the equipment contract, not from the CSS). It floats
  over the map with no card behind it, so its contrast comes from a white
  `drop-shadow` halo, and `pointer-events: none` keeps it from swallowing
  gestures. On mobile the rail sits at the bottom-right, so the indicator flips
  **above** it (`bottom:100%`), below, it would land on the attribution.
- **Pins & popup by source**: `isPseudoLieu(l)` (any source other than
  `pique-nique.info`, or an id prefixed `osm:`/`fuel:`/`ign:`) drives both, via
  `iconFor()`. pique-nique.info → `PICNIC_ICON` (`marker-picnic.png`); every
  other source is keyed by `kind` in `KIND_ICONS`, `station-service` →
  `pin-station.png`, `aire-de-jeux` → `pin-parc.png`, `aire-de-repos` →
  `pin-repos.png`, `table-de-pique-nique` → `marker-picnic.png` (the same pin as
  pique-nique.info: it *is* the same object on the ground, and the popup is what
  states the provenance); anything with no entry falls back to the default
  **blue** Leaflet pin. A **group carries the same pin as a lone lieu** of its
  kind : the numbered teardrop it used to wear read as one more category, where
  the pictogram says what is actually there; the count lives in the popup title
  and the leader's tooltip. All of them go through `makeImagePin()`, which assumes the shared
  gabarit of `public/icons/pin-*.png`: **102×150 with ~8 px of transparent
  padding below the tip**, hence `iconSize [27,40]` but `iconAnchor [13.5,38]`,
  anchoring at 40 would float every pin two pixels above its coordinate. A new
  PNG must match that gabarit or carry its own size. `makePinIcon()` (coloured
  SVG teardrop) survives only for route étapes, the one pin that must carry a
  number. Adding a drawn pin = drop a PNG in `public/icons` + one line in
  `KIND_ICONS`.
  Pseudo-aire popups show a provenance badge
  (`PSEUDO_META[kind].label` + `LAZY_SOURCES[source]`) and omit the rating block
  (no notes); pique-nique.info popups link to `AireDetail.php` and keep ratings.
  Only OSM has a per-object public page (`openstreetmap.org/<type>/<id>`) :
  stations and IGN aires have none, so their popup title is plain text and the
  source button disappears (`detail === null`). The popup's `.btn-addons` bar is
  Street View, then a **vue satellite** link, then the source button; all three
  are plain links, so nothing in the bar needs wiring at `popupopen`. The
  satellite link is *not* the documented Maps URLs API: `map_action=map&
  basemap=satellite` frames the spot but marks nothing, and `search` pins it but
  in roadmap : no documented form does both. It uses the URL Google's own UI
  emits, `/maps/place/<lat>,<lon>/@<lat>,<lon>,19z/data=!3m1!1e3`, where the
  `data` blob is the satellite flag. The list API exposes `source` +
  `kind` on every item (`toListItem`), and `GET /api/lieux?source=` accepts a
  **comma-separated list** (`$in`), which is how one bbox request pulls all three
  lazy sources.
- **Deriving a name** (`inc/geo/toponymes.js` + `inc/lieux/nommage.js` +
  `tools/import-toponymes.js` + `tools/nommer.js`, collection `toponymes`):
  measured on the base, **99.5 % of `leisure=picnic_table` and 89 % of
  `leisure=playground` carry no `name` tag** : without treatment the map shows
  hundreds of thousands of identical « Table de pique-nique » pins. A lieu with
  no OSM name is therefore named after the **nearest toponym**: « Aire de jeux du
  Square des Billetottes ». Four classes, each with the radius beyond which it
  stops describing the place (`parc` 250 m, `naturel` 600 m, `lieudit` 1500 m,
  `localite` 6000 m); a **bbox containment** test wins over distance and the
  *smallest* containing bbox wins, which is what picks the square over the
  forest. The index is the same ~cell-per-radius hash grid used everywhere else
  (`refGrid`, the stations/aires join). **Mass Nominatim reverse geocoding is
  excluded** : its usage policy forbids it and 1 req/s over 470 000 lieux is five
  days. `nomSource` ('officiel'|'osm'|'toponyme'|'absent') is set by
  `normalizeLieu` and exposed as `nom_source`: a derived name **displays but is
  not searchable** (`localSearch` skips it), else the user would search a name
  that exists nowhere. Toponyms come from the **same Geofabrik extract** as the
  lieux (`exporterGeojson`, a second `osmium tags-filter` pass : run
  `npm run toponymes` right after `import-pbf -- --garder` and the download is
  paid once) or, for one area, from Overpass (`out bb`, *not* `out center`: the
  emprise is what makes containment possible). Both OSM importers pass the index
  to `elementToRaw` and name at write time; `npm run nommer` replays it over
  lieux already stored, **country by country** because the index is in memory.
- **Duplicate pins across sources** (`DUP_RULES` in `public/app.js`): imports
  overlap, an OSM playground often *is* an aire already described by
  pique-nique.info, an OSM rest area *is* an emprise the IGN has named. A lieu
  whose `kind` has a rule is hidden when a lieu of **any** of the rule's
  reference names sits within its radius. A reference name is either a source
  (`pique-nique.info`, `ign-bdtopo`) or a kind (`kind:aire-de-pique-nique`),
  the kind form exists because the OSM themes overlap *each other*: a picnic
  table, a bbq or a firepit almost always sits inside a `tourism=picnic_site`
  that already describes it. Radii: 100 m against pique-nique.info /
  picnic_site, 300 m for aire-de-repos / aire-de-service against ign-bdtopo (a
  polygon centroid is coarser than a point). Hidden = `dupPicnic`, read by
  `passesFilters()` (**after** the `isVia`
  bypass, so an étape stays visible) and by `localSearch()`. The reference index
  is a ~1.1 km hash grid (`refGrid`, 3×3 neighbourhood, keyed by reference name);
  `addLieux()` indexes the
  references of a batch **before** testing that batch's OSM lieux, since a bbox
  response is ordered by Mongo, not by source. Nothing is deleted : the doc stays
  reachable via `GET /api/lieux/:id`.
- **Merging repeated objects** (`GROUPES` in `public/app.js`): OSM maps every
  picnic table individually, so a ten-table area is ten stacked pins, 178 000
  tables for 99 000 distinct spots (**−44 % of pins**, −64 % inside Paris).
  A `kind` listed in `GROUPES` merges into **one pin at the barycentre**, with
  the count in the leader's tooltip (`majMeneur`, rebuilt at every new member :
  the pin itself carries no number) and a plural title that keeps the toponym
  (« 3 tables de pique-nique du Parc de l'Arsenal », `nomAffiche()`). Only
  **leaders** are indexed in `groupeGrid` : a follower never is, so a group can
  never grow by chaining and its radius stays bounded by `rayon` around the
  leader (chaining would have merged a 2 km riverbank into one pin). The leader
  is whoever arrived first (Mongo order), which is why the pin sits on the
  barycentre and not on the leader. Followers are `groupeMasque`, read by
  `passesFilters()` **after** the `isVia` bypass and by `localSearch()`, exactly
  like `dupPicnic`; nothing is deleted. Only `table-de-pique-nique` is enabled,
  extending is one line, measured gains for the others: barbecue −18 %, foyer
  −13 %, aire de jeux −15 %.
- **Route waypoints ("étapes")**: when a departure *and* an arrival are set,
  every lieu popup gets an *Ajouter/Retirer du trajet* button (`viaLieux`, an
  ordered `[{id,nom,lat,lon,off?}]`). Étapes are injected as OSRM waypoints
  (`from;via…;to`, OSRM then returns a single route, no alternatives) and as
  Google Maps `waypoints`; distance/durée in `#routeList` refresh automatically.
  The étape list also shows **per-leg** distance/duration between consecutive
  points, read from the selected route's OSRM `legs` (`routeLegs`, refreshed in
  `selectRoute`); `routeLegsKey` (a signature of from/via-ids/to) hides them
  while they are stale, i.e. between a reorder and OSRM's answer. When a
  departure time is set, each row also carries **the hour one arrives there**
  (`.etape-time`, departure row included, arrival row too): cumulated leg
  durations plus `PAUSE_ETAPE` per étape already passed, the same count as the
  hour marks on the track, otherwise the list and the map would announce two
  different times for one trip. `onTimeChange()` re-renders the list for that
  reason.
  **Each row carries an on/off switch** (`.etape-switch`, `toggleEtapeActive()`):
  switched off, the étape *stays in the list* : choosing a spot is the expensive
  part, and un-choosing it should not throw it away. It leaves the trip entirely.
  `viaActives()` is the single read point for "the étapes that count": OSRM
  waypoints, the numbered orange pin (`iconFor`, so numbering never skips), the
  `passesFilters` bypass (`isViaActive` : ignored means ignored: the pin falls
  back under the filters), Google Maps `waypoints`, the PDF `etapes`, the detour
  recap and `etapesKey()` : an étape that produces no leg has no business in the
  legs' signature. `viaLieux` is left with only two jobs: rendering the list and
  holding the order. In the permalink an inactive étape is prefixed **`!`**
  (`?via=id1,!id2`); no id contains one, and a reader that ignores the
  convention (the other branch, an old bookmark) simply fails to resolve
  `!osm:n42` and drops the étape, which is what it had become.
  **An étape can hold several candidate lieux** (`membres`, `pointEtape`,
  `rattacherA`/`choisirVariante`/`detacherVariante`): picking between three
  aires two kilometres apart is the gesture one repeats ten times while planning
  a trip, and keeping each as its own étape forced you to delete two to try the
  third. The étape **always carries `id/nom/lat/lon` of the retained lieu** and
  `membres` is just a candidate list beside it, so every consumer — OSRM
  waypoints, numbered pins, legs, hours, PDF, Google Maps — still sees exactly
  one point and knows nothing about variants. That is what makes the feature
  cheap: it adds a case nowhere else. A plain étape has no `membres` and is its
  own only member, hence `pointEtape()`: `membresDe()` returns `[v]` for a plain
  étape, so a group built from it would contain **the étape object itself** as
  first member and changing the retained lieu would rewrite that member too
  (caught by the harness, the group ended up holding the same lieu twice).
  In the popup the étape button is **split**: the current action, plus a chevron
  opening the grouping gestures (attach to an existing étape, retain this one,
  detach). The menu is a block *inside* the popup, not a floating layer: a
  MapLibre popup is already hand-positioned, a second positioning layer only
  buys overflow bugs. In the list a group shows its members as **radio buttons**
  rendered *inside* the étape's `<li>` (drag & drop moves `<li>`s: as a sibling,
  the variant list would have followed the wrong neighbour). Adding a variant
  deliberately **does not** change the route — adding a candidate is not
  choosing it; the radio is what chooses. `estVarianteVisible()` (not
  `isViaActive`) is what `passesFilters` reads, so **every** member of an active
  étape stays on the map: they were put side by side to be compared, a filter
  hiding two of three would defeat the point.
  **A group can be named** (`nomGroupe`, ✏️ on its row, `prompt()` as for
  voyages/dossiers): a group is a *stop* (« Pause déjeuner »), not a lieu, and
  until it is named its title changes every time you flip variant — exactly what
  you stop wanting once the stop is decided. `nomEtape()` falls back to the
  retained lieu's name, so emptying the field hands the title back; and the
  retained lieu stays readable on its radio just below, nothing is hidden. Only
  groups are nameable: a plain étape carries its lieu's name, renaming it would
  only mask what it is. The name dies with the group (down to one member, it
  would designate nothing).
  In the permalink, `via` keeps carrying **only the retained lieu** and the
  groups go in a separate `alt=a|b|c,d|e` (`|` round-trips through
  URLSearchParams as `%7C`), each group attaching to the étape whose retained id
  is one of its members; names ride in `altnom`, index-aligned with `alt`.
  Those names escape **only `,` and `%`** (`encoderNomGroupe`), not the whole
  string: `encodeURIComponent` would encode them a *second* time on top of
  URLSearchParams (« Pause déjeuner » → `Pause%2520d%25C3%25A9jeuner`), for an
  unreadable URL up to five times longer — enough to cross the 2000 characters
  a short link accepts. A reader that ignores `alt` — the other branch, an old
  bookmark — therefore sees a *correct* trip merely stripped of its
  alternatives, which degrades better than the `!` convention, where the étape
  is dropped entirely.
  Insertion position is guessed from `turf.nearestPointOnLine` along the current
  track, then reorderable by drag & drop in `#etapesBox` (pointer-event based, so
  it works on touch too : `touch-action:none` is required on the rows). Étapes
  are persisted in the permalink as `?via=id1,id2` and restored via
  `GET /api/lieux/:id` (an OSM étape may not be in the current bbox load), they
  bypass `passesFilters`, and their markers get an orange numbered pin.
  `updateMarkers()` reopens the popup it closed (`reopenPopup`) so adding an
  étape from a popup doesn't dismiss it. Under the list, `#etapeRecap` shows the
  total plus the **detour cost** vs the direct trip (`baseRoute`, cached per
  `baseKey()` = from|to|mode; seeded for free from the no-étape route, otherwise
  one extra OSRM call), and, when a departure time is set, the **arrival
  hour** (`.recap-arrivee`, the total applied to the departure: same figure as
  the list's last row, stated as a conclusion). A `#toggleNearby` checkbox
  (`showNearby`, `?near=0`) hides everything but the étapes while a route is
  drawn.
- **Hour marks along the route** (`routeChrono`/`renderHourMarks` in
  `public/app.js`): a blue pill on the track at every hour of travel, « 1 h »,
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
  total; and **each étape costs a flat `PAUSE_ETAPE` (30 min)**, an étape is a
  place you stop at, not a waypoint you drive past. The pause elapses *before*
  leaving the point (`cum[i+1] = cum[i] + pause + segment`), otherwise it would
  be smeared over the next segment and the position would drift during the
  stop. Same constant, duplicated on purpose in `inc/print/routesheet.js`, so the
  PDF and the screen never announce two different durations for one trip.
  `routeChrono(route).at(sec)` is the single entry point (binary search over the
  cumulative array) : anything needing « where am I at T » goes through it.
- **Route display mode**: as soon as a route is drawn, markers leave the cluster
  for `plainGroup` (a plain `L.layerGroup`) so every pin shows individually,
  `unclustered` + `setClustering()` switch the layer, `addMarkers()`/`showMarker()`
  hide the API differences (`addLayers`/`zoomToShowLayer` are markercluster-only).
  The corridor filter is what keeps the count sane; without a route the cluster
  comes back. Endpoints get their own markers (`ORIGIN_ICON` white dot,
  `FINISH_ICON` checkered flag) via `updateEndpointMarkers()`.
  The corridor **radius is applied on demand, not while dragging**: the
  `#distSlider` writes `distKmVoulu` and nothing else, and `computeRoute()`
  commits it via `appliquerDistance()`. A slider fires `input` at every notch,
  and each notch used to cost a full `recomputeRouteCandidates()` (turf over the
  whole track), a `updateMarkers()` republication and a `loadOsmForRoute()` on
  the widened corridor : ten of those on one drag. While the two differ and a
  route is drawn, `#distLabel` says « à appliquer » and the 🧭 button is ringed
  (`.pending`), so the curseur never claims something the map doesn't show; the
  permalink keeps carrying the **applied** `distKm`.
- **Accounts** (`inc/auth/*`, `routes/auth.js`, collections `users` +
  `sessions`): the account gates **nothing** on the map, searching, routing,
  sharing all work signed out. It buys one thing: finding again the itineraries
  you edited, from another device, where the `localStorage` write tokens do not
  follow. Everything is therefore built to fail harmlessly : `/api/auth/me` not
  answering just leaves the button in its signed-out state.
  **No dependency added**: hashing is node's `scrypt` (parameters written *into*
  the hash, so raising them later won't invalidate existing passwords), sessions
  are random tokens in a collection rather than JWTs : a row can be revoked, a
  JWT cannot, and the cookie carries the token while the DB stores only its
  SHA-256, so a dump of `sessions` grants nobody a login. The cookie is
  `httpOnly`, `sameSite: 'lax'` (**not** strict: the return from Google is a
  cross-site navigation, strict would drop it) and `secure` only under HTTPS.
  `attacherUtilisateur` runs on all of `/api` and only *attaches* `req.user`;
  `exigerUtilisateur` is what a route adds when it truly needs one.
  **The e-mail is the identity**, lowercased: signing up with a password then
  coming back through Google finds the same account, and the reverse too,
  otherwise one person ends up with two accounts holding half their itineraries
  each. Login failures say the same thing for an unknown address and a wrong
  password, so the endpoint can't be used to enumerate who has an account.
  Google is **optional** (`GOOGLE_CLIENT_ID`): unset, `/api/auth/config` returns
  `{google:null}` and the button isn't offered. Its ID token is verified by
  Google's own `tokeninfo` rather than locally, one round-trip against
  fetching and rotating a JWKS : checking `aud === our client_id` (else a token
  minted for *any* Google app would open an account here) and `email_verified`.
  The GSI script is loaded **on demand**, not at boot: nobody pays a request to
  Google to look at a picnic map.
  **« Mes itinéraires »** = the docs whose `editeurs` array holds my id, i.e.
  those I created or updated *while signed in* (`$addToSet` on every PUT). An
  itinerary made signed-out stays anonymous and is never adopted retroactively.
  The list returns the **write token**, so reopening one's own trip
  (`/i/<code>?t=<token>`) restores the right to edit it rather than a read-only
  copy.
- **Administration** (`inc/auth/admin.js`, `inc/lieux/admin.js`, `routes/admin.js`,
  `tools/admin.js`, `public/admin.*`): the role is a plain `admin: true` on the
  user document, and **only the CLI grants it** (`npm run admin -- <email>`,
  `--retirer` to revoke, `--liste` to enumerate): a UI that can mint
  administrators is a UI whose compromise gives everything, while shell access to
  the machine already does. The account must exist first: this doesn't create
  one, an admin is someone who signed up normally.
  `exigerAdmin` answers **404, not 403**, to a signed-in non-admin: saying
  "forbidden" tells a stranger the URL is worth insisting on. `toPublicUser`
  exposes `admin` for exactly one purpose, showing the *Administration* entry in
  the account menu; it gates nothing, every route rechecks.
  `routes/admin.js` keeps its old `POST /grab` under `ADMIN_TOKEN` and that is
  deliberate: a task trigger called by curl has no session and no browser.
  Everything else sits behind `router.use(exigerAdmin)`.
  The dashboard (`/admin`, served like `/accueil`, `noindex`) lists **accounts**
  (with their itinerary count, one `$unwind` aggregation per page rather than a
  query per row), **one account's itineraries**, the **anonymous** ones (created
  signed-out: they appear in nobody's list, this is the only place they are
  visible) and the **lieux**. Write tokens are never returned: administering is
  looking, not seizing the right to edit someone else's trip.
- **Admin overrides on a lieu** (`inc/lieux/admin.js`, sub-document `doc.admin`):
  every importer rewrites the fiche **whole** (`$set: normalizeLieu(raw)`), so a
  correction written into `nom` or `photos` would be wiped at the next pass, in
  silence. The override therefore lives in `admin`, a sub-document **no importer
  mentions**, and it is the *read* (`toListItem`) that lays it over the source
  value. The source value stays in base, shown next to the override in the
  dashboard, and **emptying the field returns to it**. An admin gets a ✏️ button
  in every lieu popup's `.btn-addons` bar (amber, last, so it doesn't read as one
  more link to a neighbouring service): it opens `/admin?lieu=<id>`, i.e. the
  dashboard already positioned on that fiche, rather than rebuilding the whole
  editor, photo management included, inside a 300 px bubble.
  An overridden name gets `nom_source: 'admin'` and **is** searchable (unlike
  `'toponyme'`): it was typed by hand, so it is intended, and it outranks the
  source. Photos: an **upload** goes through `putPhoto` like any other view
  (provider `admin-<hex>`, so two uploads on one lieu can't overwrite each
  other) and takes the head of the gallery; a **delete** really erases the bytes
  when the photo is ours (`supprimerPhoto`, nothing else references it) and only
  **masks** it when it comes from a source (the bytes aren't ours, and the next
  import would rewrite it anyway) : a mask is undoable, and it survives imports.
  **Sort** is an absolute list (`photosOrdre`), like the voyages' `ordre`: two
  concurrent reorders give the last state sent, not a blend.
  *Récupérer les photos* (`POST …/photos/recuperer`) reruns the street-level
  chain + aerial view through the very same `fetchPhotosForLieu` as `npm run
  photos` and the Redis worker, so all three write the same document; what
  differs is the trigger — no queue, and **no `NEEDS_PHOTOS` test**: a lieu
  already stamped `photoStreetMiss` is precisely the one worth retrying by hand,
  e.g. after fixing its coordinates. The response is synchronous (~3 s measured):
  whoever clicked wants the result, not a "started".
  The gallery-ordering rule is written **twice on purpose**, `galerieDe()`
  server-side (PDF sheet, share cards) and `galleryItems()` in `public/app.js`,
  for want of a module shared between node and the browser : same precedent as
  `PAUSE_ETAPE`, and the two must move together. Two indexes back this:
  `{nom:1}` (the dashboard's `^prefix` search is then an index scan, not a
  collection scan) and a **sparse** `{'admin.majLe':1}` (the retouched lieux are
  a handful in a million, which is what the *Retouchés seulement* filter reads).
- **Voyages & folders** (`inc/voyages/`, `routes/voyages.js`, collection
  `voyages`): the filing cabinet of « Mes itinéraires ». **Two levels, not
  three**, a *voyage* (project) holds folders, a folder holds itineraries, full
  stop. A free tree would have meant a tree widget, recursive moves and cycle
  handling for a need that is separating « Bretagne 2026 » from « week-ends »
  and, inside it, « aller » from « retour ». Folders are an **array inside the
  voyage**, not a collection: they have no life of their own, are never listed
  outside their voyage, and die with it.
  Unfiled itineraries live in a **default voyage named « Mes voyages »** that
  does not exist in the database : it is the `null` voyage, named so nobody has
  to be told what "unfiled" means, and it always sits first.
  The filing is stored **per user** (`classement.<userId>` on the itinerary):
  an itinerary editable by several people appears in each of their lists, and
  one person's filing has no business moving another's. Position is a plain
  `ordre` integer written as an **absolute index** (the client sends the whole
  ordered list), so two concurrent reorders yield the last state sent rather
  than a blend of both; a voyage or itinerary with no `ordre` sorts last, by
  date, which is the order the list had before filing existed.
  **Deleting is not unfiling**: removing a folder sends its itineraries back to
  the voyage, removing a voyage sends them back to « Mes voyages ». Nothing is
  ever deleted along with its container.
  Everything moves by **drag & drop**, including *across* voyages. The drop
  target is a `.zone` (a voyage's or folder's contents) : an empty zone stays a
  valid target, hence its CSS `min-height`, without which a folder you just
  emptied could never be refilled. Same pointer-event technique as the étape
  reorder (mouse *and* finger), plus `elementFromPoint` to find the container
  under the pointer, which requires making the dragged row `pointer-events:none`
  or it would find itself at every frame. On drop the classement is written
  **before** the order: the reverse would write a position into the old
  container.
- **Short share links** (`inc/itineraires/`, `routes/itineraires.js`, collection
  `itineraires`): the 🔗 button stores the current permalink query string under an
  8-char code and copies `/i/<code>`. **Nothing is stored until the button is
  used.** Creation returns a `token` kept in `localStorage` (`share-token:<code>`)
  and required by `PUT`, the code alone is read-only. While the owner has the
  token, every `syncURL()` debounce-pushes the new state, so a link already sent
  always resolves to the latest version; `clearItinerary()` drops the code so a
  new trip gets a new link. `/i/:id` serves `index.html` (hence the **absolute**
  asset paths in it), and `resolveShortLink()` swaps `initialParams` for the
  stored query before any restoration, then rewrites the URL to the long form.
  **Sharing the edit right** = sharing the token, and the only carrier is the
  link: the share box offers *Lecture seule* (`/i/<code>`) or *Modifiable*
  (`/i/<code>?t=<token>`, `shareMode`/`shareLinkUrl()`). Whoever opens the second
  form stores the token in their own `localStorage` and their `syncURL()` pushes
  under the same code from then on : several people edit one itinerary, last
  write wins, and there is **no revocation** (the token is the only secret; undo
  means creating a new link). `resolveShortLink()` reads `?t=` **before** the
  `replaceState` that swaps the query string for the stored state, else the token
  would be erased on arrival. `ensureShareLink()` deliberately returns the
  read-only form : it is what the PDF route sheet prints, and a write token has
  no business on a sheet of paper that circulates.
  The 💾 button (`#btnSaveItin`, bottom **left** of the `.panel-foot`, facing the
  chevron) changes nothing to that machinery: the itinerary is *already* saved at
  every edit. It exists because a silent save reassures nobody, it creates the
  short link if there is none, pushes the state **without waiting for the
  1 200 ms debounce** (`envoyerShare()`, the direct form `pushShare` now wraps)
  and says so in `#saveFlash` for 3 s. Shown in itinerary mode only, disabled
  until a departure *and* an arrival exist (`majBoutonSave()`, called from
  `syncURL()` and from `switchMode()` : the latter because `syncURL()` is a no-op
  while `booting`).
  The four trip actions of `#itinActions` (**recadrer, Google Maps, PDF, 🔗**) sit in that
  same `.panel-foot`, right of 💾, as separate squares of the same size
  (`.foot-actions`, `.icon-btn` at 26 px) rather than the joined `.btn-addons`
  strip they used to form inside the itinerary body: they are siblings of *save*,
  not a block of their own. Two consequences. The group is a flex container, so
  an **explicit `[hidden]` rule** is required : an id-level `display:flex` beats
  the browser's `[hidden]{display:none}`. And they now survive the fold, so
  `shareItinerary()` **re-expands the panel** (`setPanelCollapsed(false)`): the
  link it produces is displayed by `#shareResult`, which stayed in the body.
  *Recadrer* (`#btnFitRoute` → `fitRoute()`, four-corners pictogram : a magnifier
  would say "zoom in", the opposite) fits the map to the whole track. Its padding
  **subtracts what covers the map** : the filter rail's width on the left,
  `#rightStack`'s on the right, else "the whole itinerary visible" would hide
  the departure behind the panel; on a narrow screen those two eat the width, so
  it falls back to a uniform 40 px (a padding wider than the canvas makes
  `fitBounds` throw). `selectRoute(fit=true)` now goes through the same helper,
  so the automatic framing and the button's agree. Disabled until a track exists
  (`majBoutonFit()`, called from `updateMapsLink()`).
  **The column never runs off the bottom of the screen**: `#rightStack` is capped
  at `calc(100dvh - 24px)` (`vh` fallback), `#searchPanel` is a flex column with
  `min-height:0`, and `#panelItineraire` alone takes `overflow-y:auto`, ten
  étapes used to push the card, and its action bar with it, below the viewport.
  Only the itinerary body scrolls: the *Lieu* panel must keep its overflow
  visible or its autocomplete menu, which hangs out of a short card, would be
  clipped. `overscroll-behavior: contain` stops the scroll from chaining to the
  map once the list bottoms out.
- **URL is history, not just state** (`syncURL(type)`): every state change
  *pushes* a history entry, so the browser's Back button undoes the last action :
  the gesture everyone tries first. One exception, without which the feature
  would be unusable: two **consecutive map moves replace** each other rather than
  stacking (`dernierGeste === 'carte'`). A single drag fires a burst of
  `moveend`, and stacking each one would make Back crawl half a centimetre at a
  time, twenty times over; grouped, they form one entry and Back returns to the
  view from *before* the drag. `popstate` re-applies the whole URL:
  `reinitialiserEtat()` first (because `restoreFromURL()` *sets* what the URL
  contains, it does not erase what it no longer contains : a route would stay
  drawn), then the same restoration path as boot. The `restauration` flag spans
  the **whole async sequence**, route recomputation included, or the tail would
  push one more entry and Back would never climb higher than the last-but-one
  state.
- **Icons**: all action buttons use **Font Awesome** (`fa()` in `public/app.js`,
  CSS from unpkg). One set rather than a mix of emoji, whose drawing changes
  from one OS to the next : and hand-traced SVG, which gave pictograms of
  different weights and sizes inside one toolbar. Service favicons (Google,
  OpenStreetMap) stay as they are: those are brand marks, not pictograms.
- **Avatars**: Google picture if the account came from Google, otherwise
  **Gravatar** keyed on the e-mail (SHA-256, not MD5 : both work, but MD5 has no
  place in new code). `d=404` is the load-bearing parameter: with no image
  registered Gravatar errors out instead of returning a generic silhouette,
  which lets the frontend fall back to the initial rather than showing the same
  anonymous figure for everyone. The chain is walked by *load failure*, so the
  initial is painted first and replaced only if an image actually arrives.
- **Unified two-mode search panel** (v2 UX change, `v2.md` §6.1): a segmented
  control toggles between *Lieu* and *Itinéraire*; only one form is visible at a
  time. Mode persists in `localStorage 'search-mode'` and the `?panel=` permalink;
  `from`/`to` in the URL force Itinéraire mode.
- **Collapsed panel** (all widths): the panel re-collapses on any `touchstart` on
  the map container and on Leaflet `dragstart` (which is what carries a
  mouse-drag on desktop) : deliberately *not* `movestart`, which also fires on
  programmatic `setView` (search, fitBounds) and would collapse without a
  gesture. It can also be folded on demand from `#btnCollapsePanel`, the chevron
  at the bottom right of the card: dragging the map is not always the gesture one
  wants in order to read what sits underneath. Collapsed,
  `#searchPanel` shows `#panelMini` : active tab + a summary of what is being
  searched (`miniSummaryText()`: the `#searchInput` value, or `Départ → Arrivée`)
  + a "touchez/cliquez pour rouvrir" CTA (`isTouchLayout()` picks the verb) :
  **plus the `.panel-foot` action bar**, which survives the fold: that is where
  one wants to reopen the card and check the trip is saved. The chevron
  therefore *toggles* (`setPanelCollapsed(!panelCollapsed)`) and is flipped 180°
  in CSS when collapsed; its `title`/`aria-label` follow. The bar must stay
  **outside** `#panelMini` (itself a `<button>`), else clicking it would reopen
  the panel instead of acting. Collapsed, the card **keeps the column's width**
  (320 px, that of the brand card above it) on desktop : two stacked cards of
  different widths read as a misalignment, not as a fold; only the ≤ 640 px media
  query shrinks it to its content (`width:auto`, right-aligned), where giving the
  screen back to the map wins.
  `syncURL()` refreshes that summary while collapsed. Only the **boot** state
  still depends on width: `isMobileLayout()` (≤ 640 px) starts collapsed, a wide
  screen starts open, that is where a search begins. The brand bar stays,
  logo-only on mobile (tagline hidden). `switchMode()` re-expands (a popup's
  "Itinéraire depuis ici" switches mode from the map).
- **Permalink gotcha**: `syncURL()` rewrites the URL early during boot, so
  restoration reads a captured `initialParams` snapshot (not live
  `location.search`) : otherwise `?lieu` is stripped before it's restored.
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
  *Phase 2* is **incremental** : a lieu already present in `lieux` is skipped
  (existence = skip), unknown ids are scraped + upserted. Returns
  `{discovered, inserted, skipped, failed}`. `runGrab({verbose})` logs one line per
  zone and per lieu; `tools/grab.js` (`npm run grab`) passes `verbose:true`,
  while cron/boot/admin stay quiet. Because Phase 2 skips existing lieux, editing a
  lieu already in the DB requires the overrides script, not a re-grab.
- **France + Belgium** (`inc/grabber/departements.js`, `PAYS`): a zone is a
  French department (01..95, 2A/2B, 971..976) or a Belgian province (**400..409**,
  no Brussels-Capital). Belgium is listed under `/BE/AireRecherche.php?departement=`
  but its **fiches are served by the root** : `/BE/AireDetail.php?lieu=5067`
  returns an empty shell while `/AireDetail.php?lieu=5067` returns the real page,
  so Phase 2 and `scrape.js` are untouched. Lieu ids share one global namespace
  (no FR/BE collision). Zone cache keys are prefixed only for non-FR countries
  (`BE-400`), so the existing `departements` entries stay valid. Each lieu carries
  `pays` ('FR'|'BE'), set by Phase 1 : the fiche itself never says which country
  it is in, and absent from OSM/station imports. `runGrab({pays})` /
  `npm run grab -- --pays=BE` restricts the sweep. 56 Belgian aires at first
  import, 7 of them with `valid:false` because the *source* publishes no
  coordinates for them (same gap as the 33 French ones, not a scraper bug).
- **Country of a lieu** (`inc/geo/pays.js` + `inc/geo/frontieres.json`): `pays`
  (ISO 3166-1 alpha-2) is computed by **point-in-polygon on the coordinates** in
  `normalizeLieu`, never from the import zone : grids and extracts overlap at
  borders, so a zone-derived country would depend on the order of runs. The
  boundaries are Natural Earth 1:10m, simplified by `tools/build-frontieres.js`
  with a tolerance **proportional to each ring's extent**: a flat 0.01° cut
  Réunion down to 23 points and put Saint-Pierre "outside France". They live in
  `inc/geo/` and **not** in `data/`, which is gitignored while the code depends
  on the file at runtime. A **coastal fallback** attaches a point not inside any
  polygon to the nearest border within 12 km: Ajaccio, Saint-Pierre and
  Mamoudzou are at sea in the raw Natural Earth data, that is the source's
  coastline, not the simplification. `npm run pays` recomputes the field on
  lieux already stored; it revealed that only **43 %** of the base was actually
  in France (98 556 objects in Germany, 38 461 in Switzerland…), the bbox sweep
  having spilled massively across borders.
- **OSM import from extracts** (`inc/grabber/pbf.js` + `tools/import-osm-pbf.js`,
  `npm run import-pbf`): downloads the Geofabrik `.osm.pbf` per country,
  `osmium tags-filter` on the themes, `osmium export -f geojsonseq`, then upserts.
  **~1 min per country** against ~2 h for France alone via Overpass. Overpass
  stays for targeted refreshes : this adds a path, it doesn't remove one, and
  the two produce **identical documents** (verified: 4000/4000 Swiss lieux
  unchanged on nom/kind/lat/lon/equipementsActifs after re-import).
  Three traps, all of which cost real objects:
  * `--geometry-types=point,polygon` is mandatory : by default osmium emits every
    closed way **twice**, as linestring then polygon;
  * `--add-unique-id=type_id` numbers polygons with **area** ids (`a8772666`),
    not `w`/`r`. Undecoded, 40 % of objects vanish silently. libosmium's rule:
    area = way×2, or relation×2+1 (verified against the OSM API);
  * geojsonseq (RFC 8142) prefixes each record with an **RS byte** (0x1e) :
    `JSON.parse` fails on the first line without stripping it.
  Ways/relations are reduced to their **bbox centre**, which is what Overpass
  `out center` computes : an area centroid would move every existing pin.
  Strictly **sequential by design**: the six extracts weigh 14.8 GB for ~9 GB
  free; download, filter, write, delete, next country. `osmium-tool` is a
  **system** dependency (`apt install osmium-tool`), not an npm module.
- **OSM pseudo-aires import** (`inc/grabber/overpass.js` + `tools/import-osm.js`,
  `npm run import`): loads OSM themes via the **Overpass API**. These are **not**
  from pique-nique.info: `source:'openstreetmap'`, `_id` prefixed
  `osm:<n|w|r><id>` (no collision with numeric ids), `noteAvg/noteCount` never set.
  Sixteen themes are declared in `KINDS`, each pairing an Overpass `filter` with an
  equivalent JS `match` (one query returns every theme mixed, so each element has
  to be re-attributed) and a `base` equipment set : **`base` is the link between
  an OSM tag and the frontend filter**, on top of which `equipementsFromTags`
  enriches from the element's own tags (`bbq=yes`, `toilets=yes`,
  `fireplace=yes`…). Themes: `leisure=playground`, `highway=rest_area`,
  `highway=services`, `tourism=picnic_site`, `leisure=picnic_table`,
  `amenity=bbq`, `leisure=firepit`, plus `amenity=bench` and
  `amenity=drinking_water`.
  A tenth, `amenity=shelter` (kind `abri`), **was dropped**: even excluding
  `shelter_type=public_transport` it weighed **179 560 lieux**, 14 % of the
  base, mostly mistagged bus shelters and garden huts, which are not places to
  picnic. Removed everywhere in one pass: the `KINDS` theme, the `DEFAUT` list,
  the `shelter=yes`/`covered=yes` enrichment, the CLI aliases, `PSEUDO_META` and
  `DUP_RULES` in `public/app.js`, the `Abri` equipment key : and the documents
  themselves (`deleteMany({kind:'abri'})`, base down to 1 085 552 lieux).
  **Seven of them are food & drink and share ONE filter** (`KINDS_CAFE`:
  `amenity=cafe|bar|pub|restaurant|fast_food`, `shop=bakery|pastry`): they all
  carry `base: BASE_CAFE` = `['Café', 'Point eau', 'Wc', 'Poubelle']`. One
  equipment key for seven kinds because the question on the map is "somewhere to
  stop for a coffee", not a taxonomy : the `kind` (kept distinct, shown in the
  popup and driving nothing else) is what says pub or bakery, and all seven share
  the single `pin-cafe` SVG pin. Water/WC/bin are asserted **by convention, not
  from tags**: a business open to the public has them, and that is what one goes
  in for; the OSM tags for those are set on a handful of objects. Volumes
  measured on taginfo Geofabrik for France: café 17 141, bar 20 712, pub 4 220,
  fast-food 30 133, restaurant 91 826, bakery 29 436, pastry 2 715, **~196 000
  objects, roughly doubling the default sweep**, which is why `npm run import-pbf`
  (1 min/country) is the sane first load and Overpass the targeted refresh.
  Their `opening_hours` tag is stored **verbatim** (`horaires`, exposed as
  `horaires` by `toListItem`) and interpreted client-side by `horairesEtat()` in
  `public/app.js` : day selectors, time spans including past-midnight, `off`,
  `open`, `24/7`; `PH`/`SH` rules are *skipped* rather than fatal (`…; PH off` is
  the commonest form and ignoring it is only wrong on holidays, where giving up
  would be wrong all year), and anything beyond that subset (`sunrise-sunset`,
  month ranges) is displayed raw rather than guessed. Coverage is a third of the
  objects, so most show nothing at all.
  `DEFAUT` (the 7 first, plus the 7 food & drink themes) is what a bare `npm run import` sweeps: a bench or a
  drinking fountain is not a place to picnic, and `amenity=bench` is so large
  that Overpass times out merely **counting** it. Both stay importable by name
  (`npm run import -- banc eau`); `--liste` prints the table.
  The territory is swept as a **bbox grid** (`franceCells`,
  metropole + Corsica + DROM; raw bbox, so border countries spill in, accepted);
  each cell POSTs all requested themes in one query with a fallback endpoint +
  retries; `out center tags` yields a point even for ways/relations. Idempotent
  upsert by `_id` (re-run to refresh), throttled 1.5 s/cell.
  **Weekly** in the system crontab (Sunday 3:00), see *Scheduling* above.
- **Stations-service & aires d'autoroute** (`inc/grabber/carburants.js` +
  `inc/grabber/bdtopo.js` + `tools/import-stations.js`, `npm run stations`) :
  the **only scheduled import** (daily crontab at 4:30, see below). Two official
  sources, deliberately separate because neither covers the other:
  * *Fuel stations* : the « Prix des carburants en France » flux
    (prix-carburants.gouv.fr via data.economie.gouv.fr's Opendatasoft API),
    ~9 800 points of sale. `source:'prix-carburants.gouv.fr'`,
    `kind:'station-service'`, `_id` prefixed `fuel:`. Fetched through
    `/exports/json`, **not** `/records`: the latter caps `offset+limit` at
    10 000, barely above the station count. **Prices are deliberately dropped**
    (volatile, useless here); the description keeps address, `pop` (A =
    motorway / R = road), available fuel types and services. Two services map
    onto the contract (`Toilettes publiques`→`Wc`,
    `Aire de camping-cars`→`Camping-car`); `Carburant` is always true.
  * *Rest / service areas* : IGN **BD TOPO®** `equipement_de_transport` where
    `nature = 'Aire de repos ou de service'`, over the Géoplateforme WFS (~1 430
    emprises, paged 1 000 at a time). `source:'ign-bdtopo'`, `kind` from
    `nature_detaillee`, `_id` = `ign:<cleabs>`. It's the only national base that
    *names* and *delimits* aires. The polygon is reduced to a centroid
    (`centroidOf`, signed-area on the largest outer ring, bbox-centre fallback;
    BD TOPO vertices carry a bogus `Z = -1000`). Features not `En service` are
    skipped.
  * *« Café » on motorway aires* : an **aire de service** carries `Café` by
    definition (it is the one with shops; `BASE_EQ` in `bdtopo.js` and the OSM
    `highway=services` theme agree), an **aire de repos** does not: that
    distinction is precisely what importing both sets buys, and blurring it would
    send someone hunting a coffee on a parking lot with tables. A **station**
    gets `Café` only when the flux *attests* it : `Boutique alimentaire` (4 312),
    `Restauration à emporter` (1 992), `Restauration sur place` (1 241), `Bar`
    (608) all map to the key, so 4 659 of 9 810 stations carry it and the rest
    honestly do not.
  * *Spatial join* : an aire gets `Carburant` **only** when a station of the flux
    falls inside one of its rings (ray casting) or within `JOIN_TOLERANCE_M`
    (150 m) of its outline; stations are indexed in a ~1.1 km grid. Fuel on an
    aire is never presumed: last run, 449 of 1 429 aires had one, 980 did not.
    That's the whole point of importing both sets.
  CLI: `--stations` / `--aires` to restrict the write (the fuel flux is
  downloaded either way, it's what the join needs), `--pop=A|R` to restrict to
  motorway or road stations.
- **Photos of a lieu** (`inc/streetlevel/*` + `tools/fetch-photos.js`,
  `npm run photos`): per lieu, a street-level fallback chain **Panoramax →
  Mapillary** queried on the lieu's exact GPS, **plus an aerial view that is
  always fetched** (`aerial.js`, Esri World Imagery at z19 ≈ 0.2 m/px : the max
  served in France, verified via Esri's `tilemap` endpoint). The aerial view is
  deliberately *not* in the chain: it covers the whole territory, so it would
  always win; for isolated aires it is often the only image available. Every
  street-level provider exposes the same `available()/find()/fetchImage()`
  contract, so a stage can be added or dropped without touching the rest; a stage
  that throws is skipped, never fatal. Mapillary needs `MAPILLARY_TOKEN` (the
  Access Token, `MLY|…` : *not* the Client secret) and is silently omitted
  without it. The camera is on the road and the lieu is beside it, so the heading
  is computed **from the camera position** (`bearing()`), 360° captures are
  cropped to that heading (`cropEquirect`, needs `sharp`), and flat shots are
  rejected when their own azimuth misses the target by more than
  `--max-hors-axe` (they can't be reoriented). The azimuth convention differs per
  provider and both were verified against a landmark: Panoramax's refers to the
  equirect's **left** column, Mapillary's (GPano) to its **center**, hence the
  per-provider `azimuthAt`. Results land in
  `public/photos/street/<id>-<provider>.jpg` + `lieu.photoStreet` (primary) and
  `lieu.photosStreet[]` (all views : `--all` queries every street provider
  instead of stopping at the first hit); a lieu with no street coverage still
  gets its aerial view, and `photoStreetMiss` only records the *street-level*
  miss. `--check` probes every source, `--sans-aerien`/`--zoom-aerien` tune the
  satellite view.
- **Photos on demand** (`inc/photos/*` + `routes/photos.js`): opening a lieu's
  popup fires `POST /api/lieux/:id/photos` (`signalPhotoNeed`, once per id per
  session); the server pushes the id into a Redis **SET** (`picnic:photos:queue`)
  and `inc/photos/worker.js` drains it every minute, `PHOTO_QUEUE_BATCH` lieux at
  a time. A set, not a list: ten clicks on the same pin are one job, and `SPOP`
  removes ids as it hands them out, so overlapping runs never collide, that *is*
  the purge. **The route filters, not the worker**: an id is only queued when the
  lieu exists and has neither `photoStreet` nor `photoStreetMiss`, so the public
  endpoint can't fill Redis with no-ops (`MAX_QUEUE` 1000 caps it anyway). This
  exists because ~120 000 lieux have never been photographed and a full
  `npm run photos` over them is unrealistic : only what someone actually opened
  gets fetched. The per-lieu work lives in `inc/streetlevel/fetch.js`
  (`fetchPhotosForLieu`), shared verbatim with the CLI so both write the same
  document. `routes/photos.js` mounts on `/lieux` and **must be registered before
  `lieux`** in `server.js`, else its `GET /photos-queue` is swallowed by
  `lieux`'s `GET /:id`.
- **Photo storage** (`inc/photos/storage.js`): **one single write point** for
  every photo in the project, `putPhoto(id, provider, buffer)` returns
  `{url, storage}`, and nothing else in the codebase knows where the bytes
  landed. Two modes, chosen by configuration alone: S3-compatible object storage
  when `S3_ENDPOINT` + `S3_BUCKET` + both keys are set, else
  `public/photos/street`. **S3 is optional on purpose** : the app must run on a
  machine with no object storage, and both modes return the same
  `/photos/street/…` URL, so they coexist during a migration. The SDK is
  imported lazily, so an unconfigured install never loads it. `checkStorage()` (`npm run photos-s3 -- --verifier`) writes,
  **re-reads over public HTTP**, then deletes: the common failure is not
  authentication but a private bucket, where the upload succeeds and the image
  never displays.
- **The URL in Mongo is always `/photos/street/<file>`**, never a bucket URL :
  `storage` ('s3'|'local'|'absent') is what records where the bytes are. That
  path is served by **`inc/photos/proxy.js`**, mounted in `server.js` **before
  `express.static`** (a leftover local file would otherwise shadow the bucket).
  It relays the bytes with `GetObjectCommand` : a real proxy, not a 302: the
  bucket name never reaches the browser, and the bucket may stay private. Cache
  headers are one year `immutable`, repeated in `CDN-Cache-Control` and
  `Cloudflare-CDN-Cache-Control` (Cloudflare reads those first, and `.jpg` is
  cached by default), and `If-None-Match` is forwarded to S3 so a 304 costs no
  bytes. The filename is validated against `/^[A-Za-z0-9._-]+\.(jpg|…)$/` : one
  filename, never a path, which blocks both directory traversal and reading an
  arbitrary key. Unknown object or no S3 → `next()`, so the static handler still
  answers. **Why the proxy rather than storing bucket URLs**: the rows in `lieux`
  stay independent of the host, changing bucket, region, or going back to local
  disk no longer means rewriting 42 000 documents.
- **Migrating photos to S3** (`tools/migrate-photos-s3.js`, `npm run photos-s3`):
  uploads every view whose `storage` is not yet `'s3'`, then marks it.
  **Resumability comes from the Mongo update itself** : a migrated view drops out
  of the filter, so a re-run never redoes finished work and an interruption costs
  at most one lieu's uploads (same key, same bytes, the overwrite is idempotent).
  A lieu is written to Mongo only once *all* its views are done, never
  half-migrated. Local files are **kept** unless `--supprimer`, so a bad result
  is recoverable. A view whose local file has vanished is marked
  `storage:'absent'` rather than gaining a dangling S3 reference, and so that it
  stops being re-selected on every run. The script also repairs absolute bucket
  URLs left by its own first version (before the proxy existed), rewriting them
  to `/photos/street/…` without re-uploading. Done once for real: **42 779 lieux,
  61 414 views, 7.52 GB in 22 min**, then `public/photos/street` was emptied
  after a name-by-name diff against the bucket showed 0 local file missing.
- **One photo per fiche** (`inc/grabber/scrape.js`): a pique-nique.info detail
  page also shows thumbnails of *neighbouring* aires ("Aires à proximité"). Those
  are wrapped in `<a>`, the aire's own photo is not : that structural test is the
  discriminator (the `alt` differs only by capitalisation, far too fragile). The
  scraper keeps at most one photo. A one-shot `tools/refresh-photos.js` replayed
  the extraction over the fiches stored by the buggy version; it was deleted once
  the base was clean (0 fiche left with more than one photo). To re-scrape a
  single fiche the incremental grab would skip: `npm run grab -- --lieu=<id>`.
- **Route sheet PDF** (`inc/print/*` + `routes/print.js`): the 🖨 button POSTs to
  `/api/print/itineraire` and **downloads a real PDF** (pdfkit), rendered
  server-side because the sheet needs the actual basemap. `staticmap.js` does the
  slippy-tile math itself, fetches the tiles of the style currently selected in
  the UI (capped at `MAX_TILES`, 4-at-a-time, real User-Agent : these are public
  tile servers), stitches them with sharp and composites an SVG overlay (route +
  D/1..n/A pins). The client sends only a **turf-simplified** geometry, the legs
  and the étape **ids** : the server re-reads the fiches from Mongo for names,
  photos, equipements and notes, so the POST body stays small. Beware: pdfkit's
  standard fonts are **WinAnsi**, so accents are fine but `→`, `−`, `…` are not,
  everything user-visible goes through `wa()` in `routesheet.js`.
  The departure time, when the user set one, is printed among the key figures
  (`start`, sent by the client and re-validated as `HH:MM`); that band's height
  is **measured** (`heightOfString`), not fixed, or a fourth mention would spill
  out of the frame. That same `start` then dates the whole sheet: `heuresArrivee()`
  prints the **hour one arrives** in a right-hand column of the D badge, of every
  étape card and of the A badge. It re-derives the schedule server-side from the
  legs (the client sends durations, not hours) with the *same* arithmetic as
  `renderEtapes()` : cumulated leg durations plus `PAUSE_ETAPE` per étape already
  passed, so the paper and the screen never announce two different hours; it
  needs the legs, and prints nothing without them, exactly as the screen hides
  stale leg figures. In the étape card the hour is drawn **before** the title,
  because `doc.text` moves the cursor the following line reads.
  Each étape card carries a **strip of all the lieu's photos**
  under its text (`photosOf()` server-side, same order as the site gallery,
  capped at 6): all at the **same height**, widths following each format, and it
  is the shared height that shrinks (`k`) when the row overflows, never one
  photo, or they would stop aligning. The block's height is measured before its
  frame is stroked, since both the text and the strip vary. Photo bytes are read
  **straight from the bucket** (`readPhoto`, `GetObjectCommand`) rather than
  through the site's own `/photos/street/` proxy: same object, without the CDN
  round-trip, and the local-file path alone would find nothing at all since the
  S3 migration emptied `public/photos/street`.
  Each **leg** (départ » étape 1, …, étape N » arrivée) carries its own **map
  preview** beside its distance/duration (`renderLegPreviews`): on the overview
  map, a 40 km leg inside a 250 km trip is unreadable. The client sends each
  leg's own geometry (`geometriesLegs()` splits the track at the leg junction
  indices : the same ones the hour marks use, `poidsSegments`/`indexEtapes`),
  simplified with a tolerance **proportional to that leg's extent**, or a 2 km
  leg would be flattened into a straight line inside its own thumbnail. Three
  traps: the previews are rendered **sequentially, after** the overview map (same
  public tile servers, and each map already fetches 4 tiles at a time); the
  source image must be **≥ 256 px in both dimensions**, sharp refuses to
  composite a tile larger than the canvas, which silently killed every preview at
  384×192; and `renderRouteMap`'s pins are drawn at a fixed 13 px radius, hence
  the `scale` option (1.4 at 4× oversampling) without which a pin is a dot.
  Beyond `LEG_PREVIEW_MAX` (12) legs the previews are skipped altogether.
- **Lieu card gallery**: every image of a lieu in one scroll-snap carousel
  (`galleryHTML`/`setupGallery`), arrows + dots, one photo at a time. Order is by
  decreasing usefulness (**street-level views → `photos[]` → aerial view**), so
  the satellite shot, which is always present, is never the main image while a
  real photo of the place exists. `routes/print.js` applies the same preference
  for the PDF thumbnails. The popup width is pinned (`minWidth === maxWidth`) because the snap
  step is the track width : a variable width would land between two photos.
- **Toolbar icons**: `EQUIPEMENTS` entries may carry an optional `icon` (a URL
  under `public/`) that overrides the emoji in the filter rail, used for the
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
