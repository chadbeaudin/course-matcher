import type { LatLon } from './geo';

export interface Place extends LatLon {
  name: string;
}

const SEARCH_TIMEOUT_MS = 10_000;

export async function searchPlaces(query: string): Promise<Place[]> {
  const params = new URLSearchParams({ q: query });
  const init: RequestInit =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? { signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS) }
      : {};
  const response = await fetch(`/api/geocode?${params}`, init);
  if (!response.ok) throw new Error('Address search is unavailable right now.');
  const results: unknown = await response.json();
  if (!Array.isArray(results)) throw new Error('Address search is unavailable right now.');
  return results.filter(
    (r): r is Place =>
      typeof r === 'object' &&
      r !== null &&
      typeof r.name === 'string' &&
      typeof r.lat === 'number' &&
      Number.isFinite(r.lat) &&
      typeof r.lon === 'number' &&
      Number.isFinite(r.lon)
  );
}
