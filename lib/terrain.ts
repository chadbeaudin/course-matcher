import { PNG } from 'pngjs';
import type { LatLon } from './geo';
import type { BoundingBox } from './overpass';

// AWS Terrain Tiles (https://registry.opendata.aws/terrain-tiles/): free, global, unmetered.
const TILE_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';
// ~30 m per pixel at mid latitudes. Zoom 13 was measured to be no more accurate along real
// race tracks and costs four times the download.
const ZOOM = 12;
const MAX_TILE_INDEX = 2 ** ZOOM - 1;
const TILE_SIZE = 256;
const WORLD_SIZE = TILE_SIZE * 2 ** ZOOM;
const MAX_ATTEMPTS = 3;
const MAX_CACHED_TILES = 200;
const MAX_TILES_PER_REQUEST = 256;
const MAX_CONCURRENT_TILES = 12;
const MAX_CACHED_GRIDS = 8;

export type ElevationAt = (point: LatLon) => number;

const tileCache = new Map<string, Promise<Float32Array>>();
const gridCache = new Map<string, ElevationAt>();
let cacheEpoch = 0;

function toPixel({ lat, lon }: LatLon): { x: number; y: number } {
  const clampedLat = Math.max(-85.0511, Math.min(85.0511, lat));
  const mercator = Math.asinh(Math.tan((clampedLat * Math.PI) / 180)) / Math.PI;
  return { x: ((lon + 180) / 360) * WORLD_SIZE - 0.5, y: ((1 - mercator) / 2) * WORLD_SIZE - 0.5 };
}

function decodeTerrarium(png: Buffer): Float32Array {
  const { data } = PNG.sync.read(png);
  const pixelCount = TILE_SIZE * TILE_SIZE;
  const elevations = new Float32Array(pixelCount);
  for (let i = 0, offset = 0; i < pixelCount; i++, offset += 4) {
    elevations[i] = data[offset] * 256 + data[offset + 1] + data[offset + 2] / 256 - 32768;
  }
  return elevations;
}

async function downloadTile(key: string, epoch: number): Promise<Float32Array> {
  for (let attempt = 1; ; attempt++) {
    if (epoch !== cacheEpoch) throw new Error('Elevation data is unavailable right now. Please try again.');
    try {
      const res = await fetch(`${TILE_URL}/${ZOOM}/${key}.png`, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return decodeTerrarium(Buffer.from(await res.arrayBuffer()));
    } catch {
      if (attempt === MAX_ATTEMPTS || epoch !== cacheEpoch) {
        throw new Error('Elevation data is unavailable right now. Please try again.');
      }
      await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
    }
  }
}

function loadTile(key: string): Promise<Float32Array> {
  const cached = tileCache.get(key);
  if (cached) return cached;

  const tile = downloadTile(key, cacheEpoch);
  tileCache.set(key, tile);
  tile.catch(() => {
    if (tileCache.get(key) === tile) tileCache.delete(key);
  });
  if (tileCache.size > MAX_CACHED_TILES) tileCache.delete(tileCache.keys().next().value!);
  return tile;
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('Aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

function clampTile(index: number): number {
  return Math.max(0, Math.min(MAX_TILE_INDEX, index));
}

export async function loadTerrain(bbox: BoundingBox, signal?: AbortSignal): Promise<ElevationAt> {
  if (signal?.aborted) throw signal.reason ?? new Error('Aborted');

  const topLeft = toPixel({ lat: bbox.north, lon: bbox.west });
  const bottomRight = toPixel({ lat: bbox.south, lon: bbox.east });
  const minTileX = clampTile(Math.floor(topLeft.x / TILE_SIZE));
  const minTileY = clampTile(Math.floor(topLeft.y / TILE_SIZE));
  // One extra pixel because interpolation reads the neighbor to the right and below.
  const maxTileX = clampTile(Math.floor((bottomRight.x + 1) / TILE_SIZE));
  const maxTileY = clampTile(Math.floor((bottomRight.y + 1) / TILE_SIZE));
  const columns = maxTileX - minTileX + 1;
  const rows = maxTileY - minTileY + 1;
  const totalTiles = columns * rows;

  if (totalTiles > MAX_TILES_PER_REQUEST) {
    throw new Error('Requested area is too large for elevation lookup.');
  }

  const gridKey = `${minTileX},${minTileY},${maxTileX},${maxTileY}`;
  const cachedGrid = gridCache.get(gridKey);
  if (cachedGrid) return cachedGrid;

  const tiles = new Array<Float32Array>(totalTiles);
  let nextIndex = 0;
  let batchFailed = false;
  const workerCount = Math.min(MAX_CONCURRENT_TILES, totalTiles);

  const worker = async () => {
    while (nextIndex < totalTiles && !batchFailed) {
      if (signal?.aborted) throw signal.reason ?? new Error('Aborted');
      const index = nextIndex++;
      const tx = minTileX + (index % columns);
      const ty = minTileY + Math.floor(index / columns);
      try {
        tiles[index] = await raceWithSignal(loadTile(`${tx}/${ty}`), signal);
      } catch (err) {
        batchFailed = true;
        throw err;
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, worker));

  const pixelAt = (x: number, y: number): number => {
    const column = Math.min(columns - 1, Math.max(0, Math.floor(x / TILE_SIZE) - minTileX));
    const row = Math.min(rows - 1, Math.max(0, Math.floor(y / TILE_SIZE) - minTileY));
    const px = Math.min(TILE_SIZE - 1, Math.max(0, x - (column + minTileX) * TILE_SIZE));
    const py = Math.min(TILE_SIZE - 1, Math.max(0, y - (row + minTileY) * TILE_SIZE));
    return tiles[row * columns + column][py * TILE_SIZE + px];
  };

  const elevationAt: ElevationAt = (point) => {
    const { x, y } = toPixel(point);
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    const top = pixelAt(x0, y0) * (1 - fx) + pixelAt(x0 + 1, y0) * fx;
    const bottom = pixelAt(x0, y0 + 1) * (1 - fx) + pixelAt(x0 + 1, y0 + 1) * fx;
    return top * (1 - fy) + bottom * fy;
  };

  gridCache.set(gridKey, elevationAt);
  if (gridCache.size > MAX_CACHED_GRIDS) gridCache.delete(gridCache.keys().next().value!);
  return elevationAt;
}

export function clearTerrainCache() {
  cacheEpoch++;
  tileCache.clear();
  gridCache.clear();
}
