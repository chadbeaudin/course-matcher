import { PNG } from 'pngjs';
import type { LatLon } from './geo';
import type { BoundingBox } from './overpass';

// AWS Terrain Tiles (https://registry.opendata.aws/terrain-tiles/): free, global, unmetered.
const TILE_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';
// ~30 m per pixel at mid latitudes. Zoom 13 was measured to be no more accurate along real
// race tracks and costs four times the download.
const ZOOM = 12;
const TILE_SIZE = 256;
const WORLD_SIZE = TILE_SIZE * 2 ** ZOOM;
const MAX_ATTEMPTS = 3;
const MAX_CACHED_TILES = 400;

export type ElevationAt = (point: LatLon) => number;

const tileCache = new Map<string, Promise<Float32Array>>();

function toPixel({ lat, lon }: LatLon): { x: number; y: number } {
  const mercator = Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI;
  return { x: ((lon + 180) / 360) * WORLD_SIZE - 0.5, y: ((1 - mercator) / 2) * WORLD_SIZE - 0.5 };
}

function decodeTerrarium(png: Buffer): Float32Array {
  const { data } = PNG.sync.read(png);
  return Float32Array.from(
    { length: TILE_SIZE * TILE_SIZE },
    (_, i) => data[i * 4] * 256 + data[i * 4 + 1] + data[i * 4 + 2] / 256 - 32768
  );
}

async function downloadTile(key: string): Promise<Float32Array> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(`${TILE_URL}/${ZOOM}/${key}.png`, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return decodeTerrarium(Buffer.from(await res.arrayBuffer()));
    } catch {
      if (attempt === MAX_ATTEMPTS) throw new Error('Elevation data is unavailable right now. Please try again.');
    }
  }
}

function loadTile(key: string): Promise<Float32Array> {
  const cached = tileCache.get(key);
  if (cached) return cached;

  const tile = downloadTile(key);
  tileCache.set(key, tile);
  tile.catch(() => tileCache.delete(key));
  if (tileCache.size > MAX_CACHED_TILES) tileCache.delete(tileCache.keys().next().value!);
  return tile;
}

/** Loads terrain covering `bbox` and returns a bilinear elevation lookup (meters) for points inside it. */
export async function loadTerrain(bbox: BoundingBox): Promise<ElevationAt> {
  const topLeft = toPixel({ lat: bbox.north, lon: bbox.west });
  const bottomRight = toPixel({ lat: bbox.south, lon: bbox.east });
  const minTileX = Math.floor(topLeft.x / TILE_SIZE);
  const minTileY = Math.floor(topLeft.y / TILE_SIZE);
  // One extra pixel because interpolation reads the neighbor to the right and below.
  const maxTileX = Math.floor((bottomRight.x + 1) / TILE_SIZE);
  const maxTileY = Math.floor((bottomRight.y + 1) / TILE_SIZE);
  const columns = maxTileX - minTileX + 1;
  const rows = maxTileY - minTileY + 1;

  const tiles = await Promise.all(
    Array.from({ length: columns * rows }, (_, i) =>
      loadTile(`${minTileX + (i % columns)}/${minTileY + Math.floor(i / columns)}`)
    )
  );

  const pixelAt = (x: number, y: number): number => {
    const column = Math.min(columns - 1, Math.max(0, Math.floor(x / TILE_SIZE) - minTileX));
    const row = Math.min(rows - 1, Math.max(0, Math.floor(y / TILE_SIZE) - minTileY));
    const px = Math.min(TILE_SIZE - 1, Math.max(0, x - (column + minTileX) * TILE_SIZE));
    const py = Math.min(TILE_SIZE - 1, Math.max(0, y - (row + minTileY) * TILE_SIZE));
    return tiles[row * columns + column][py * TILE_SIZE + px];
  };

  return (point) => {
    const { x, y } = toPixel(point);
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    const top = pixelAt(x0, y0) * (1 - fx) + pixelAt(x0 + 1, y0) * fx;
    const bottom = pixelAt(x0, y0 + 1) * (1 - fx) + pixelAt(x0 + 1, y0 + 1) * fx;
    return top * (1 - fy) + bottom * fy;
  };
}

export function clearTerrainCache() {
  tileCache.clear();
}
