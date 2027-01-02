jest.mock('./overpass');
jest.mock('./terrain');

import { computeRouteStats, type TrackPoint } from './gpx';
import { haversineKm } from './geo';
import { fetchOsmWays } from './overpass';
import { RoadNetwork } from './roadNetwork';
import { generateCandidateRoutes, MAX_APPROACH_KM, type GenerateOptions } from './routeGenerator';
import { loadTerrain } from './terrain';
import { makeGridWays } from './testFixtures';

const mockWays = fetchOsmWays as jest.MockedFunction<typeof fetchOsmWays>;
const mockTerrain = loadTerrain as jest.MockedFunction<typeof loadTerrain>;

// ~11 x 8 km of country roads over rolling hills.
const ROADS = makeGridWays(21, 0.005);
const hills = ({ lat, lon }: { lat: number; lon: number }) =>
  1500 + 25 * Math.sin((lat - 40) * 250) + 25 * Math.cos((lon + 105) * 200);
const START = { lat: 40.05, lon: -104.95 };

const race = (gainPerHillM: number) =>
  Array.from({ length: 401 }, (_, i) => ({
    distanceKm: i * 0.05,
    elevationM: (gainPerHillM / 2) * (1 - Math.cos(i * 0.05 * ((2 * Math.PI * 4) / 20))),
  }));

const generate = (options: Partial<GenerateOptions> = {}) =>
  generateCandidateRoutes({
    start: START,
    raceProfile: race(75),
    rideType: 'road',
    // A wall-clock cap would make results depend on how busy the machine is.
    searchBudgetMs: Infinity,
    ...options,
  });

function repeatedShare(points: TrackPoint[]): number {
  const seen = new Set<string>();
  let repeatedKm = 0;
  let totalKm = 0;
  for (let i = 1; i < points.length; i++) {
    const ends = [points[i - 1], points[i]].map((p) => `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`).sort().join('|');
    const km = haversineKm(points[i - 1], points[i]);
    totalKm += km;
    if (seen.has(ends)) repeatedKm += km;
    seen.add(ends);
  }
  return repeatedKm / totalKm;
}

describe('generateCandidateRoutes', () => {
  beforeEach(() => {
    mockWays.mockResolvedValue(ROADS);
    mockTerrain.mockResolvedValue(hills);
  });

  it('returns loops from the start that match the race in distance and climbing', async () => {
    const routes = await generate();

    expect(routes.length).toBeGreaterThan(0);
    expect(routes.length).toBeLessThanOrEqual(3);
    const [best] = routes;
    expect(best.points[0]).toMatchObject({ lat: expect.closeTo(START.lat, 5), lon: expect.closeTo(START.lon, 5) });
    expect(best.points.at(-1)).toEqual(best.points[0]);
    expect(Math.abs(best.matchedDistanceKm - 20) / 20).toBeLessThan(0.05);
    expect(Math.abs(best.matchedElevationGainM - 300) / 300).toBeLessThan(0.15);
    expect(repeatedShare(best.points)).toBeLessThan(0.15);
  }, 60000);

  it('reports numbers that agree with the track it returns', async () => {
    const [best] = await generate();
    const stats = computeRouteStats(best.points.slice(best.matchedRange.start, best.matchedRange.end));
    expect(stats.distanceKm).toBeCloseTo(best.matchedDistanceKm, 3);
    expect(Math.abs(stats.elevationGainM - best.matchedElevationGainM)).toBeLessThan(2);
  }, 60000);

  it('finds the same routes again for the same seed', async () => {
    expect(await generate({ seed: 7 })).toEqual(await generate({ seed: 7 }));
  }, 60000);

  it('orders routes best match first', async () => {
    const scores = (await generate()).map((r) => r.match.overall);
    expect(scores).toEqual(scores.slice().sort((a, b) => b - a));
  }, 60000);

  it('keeps the ride out and back separate from the matched course', async () => {
    const [best] = await generate({ approachDistanceKm: 2 });
    expect(best.approachDistanceKm).toBeGreaterThan(1);
    expect(best.matchedRange.start).toBeGreaterThan(0);
    expect(best.totalDistanceKm).toBeCloseTo(best.matchedDistanceKm + best.approachDistanceKm * 2, 1);
    expect(computeRouteStats(best.points).distanceKm).toBeCloseTo(best.totalDistanceKm, 3);
  }, 60000);

  it('never rides further to the course than the limit', async () => {
    const routes = await generate({ approachDistanceKm: 3, candidateCount: 8 });
    for (const route of routes) {
      expect(route.approachDistanceKm).toBeLessThanOrEqual(3);
      expect(route.totalDistanceKm - route.matchedDistanceKm).toBeLessThanOrEqual(6);
    }
    expect(Math.max(...routes.map((r) => r.approachDistanceKm))).toBeGreaterThan(2);
  }, 60000);

  it('reports progress through each stage', async () => {
    const onProgress = jest.fn();
    await generate({ onProgress });
    const stages = onProgress.mock.calls.map(([p]) => p.stage);
    expect(Array.from(new Set(stages))).toEqual(['roads', 'terrain', 'search']);
  }, 60000);

  it('stops searching once cancelled', async () => {
    const controller = new AbortController();
    const onProgress = jest.fn(({ stage }) => stage === 'search' && controller.abort());
    await expect(generate({ signal: controller.signal, onProgress })).rejects.toBeDefined();
    expect(onProgress.mock.calls.filter(([p]) => p.stage === 'search')).toHaveLength(1);
  });

  it('explains when there are no roads near the start', async () => {
    mockWays.mockResolvedValue([]);
    await expect(generate()).rejects.toThrow('No rideable roads found');
  });

  it('turns away multi-day courses', async () => {
    const tour = race(75).map((p) => ({ ...p, distanceKm: p.distanceKm * 30 }));
    await expect(generate({ raceProfile: tour })).rejects.toThrow('too long');
  });

  it('passes on elevation failures', async () => {
    mockTerrain.mockRejectedValue(new Error('Elevation data is unavailable right now.'));
    await expect(generate()).rejects.toThrow('Elevation data is unavailable');
  });

  it('rejects excessive approach distances and forwards signal to data loaders', async () => {
    await expect(generate({ approachDistanceKm: MAX_APPROACH_KM + 1 })).rejects.toThrow(/between 0 and 50/);

    const controller = new AbortController();
    controller.abort();
    await expect(generate({ signal: controller.signal })).rejects.toBeDefined();
    expect(mockWays).not.toHaveBeenCalled();
  });

  it('reuses the built RoadNetwork across retries with the same roads and terrain', async () => {
    const spy = jest.spyOn(RoadNetwork, 'fromWays');
    const freshRoads = makeGridWays(11, 0.005);
    mockWays.mockResolvedValue(freshRoads);
    mockTerrain.mockResolvedValue(hills);

    await generate({ raceProfile: race(40).slice(0, 101), searchBudgetMs: 100 });
    await generate({ raceProfile: race(40).slice(0, 101), seed: 2, searchBudgetMs: 100 });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  }, 30000);

  it('climbs a lone local ridge repeatedly to match a hilly race profile', async () => {
    // Only one ridge near the north edge; looping over it multiple times is the only way to hit 300 m of gain.
    const loneHill = ({ lat }: { lat: number }) => (lat > 40.07 ? 1500 + 120 * Math.sin(((lat - 40.07) / 0.03) * Math.PI) : 1500);
    mockTerrain.mockResolvedValue(loneHill);
    const [best] = await generate({ raceProfile: race(75) });
    expect(best.matchedElevationGainM).toBeGreaterThan(220);
    expect(best.match.climbing).toBeGreaterThan(70);
  }, 60000);
});
