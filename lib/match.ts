import { totalGainM, type ProfileMeasure } from './gpx';

const SHAPE_BINS = 100;
const GRADE_SAMPLES = 200;
const GRADE_WINDOW_KM = 0.25;
// Below this a race is effectively flat, and relative errors would blow up over a few meters.
const MIN_MEANINGFUL_GAIN_M = 50;
const MIN_MEANINGFUL_RELIEF_M = 5;
const MIN_MEANINGFUL_GRADE_PERCENT = 0.5;

/** A ride reduced to what's compared: how far, how much climbing, how steep, and where the hills fall. */
export interface RideSignature {
  distanceKm: number;
  elevationGainM: number;
  /** Elevation at evenly spaced fractions of the ride, centered on zero. */
  shape: number[];
  /** Grades (%) sampled along the ride, sorted so the mix of steepness compares independent of order. */
  grades: number[];
}

/** Each is 0 for a perfect match; `distance` is signed, negative when the route is short. */
export interface MatchErrors {
  distance: number;
  climbing: number;
  steepness: number;
  shape: number;
}

/** Percentages, 100 being identical to the race. */
export interface MatchScore {
  overall: number;
  distance: number;
  climbing: number;
  steepness: number;
  shape: number;
}

/** Takes a `RouteStats` profile, whose points are already evenly spaced and smoothed. */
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
    const clamped = Math.min(last, Math.max(0, index));
    const i = Math.floor(clamped);
    return elevations[i] + (elevations[Math.min(last, i + 1)] - elevations[i]) * (clamped - i);
  };

  // A generated ride ends where it starts, so drop any net rise or fall a point-to-point race has.
  const netRiseM = elevations[last] - elevations[0];
  const shape = Array.from({ length: SHAPE_BINS + 1 }, (_, i) => {
    const fraction = i / SHAPE_BINS;
    return at(fraction * last) - netRiseM * fraction;
  });
  const mean = shape.reduce((sum, e) => sum + e, 0) / shape.length;

  const window = stepKm > 0 ? Math.min(last, GRADE_WINDOW_KM / stepKm) : 0;
  const grades = Array.from({ length: GRADE_SAMPLES }, (_, i) => {
    const start = (i / (GRADE_SAMPLES - 1)) * (last - window);
    return window > 0 ? (at(start + window) - at(start)) / (window * stepKm * 10) : 0;
  }).sort((a, b) => a - b);

  return { distanceKm, elevationGainM, shape: shape.map((e) => e - mean), grades };
}

export function compareRides(race: RideSignature, route: RideSignature): MatchErrors {
  const rootMeanSquare = (values: number[]) => Math.sqrt(values.reduce((sum, v) => sum + v * v, 0) / values.length);
  const meanAbs = (values: number[]) => values.reduce((sum, v) => sum + Math.abs(v), 0) / values.length;

  return {
    distance: (route.distanceKm - race.distanceKm) / race.distanceKm,
    climbing:
      Math.abs(route.elevationGainM - race.elevationGainM) / Math.max(race.elevationGainM, MIN_MEANINGFUL_GAIN_M),
    steepness:
      meanAbs(race.grades.map((g, i) => g - route.grades[i])) /
      Math.max(meanAbs(race.grades), MIN_MEANINGFUL_GRADE_PERCENT),
    // Capped at "no resemblance", so a mountain with its summit in the wrong place isn't
    // judged a worse stand-in for a hilly race than a flat route.
    shape: Math.min(
      1,
      rootMeanSquare(race.shape.map((e, i) => e - route.shape[i])) /
        Math.max(rootMeanSquare(race.shape), MIN_MEANINGFUL_RELIEF_M)
    ),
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
