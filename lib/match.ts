import { totalGainM, type ProfileMeasure } from './gpx';

const SHAPE_BINS = 100;
const GRADE_SAMPLES = 200;
const GRADE_WINDOW_KM = 0.25;
// Below this a race is effectively flat, and relative errors would blow up over a few meters.
const MIN_MEANINGFUL_GAIN_M = 50;
const MIN_MEANINGFUL_GRADE_PERCENT = 0.5;
// Earth Mover's Distance of 0.4 (climbs shifted by 40% of the ride) maps to 0% placement score,
// while leaving errors uncapped so the optimizer keeps a gradient even from opposite ends.
const SHAPE_EMD_SCALE = 2.5;

export interface RideSignature {
  distanceKm: number;
  elevationGainM: number;
  /** Normalized cumulative climbing fraction [0..1] along the ride, for Earth Mover's Distance. */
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

const raceGradeScaleCache = new WeakMap<RideSignature, number>();

function raceGradeScale(race: RideSignature): number {
  const cached = raceGradeScaleCache.get(race);
  if (cached !== undefined) return cached;

  let gradeAbsSum = 0;
  for (let i = 0; i < race.grades.length; i++) gradeAbsSum += Math.abs(race.grades[i]);
  const scale = Math.max(gradeAbsSum / race.grades.length, MIN_MEANINGFUL_GRADE_PERCENT);
  raceGradeScaleCache.set(race, scale);
  return scale;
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
  const at = (series: Float64Array, index: number) => {
    const clamped = index < 0 ? 0 : index > last ? last : index;
    const i = clamped | 0;
    const next = i < last ? i + 1 : last;
    return series[i] + (series[next] - series[i]) * (clamped - i);
  };

  const cumGain = new Float64Array(elevations.length);
  for (let i = 1; i < elevations.length; i++) {
    const rise = elevations[i] - elevations[i - 1];
    cumGain[i] = cumGain[i - 1] + (rise > 0 ? rise : 0);
  }
  const totalGain = cumGain[last];

  const shapeLen = SHAPE_BINS + 1;
  const shape = new Array<number>(shapeLen);
  if (totalGain > 0) {
    for (let i = 0; i < shapeLen; i++) {
      shape[i] = at(cumGain, (i / SHAPE_BINS) * last) / totalGain;
    }
  } else {
    shape.fill(0);
  }

  const window = stepKm > 0 ? Math.min(last, GRADE_WINDOW_KM / stepKm) : 0;
  const gradeDivisor = window * stepKm * 10;
  const grades = new Array<number>(GRADE_SAMPLES);
  const span = last - window;
  for (let i = 0; i < GRADE_SAMPLES; i++) {
    if (window > 0) {
      const start = (i / (GRADE_SAMPLES - 1)) * span;
      grades[i] = (at(elevations, start + window) - at(elevations, start)) / gradeDivisor;
    } else {
      grades[i] = 0;
    }
  }
  grades.sort((a, b) => a - b);

  return { distanceKm, elevationGainM, shape, grades };
}

export function compareRides(race: RideSignature, route: RideSignature): MatchErrors {
  const gradeScale = raceGradeScale(race);

  let gradeDiffSum = 0;
  const gradeCount = race.grades.length;
  for (let i = 0; i < gradeCount; i++) {
    gradeDiffSum += Math.abs(race.grades[i] - route.grades[i]);
  }

  let shape = 0;
  if (race.elevationGainM >= MIN_MEANINGFUL_GAIN_M) {
    if (route.elevationGainM <= 0) {
      shape = 1;
    } else {
      let emdSum = 0;
      const intervals = race.shape.length - 1;
      for (let i = 1; i < intervals; i++) {
        emdSum += Math.abs(race.shape[i] - route.shape[i]);
      }
      shape = (emdSum / intervals) * SHAPE_EMD_SCALE;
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
