/**
 * Scrape Vancouver rezoning + development applications from ShapeYourCity
 * (the platform Vancouver uses for civic engagement). Emits a GeoJSON
 * FeatureCollection of building extrusions to public/data/projects.json.
 *
 * Mirrors the flow of github.com/rgwood/RezoningScraper but in TypeScript:
 *   1. Pull JWT from https://www.shapeyourcity.ca/embeds/projectfinder
 *   2. Paginate https://www.shapeyourcity.ca/api/v2/projects
 *   3. Filter to rezoning / development applications
 *   4. Parse height/storeys from description text
 *   5. Locate the project by scraping the Google Maps iframe embed on its
 *      page (https://www.shapeyourcity.ca/{permalink}) — those coordinates
 *      are placed by the City and far more accurate than free-text geocoding.
 *   6. Prefer a nearby OpenMapTiles building footprint; otherwise synthesize
 *      a small footprint at that point, sized from floor-area text when possible.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VectorTile } from '@mapbox/vector-tile';
import Pbf from 'pbf';
import type { Feature, FeatureCollection, MultiPolygon, Polygon } from 'geojson';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const OUT_PATH = join(ROOT, 'public', 'data', 'projects.json');
const LOCATIONS_CACHE_PATH = join(ROOT, 'data', '.cache', 'locations.json');
const PROJECTS_RAW_PATH = join(ROOT, 'data', '.cache', 'projects-raw.json');
const BUILDING_TILES_CACHE_ROOT = join(ROOT, 'data', '.cache', 'building-tiles');

const USER_AGENT = 'openfreemapdemo/0.1 (zed0121012@gmail.com)';
const PAGE_FETCH_DELAY_MS = 250; // polite delay between project-page fetches
const PROJECTS_PAGE_SIZE = 200;
const OPENFREEMAP_TILEJSON_URL = 'https://tiles.openfreemap.org/planet';
const BUILDING_TILE_ZOOM = 14;
const MAX_BUILDING_DISTANCE_METERS = 60;
// Vancouver bounding box (loose) — guards against bogus iframe coords.
const VAN_BBOX = { latMin: 49.10, latMax: 49.40, lngMin: -123.30, lngMax: -122.90 };

type ShapeYourCityProject = {
  id: string;
  type: string;
  attributes: {
    name: string;
    permalink: string;
    state: string;
    description: string | null;
    'project-tag-list': string[];
    'image-url': string | null;
    'banner-url': string | null;
    'published-at': string | null;
    'updated-at': string | null;
  };
  links: { self: string };
};

type ProjectsPage = {
  data: ShapeYourCityProject[];
  links: { next: string | null };
  meta: { all: number; published: number; archived: number };
};

type DevelopmentProps = {
  id: string;
  name: string;
  address: string;
  url: string;
  state: string;
  status: 'approved' | 'under-review' | 'archived' | 'withdrawn' | 'not-approved' | 'cancelled' | 'unknown';
  storeys: number | null;
  heightMeters: number | null;
  imageUrl: string | null;
  publishedAt: string | null;
  updatedAt: string | null;
  tags: string[];
  floorAreaSqM: number | null;
  footprintSource: 'openmaptiles-building' | 'synthetic';
};

type LocationCache = Record<string, { lat: number; lng: number } | null>;

type CliOptions = {
  cachedProjects: boolean;
};

type BuildingFootprint = {
  rings: number[][][];
  bbox: [number, number, number, number]; // [minLng, minLat, maxLng, maxLat]
  areaSqM: number;
};

type OpenMapTilesTileJSON = {
  tiles?: string[];
};

let buildingTileTemplate: Promise<string | null> | null = null;
const buildingTileCache = new Map<string, Promise<BuildingFootprint[]>>();

async function main() {
  const options = parseCliOptions();
  const projects = await loadProjects(options);

  const candidates = projects.filter(isDevelopmentApplication);
  console.log(`${candidates.length} are rezoning / development applications`);

  const cache = await loadLocationCache();
  const features: FeatureCollection<Polygon, DevelopmentProps>['features'] = [];
  let fetched = 0;
  let cacheHits = 0;
  let skippedNoEmbed = 0;
  let skippedOOB = 0;
  let skippedMissingCache = 0;
  let buildingHits = 0;
  let syntheticHits = 0;

  for (let i = 0; i < candidates.length; i++) {
    const p = candidates[i]!;
    const permalink = p.attributes.permalink;

    let hit: { lat: number; lng: number } | null | undefined = cache[permalink];
    if (hit === undefined) {
      if (options.cachedProjects) {
        skippedMissingCache++;
        hit = null;
      } else {
        hit = await locateFromProjectPage(permalink);
        if (hit && !inVancouver(hit)) {
          skippedOOB++;
          hit = null;
        }
        cache[permalink] = hit;
        await saveLocationCache(cache);
        fetched++;
        await sleep(PAGE_FETCH_DELAY_MS);
      }
    } else {
      cacheHits++;
    }
    if (!hit) {
      skippedNoEmbed++;
      continue;
    }

    const desc = stripHtml(p.attributes.description ?? '');
    const storeys = parseStoreys(desc);
    const heightMeters = parseHeightMeters(desc) ?? estimateHeightFromStoreys(storeys);
    const floorAreaSqM = parseFloorAreaSqM(desc);
    const address = extractAddress(p.attributes.name) ?? p.attributes.name.trim();

    const buildingFootprint = await findBuildingFootprintAt(hit.lng, hit.lat);
    if (buildingFootprint) buildingHits++;
    else syntheticHits++;
    const geometry = buildingFootprint
      ?? syntheticFootprint(hit.lng, hit.lat, floorAreaSqM, storeys);

    features.push({
      type: 'Feature',
      properties: {
        id: p.id,
        name: p.attributes.name.trim(),
        address,
        url: p.links.self ?? `https://www.shapeyourcity.ca/${permalink}`,
        state: p.attributes.state,
        status: classifyStatus(p),
        storeys,
        heightMeters,
        imageUrl: p.attributes['image-url'] || p.attributes['banner-url'],
        publishedAt: p.attributes['published-at'],
        updatedAt: p.attributes['updated-at'],
        tags: p.attributes['project-tag-list'],
        floorAreaSqM,
        footprintSource: buildingFootprint ? 'openmaptiles-building' : 'synthetic',
      },
      geometry,
    });

    if ((i + 1) % 25 === 0) {
      console.log(`progress: ${i + 1}/${candidates.length} processed, ${features.length} kept`);
      await writeFeatures(features); // checkpoint so the map can populate progressively
    }
  }

  await writeFeatures(features);

  console.log('---');
  console.log(`wrote ${features.length} features to ${OUT_PATH}`);
  console.log(`page fetches this run:        ${fetched}`);
  console.log(`cache hits:                   ${cacheHits}`);
  if (options.cachedProjects) console.log(`skipped (missing cache):      ${skippedMissingCache}`);
  console.log(`skipped (no embed on page):   ${skippedNoEmbed - skippedOOB}`);
  console.log(`skipped (out-of-bbox coords): ${skippedOOB}`);
  console.log(`OpenMapTiles building shapes: ${buildingHits} / ${features.length}`);
  console.log(`synthetic footprints:         ${syntheticHits} / ${features.length}`);
}

function inVancouver(p: { lat: number; lng: number }): boolean {
  return (
    p.lat >= VAN_BBOX.latMin && p.lat <= VAN_BBOX.latMax &&
    p.lng >= VAN_BBOX.lngMin && p.lng <= VAN_BBOX.lngMax
  );
}

function parseCliOptions(): CliOptions {
  const args = new Set(process.argv.slice(2));
  return {
    cachedProjects: args.has('--cached') || args.has('--from-cache'),
  };
}

// --- ShapeYourCity ---------------------------------------------------------

async function loadProjects(options: CliOptions): Promise<ShapeYourCityProject[]> {
  if (options.cachedProjects) {
    if (!existsSync(PROJECTS_RAW_PATH)) {
      throw new Error(`missing ${PROJECTS_RAW_PATH}; run npm run scrape once to populate the raw project cache`);
    }
    const projects = JSON.parse(await readFile(PROJECTS_RAW_PATH, 'utf8')) as ShapeYourCityProject[];
    console.log(`loaded ${projects.length} cached projects from ${PROJECTS_RAW_PATH}`);
    return projects;
  }

  const jwt = await getJwt();
  console.log(`got JWT (${jwt.length} chars)`);

  const projects = await fetchAllProjects(jwt);
  console.log(`fetched ${projects.length} total projects`);

  await ensureDir(dirname(PROJECTS_RAW_PATH));
  await writeFile(PROJECTS_RAW_PATH, JSON.stringify(projects, null, 2));
  return projects;
}

async function getJwt(): Promise<string> {
  const html = await (
    await fetch('https://www.shapeyourcity.ca/embeds/projectfinder', {
      headers: { 'User-Agent': USER_AGENT },
    })
  ).text();
  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw new Error('could not find __NEXT_DATA__ in projectfinder HTML');
  const data = JSON.parse(m[1]!);
  const jwt = data?.props?.pageProps?.initialState?.anonymousUser?.token;
  if (typeof jwt !== 'string') throw new Error('could not extract anonymous token');
  return jwt;
}

async function fetchAllProjects(jwt: string): Promise<ShapeYourCityProject[]> {
  const out: ShapeYourCityProject[] = [];
  let url: string | null = `https://www.shapeyourcity.ca/api/v2/projects?per_page=${PROJECTS_PAGE_SIZE}`;
  let page = 0;
  while (url) {
    page++;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${jwt}`, 'User-Agent': USER_AGENT },
    });
    if (!res.ok) throw new Error(`page ${page} HTTP ${res.status}`);
    const body = (await res.json()) as ProjectsPage;
    out.push(...body.data);
    console.log(`  page ${page}: +${body.data.length} (running total ${out.length})`);
    url = body.links.next;
  }
  return out;
}

function isDevelopmentApplication(p: ShapeYourCityProject): boolean {
  const tags = p.attributes['project-tag-list'].map((t) => t.toLowerCase());
  const name = p.attributes.name.toLowerCase();
  if (tags.includes('rezoning') || tags.includes('development application')) return true;
  if (name.includes('rezoning application')) return true;
  if (name.includes('development application')) return true;
  return false;
}

function classifyStatus(p: ShapeYourCityProject): DevelopmentProps['status'] {
  const tags = p.attributes['project-tag-list'].map((t) => t.toLowerCase());
  if (tags.includes('not approved')) return 'not-approved';
  if (tags.includes('withdrawn')) return 'withdrawn';
  if (tags.includes('cancelled')) return 'cancelled';
  if (tags.includes('approved')) return 'approved';
  if (p.attributes.state === 'archived') return 'archived';
  if (p.attributes.state === 'published') return 'under-review';
  return 'unknown';
}

// --- Address / description parsing -----------------------------------------

function extractAddress(rawName: string): string | null {
  let s = rawName.trim().replace(/\s+/g, ' ');
  // strip trailing qualifiers
  s = s
    .replace(/\s*\((?:formerly|previously|aka)[^)]*\)/i, '')
    .replace(/\s+rezoning application.*$/i, '')
    .replace(/\s+development application.*$/i, '')
    .replace(/\s+rezoning.*$/i, '')
    .trim();
  // require it to start with a street number to look like an address
  if (!/^\d{2,5}\b/.test(s)) return null;
  return s;
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseStoreys(text: string): number | null {
  // "20-storey", "6 storey", "twenty-storey" — only handle digits
  const m = text.match(/(\d{1,2})[-\s]?stor(?:ey|y|eys|ies)\b/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 && n < 200 ? n : null;
}

function parseHeightMeters(text: string): number | null {
  // "73.8 m (242 ft.)", "building height of 73.8 m"
  const m = text.match(/height[^.]*?(\d{1,3}(?:\.\d+)?)\s*m\b/i)
    ?? text.match(/\b(\d{1,3}(?:\.\d+)?)\s*m\s*\(\s*\d+\s*ft/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 3 && n < 400 ? n : null;
}

function parseFloorAreaSqM(text: string): number | null {
  // Examples:
  // "floor area of 774.6 m2 (8,338 sq. ft.)"
  // "floor space ratio of 1.45 (774.6 m2 / 8,338 sq. ft.)"
  const m = text.match(/\bfloor (?:area|space ratio)[^.]*?\(\s*([\d,.]+)\s*(?:m\s*(?:²|2|\^2)?|sq\.?\s*m)\b/i)
    ?? text.match(/\bfloor area(?: of)?\s*([\d,.]+)\s*(?:m\s*(?:²|2|\^2)?|sq\.?\s*m)\b/i);
  if (!m) return null;
  const n = Number(m[1]!.replace(/,/g, ''));
  return Number.isFinite(n) && n > 20 && n < 500_000 ? n : null;
}

function estimateHeightFromStoreys(storeys: number | null): number | null {
  if (!storeys) return null;
  return Math.round(storeys * 3.5 * 10) / 10;
}

// --- Geometry --------------------------------------------------------------

function squareFootprint(lng: number, lat: number, sideMeters: number): Polygon {
  const half = sideMeters / 2;
  const dLat = half / 111_320;
  const dLng = half / (111_320 * Math.cos((lat * Math.PI) / 180));
  return {
    type: 'Polygon',
    coordinates: [[
      [lng - dLng, lat - dLat],
      [lng + dLng, lat - dLat],
      [lng + dLng, lat + dLat],
      [lng - dLng, lat + dLat],
      [lng - dLng, lat - dLat],
    ]],
  };
}

function syntheticFootprint(
  lng: number,
  lat: number,
  floorAreaSqM: number | null,
  storeys: number | null,
): Polygon {
  if (!floorAreaSqM) return squareFootprint(lng, lat, 25);
  const plateAreaSqM = floorAreaSqM / Math.max(storeys ?? 1, 1);
  const sideMeters = clamp(Math.sqrt(plateAreaSqM), 10, 65);
  return squareFootprint(lng, lat, Math.round(sideMeters * 10) / 10);
}

// --- Locating projects -----------------------------------------------------

async function locateFromProjectPage(permalink: string): Promise<{ lat: number; lng: number } | null> {
  const url = `https://www.shapeyourcity.ca/${permalink}`;
  let res: Response;
  try {
    res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
  } catch (e) {
    console.warn(`  fetch failed for ${permalink}: ${(e as Error).message}`);
    return null;
  }
  if (!res.ok) return null;
  const html = await res.text();
  // Google Maps embed URLs encode coords as `!2d{lng}!3d{lat}` in the `pb` param.
  const m = html.match(/maps\/embed\?pb=[^"']*?!2d(-?\d+(?:\.\d+)?)!3d(-?\d+(?:\.\d+)?)/);
  if (!m) return null;
  const lng = Number(m[1]);
  const lat = Number(m[2]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng };
}

async function writeFeatures(
  features: FeatureCollection<Polygon, DevelopmentProps>['features'],
): Promise<void> {
  const fc: FeatureCollection<Polygon, DevelopmentProps> = { type: 'FeatureCollection', features };
  await ensureDir(dirname(OUT_PATH));
  await writeFile(OUT_PATH, JSON.stringify(fc));
}

// --- OpenMapTiles building matching ----------------------------------------

async function findBuildingFootprintAt(lng: number, lat: number): Promise<Polygon | null> {
  const tile = lngLatToTile(lng, lat, BUILDING_TILE_ZOOM);
  const candidates: BuildingFootprint[] = [];

  for (const [x, y] of neighboringTiles(tile.x, tile.y, BUILDING_TILE_ZOOM)) {
    candidates.push(...await loadBuildingTile(BUILDING_TILE_ZOOM, x, y));
  }

  let best: { footprint: BuildingFootprint; distanceMeters: number } | null = null;
  for (const footprint of candidates) {
    const distanceMeters = distanceToRingsMeters(lng, lat, footprint.rings);
    if (distanceMeters > MAX_BUILDING_DISTANCE_METERS) continue;
    if (!best || buildingMatchSort(distanceMeters, footprint, best.distanceMeters, best.footprint) < 0) {
      best = { footprint, distanceMeters };
    }
  }

  return best ? { type: 'Polygon', coordinates: roundCoords(best.footprint.rings) } : null;
}

function buildingMatchSort(
  aDistanceMeters: number,
  a: BuildingFootprint,
  bDistanceMeters: number,
  b: BuildingFootprint,
): number {
  const aContains = aDistanceMeters === 0;
  const bContains = bDistanceMeters === 0;
  if (aContains !== bContains) return aContains ? -1 : 1;
  if (aContains && bContains) return a.areaSqM - b.areaSqM;
  return aDistanceMeters - bDistanceMeters;
}

async function loadBuildingTile(z: number, x: number, y: number): Promise<BuildingFootprint[]> {
  const key = `${z}/${x}/${y}`;
  const cached = buildingTileCache.get(key);
  if (cached) return cached;
  const promise = fetchBuildingTile(z, x, y);
  buildingTileCache.set(key, promise);
  return promise;
}

async function fetchBuildingTile(z: number, x: number, y: number): Promise<BuildingFootprint[]> {
  const template = await getBuildingTileTemplate();
  if (!template) return [];

  const cachePath = buildingTileCachePath(template, z, x, y);
  if (existsSync(cachePath)) {
    return JSON.parse(await readFile(cachePath, 'utf8')) as BuildingFootprint[];
  }

  const url = template
    .replace('{z}', String(z))
    .replace('{x}', String(x))
    .replace('{y}', String(y));

  let res: Response;
  try {
    res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
  } catch (e) {
    console.warn(`  building tile fetch failed for ${z}/${x}/${y}: ${(e as Error).message}`);
    return [];
  }
  if (!res.ok) return [];

  const tile = new VectorTile(new Pbf(new Uint8Array(await res.arrayBuffer())));
  const layer = tile.layers['building'];
  if (!layer) return [];

  const out: BuildingFootprint[] = [];
  for (let i = 0; i < layer.length; i++) {
    const feature = layer.feature(i);
    if (feature.type !== 3) continue;
    const geojson = feature.toGeoJSON(x, y, z) as Feature<Polygon | MultiPolygon>;
    for (const rings of polygonRings(geojson.geometry)) {
      const areaSqM = polygonAreaSqM(rings);
      if (areaSqM < 12 || areaSqM > 80_000) continue;
      out.push({ rings, bbox: ringsBbox(rings), areaSqM });
    }
  }
  await ensureDir(dirname(cachePath));
  await writeFile(cachePath, JSON.stringify(out));
  return out;
}

async function getBuildingTileTemplate(): Promise<string | null> {
  buildingTileTemplate ??= (async () => {
    try {
      const res = await fetch(OPENFREEMAP_TILEJSON_URL, { headers: { 'User-Agent': USER_AGENT } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const tileJson = (await res.json()) as OpenMapTilesTileJSON;
      const template = tileJson.tiles?.[0];
      if (!template) throw new Error('missing tiles[0]');
      return template;
    } catch (e) {
      console.warn(`  OpenMapTiles unavailable (${(e as Error).message}); using synthetic footprints`);
      return null;
    }
  })();
  return buildingTileTemplate;
}

function buildingTileCachePath(template: string, z: number, x: number, y: number): string {
  const tileSet = template.match(/\/planet\/([^/]+)\//)?.[1] ?? 'default';
  const safeTileSet = tileSet.replace(/[^a-z0-9_.-]/gi, '_');
  return join(BUILDING_TILES_CACHE_ROOT, safeTileSet, `${z}-${x}-${y}.json`);
}

function polygonRings(geometry: Polygon | MultiPolygon): number[][][][] {
  if (geometry.type === 'Polygon') return [geometry.coordinates];
  return geometry.coordinates;
}

function lngLatToTile(lng: number, lat: number, z: number): { x: number; y: number } {
  const n = 2 ** z;
  const latRad = (lat * Math.PI) / 180;
  return {
    x: Math.floor(((lng + 180) / 360) * n),
    y: Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n),
  };
}

function neighboringTiles(x: number, y: number, z: number): [number, number][] {
  const max = 2 ** z - 1;
  const out: [number, number][] = [];
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx >= 0 && nx <= max && ny >= 0 && ny <= max) out.push([nx, ny]);
    }
  }
  return out;
}

function ringsBbox(rings: number[][][]): [number, number, number, number] {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const pt of rings[0]!) {
    if (pt[0]! < minX) minX = pt[0]!;
    if (pt[0]! > maxX) maxX = pt[0]!;
    if (pt[1]! < minY) minY = pt[1]!;
    if (pt[1]! > maxY) maxY = pt[1]!;
  }
  return [minX, minY, maxX, maxY];
}

function pointInRing(x: number, y: number, ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i]![0]!, yi = ring[i]![1]!;
    const xj = ring[j]![0]!, yj = ring[j]![1]!;
    const intersect = (yi > y) !== (yj > y)
      && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function pointInRings(x: number, y: number, rings: number[][][]): boolean {
  if (!pointInRing(x, y, rings[0]!)) return false;
  for (let i = 1; i < rings.length; i++) {
    if (pointInRing(x, y, rings[i]!)) return false;
  }
  return true;
}

function distanceToRingsMeters(lng: number, lat: number, rings: number[][][]): number {
  if (pointInRings(lng, lat, rings)) return 0;
  let best = Infinity;
  for (const ring of rings) {
    for (let i = 0; i < ring.length - 1; i++) {
      const a = metersFrom(lng, lat, ring[i]![0]!, ring[i]![1]!);
      const b = metersFrom(lng, lat, ring[i + 1]![0]!, ring[i + 1]![1]!);
      best = Math.min(best, pointSegmentDistanceMeters(a, b));
    }
  }
  return best;
}

function metersFrom(originLng: number, originLat: number, lng: number, lat: number): [number, number] {
  return [
    (lng - originLng) * 111_320 * Math.cos((originLat * Math.PI) / 180),
    (lat - originLat) * 111_320,
  ];
}

function pointSegmentDistanceMeters(a: [number, number], b: [number, number]): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(a[0], a[1]);
  const t = clamp(-(a[0] * dx + a[1] * dy) / len2, 0, 1);
  return Math.hypot(a[0] + t * dx, a[1] + t * dy);
}

function polygonAreaSqM(rings: number[][][]): number {
  const outerArea = Math.abs(ringAreaSqM(rings[0]!));
  const holesArea = rings.slice(1).reduce((sum, ring) => sum + Math.abs(ringAreaSqM(ring)), 0);
  return Math.max(outerArea - holesArea, 0);
}

function ringAreaSqM(ring: number[][]): number {
  if (ring.length < 4) return 0;
  const originLng = ring[0]![0]!;
  const originLat = ring[0]![1]!;
  let area = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const a = metersFrom(originLng, originLat, ring[i]![0]!, ring[i]![1]!);
    const b = metersFrom(originLng, originLat, ring[i + 1]![0]!, ring[i + 1]![1]!);
    area += a[0] * b[1] - b[0] * a[1];
  }
  return area / 2;
}

function roundCoords(rings: number[][][]): number[][][] {
  // 6 decimal places ≈ 11 cm at this latitude — plenty for visualization
  return rings.map((ring) => ring.map(([x, y]) => [Math.round(x! * 1e6) / 1e6, Math.round(y! * 1e6) / 1e6]));
}

// --- Caches ----------------------------------------------------------------

async function loadLocationCache(): Promise<LocationCache> {
  if (!existsSync(LOCATIONS_CACHE_PATH)) return {};
  return JSON.parse(await readFile(LOCATIONS_CACHE_PATH, 'utf8'));
}

async function saveLocationCache(c: LocationCache): Promise<void> {
  await ensureDir(dirname(LOCATIONS_CACHE_PATH));
  await writeFile(LOCATIONS_CACHE_PATH, JSON.stringify(c, null, 2));
}

// --- Util ------------------------------------------------------------------

function ensureDir(p: string): Promise<void> {
  return mkdir(p, { recursive: true }).then(() => undefined);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
