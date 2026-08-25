/** @jest-environment node */
jest.mock('@/lib/routeGenerator');

import type { NextRequest } from 'next/server';
import { POST } from './route';
import { generateCandidateRoutes, type RouteCandidate } from '@/lib/routeGenerator';

const mockGenerate = generateCandidateRoutes as jest.MockedFunction<typeof generateCandidateRoutes>;

function makeRequest(body: unknown): NextRequest {
  return { json: async () => body } as unknown as NextRequest;
}

describe('POST /api/generate', () => {
  it('rejects a request missing required fields', async () => {
    const res = await POST(makeRequest({ startLat: 40 }));
    expect(res.status).toBe(400);
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it('rejects a non-positive target distance', async () => {
    const res = await POST(
      makeRequest({ startLat: 40, startLon: -105, targetDistanceKm: 0, targetElevationGainM: 0 })
    );
    expect(res.status).toBe(400);
  });

  it('calls the generator with the parsed start point and targets, returning its candidates', async () => {
    const candidates = [
      {
        points: [],
        stats: { distanceKm: 5 },
        matchedStats: { distanceKm: 5, elevationGainM: 100, profile: [] },
        approachDistanceKm: 0,
        matchedRange: { start: 0, end: 0 },
        bearingDeg: 0,
        score: 0,
      },
    ] as unknown as RouteCandidate[];
    mockGenerate.mockResolvedValue(candidates);

    const res = await POST(
      makeRequest({ startLat: 40.1, startLon: -105.2, targetDistanceKm: 5, targetElevationGainM: 100 })
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.candidates).toEqual([
      {
        points: [],
        stats: { distanceKm: 5 },
        matchedStats: { distanceKm: 5, elevationGainM: 100, profile: [] },
        approachDistanceKm: 0,
      },
    ]);
    expect(mockGenerate).toHaveBeenCalledWith({
      start: { lat: 40.1, lon: -105.2 },
      targetDistanceKm: 5,
      targetElevationGainM: 100,
    });
  });

  it('strips server-only/duplicate fields (stats.points, stats.profile, matchedStats.points, matchedRange, bearingDeg, score) from the response', async () => {
    const candidates = [
      {
        points: [{ lat: 1, lon: 2, ele: 3 }],
        stats: { points: [{ lat: 1, lon: 2, ele: 3 }], profile: [{ distanceKm: 0, elevationM: 3, lat: 1, lon: 2 }], distanceKm: 5, elevationGainM: 10, elevationLossM: 10, climbSegments: [] },
        matchedStats: { points: [{ lat: 1, lon: 2, ele: 3 }], profile: [{ distanceKm: 0, elevationM: 3, lat: 1, lon: 2 }], distanceKm: 5, elevationGainM: 10, elevationLossM: 10, climbSegments: [] },
        approachDistanceKm: 0,
        matchedRange: { start: 0, end: 1 },
        bearingDeg: 45,
        score: 0.1,
      },
    ] as unknown as RouteCandidate[];
    mockGenerate.mockResolvedValue(candidates);

    const res = await POST(
      makeRequest({ startLat: 40.1, startLon: -105.2, targetDistanceKm: 5, targetElevationGainM: 100 })
    );
    const body = await res.json();

    expect(body.candidates[0]).toEqual({
      points: [{ lat: 1, lon: 2, ele: 3 }],
      stats: { distanceKm: 5 },
      matchedStats: { distanceKm: 5, elevationGainM: 10, profile: [{ distanceKm: 0, elevationM: 3, lat: 1, lon: 2 }] },
      approachDistanceKm: 0,
    });
    expect(body.candidates[0]).not.toHaveProperty('stats.points');
    expect(body.candidates[0]).not.toHaveProperty('matchedStats.points');
    expect(body.candidates[0]).not.toHaveProperty('matchedRange');
    expect(body.candidates[0]).not.toHaveProperty('bearingDeg');
    expect(body.candidates[0]).not.toHaveProperty('score');
  });

  it('forwards approachDistanceKm to the generator when provided', async () => {
    mockGenerate.mockResolvedValue([]);

    await POST(
      makeRequest({
        startLat: 40.1,
        startLon: -105.2,
        targetDistanceKm: 5,
        targetElevationGainM: 100,
        approachDistanceKm: 3,
      })
    );

    expect(mockGenerate).toHaveBeenCalledWith({
      start: { lat: 40.1, lon: -105.2 },
      targetDistanceKm: 5,
      targetElevationGainM: 100,
      approachDistanceKm: 3,
    });
  });

  it('rejects a negative approachDistanceKm', async () => {
    const res = await POST(
      makeRequest({
        startLat: 40,
        startLon: -105,
        targetDistanceKm: 5,
        targetElevationGainM: 100,
        approachDistanceKm: -1,
      })
    );
    expect(res.status).toBe(400);
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it('returns a 502 with the error message when generation fails', async () => {
    mockGenerate.mockRejectedValue(new Error('No road data found near the start location'));

    const res = await POST(
      makeRequest({ startLat: 40, startLon: -105, targetDistanceKm: 5, targetElevationGainM: 100 })
    );
    const body = await res.json();

    expect(res.status).toBe(502);
    expect(body.error).toBe('No road data found near the start location');
  });
});
