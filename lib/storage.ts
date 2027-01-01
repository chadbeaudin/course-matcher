import type { LatLon } from './geo';
import type { RouteStats } from './gpx';
import { isRideType, type RideType } from './roadNetwork';
import type { RouteCandidate } from './routeGenerator';

export interface Race {
  name: string;
  stats: RouteStats;
}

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

function isLatLon(value: unknown): value is LatLon {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.lat === 'number' && Number.isFinite(v.lat) && typeof v.lon === 'number' && Number.isFinite(v.lon);
}

export function saveSession(session: PlannerSession) {
  try {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch {
    // Ignore storage quota or private-mode failures so connecting still proceeds.
  }
}

export function takeSession(): PlannerSession | null {
  try {
    const saved = sessionStorage.getItem(SESSION_KEY);
    sessionStorage.removeItem(SESSION_KEY);
    if (!saved) return null;
    const parsed: unknown = JSON.parse(saved);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const s = parsed as Record<string, unknown>;
    if (
      typeof s.race !== 'object' ||
      s.race === null ||
      !Array.isArray(s.candidates) ||
      typeof s.selectedIndex !== 'number'
    ) {
      return null;
    }
    return parsed as PlannerSession;
  } catch {
    return null;
  }
}

export function savePreferences(preferences: RidePreferences) {
  try {
    localStorage.setItem(PREFERENCES_KEY, JSON.stringify(preferences));
  } catch {
    // Ignore storage quota or private-mode failures.
  }
}

export function loadPreferences(): RidePreferences | null {
  try {
    const saved = localStorage.getItem(PREFERENCES_KEY);
    if (!saved) return null;
    const parsed: unknown = JSON.parse(saved);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const p = parsed as Record<string, unknown>;
    if (!isRideType(p.rideType)) return null;
    if (p.start !== null && !isLatLon(p.start)) return null;
    return { start: p.start, rideType: p.rideType };
  } catch {
    return null;
  }
}
