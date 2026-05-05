# yvr-map

Interactive map of Vancouver rezoning and development applications, rendered as 3D building extrusions on OpenFreeMap/MapLibre.

The app reads `public/data/projects.json`, which is generated from ShapeYourCity project data and OpenMapTiles building footprints. The generated file is committed so the map works immediately after cloning.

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

Full scrape:

```sh
npm run scrape
```

Regenerate from the local ShapeYourCity cache without re-scraping listings:

```sh
npm run render:cached
```

Local caches and parcel source data live under `data/` and are ignored by Git.
