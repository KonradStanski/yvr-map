import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import type { Feature, FeatureCollection, Polygon } from 'geojson';

type Status =
  | 'approved'
  | 'under-review'
  | 'archived'
  | 'withdrawn'
  | 'not-approved'
  | 'cancelled'
  | 'unknown';

type DevelopmentProps = {
  id: string;
  name: string;
  address: string;
  url: string;
  state: string;
  status: Status;
  storeys: number | null;
  heightMeters: number | null;
  imageUrl: string | null;
  publishedAt: string | null;
  updatedAt: string | null;
  tags: string[];
  floorAreaSqM: number | null;
  footprintSource: 'openmaptiles-building' | 'synthetic' | 'parcel';
  // derived client-side
  year: string;
};

type DevFeature = Feature<Polygon, DevelopmentProps>;

const VANCOUVER_CENTER: [number, number] = [-123.1207, 49.2827];
const STATUS_COLOR: Record<Status, string> = {
  'approved': '#22c55e',
  'under-review': '#f59e0b',
  'archived': '#94a3b8',
  'withdrawn': '#cbd5e1',
  'not-approved': '#dc2626',
  'cancelled': '#cbd5e1',
  'unknown': '#a855f7',
};

const map = new maplibregl.Map({
  container: 'map',
  style: 'https://tiles.openfreemap.org/styles/liberty',
  center: VANCOUVER_CENTER,
  zoom: 12.5,
  pitch: 55,
  bearing: -20,
  antialias: true,
});
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');

const $search = document.getElementById('search') as HTMLInputElement;
const $status = document.getElementById('status') as HTMLSelectElement;
const $year = document.getElementById('year') as HTMLSelectElement;
const $storeysMin = document.getElementById('storeys-min') as HTMLInputElement;
const $storeysMax = document.getElementById('storeys-max') as HTMLInputElement;
const $storeysLabel = document.getElementById('storeys-label')!;
const $count = document.getElementById('count')!;
const $list = document.getElementById('list')!;

let allFeatures: DevFeature[] = [];
let currentPopup: maplibregl.Popup | null = null;

map.on('load', async () => {
  map.addSource('developments', { type: 'geojson', data: emptyFC() });

  const beforeId = developmentLayerBeforeId(map);
  map.addLayer({
    id: 'developments-extrusion',
    type: 'fill-extrusion',
    source: 'developments',
    paint: {
      'fill-extrusion-color': [
        'match', ['get', 'status'],
        'approved', STATUS_COLOR['approved'],
        'under-review', STATUS_COLOR['under-review'],
        'archived', STATUS_COLOR['archived'],
        'withdrawn', STATUS_COLOR['withdrawn'],
        'not-approved', STATUS_COLOR['not-approved'],
        'cancelled', STATUS_COLOR['cancelled'],
        STATUS_COLOR['unknown'],
      ],
      'fill-extrusion-height': [
        'coalesce', ['get', 'heightMeters'], ['*', ['coalesce', ['get', 'storeys'], 3], 3.5],
      ],
      'fill-extrusion-base': 0,
      'fill-extrusion-opacity': 0.85,
    },
  }, beforeId);

  map.addLayer({
    id: 'developments-outline',
    type: 'line',
    source: 'developments',
    paint: { 'line-color': '#1e293b', 'line-width': 1 },
  }, beforeId);

  map.on('click', 'developments-extrusion', (e) => {
    const f = e.features?.[0] as unknown as DevFeature | undefined;
    if (!f) return;
    openPopup(f);
  });
  map.on('mouseenter', 'developments-extrusion', () => { map.getCanvas().style.cursor = 'pointer'; });
  map.on('mouseleave', 'developments-extrusion', () => { map.getCanvas().style.cursor = ''; });

  await loadAndRender();
  // Auto-refresh every 30s while scraper is populating data progressively.
  setInterval(loadAndRender, 30_000);
});

$search.addEventListener('input', applyFilters);
$status.addEventListener('change', applyFilters);
$year.addEventListener('change', applyFilters);
$storeysMin.addEventListener('input', applyFilters);
$storeysMax.addEventListener('input', applyFilters);

async function loadAndRender(): Promise<void> {
  try {
    const res = await fetch('/data/projects.json', { cache: 'no-store' });
    if (!res.ok) {
      $count.textContent = `not loaded (${res.status}) — run \`npm run scrape\``;
      return;
    }
    const fc = (await res.json()) as FeatureCollection<Polygon, DevelopmentProps>;
    allFeatures = fc.features.map(enrichFeature);
    rebuildYearOptions();
    updateStoreyBounds();
    applyFilters();
  } catch (err) {
    $count.textContent = `error loading: ${(err as Error).message}`;
  }
}

function enrichFeature(f: Feature<Polygon, Partial<DevelopmentProps>>): DevFeature {
  const p = f.properties ?? {};
  const tags = Array.isArray(p.tags) ? p.tags : [];
  const status = pickStatus(tags, p.state, p.status);
  const year = (p.publishedAt ?? p.updatedAt ?? '').slice(0, 4);
  return {
    ...f,
    properties: {
      id: String(p.id ?? ''),
      name: p.name ?? '',
      address: p.address ?? '',
      url: p.url ?? '',
      state: p.state ?? '',
      status,
      storeys: p.storeys ?? null,
      heightMeters: p.heightMeters ?? null,
      imageUrl: p.imageUrl ?? null,
      publishedAt: p.publishedAt ?? null,
      updatedAt: p.updatedAt ?? null,
      tags,
      floorAreaSqM: p.floorAreaSqM ?? null,
      footprintSource: p.footprintSource ?? 'synthetic',
      year,
    },
  };
}

function pickStatus(tags: string[], state: string | undefined, fallback: Status | undefined): Status {
  const t = tags.map((s) => s.toLowerCase());
  if (t.includes('not approved')) return 'not-approved';
  if (t.includes('withdrawn')) return 'withdrawn';
  if (t.includes('cancelled')) return 'cancelled';
  if (t.includes('approved')) return 'approved';
  if (state === 'archived') return 'archived';
  if (state === 'published') return 'under-review';
  return fallback ?? 'unknown';
}

function rebuildYearOptions(): void {
  const years = new Set<string>();
  for (const f of allFeatures) {
    if (/^\d{4}$/.test(f.properties.year)) years.add(f.properties.year);
  }
  const sorted = [...years].sort().reverse();
  const current = $year.value;
  $year.innerHTML = '<option value="">All years</option>'
    + sorted.map((y) => `<option value="${y}">${y}</option>`).join('');
  if (sorted.includes(current)) $year.value = current;
}

function updateStoreyBounds(): void {
  let min = Infinity;
  let max = -Infinity;
  for (const f of allFeatures) {
    const n = f.properties.storeys;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) continue;
    min = Math.min(min, n);
    max = Math.max(max, n);
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return;
  for (const input of [$storeysMin, $storeysMax]) {
    input.min = String(min);
    input.max = String(max);
  }
}

function applyFilters(): void {
  const q = $search.value.trim().toLowerCase();
  const status = $status.value as Status | '';
  const year = $year.value;
  const minStoreys = parseStoreyInput($storeysMin.value);
  const maxStoreys = parseStoreyInput($storeysMax.value);
  const lowStoreys = minStoreys !== null && maxStoreys !== null
    ? Math.min(minStoreys, maxStoreys)
    : minStoreys;
  const highStoreys = minStoreys !== null && maxStoreys !== null
    ? Math.max(minStoreys, maxStoreys)
    : maxStoreys;
  updateStoreyLabel(lowStoreys, highStoreys);

  const filtered = allFeatures.filter((f) => {
    const p = f.properties;
    if (status && p.status !== status) return false;
    if (year && p.year !== year) return false;
    if (lowStoreys !== null && (p.storeys === null || p.storeys < lowStoreys)) return false;
    if (highStoreys !== null && (p.storeys === null || p.storeys > highStoreys)) return false;
    if (q && !p.address.toLowerCase().includes(q) && !p.name.toLowerCase().includes(q)) return false;
    return true;
  });

  // Sort: most recently updated first
  filtered.sort((a, b) => (b.properties.updatedAt ?? '').localeCompare(a.properties.updatedAt ?? ''));

  // Update map source
  const src = map.getSource('developments') as maplibregl.GeoJSONSource | undefined;
  src?.setData({ type: 'FeatureCollection', features: filtered });

  // Update count + list
  $count.textContent = `${filtered.length} of ${allFeatures.length} shown`;
  renderList(filtered);
}

function parseStoreyInput(value: string): number | null {
  if (!value.trim()) return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function updateStoreyLabel(minStoreys: number | null, maxStoreys: number | null): void {
  if (minStoreys === null && maxStoreys === null) {
    $storeysLabel.textContent = 'Any';
  } else if (minStoreys !== null && maxStoreys !== null && minStoreys === maxStoreys) {
    $storeysLabel.textContent = `${minStoreys} ${minStoreys === 1 ? 'story' : 'stories'}`;
  } else if (minStoreys !== null && maxStoreys !== null) {
    $storeysLabel.textContent = `${minStoreys}-${maxStoreys} stories`;
  } else if (minStoreys !== null) {
    $storeysLabel.textContent = `${minStoreys}+ stories`;
  } else {
    $storeysLabel.textContent = `Up to ${maxStoreys} ${maxStoreys === 1 ? 'story' : 'stories'}`;
  }
}

function renderList(features: DevFeature[]): void {
  const MAX = 500;
  const items = features.slice(0, MAX);
  $list.innerHTML = items
    .map((f, i) => {
      const p = f.properties;
      const sub = [
        p.storeys ? `${p.storeys} st` : null,
        p.heightMeters ? `${p.heightMeters} m` : null,
        p.floorAreaSqM ? `${p.floorAreaSqM} m² floor` : null,
        p.year || null,
      ].filter(Boolean).join(' · ');
      return `
        <div class="item" data-i="${i}">
          <span class="dot" style="background:${STATUS_COLOR[p.status]}"></span>
          <div class="body">
            <div class="addr">${escapeHtml(p.address)}</div>
            <div class="meta">
              <span class="badge b-${p.status}">${p.status.replace('-', ' ')}</span>
              ${sub ? ` · ${sub}` : ''}
            </div>
          </div>
        </div>
      `;
    })
    .join('');
  if (features.length > MAX) {
    $list.insertAdjacentHTML('beforeend',
      `<div class="item" style="cursor:default;color:#64748b;font-size:11px">…${features.length - MAX} more (refine filters)</div>`);
  }
  $list.querySelectorAll<HTMLElement>('.item[data-i]').forEach((el) => {
    el.addEventListener('click', () => {
      const idx = Number(el.dataset['i']);
      const f = items[idx];
      if (f) flyToAndOpen(f);
    });
  });
}

function flyToAndOpen(f: DevFeature): void {
  const c = centroid(f.geometry.coordinates[0]!);
  map.flyTo({ center: c, zoom: 17, pitch: 60, speed: 1.4 });
  // open the popup once the camera arrives
  map.once('moveend', () => openPopup(f));
}

function openPopup(f: DevFeature): void {
  currentPopup?.remove();
  const p = f.properties;
  // MapLibre stringifies array/object props on the worker round-trip, so
  // when this is called from a click handler `p.tags` may be a JSON string.
  const tags: string[] = Array.isArray(p.tags) ? p.tags : safeJson<string[]>(p.tags as unknown as string) ?? [];
  const c = centroid(f.geometry.coordinates[0]!);
  const dateLine = p.publishedAt
    ? `<div style="font-size:11px;color:#64748b">published ${p.publishedAt.slice(0, 10)}${p.updatedAt ? ` · updated ${p.updatedAt.slice(0, 10)}` : ''}</div>`
    : '';
  const html = `
    <div style="max-width:280px">
      <strong>${escapeHtml(p.address)}</strong>
      <div style="color:#64748b;font-size:12px;margin:2px 0 6px">
        ${p.storeys ? `${p.storeys} storeys` : ''}
        ${p.heightMeters ? ` · ${p.heightMeters} m` : ''}
        ${p.floorAreaSqM ? ` · ${p.floorAreaSqM} m² floor` : ''}
      </div>
      ${p.imageUrl ? `<img src="${escapeHtml(p.imageUrl)}" style="width:100%;border-radius:4px;margin:4px 0" loading="lazy">` : ''}
      <div style="font-size:12px"><span class="badge b-${p.status}">${p.status.replace('-', ' ')}</span></div>
      ${dateLine}
      ${tags.length ? `<div style="font-size:11px;color:#475569;margin-top:4px">${tags.map(escapeHtml).join(' · ')}</div>` : ''}
      <div style="margin-top:6px"><a href="${escapeHtml(p.url)}" target="_blank" rel="noopener">project page</a></div>
    </div>`;
  currentPopup = new maplibregl.Popup({ offset: 8, maxWidth: '320px' })
    .setLngLat(c)
    .setHTML(html)
    .addTo(map);
}

function safeJson<T>(s: string): T | null {
  try { return JSON.parse(s) as T; } catch { return null; }
}

function emptyFC(): FeatureCollection<Polygon, DevelopmentProps> {
  return { type: 'FeatureCollection', features: [] };
}

function developmentLayerBeforeId(m: maplibregl.Map): string | undefined {
  const layers = m.getStyle().layers ?? [];
  const lastBuildingIndex = layers.reduce((last, layer, index) => {
    const sourceLayer = 'source-layer' in layer ? layer['source-layer'] : undefined;
    return sourceLayer === 'building' || layer.id.includes('building') ? index : last;
  }, -1);

  for (let i = Math.max(lastBuildingIndex + 1, 0); i < layers.length; i++) {
    if (layers[i]!.type === 'symbol') return layers[i]!.id;
  }
  for (const layer of layers) {
    if (layer.type === 'symbol') return layer.id;
  }
  return undefined;
}

function centroid(ring: number[][]): [number, number] {
  let x = 0, y = 0;
  const n = ring.length - 1;
  for (let i = 0; i < n; i++) {
    x += ring[i]![0]!;
    y += ring[i]![1]!;
  }
  return [x / n, y / n];
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}
