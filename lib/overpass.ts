export interface OSMWay {
  id: number;
  nodes: number[];
  geometry: { lat: number; lon: number }[];
  tags?: Record<string, string>;
}

interface OverpassElement {
  type: 'node' | 'way';
  id: number;
  nodes?: number[];
  geometry?: { lat: number; lon: number }[];
  tags?: Record<string, string>;
}

interface OverpassResponse {
  elements: OverpassElement[];
  remark?: string;
}

export interface BoundingBox {
  south: number;
  west: number;
  north: number;
  east: number;
}

const PUBLIC_OVERPASS_URL = 'https://overpass-api.de/api/interpreter';
// The configured instance is self-hosted, so fall back to the public one when it's offline.
const OVERPASS_URLS = Array.from(new Set([process.env.OVERPASS_URL ?? PUBLIC_OVERPASS_URL, PUBLIC_OVERPASS_URL]));

const ROAD_TYPES =
  'trunk|primary|secondary|tertiary|unclassified|residential|living_street|' +
  'trunk_link|primary_link|secondary_link|tertiary_link|track|cycleway';

const TIMEOUT_SECONDS = 90;
const TILE_DEG = 0.01;
// A metro area is ~100 MB of parsed ways, so only keep the last couple of searches around.
const MAX_CACHED_AREAS = 2;

function snapToTileGrid(bbox: BoundingBox): BoundingBox {
  return {
    south: Math.floor(bbox.south / TILE_DEG) * TILE_DEG,
    west: Math.floor(bbox.west / TILE_DEG) * TILE_DEG,
    north: Math.ceil(bbox.north / TILE_DEG) * TILE_DEG,
    east: Math.ceil(bbox.east / TILE_DEG) * TILE_DEG,
  };
}

const cache = new Map<string, OSMWay[]>();

// Sidewalks and footpaths outnumber roads several to one in cities and made the query time
// out there, so paths are only included where they're signed for bikes.
function buildQuery(bboxFilter: string): string {
  return `
    [out:json][timeout:${TIMEOUT_SECONDS}];
    (
      way["highway"~"^(${ROAD_TYPES})$"]["access"!~"^(private|no)$"](${bboxFilter});
      way["highway"~"^(path|footway)$"]["bicycle"="designated"]["access"!~"^(private|no)$"](${bboxFilter});
    );
    out geom qt;
  `;
}

async function queryOverpass(url: string, query: string): Promise<OSMWay[]> {
  const response = await fetch(url, {
    method: 'POST',
    body: 'data=' + encodeURIComponent(query),
    signal: AbortSignal.timeout(TIMEOUT_SECONDS * 1000),
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'User-Agent': 'course-matcher/0.1',
    },
  });
  if (!response.ok) throw new Error(`Overpass request failed: HTTP ${response.status}`);

  const data = (await response.json()) as OverpassResponse;
  // Overpass reports its own timeouts as a 200 with partial data and a remark.
  if (data.remark?.includes('error')) throw new Error(`Overpass request failed: ${data.remark}`);

  return data.elements
    .filter((el): el is OverpassElement & { type: 'way'; nodes: number[]; geometry: { lat: number; lon: number }[] } =>
      el.type === 'way' && !!el.nodes && !!el.geometry
    )
    .map((el) => ({ id: el.id, nodes: el.nodes, geometry: el.geometry, tags: el.tags }));
}

export async function fetchOsmWays(bbox: BoundingBox): Promise<OSMWay[]> {
  const snapped = snapToTileGrid(bbox);
  const key = [snapped.south, snapped.west, snapped.north, snapped.east].map((n) => n.toFixed(4)).join(',');
  const cached = cache.get(key);
  if (cached) return cached;

  const query = buildQuery(key);
  for (const url of OVERPASS_URLS) {
    try {
      const ways = await queryOverpass(url, query);
      cache.set(key, ways);
      if (cache.size > MAX_CACHED_AREAS) cache.delete(cache.keys().next().value!);
      return ways;
    } catch (err) {
      console.error(`Road lookup via ${new URL(url).host} failed`, err);
    }
  }
  throw new Error('Road data is unavailable right now. Please try again in a minute.');
}

export function clearOverpassCache() {
  cache.clear();
}
