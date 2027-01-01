import { NextRequest, NextResponse } from 'next/server';

const MAX_QUERY_LENGTH = 200;
const NOMINATIM_TIMEOUT_MS = 10_000;

export async function GET(request: NextRequest) {
  const query = request.nextUrl.searchParams.get('q')?.trim() ?? '';
  if (!query || query.length > MAX_QUERY_LENGTH) {
    return NextResponse.json({ error: 'Invalid search query' }, { status: 400 });
  }

  try {
    const params = new URLSearchParams({ format: 'jsonv2', limit: '5', q: query });
    const response = await fetch(`https://nominatim.openstreetmap.org/search?${params}`, {
      signal: AbortSignal.timeout(NOMINATIM_TIMEOUT_MS),
      headers: {
        Accept: 'application/json',
        'User-Agent': 'course-matcher/0.1 (https://race-course-matcher.vercel.app)',
      },
    });
    if (!response.ok) {
      return NextResponse.json({ error: 'Address search is unavailable right now.' }, { status: 502 });
    }

    const raw: unknown = await response.json();
    if (!Array.isArray(raw)) {
      return NextResponse.json({ error: 'Address search is unavailable right now.' }, { status: 502 });
    }

    const seen = new Set<string>();
    const places = [];
    for (const item of raw) {
      if (typeof item !== 'object' || item === null) continue;
      const r = item as Record<string, unknown>;
      const lat = Number(r.lat);
      const lon = Number(r.lon);
      const name = typeof r.display_name === 'string' ? r.display_name : '';
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || !name || seen.has(name)) continue;
      seen.add(name);
      places.push({ lat, lon, name });
    }

    return NextResponse.json(places, { headers: { 'Cache-Control': 'private, max-age=300' } });
  } catch {
    return NextResponse.json({ error: 'Address search is unavailable right now.' }, { status: 502 });
  }
}
