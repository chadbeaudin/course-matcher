/** @jest-environment node */
jest.mock('@/lib/routeGenerator', () => ({
  ...jest.requireActual('@/lib/routeGenerator'),
  generateCandidateRoutes: jest.fn(),
}));

import type { NextRequest } from 'next/server';
import { POST } from './route';
import type { GenerateEvent } from '@/lib/generateClient';
import { generateLimiter } from '@/lib/rateLimit';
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

const post = (body: unknown, opts: { signal?: AbortSignal; ip?: string } = {}) =>
  POST({
    json: async () => body,
    signal: opts.signal,
    headers: new Headers(opts.ip ? { 'x-forwarded-for': opts.ip } : {}),
  } as unknown as NextRequest);

const readEvents = async (res: Response): Promise<GenerateEvent[]> =>
  (await res.text()).trim().split('\n').map((line) => JSON.parse(line));

describe('POST /api/generate', () => {
  beforeEach(() => {
    generateLimiter.clear();
    mockGenerate.mockReset();
  });

  it.each([
    ['missing fields', { startLat: 40 }],
    ['an unknown ride type', { ...BODY, rideType: 'boat' }],
    ['a negative ride to the course', { ...BODY, approachDistanceKm: -1 }],
    ['an excessive ride to the course', { ...BODY, approachDistanceKm: 51 }],
    ['a latitude past Web Mercator bounds', { ...BODY, startLat: 89.9 }],
    ['a longitude past 180', { ...BODY, startLon: 181 }],
    ['an empty race', { ...BODY, raceProfile: [] }],
    ['a race that goes nowhere', { ...BODY, raceProfile: [BODY.raceProfile[0], BODY.raceProfile[0]] }],
    [
      'a non-monotonic race profile',
      {
        ...BODY,
        raceProfile: [
          { distanceKm: 0, elevationM: 0 },
          { distanceKm: 5, elevationM: 100 },
          { distanceKm: 3, elevationM: 50 },
        ],
      },
    ],
    [
      'an oversized race profile',
      {
        ...BODY,
        raceProfile: Array.from({ length: 10_001 }, (_, i) => ({ distanceKm: i * 0.01, elevationM: 100 })),
      },
    ],
  ])('rejects %s', async (_, body) => {
    expect((await post(body)).status).toBe(400);
    expect(mockGenerate).not.toHaveBeenCalled();
  });

  it('rate limits repeated requests from the same client IP', async () => {
    mockGenerate.mockResolvedValue([]);
    for (let i = 0; i < 20; i++) {
      expect((await post(BODY, { ip: '203.0.113.10' })).status).toBe(200);
    }
    const limited = await post(BODY, { ip: '203.0.113.10' });
    expect(limited.status).toBe(429);
    expect((await limited.json()).error).toMatch(/too many requests/i);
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

  it('streams safe reasons and hides internal error details', async () => {
    mockGenerate.mockRejectedValueOnce(new Error('No rideable roads found'));
    expect(await readEvents(await post(BODY))).toEqual([{ type: 'error', message: 'No rideable roads found' }]);

    mockGenerate.mockRejectedValueOnce(new Error('connect ECONNREFUSED http://100.83.198.10:8080/api'));
    expect(await readEvents(await post(BODY))).toEqual([{ type: 'error', message: 'Route generation failed' }]);

    mockGenerate.mockRejectedValueOnce(new TypeError('Cannot read properties of undefined'));
    expect(await readEvents(await post(BODY))).toEqual([{ type: 'error', message: 'Route generation failed' }]);
  });

  it('cancels the search when the stream is cancelled or request.signal aborts', async () => {
    let streamSignal: AbortSignal | undefined;
    mockGenerate.mockImplementationOnce((options) => {
      streamSignal = options.signal;
      return new Promise(() => undefined);
    });
    const res = await post(BODY);
    await res.body!.cancel();
    expect(streamSignal!.aborted).toBe(true);

    let reqSignal: AbortSignal | undefined;
    mockGenerate.mockImplementationOnce((options) => {
      reqSignal = options.signal;
      return new Promise(() => undefined);
    });
    const controller = new AbortController();
    await post(BODY, { signal: controller.signal });
    controller.abort();
    expect(reqSignal!.aborted).toBe(true);
  });
});
