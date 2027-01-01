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

interface CachedArea {
  bbox: BoundingBox;
  promise: Promise<OSMWay[]>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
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

function covers(outer: BoundingBox, inner: BoundingBox): boolean {
  return (
    outer.south <= inner.south &&
    outer.west <= inner.west &&
    outer.north >= inner.north &&
    outer.east >= inner.east
  );
}

const cache = new Map<string, CachedArea>();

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

function createRequestSignal(outerSignal: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort(outerSignal.reason);
  if (outerSignal.aborted) {
    controller.abort(outerSignal.reason);
    return { signal: controller.signal, cleanup: () => undefined };
  }
  outerSignal.addEventListener('abort', onOuterAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error('Overpass request timed out')), TIMEOUT_SECONDS * 1000);
  if (typeof timer === 'object' && 'unref' in timer) timer.unref();
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      outerSignal.removeEventListener('abort', onOuterAbort);
    },
  };
}

async function queryOverpass(url: string, query: string, signal: AbortSignal): Promise<OSMWay[]> {
  const { signal: fetchSignal, cleanup } = createRequestSignal(signal);
  try {
    const response = await fetch(url, {
      method: 'POST',
      body: 'data=' + encodeURIComponent(query),
      signal: fetchSignal,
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
  } finally {
    cleanup();
  }
}

async function runOverpassFetch(key: string, signal: AbortSignal): Promise<OSMWay[]> {
  const query = buildQuery(key);
  for (const url of OVERPASS_URLS) {
    if (signal.aborted) throw signal.reason ?? new Error('Aborted');
    try {
      return await queryOverpass(url, query, signal);
    } catch (err) {
      if (signal.aborted) throw err;
      const reason = err instanceof Error ? err.name : 'Error';
      console.error(`Road lookup failed (${reason})`);
    }
  }
  throw new Error('Road data is unavailable right now. Please try again in a minute.');
}

function findCoveringEntry(bbox: BoundingBox): CachedArea | undefined {
  for (const entry of cache.values()) {
    if (covers(entry.bbox, bbox)) return entry;
  }
  return undefined;
}

export async function fetchOsmWays(bbox: BoundingBox, signal?: AbortSignal): Promise<OSMWay[]> {
  if (signal?.aborted) throw signal.reason ?? new Error('Aborted');

  const snapped = snapToTileGrid(bbox);
  const key = [snapped.south, snapped.west, snapped.north, snapped.east].map((n) => n.toFixed(4)).join(',');

  let entry = cache.get(key) ?? findCoveringEntry(bbox);
  if (!entry) {
    const controller = new AbortController();
    const created: CachedArea = {
      bbox: snapped,
      controller,
      waiters: 0,
      settled: false,
      promise: runOverpassFetch(key, controller.signal),
    };
    created.promise.then(
      () => {
        created.settled = true;
      },
      () => {
        if (cache.get(key) === created) cache.delete(key);
      }
    );
    cache.set(key, created);
    if (cache.size > MAX_CACHED_AREAS) cache.delete(cache.keys().next().value!);
    entry = created;
  }

  if (entry.settled) return entry.promise;

  entry.waiters++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    entry.waiters--;
    if (entry.waiters === 0 && !entry.settled) {
      entry.controller.abort(signal?.reason ?? new Error('Aborted'));
      if (cache.get(key) === entry) cache.delete(key);
    }
  };

  if (!signal) {
    try {
      return await entry.promise;
    } finally {
      if (!released) {
        released = true;
        entry.waiters--;
      }
    }
  }

  return await new Promise<OSMWay[]>((resolve, reject) => {
    const onAbort = () => {
      release();
      reject(signal.reason ?? new Error('Aborted'));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      (ways) => {
        signal.removeEventListener('abort', onAbort);
        if (!released) {
          released = true;
          entry.waiters--;
        }
        resolve(ways);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        if (!released) {
          released = true;
          entry.waiters--;
        }
        reject(err);
      }
    );
  });
}

export function clearOverpassCache() {
  cache.clear();
}
