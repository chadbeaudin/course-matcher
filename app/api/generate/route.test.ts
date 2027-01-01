/** @jest-environment node */
jest.mock('@/lib/routeGenerator');

import type { NextRequest } from 'next/server';
import { POST } from './route';
import type { GenerateEvent } from '@/lib/generateClient';
import { generateCandidateRoutes, type RouteCandidate } from '@/lib/routeGenerator';

const mockGenerate = generateCandidateRoutes as jest.MockedFunction<typeof generateCandidateRoutes>;

const BODY = {
  startLat: 40.1,
  startLon: -105.2,
  rideType: 'gravel',
  approachDistanceKm: 3,
  seed: 2,
  raceProfile: [
    { distanceKm: 0, elevationM: 0 },
    { distanceKm: 5, elevationM: 100 },
  ],
};

const post = (body: unknown) => POST({ json: async () => body } as unknown as NextRequest);
const readEvents = async (res: Response): Promise<GenerateEvent[]> =>
  (await res.text()).trim().split('\n').map((line) => JSON.parse(line));

describe('POST /api/generate', () => {
  it.each([
    ['missing fields', { startLat: 40 }],
    ['an unknown ride type', { ...BODY, rideType: 'boat' }],
    ['a negative ride to the course', { ...BODY, approachDistanceKm: -1 }],
    ['an empty race', { ...BODY, raceProfile: [] }],
    ['a race that goes nowhere', { ...BODY, raceProfile: [BODY.raceProfile[0], BODY.raceProfile[0]] }],
  ])('rejects %s', async (_, body) => {
    expect((await post(body)).status).toBe(400);
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it('streams progress followed by the routes, with coordinates trimmed to useful precision', async () => {
    mockGenerate.mockImplementation(async ({ onProgress }) => {
      onProgress?.({ stage: 'roads' });
      return [{ points: [{ lat: 40.123456789, lon: -105.2, ele: 1500.16 }] }] as RouteCandidate[];
    });

    expect(await readEvents(await post(BODY))).toEqual([
      { type: 'progress', stage: 'roads' },
      { type: 'result', candidates: [{ points: [{ lat: 40.123457, lon: -105.2, ele: 1500.2 }] }] },
    ]);
    expect(mockGenerate).toHaveBeenCalledWith(
      expect.objectContaining({
        start: { lat: 40.1, lon: -105.2 },
        raceProfile: BODY.raceProfile,
        rideType: 'gravel',
        approachDistanceKm: 3,
        seed: 2,
      })
    );
  });

  it('streams the reason when generation fails', async () => {
    mockGenerate.mockRejectedValue(new Error('No rideable roads found'));
    expect(await readEvents(await post(BODY))).toEqual([{ type: 'error', message: 'No rideable roads found' }]);
  });

  it('cancels the search when the client goes away', async () => {
    let signal: AbortSignal | undefined;
    mockGenerate.mockImplementation((options) => {
      signal = options.signal;
      return new Promise(() => undefined);
    });
    const res = await post(BODY);
    await res.body!.cancel();
    expect(signal!.aborted).toBe(true);
  });
});
