import type { RideType } from './roadNetwork';
import type { GenerateProgress, RouteCandidate } from './routeGenerator';

export interface GenerateRequest {
  startLat: number;
  startLon: number;
  raceProfile: { distanceKm: number; elevationM: number }[];
  rideType: RideType;
  approachDistanceKm: number;
  seed: number;
}

export type GenerateEvent =
  | ({ type: 'progress' } & GenerateProgress)
  | { type: 'result'; candidates: RouteCandidate[] }
  | { type: 'error'; message: string };

/** Asks the server for matching routes, reporting progress as it streams in. */
export async function requestRoutes(
  request: GenerateRequest,
  { onProgress, signal }: { onProgress: (progress: GenerateProgress) => void; signal: AbortSignal }
): Promise<RouteCandidate[]> {
  const response = await fetch('/api/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    signal,
  });
  if (!response.ok || !response.body) {
    const body = await response.json().catch(() => null);
    const message = typeof body?.error === 'string' ? body.error : 'Route generation failed. Please try again.';
    throw new Error(message);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffered = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffered += decoder.decode(value, { stream: true });
    const lines = buffered.split('\n');
    buffered = lines.pop()!;
    for (const line of lines) {
      const event = JSON.parse(line) as GenerateEvent;
      if (event.type === 'error') throw new Error(event.message);
      if (event.type === 'result') return event.candidates;
      onProgress(event);
    }
  }
  throw new Error('The connection dropped before any routes were found. Please try again.');
}
