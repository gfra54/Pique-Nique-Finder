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
npm run import     # one-shot import of OSM "pseudo-aires" (playgrounds + rest/service areas)
npm run stations   # stations-service (prix-carburants.gouv.fr) + aires de repos/service (IGN BD TOPO)
npm run stations -- --pop=A           # …motorway stations only
npm run stations -- --aires           # …write only the IGN aires
npm run overrides  # apply manual GPS coordinate overrides (data/coords-overrides.json)
npm run photos     # photos per lieu: street-level (Panoramax→Mapillary) + aerial (Esri)
npm run photos -- --check             # test each provider's credentials
npm run photos -- --all               # query every provider, keep every view
npm run photos -- --lieu=999          # …for a single lieu
npm run refresh-photos                # re-extract pique-nique.info photos (see below)
npm run grab -- --lieu=999            # re-scrape ONE fiche (the full grab skips known ids)
npm run migrate    # import a legacy data/ folder (lieux, coords, notes)
```

**Node ≥ 20 required** (`package.json` `engines`). A `File is not defined` crash
on startup means an old Node (undici needs the `File` global from Node 20+); use
nvm's Node (`source ~/.nvm/nvm.sh`). Systemd/cron units must point at that binary.

**The app runs under pm2** as `picnic` (port 8421, from `.env`). Don't start a
server to test — `pm2 restart picnic` to pick up changes, then hit
`http://localhost:8421`.

**Scheduling.** Two things run on a schedule, and only two:
- the **pique-nique.info grabber**, *in-process* via node-cron
  (`inc/grabber/cron.js`, `CRON_SCHEDULE`, default `0 4 * * *`) — it lives inside
  `server.js`, so it only runs while the server does;
- the **stations/aires import**, in the user's **system crontab** at 4:30 daily:
  `cd /home/renova/allweb/Pique-Nique-Finder && <nvm>/bin/node tools/import-stations.js >> logs/import-stations.log 2>&1`.
  The `cd` matters (dotenv reads `./.env`) and so does the absolute nvm node path
  (cron has no profile). `logs/` is gitignored via `*.log`; the file only grows —
  add logrotate if it ever matters.

`npm run import` (OSM/Overpass), `npm run photos` and `npm run overrides` are
**manual**, never scheduled.

No build step, no test suite. JS deps for the frontend load from unpkg CDNs
(Leaflet 1.9.4, leaflet.markercluster 1.5.3, Turf 6.5.0). Backend deps: express,
mongodb, cheerio, node-cron, cors, helmet, express-rate-limit, dotenv.

## Architecture notes

- **MongoDB is the database** (`db.js` connects, pings, `process.exit(1)` on
  failure, creates indexes). Collections: `lieux` (denormalized), `notes` (one
  doc per rating, source of truth), `departements` (grabber Phase-1 cache, 7-day
  TTL). No JSON-on-disk at runtime; `data/` only feeds `tools/migrate.js`.
- **Equipment contract** — `inc/core/equipements.js` (`EQUIPEMENTS`, **10**
  keys + emoji, order matters) is shared by the grabber, the normalizer, and the
  frontend (via `GET /api/equipements`). `Logo Pinterest` is excluded from
  `equipementsActifs`; the 10 keys are forced onto every lieu. The first 9 come
  from the PHP prototype and stay frozen in that order; `Carburant` (⛽) was
  appended by the stations import. **New keys append at the end** — the order
  drives the toolbar, and docs already in Mongo simply lack the key until
  rewritten (harmless: a lieu without it in `equipementsActifs` never matches
  the filter, no migration needed).
- **Normalization** (`inc/lieux/normalize.js`) runs at write time
  (grab/import/migrate/overrides): coords = override else scraped → number,
  `location` GeoJSON `[lon,lat]`,
  `equipementsActifs` sorted A→Z, `valid:false` when coords unusable (excluded
  from list responses). `noteAvg`/`noteCount` are denormalized onto `lieux` from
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
- **Pin colors & popup by source**: `isPseudoLieu(l)` (any source other than
  `pique-nique.info`, or an id prefixed `osm:`/`fuel:`/`ign:`) drives both, via
  `iconFor()`. pique-nique.info → **green** pin (`PICNIC_ICON`, a coloured
  divIcon), stations-service → **amber** (`FUEL_ICON`), every other pseudo-aire
  → default **blue** Leaflet pin. Pseudo-aire popups show a provenance badge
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
- **Duplicate pins across sources** (`DUP_RULES` in `public/app.js`): imports
  overlap — an OSM playground often *is* an aire already described by
  pique-nique.info, an OSM rest area *is* an emprise the IGN has named. A lieu
  whose `kind` has a rule is hidden when a lieu of the rule's reference source
  sits within its radius (aire-de-jeux → pique-nique.info @100 m; aire-de-repos /
  aire-de-service → ign-bdtopo @300 m — a polygon centroid is coarser than a
  point). Hidden = `dupPicnic`, read by `passesFilters()` (**after** the `isVia`
  bypass, so an étape stays visible) and by `localSearch()`. The reference index
  is a ~1.1 km hash grid (`refGrid`, 3×3 neighbourhood); `addLieux()` indexes the
  references of a batch **before** testing that batch's OSM lieux, since a bbox
  response is ordered by Mongo, not by source. Nothing is deleted — the doc stays
  reachable via `GET /api/lieux/:id`.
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
- **Unified two-mode search panel** (v2 UX change, `v2.md` §6.1): a segmented
  control toggles between *Lieu* and *Itinéraire*; only one form is visible at a
  time. Mode persists in `localStorage 'search-mode'` and the `?panel=` permalink;
  `from`/`to` in the URL force Itinéraire mode.
- **Collapsed panel on mobile** (≤ 640 px): the panel starts collapsed at boot
  and re-collapses on any `touchstart` on the map container (plus Leaflet
  `dragstart`) — deliberately *not* `movestart`, which also fires on programmatic
  `setView` (search, fitBounds) and would collapse without a gesture. Collapsed,
  `#searchPanel` shows only `#panelMini`: active tab + a summary of what is being
  searched (`miniSummaryText()`: the `#searchInput` value, or `Départ → Arrivée`)
  + a "touchez pour rouvrir" CTA. `syncURL()` refreshes that summary while
  collapsed. The brand bar stays, logo-only (tagline hidden on mobile).
  `setPanelCollapsed()` is a no-op above 640 px, and `switchMode()` re-expands
  (a popup's "Itinéraire depuis ici" switches mode from the map).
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
  *Phase 1* collects ids per department (`collectIds`, 7-day Mongo cache in
  `departements`, returns `{ids, source}` where source ∈ cache/fetched/fallback).
  *Phase 2* is **incremental** — a lieu already present in `lieux` is skipped
  (existence = skip), unknown ids are scraped + upserted. Returns
  `{discovered, inserted, skipped, failed}`. `runGrab({verbose})` logs one line per
  department and per lieu; `tools/grab.js` (`npm run grab`) passes `verbose:true`,
  while cron/boot/admin stay quiet. Because Phase 2 skips existing lieux, editing a
  lieu already in the DB requires the overrides script, not a re-grab.
- **OSM pseudo-aires import** (`inc/grabber/overpass.js` + `tools/import-osm.js`,
  `npm run import`): loads three OSM themes via the **Overpass API** — playgrounds
  (`leisure=playground` → `kind:'aire-de-jeux'`), rest areas (`highway=rest_area`
  → `aire-de-repos`), service areas (`highway=services` → `aire-de-service`). These
  are **not** from pique-nique.info: `source:'openstreetmap'`, `_id` prefixed
  `osm:<n|w|r><id>` (no collision with numeric ids), `noteAvg/noteCount` never set.
  OSM tags are mapped onto the equipment contract via
  `equipementsFromTags` (per-theme base set + tag enrichment) so pseudo-aires obey
  the **thematic filter** natively (a playground only shows under the "Aire de
  jeux" filter, etc.). The territory is swept as a **bbox grid** (`franceCells`,
  metropole + Corsica + DROM; raw bbox, so border countries spill in — accepted);
  each cell POSTs all requested themes in one query with a fallback endpoint +
  retries; `out center tags` yields a point even for ways/relations. Idempotent
  upsert by `_id` (re-run to refresh), throttled 1.5 s/cell. Reuses `normalizeLieu`
  then overrides `source`/`kind`. CLI subset: `npm run import -- jeux repos service`.
  **Not scheduled** — this one is run by hand (a full sweep is ~450 Overpass
  cells at 1.5 s throttle, and OSM moves slowly).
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
- **One photo per fiche** (`inc/grabber/scrape.js`): a pique-nique.info detail
  page also shows thumbnails of *neighbouring* aires ("Aires à proximité"). Those
  are wrapped in `<a>`, the aire's own photo is not — that structural test is the
  discriminator (the `alt` differs only by capitalisation, far too fragile). The
  scraper keeps at most one photo. `npm run refresh-photos` replays the
  extraction over fiches already stored, which the incremental grab never
  revisits, and `npm run grab -- --lieu=<id>` force-rewrites a single fiche.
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
