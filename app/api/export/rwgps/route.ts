import { NextRequest, NextResponse } from 'next/server';
import { buildGpxCourse, type TrackPoint } from '@/lib/gpx';
import { uploadRouteToRwgps } from '@/lib/rwgps';

interface ExportRequestBody {
  points: TrackPoint[];
  name: string;
  accessToken: string;
}

const MAX_EXPORT_POINTS = 100_000;
const MAX_ROUTE_NAME_LENGTH = 200;

const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function isValidBody(body: unknown): body is ExportRequestBody {
  if (typeof body !== 'object' || body === null) return false;
  const b = body as Record<string, unknown>;
  return (
    Array.isArray(b.points) &&
    b.points.length > 0 &&
    b.points.length <= MAX_EXPORT_POINTS &&
    b.points.every(
      (p) =>
        typeof p === 'object' &&
        p !== null &&
        isFiniteNum((p as TrackPoint).lat) &&
        (p as TrackPoint).lat >= -90 &&
        (p as TrackPoint).lat <= 90 &&
        isFiniteNum((p as TrackPoint).lon) &&
        (p as TrackPoint).lon >= -180 &&
        (p as TrackPoint).lon <= 180 &&
        isFiniteNum((p as TrackPoint).ele)
    ) &&
    typeof b.name === 'string' &&
    b.name.trim().length > 0 &&
    b.name.trim().length <= MAX_ROUTE_NAME_LENGTH &&
    typeof b.accessToken === 'string' &&
    b.accessToken.length > 0
  );
}

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null);
  if (!isValidBody(body)) {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }

  try {
    const gpx = buildGpxCourse(body.points, body.name);
    const result = await uploadRouteToRwgps(body.accessToken, gpx, body.name);
    return NextResponse.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'RideWithGPS upload failed';
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
