import type { LatLon } from './geo';

export interface Place extends LatLon {
  name: string;
}

/** Looks up an address or place name with OpenStreetMap's Nominatim. */
export async function searchPlaces(query: string): Promise<Place[]> {
  const params = new URLSearchParams({ format: 'jsonv2', limit: '5', q: query });
  const response = await fetch(`https://nominatim.openstreetmap.org/search?${params}`);
  if (!response.ok) throw new Error('Address search is unavailable right now.');
  const results = (await response.json()) as { lat: string; lon: string; display_name: string }[];
  // One place is often mapped several times over (the building, the station, the platform).
  return results
    .filter((r, i) => results.findIndex((other) => other.display_name === r.display_name) === i)
    .map((r) => ({ lat: Number(r.lat), lon: Number(r.lon), name: r.display_name }));
}
