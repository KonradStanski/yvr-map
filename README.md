# yvr-map

Interactive map of Vancouver rezoning and development applications, rendered as 3D building extrusions on OpenFreeMap/MapLibre.

The app ships with a generated GeoJSON file at `public/data/projects.json`, so it works immediately after cloning. Local scrape caches and source datasets live under `data/` and are intentionally ignored by Git.

## Current Approach

`scripts/scrape.ts` builds the map data in a few stages:

1. Fetch ShapeYourCity project data.
   - Pulls an anonymous JWT from the ShapeYourCity project finder embed.
   - Pages through the ShapeYourCity projects API.
   - Filters to rezoning and development application projects.
   - Stores the raw API response in `data/.cache/projects-raw.json`.

2. Locate each project.
   - Scrapes each public project page for the City-provided Google Maps embed coordinate.
   - Caches coordinates in `data/.cache/locations.json`, so reruns do not need to re-scrape pages.
   - Rejects coordinates outside a loose Vancouver bounding box.

3. Parse useful project details.
   - Extracts address-like names, project status, storeys, height in meters, and floor area when present.
   - Height comes from the description when available; otherwise it estimates height from storeys.

4. Match building footprints.
   - Fetches the OpenFreeMap/OpenMapTiles TileJSON source and decodes `building` vector tiles with `@mapbox/vector-tile` and `pbf`.
   - Looks in the project tile and neighboring tiles at z14.
   - Chooses a building polygon that contains the project point, or the nearest building within 60 meters.
   - Caches decoded building tiles in `data/.cache/building-tiles/`.

5. Fall back to synthetic footprints.
   - If no credible OpenMapTiles building polygon is found, the scraper creates a small square footprint.
   - When floor area and storeys are available, the square is sized from approximate building plate area.
   - Otherwise it uses a 25 m square.

6. Write browser data.
   - Emits `public/data/projects.json` as a GeoJSON FeatureCollection.
   - This generated file is committed so the web app can run without a scrape.

The old parcel-outline approach is not used for rendering anymore. Parcel boundaries often cover whole lots or parks, which made extruded buildings look much larger than the actual structure.

## Frontend

The UI is a Vite + TypeScript app in `src/main.ts`.

- Uses MapLibre GL with the OpenFreeMap Liberty style.
- Adds custom `fill-extrusion` and outline layers for development projects.
- Inserts those layers after the base-map building layers and before labels, so native OpenMapTiles building fills do not draw over injected development geometry at lower zooms.
- Supports search, status filter, year filter, and a min/max story range filter.
- Shows a sidebar list and map popups with status, storeys, height, floor area, dates, tags, image, and project link.

## Run

```sh
npm install
npm run dev
```

Open http://127.0.0.1:5180/.

## Build

```sh
npm run build
```

## Refresh Data

Full scrape, including the ShapeYourCity project listing API and any missing project-page location lookups:

```sh
npm run scrape
```

Regenerate `public/data/projects.json` from local ShapeYourCity caches without re-scraping listings or project pages:

```sh
npm run render:cached
```

`render:cached` may still fetch missing OpenFreeMap building tiles, but decoded tiles are cached under `data/.cache/building-tiles/`.

## Local Data

Ignored local data:

- `data/.cache/projects-raw.json`
- `data/.cache/locations.json`
- `data/.cache/building-tiles/`
- `data/parcels/property-parcel-polygons.json`

Committed generated data:

- `public/data/projects.json`

## Scheduled Scrape

`scripts/com.konrad.vancouver-rezoning-scrape.plist` is a launchd template for running the scrape daily on macOS. It is committed as a reference, but it is not installed automatically.
