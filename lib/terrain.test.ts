/** @jest-environment node */
import { PNG } from 'pngjs';
import { clearTerrainCache, loadTerrain } from './terrain';

const BBOX = { south: 39.99, west: -105.31, north: 40.01, east: -105.29 };

/** A tile whose elevation rises one meter per pixel eastward from `baseM`. */
function rampTile(baseM: number): Buffer {
  const png = new PNG({ width: 256, height: 256 });
  for (let i = 0; i < 256 * 256; i++) {
    const encoded = baseM + (i % 256) + 32768;
    png.data.set([Math.floor(encoded / 256), Math.floor(encoded) % 256, 0, 255], i * 4);
  }
  return PNG.sync.write(png);
}

describe('loadTerrain', () => {
  beforeEach(() => {
    clearTerrainCache();
    global.fetch = jest.fn().mockImplementation(async () => new Response(new Uint8Array(rampTile(1500))));
  });

  it('decodes tiles and interpolates smoothly between pixels', async () => {
    const elevationAt = await loadTerrain(BBOX);
    const degreesPerPixel = 360 / (256 * 2 ** 12);
    const here = elevationAt({ lat: 40, lon: -105.3 });
    const halfPixelEast = elevationAt({ lat: 40, lon: -105.3 + degreesPerPixel / 2 });

    expect(here).toBeGreaterThanOrEqual(1500);
    expect(here).toBeLessThan(1756);
    expect(halfPixelEast - here).toBeCloseTo(0.5, 3);
  });

  it('reuses tiles it already has', async () => {
    await loadTerrain(BBOX);
    const requests = (global.fetch as jest.Mock).mock.calls.length;
    await loadTerrain(BBOX);
    expect(global.fetch).toHaveBeenCalledTimes(requests);
  });

  it('retries a tile that fails, rather than inventing an elevation', async () => {
    (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('network'));
    const elevationAt = await loadTerrain(BBOX);
    expect(elevationAt({ lat: 40, lon: -105.3 })).toBeGreaterThanOrEqual(1500);
  });

  it('fails clearly when elevation cannot be loaded at all', async () => {
    (global.fetch as jest.Mock).mockRejectedValue(new Error('network'));
    await expect(loadTerrain(BBOX)).rejects.toThrow('Elevation data is unavailable');
  });

  it('rejects bounding boxes that require too many terrain tiles', async () => {
    const huge = { south: 25, west: -120, north: 45, east: -80 };
    await expect(loadTerrain(huge)).rejects.toThrow('too large');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('stops loading tiles when cancelled and bounds concurrent fetches', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(loadTerrain(BBOX, controller.signal)).rejects.toBeDefined();
    expect(global.fetch).not.toHaveBeenCalled();

    const tileBytes = new Uint8Array(rampTile(1500));
    let inFlight = 0;
    let peak = 0;
    (global.fetch as jest.Mock).mockImplementation(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return new Response(tileBytes);
    });
    await loadTerrain({ south: 39.8, west: -105.6, north: 40.2, east: -105.0 });
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(12);
  });
});
