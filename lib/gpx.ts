import { haversineKm } from './geo';

export interface TrackPoint {
  lat: number;
  lon: number;
  ele: number;
}

export interface ProfilePoint {
  distanceKm: number;
  elevationM: number;
  lat: number;
  lon: number;
}

export interface ClimbSegment {
  startDistanceKm: number;
  lengthKm: number;
  elevationGainM: number;
  gradePercent: number;
}

export interface RouteStats {
  profile: ProfilePoint[];
  distanceKm: number;
  elevationGainM: number;
  climbSegments: ClimbSegment[];
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Serializes a route as a GPX course file, e.g. for exporting to a bike computer or route-planning service. */
export function buildGpxCourse(points: TrackPoint[], name: string): string {
  const safeName = escapeXml(name);
  const trkpts = points
    .map((p) => `      <trkpt lat="${p.lat}" lon="${p.lon}"><ele>${p.ele}</ele></trkpt>`)
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="course-matcher" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>${safeName}</name>
  </metadata>
  <trk>
    <name>${safeName}</name>
    <trkseg>
${trkpts}
    </trkseg>
  </trk>
</gpx>`;
}

export function parseGpx(xml: string): TrackPoint[] {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const errorNode = doc.querySelector('parsererror');
  if (errorNode) {
    throw new Error('Invalid GPX file');
  }

  // Some exports carry both a route and a track of the same course; using both doubles the distance.
  const trackPoints = Array.from(doc.querySelectorAll('trkpt'));
  const nodes = trackPoints.length > 0 ? trackPoints : Array.from(doc.querySelectorAll('rtept'));
  if (nodes.length === 0) {
    throw new Error('No track points found in GPX file');
  }
  if (!nodes.some((node) => node.querySelector('ele'))) {
    throw new Error('This GPX file has no elevation data, so there are no climbs to match. Try exporting it as a GPX track.');
  }

  return nodes.map((node) => {
    const lat = parseFloat(node.getAttribute('lat') ?? '');
    const lon = parseFloat(node.getAttribute('lon') ?? '');
    const eleNode = node.querySelector('ele');
    const ele = eleNode ? parseFloat(eleNode.textContent ?? '0') : 0;
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(ele) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      throw new Error('Invalid coordinates in GPX file');
    }
    return { lat, lon, ele };
  });
}

const PROFILE_STEP_KM = 0.05;
// Averages over 350 m, which brings gains from race files and terrain data within ~5% of each other.
const SMOOTHING_HALF_WINDOW = 3;

export interface ProfileMeasure {
  distanceKm: number;
  elevationGainM: number;
  /** Smoothed elevations, evenly spaced from start to finish. */
  elevations: Float64Array;
  stepKm: number;
}

/**
 * Measures a track independently of how densely it was recorded, so a GPX file with a
 * point every meter and a route with one every 50 m are directly comparable.
 */
export function measureProfile(cumulativeKm: number[], elevations: number[]): ProfileMeasure {
  const distanceKm = cumulativeKm.at(-1) ?? 0;
  const intervals = Math.max(1, Math.round(distanceKm / PROFILE_STEP_KM));
  const stepKm = distanceKm / intervals;

  const even = new Float64Array(intervals + 1);
  let j = 0;
  for (let i = 0; i <= intervals; i++) {
    const d = i * stepKm;
    while (j < cumulativeKm.length - 2 && cumulativeKm[j + 1] < d) j++;
    const span = (cumulativeKm[j + 1] ?? 0) - cumulativeKm[j];
    const t = span > 0 ? Math.min(1, (d - cumulativeKm[j]) / span) : 0;
    even[i] = elevations[j] + ((elevations[j + 1] ?? elevations[j]) - elevations[j]) * t;
  }

  const smoothed = smoothElevations(even);
  return { distanceKm, elevationGainM: totalGainM(smoothed), elevations: smoothed, stepKm };
}

export function totalGainM(elevations: Float64Array): number {
  let gainM = 0;
  for (let i = 1; i < elevations.length; i++) gainM += Math.max(0, elevations[i] - elevations[i - 1]);
  return gainM;
}

function smoothElevations(values: Float64Array): Float64Array {
  const n = values.length;
  const runningSum = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) runningSum[i + 1] = runningSum[i] + values[i];
  const smoothed = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const half = Math.min(SMOOTHING_HALF_WINDOW, i, n - 1 - i);
    smoothed[i] = (runningSum[i + half + 1] - runningSum[i - half]) / (2 * half + 1);
  }
  return smoothed;
}

const MIN_CLIMB_GAIN_M = 15;
const MIN_CLIMB_GRADE_PERCENT = 2;
const CLIMB_GRADE_WINDOW_KM = 0.5;
// Breaks shorter than this (a dip or a flat spot) don't split one climb into two.
const MAX_CLIMB_BREAK_KM = 0.5;
const MAX_CLIMB_DIP_M = 10;

/** Sustained climbs: stretches averaging a real uphill grade, bridging brief dips and flats. */
export function segmentClimbs(profile: ProfilePoint[]): ClimbSegment[] {
  const runs: { start: number; end: number }[] = [];
  let ahead = 0;
  for (let i = 0; i < profile.length - 1; i++) {
    while (ahead < profile.length - 1 && profile[ahead].distanceKm - profile[i].distanceKm < CLIMB_GRADE_WINDOW_KM) {
      ahead++;
    }
    if (gradePercentBetween(profile[i], profile[ahead]) < MIN_CLIMB_GRADE_PERCENT) continue;

    let summit = i;
    for (let j = i + 1; j <= ahead; j++) {
      if (profile[j].elevationM > profile[summit].elevationM) summit = j;
    }

    const current = runs.at(-1);
    const continuesCurrent =
      current !== undefined &&
      (i <= current.end ||
        (profile[i].distanceKm - profile[current.end].distanceKm <= MAX_CLIMB_BREAK_KM &&
          profile[current.end].elevationM - profile[i].elevationM <= MAX_CLIMB_DIP_M));
    if (!continuesCurrent) runs.push({ start: i, end: summit });
    else if (profile[summit].elevationM > profile[current.end].elevationM) current.end = summit;
  }

  return runs
    .map(({ start, end }) => ({
      startDistanceKm: profile[start].distanceKm,
      lengthKm: profile[end].distanceKm - profile[start].distanceKm,
      elevationGainM: profile[end].elevationM - profile[start].elevationM,
      gradePercent: gradePercentBetween(profile[start], profile[end]),
    }))
    .filter((climb) => climb.elevationGainM >= MIN_CLIMB_GAIN_M);
}

function gradePercentBetween(a: ProfilePoint, b: ProfilePoint): number {
  const runKm = b.distanceKm - a.distanceKm;
  return runKm > 0 ? (b.elevationM - a.elevationM) / (runKm * 10) : 0;
}

/**
 * Interpolates a profile (elevation + position) at each of `binDistancesKm`,
 * for plotting two profiles of different lengths against a shared distance
 * axis, or for finding the map position under a point on that shared axis.
 * Returns null for bins beyond the profile's own total distance, so its line
 * just stops there rather than extrapolating flat.
 */
export function resampleProfile(profile: ProfilePoint[], binDistancesKm: number[]): (ProfilePoint | null)[] {
  if (profile.length === 0) return binDistancesKm.map(() => null);

  const total = profile[profile.length - 1].distanceKm;
  let idx = 0;

  return binDistancesKm.map((distanceKm) => {
    if (distanceKm > total) return null;
    while (idx < profile.length - 2 && profile[idx + 1].distanceKm < distanceKm) idx++;

    const a = profile[idx];
    const b = profile[Math.min(idx + 1, profile.length - 1)];
    const span = b.distanceKm - a.distanceKm;
    const t = span > 0 ? (distanceKm - a.distanceKm) / span : 0;
    return {
      distanceKm,
      elevationM: a.elevationM + (b.elevationM - a.elevationM) * t,
      lat: a.lat + (b.lat - a.lat) * t,
      lon: a.lon + (b.lon - a.lon) * t,
    };
  });
}

function buildMeasuredProfile(points: TrackPoint[]) {
  const raw: ProfilePoint[] = [];
  let travelledKm = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (i > 0) travelledKm += haversineKm(points[i - 1], p);
    raw.push({ distanceKm: travelledKm, elevationM: p.ele, lat: p.lat, lon: p.lon });
  }

  const { distanceKm, elevationGainM, elevations, stepKm } = measureProfile(
    raw.map((p) => p.distanceKm),
    raw.map((p) => p.elevationM)
  );
  const binsKm = Array.from(elevations, (_, i) => Math.min(i * stepKm, distanceKm));
  const profile = resampleProfile(raw, binsKm).map((p, i) => ({ ...p!, elevationM: elevations[i] }));
  return { profile, distanceKm, elevationGainM };
}

export function computeElevationProfile(points: TrackPoint[]): ProfilePoint[] {
  return buildMeasuredProfile(points).profile;
}

export function computeRouteStats(points: TrackPoint[]): RouteStats {
  const { profile, distanceKm, elevationGainM } = buildMeasuredProfile(points);
  return { profile, distanceKm, elevationGainM, climbSegments: segmentClimbs(profile) };
}
