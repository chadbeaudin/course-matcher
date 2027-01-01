import type { LatLon } from './geo';
import type { RouteStats } from './gpx';
import type { RideType } from './roadNetwork';
import type { RouteCandidate } from './routeGenerator';

export interface Race {
  name: string;
  stats: RouteStats;
}

/** What was on screen before leaving for the RideWithGPS sign-in, so it can be put back after. */
export interface PlannerSession {
  race: Race;
  candidates: RouteCandidate[];
  selectedIndex: number;
}

export interface RidePreferences {
  start: LatLon | null;
  rideType: RideType;
}

const SESSION_KEY = 'course-matcher:session';
const PREFERENCES_KEY = 'course-matcher:preferences';

export function saveSession(session: PlannerSession) {
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

export function takeSession(): PlannerSession | null {
  const saved = sessionStorage.getItem(SESSION_KEY);
  sessionStorage.removeItem(SESSION_KEY);
  return saved ? (JSON.parse(saved) as PlannerSession) : null;
}

export function savePreferences(preferences: RidePreferences) {
  localStorage.setItem(PREFERENCES_KEY, JSON.stringify(preferences));
}

export function loadPreferences(): RidePreferences | null {
  const saved = localStorage.getItem(PREFERENCES_KEY);
  return saved ? (JSON.parse(saved) as RidePreferences) : null;
}
