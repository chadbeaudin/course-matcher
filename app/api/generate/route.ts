import { NextRequest, NextResponse } from 'next/server';
import { generateCandidateRoutes, MAX_APPROACH_KM, type RouteCandidate } from '@/lib/routeGenerator';
import { isRideType } from '@/lib/roadNetwork';
import { generateLimiter } from '@/lib/rateLimit';
import type { GenerateEvent, GenerateRequest } from '@/lib/generateClient';

const MAX_LAT = 85;
const MAX_LON = 180;
const MAX_PROFILE_POINTS = 10_000;
const MIN_ELEVATION_M = -1_000;
const MAX_ELEVATION_M = 10_000;

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function isRateLimited(request: NextRequest): boolean {
  const forwarded = request.headers?.get?.('x-forwarded-for');
  const ip = forwarded?.split(',')[0]?.trim() || request.headers?.get?.('x-real-ip')?.trim();
  if (!ip) return false;
  return !generateLimiter.allow(ip);
}

function isValidProfile(value: unknown): value is GenerateRequest['raceProfile'] {
  if (!Array.isArray(value) || value.length < 2 || value.length > MAX_PROFILE_POINTS) return false;
  let prevDistance = 0;
  for (const point of value) {
    if (typeof point !== 'object' || point === null) return false;
    const p = point as Record<string, unknown>;
    if (
      !isNumber(p.distanceKm) ||
      !isNumber(p.elevationM) ||
      p.distanceKm < prevDistance ||
      p.elevationM < MIN_ELEVATION_M ||
      p.elevationM > MAX_ELEVATION_M
    ) {
      return false;
    }
    prevDistance = p.distanceKm;
  }
  return prevDistance > 0;
}

function isValidBody(body: unknown): body is GenerateRequest {
  if (typeof body !== 'object' || body === null) return false;
  const b = body as Record<string, unknown>;
  return (
    isNumber(b.startLat) &&
    b.startLat >= -MAX_LAT &&
    b.startLat <= MAX_LAT &&
    isNumber(b.startLon) &&
    b.startLon >= -MAX_LON &&
    b.startLon <= MAX_LON &&
    isRideType(b.rideType) &&
    isNumber(b.approachDistanceKm) &&
    b.approachDistanceKm >= 0 &&
    b.approachDistanceKm <= MAX_APPROACH_KM &&
    isNumber(b.seed) &&
    isValidProfile(b.raceProfile)
  );
}

// Full float precision triples the response size for sub-millimeter detail.
function trimPrecision(candidate: RouteCandidate): RouteCandidate {
  return {
    ...candidate,
    points: candidate.points.map((p) => ({
      lat: Number(p.lat.toFixed(6)),
      lon: Number(p.lon.toFixed(6)),
      ele: Number(p.ele.toFixed(1)),
    })),
  };
}

const INTERNAL_ERROR_PATTERN = /https?:\/\/|ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|\/\w+\//i;

function publicErrorMessage(err: unknown): string {
  if (!(err instanceof Error)) return 'Route generation failed';
  if (err instanceof TypeError || err instanceof RangeError || err instanceof SyntaxError) {
    return 'Route generation failed';
  }
  if (!err.message || INTERNAL_ERROR_PATTERN.test(err.message)) return 'Route generation failed';
  return err.message;
}

export async function POST(request: NextRequest) {
  if (isRateLimited(request)) {
    return NextResponse.json({ error: 'Too many requests. Please wait a moment and try again.' }, { status: 429 });
  }

  const body = await request.json().catch(() => null);
  if (!isValidBody(body)) {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const cancelled = new AbortController();
  const onAbort = () => cancelled.abort();
  if (request.signal?.aborted) cancelled.abort();
  else request.signal?.addEventListener('abort', onAbort, { once: true });

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: GenerateEvent) => {
        if (cancelled.signal.aborted) return;
        try {
          controller.enqueue(encoder.encode(JSON.stringify(event) + '\n'));
        } catch {
          cancelled.abort();
        }
      };
      try {
        const candidates = await generateCandidateRoutes({
          start: { lat: body.startLat, lon: body.startLon },
          raceProfile: body.raceProfile,
          rideType: body.rideType,
          approachDistanceKm: body.approachDistanceKm,
          seed: body.seed,
          signal: cancelled.signal,
          onProgress: (progress) => send({ type: 'progress', ...progress }),
        });
        send({ type: 'result', candidates: candidates.map(trimPrecision) });
      } catch (err) {
        send({ type: 'error', message: publicErrorMessage(err) });
      } finally {
        request.signal?.removeEventListener('abort', onAbort);
      }
      if (!cancelled.signal.aborted) {
        try {
          controller.close();
        } catch {
          // Stream was already closed by the client.
        }
      }
    },
    cancel() {
      cancelled.abort();
      request.signal?.removeEventListener('abort', onAbort);
    },
  });

  return new Response(stream, {
    headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' },
  });
}
