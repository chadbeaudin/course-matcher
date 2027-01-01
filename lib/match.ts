import { totalGainM, type ProfileMeasure } from './gpx';

const SHAPE_BINS = 100;
const GRADE_SAMPLES = 200;
const GRADE_WINDOW_KM = 0.25;
// Below this a race is effectively flat, and relative errors would blow up over a few meters.
const MIN_MEANINGFUL_GAIN_M = 50;
const MIN_MEANINGFUL_RELIEF_M = 5;
const MIN_MEANINGFUL_GRADE_PERCENT = 0.5;

export interface RideSignature {
  distanceKm: number;
  elevationGainM: number;
  /** Detrended, zero-mean elevation profile sampled at evenly spaced fractions of the ride. */
  shape: number[];
  grades: number[];
}

export interface MatchErrors {
  distance: number;
  climbing: number;
  steepness: number;
  shape: number;
}

export interface MatchScore {
  overall: number;
  distance: number;
  climbing: number;
  steepness: number;
  shape: number;
}

const raceNormsCache = new WeakMap<RideSignature, { gradeScale: number; shapeRms: number }>();

function raceNorms(race: RideSignature): { gradeScale: number; shapeRms: number } {
  const cached = raceNormsCache.get(race);
  if (cached) return cached;

  let gradeAbsSum = 0;
  for (let i = 0; i < race.grades.length; i++) gradeAbsSum += Math.abs(race.grades[i]);
  const gradeScale = Math.max(gradeAbsSum / race.grades.length, MIN_MEANINGFUL_GRADE_PERCENT);

  let shapeSqSum = 0;
  for (let i = 0; i < race.shape.length; i++) shapeSqSum += race.shape[i] * race.shape[i];
  const shapeRms = Math.sqrt(shapeSqSum / race.shape.length);

  const norms = { gradeScale, shapeRms };
  raceNormsCache.set(race, norms);
  return norms;
}

export function signatureOfProfile(profile: { distanceKm: number; elevationM: number }[]): RideSignature {
  const distanceKm = profile.at(-1)?.distanceKm ?? 0;
  const elevations = Float64Array.from(profile, (p) => p.elevationM);
  return signatureOf({
    distanceKm,
    elevationGainM: totalGainM(elevations),
    elevations,
    stepKm: distanceKm / Math.max(1, profile.length - 1),
  });
}

export function signatureOf({ distanceKm, elevationGainM, elevations, stepKm }: ProfileMeasure): RideSignature {
  const last = elevations.length - 1;
  const at = (index: number) => {
    const clamped = index < 0 ? 0 : index > last ? last : index;
    const i = clamped | 0;
    const next = i < last ? i + 1 : last;
    return elevations[i] + (elevations[next] - elevations[i]) * (clamped - i);
  };

  // A generated ride ends where it starts, so drop any net rise or fall a point-to-point race has.
  const netRiseM = elevations[last] - elevations[0];
  const shapeLen = SHAPE_BINS + 1;
  const shape = new Array<number>(shapeLen);
  let shapeSum = 0;
  for (let i = 0; i < shapeLen; i++) {
    const fraction = i / SHAPE_BINS;
    const value = at(fraction * last) - netRiseM * fraction;
    shape[i] = value;
    shapeSum += value;
  }
  const mean = shapeSum / shapeLen;
  for (let i = 0; i < shapeLen; i++) shape[i] -= mean;

  const window = stepKm > 0 ? Math.min(last, GRADE_WINDOW_KM / stepKm) : 0;
  const gradeDivisor = window * stepKm * 10;
  const grades = new Array<number>(GRADE_SAMPLES);
  const span = last - window;
  for (let i = 0; i < GRADE_SAMPLES; i++) {
    if (window > 0) {
      const start = (i / (GRADE_SAMPLES - 1)) * span;
      grades[i] = (at(start + window) - at(start)) / gradeDivisor;
    } else {
      grades[i] = 0;
    }
  }
  grades.sort((a, b) => a - b);

  return { distanceKm, elevationGainM, shape, grades };
}

export function compareRides(race: RideSignature, route: RideSignature): MatchErrors {
  const { gradeScale, shapeRms: raceRms } = raceNorms(race);

  let gradeDiffSum = 0;
  const gradeCount = race.grades.length;
  for (let i = 0; i < gradeCount; i++) {
    gradeDiffSum += Math.abs(race.grades[i] - route.grades[i]);
  }

  // Uncapped 1 - r (in [0, 2]) keeps a continuous gradient for the optimizer even on inverted
  // profiles, while scoreMatch displays max(0, r) as 0-100%.
  let shape = 0;
  if (raceRms >= MIN_MEANINGFUL_RELIEF_M) {
    const shapeCount = race.shape.length;
    let dot = 0;
    let routeSqSum = 0;
    for (let i = 0; i < shapeCount; i++) {
      const y = route.shape[i];
      dot += race.shape[i] * y;
      routeSqSum += y * y;
    }
    const routeRms = Math.sqrt(routeSqSum / shapeCount);
    if (routeRms < MIN_MEANINGFUL_RELIEF_M) {
      shape = 1;
    } else {
      const correlation = Math.max(-1, Math.min(1, dot / (shapeCount * raceRms * routeRms)));
      shape = 1 - correlation;
    }
  }

  return {
    distance: (route.distanceKm - race.distanceKm) / race.distanceKm,
    climbing:
      Math.abs(route.elevationGainM - race.elevationGainM) / Math.max(race.elevationGainM, MIN_MEANINGFUL_GAIN_M),
    steepness: gradeDiffSum / gradeCount / gradeScale,
    shape,
  };
}

export function scoreMatch(errors: MatchErrors): MatchScore {
  const percent = (error: number) => Math.round(100 * Math.max(0, 1 - Math.abs(error)));
  const distance = percent(errors.distance);
  const climbing = percent(errors.climbing);
  const steepness = percent(errors.steepness);
  const shape = percent(errors.shape);
  // Where the hills fall matters least: the same climbs in another order are still good training.
  const overall = Math.round(distance * 0.3 + climbing * 0.3 + steepness * 0.25 + shape * 0.15);
  return { overall, distance, climbing, steepness, shape };
}
