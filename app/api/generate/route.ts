import { NextRequest, NextResponse } from 'next/server';
import { generateCandidateRoutes, type RouteCandidate } from '@/lib/routeGenerator';
import { isRideType } from '@/lib/roadNetwork';
import type { GenerateEvent, GenerateRequest } from '@/lib/generateClient';

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function isValidProfile(value: unknown): value is GenerateRequest['raceProfile'] {
  return (
    Array.isArray(value) &&
    value.length > 1 &&
    value.every((p) => typeof p === 'object' && p !== null && isNumber(p.distanceKm) && isNumber(p.elevationM)) &&
    value[value.length - 1].distanceKm > 0
  );
}

function isValidBody(body: unknown): body is GenerateRequest {
  if (typeof body !== 'object' || body === null) return false;
  const b = body as Record<string, unknown>;
  return (
    isNumber(b.startLat) &&
    isNumber(b.startLon) &&
    isRideType(b.rideType) &&
    isNumber(b.approachDistanceKm) &&
    b.approachDistanceKm >= 0 &&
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

/** Streams newline-delimited `GenerateEvent`s: progress updates, then a single result or error. */
export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null);
  if (!isValidBody(body)) {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const cancelled = new AbortController();
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: GenerateEvent) => {
        if (!cancelled.signal.aborted) controller.enqueue(encoder.encode(JSON.stringify(event) + '\n'));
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
        send({ type: 'error', message: err instanceof Error ? err.message : 'Route generation failed' });
      }
      if (!cancelled.signal.aborted) controller.close();
    },
    cancel() {
      cancelled.abort();
    },
  });

  return new Response(stream, {
    headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' },
  });
}
