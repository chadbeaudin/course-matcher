import { boundingBox, destinationPoint, type LatLon } from './geo';
import { measureProfile, type TrackPoint } from './gpx';
import {
  compareRides,
  scoreMatch,
  signatureOf,
  signatureOfProfile,
  type MatchErrors,
  type MatchScore,
  type RideSignature,
} from './match';
import { fetchOsmWays } from './overpass';
import { RoadNetwork, edgeOf, reverseOf, type Arc, type RideType } from './roadNetwork';
import { loadTerrain } from './terrain';

// Roads wind, so a loop's road distance is longer than the circle its waypoints sit on.
const ROAD_WINDING_FACTOR = 1.3;
// How far from the matched course's start the search may roam, relative to the race's length.
// A circular loop needs about a quarter; the cap keeps city downloads manageable.
const REACH_PER_TARGET_KM = 0.27;
const MIN_REACH_KM = 3;
const MAX_REACH_KM = 24;

const MAX_RACE_KM = 300;
// Straight-line distances to try for the ride to the course, as shares of its limit, until
// one is within the limit by road.
const APPROACH_REACHES = [0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2];

const SEARCH_DIRECTIONS = 8;
const ROUNDS_PER_DIRECTION = 1500;
const SEARCH_BUDGET_MS = 12000;
const INITIAL_WAYPOINTS = 4;
const MAX_WAYPOINTS = 12;
const SUMMIT_OR_VALLEY_CHANCE = 0.4;
const SUMMIT_OR_VALLEY_SAMPLES = 5;
const START_TEMPERATURE = 0.25;
const END_TEMPERATURE = 0.005;
// Riding up a road, turning around and coming straight back only makes sense for a real climb.
const MIN_OUT_AND_BACK_KM = 3;
// Options sharing more road than this aren't a real choice.
const MAX_SHARED_ROAD = 0.6;

const ERROR_WEIGHTS = {
  // Coming up short doesn't deliver the workout; running long is easy to live with.
  tooShort: 5,
  tooLong: 4,
  climbing: 2,
  steepness: 1,
  shape: 1,
  repeatedRoad: 1.5,
  roadCost: 0.4,
  turnsPerKm: 0.3,
};

export interface GenerateOptions {
  start: LatLon;
  raceProfile: { distanceKm: number; elevationM: number }[];
  rideType: RideType;
  /** The furthest to ride from the start before the matched course begins (e.g. to clear a city). */
  approachDistanceKm?: number;
  candidateCount?: number;
  /** Varies the search, so asking again turns up different routes. */
  seed?: number;
  /** Caps search time on slow servers; without a cap, a seed always finds the same routes. */
  searchBudgetMs?: number;
  onProgress?: (progress: GenerateProgress) => void;
  signal?: AbortSignal;
}

export interface GenerateProgress {
  stage: 'roads' | 'terrain' | 'search';
  /** 0-1 through the current stage, when known. */
  fraction?: number;
}

export interface RouteCandidate {
  /** Full ride: approach out + matched course + approach back. */
  points: TrackPoint[];
  /** Index range within `points` covering just the matched course. */
  matchedRange: { start: number; end: number };
  totalDistanceKm: number;
  /** Distance and gain of the matched course only, excluding the approach legs. */
  matchedDistanceKm: number;
  matchedElevationGainM: number;
  approachDistanceKm: number;
  match: MatchScore;
}

interface Loop {
  arcs: Arc[];
  distanceKm: number;
  elevationGainM: number;
  errors: MatchErrors;
  energy: number;
}

export async function generateCandidateRoutes(options: GenerateOptions): Promise<RouteCandidate[]> {
  const { start, raceProfile, rideType, approachDistanceKm = 0, candidateCount = 3, onProgress, signal } = options;
  const race = signatureOfProfile(raceProfile);
  const random = seededRandom(options.seed ?? 1);
  const searchBudgetMs = options.searchBudgetMs ?? SEARCH_BUDGET_MS;
  if (race.distanceKm > MAX_RACE_KM) {
    throw new Error('This course is too long to match in one ride. Try uploading a single stage.');
  }

  const reachKm = Math.min(MAX_REACH_KM, Math.max(MIN_REACH_KM, race.distanceKm * REACH_PER_TARGET_KM));
  const bbox = boundingBox(start, reachKm + approachDistanceKm);

  onProgress?.({ stage: 'roads' });
  const terrainLoading = loadTerrain(boundingBox(start, reachKm + approachDistanceKm + 2));
  terrainLoading.catch(() => undefined);
  const ways = await fetchOsmWays(bbox);

  onProgress?.({ stage: 'terrain' });
  const network = RoadNetwork.fromWays(ways, rideType, await terrainLoading);
  if (network.isEmpty) {
    throw new Error('No rideable roads found near the start location. Try moving the start point.');
  }

  const startNode = network.nearestNode(start);
  const bearingOffset = random() * 360;
  const approaches = Array.from({ length: SEARCH_DIRECTIONS }, (_, i) => {
    const bearing = bearingOffset + (360 / SEARCH_DIRECTIONS) * i;
    const anchor =
      approachDistanceKm > 0
        ? courseStart(network, startNode, approachDistanceKm, bearing)
        : startNode;
    return { bearing, anchor };
  });

  const found: { loop: Loop; anchor: number }[] = [];
  for (const [i, { bearing, anchor }] of approaches.entries()) {
    const search = new LoopSearch(network, race, anchor, random);
    const loop = await search.run(bearing, searchBudgetMs / SEARCH_DIRECTIONS, (fraction) => {
      signal?.throwIfAborted();
      onProgress?.({ stage: 'search', fraction: (i + fraction) / SEARCH_DIRECTIONS });
    });
    if (loop) found.push({ loop, anchor });
  }
  if (found.length === 0) {
    throw new Error('Could not build a loop from this start location. Try moving the start point.');
  }

  found.sort((a, b) => a.loop.energy - b.loop.energy);
  const chosen: typeof found = [];
  for (const candidate of found) {
    if (chosen.length === candidateCount) break;
    if (chosen.every((other) => sharedRoad(network, candidate.loop, other.loop) <= MAX_SHARED_ROAD)) {
      chosen.push(candidate);
    }
  }
  return chosen
    .map(({ loop, anchor }) => toCandidate(network, startNode, anchor, loop))
    .sort((a, b) => b.match.overall - a.match.overall);
}

/** Where the course could begin in a given direction: as far out as the limit allows by road. */
function courseStart(network: RoadNetwork, startNode: number, maxKm: number, bearing: number): number {
  for (const reach of APPROACH_REACHES) {
    const node = network.nearestNode(destinationPoint(network.nodePosition(startNode), maxKm * reach, bearing));
    const outKm = trackLengthKm(network, network.findPath(startNode, node));
    const backKm = trackLengthKm(network, network.findPath(node, startNode));
    if (Math.max(outKm, backKm) <= maxKm) return node;
  }
  return startNode;
}

function toCandidate(network: RoadNetwork, startNode: number, anchor: number, loop: Loop): RouteCandidate {
  const outArcs = network.findPath(startNode, anchor);
  const backArcs = network.findPath(anchor, startNode);
  const out = network.trackFor(outArcs);
  const back = network.trackFor(backArcs);
  const matched = network.trackFor(loop.arcs);

  const points = [...out.slice(0, -1), ...matched, ...back.slice(1)];
  const matchedStart = Math.max(0, out.length - 1);
  const approachDistanceKm = trackLengthKm(network, outArcs);

  return {
    points,
    matchedRange: { start: matchedStart, end: matchedStart + matched.length },
    totalDistanceKm: approachDistanceKm + loop.distanceKm + trackLengthKm(network, backArcs),
    matchedDistanceKm: loop.distanceKm,
    matchedElevationGainM: loop.elevationGainM,
    approachDistanceKm,
    match: scoreMatch(loop.errors),
  };
}

function trackLengthKm(network: RoadNetwork, arcs: Arc[]): number {
  return arcs.reduce((sum, arc) => sum + network.lengthKm(arc), 0);
}

function sharedRoad(network: RoadNetwork, a: Loop, b: Loop): number {
  const edgesOfB = new Set(b.arcs.map(edgeOf));
  return trackLengthKm(network, a.arcs.filter((arc) => edgesOfB.has(edgeOf(arc)))) / a.distanceKm;
}

/**
 * Finds a loop that rides like the race by simulated annealing: start from a rough circle
 * of waypoints, then repeatedly nudge, add or drop one, re-route the affected stretch on
 * real roads, and keep changes that bring the whole ride closer to the race. Occasionally
 * keeping a worse one early on is what gets it out of dead ends.
 */
class LoopSearch {
  private waypoints: number[] = [];
  private legs: Arc[][] = [];
  private readonly usedEdges: Uint8Array;
  private readonly radiusKm: number;

  constructor(
    private readonly network: RoadNetwork,
    private readonly race: RideSignature,
    private readonly anchor: number,
    private readonly random: () => number
  ) {
    this.usedEdges = new Uint8Array(network.edgeCount);
    this.radiusKm = race.distanceKm / (2 * Math.PI * ROAD_WINDING_FACTOR);
  }

  async run(bearing: number, budgetMs: number, onProgress: (fraction: number) => void): Promise<Loop | null> {
    this.startFromCircle(bearing);
    let current = this.evaluate(this.legs);
    let best = current;
    const startedAt = Date.now();

    for (let round = 0; round < ROUNDS_PER_DIRECTION; round++) {
      const fraction = Math.max(round / ROUNDS_PER_DIRECTION, (Date.now() - startedAt) / budgetMs);
      if (fraction >= 1) break;
      if (round % 25 === 0) {
        onProgress(fraction);
        // Lets progress reach the client, and a cancellation reach us.
        await new Promise((resolve) => setTimeout(resolve, 0));
      }

      const proposal = this.propose(fraction);
      const next = this.evaluate(proposal.legs);
      const temperature = START_TEMPERATURE * (END_TEMPERATURE / START_TEMPERATURE) ** fraction;
      const accepted =
        next && (!current || this.random() < Math.exp((current.energy - next.energy) / temperature));
      if (!accepted) continue;

      this.waypoints = proposal.waypoints;
      this.legs = proposal.legs;
      current = next;
      if (!best || next.energy < best.energy) best = next;
    }
    return best;
  }

  private startFromCircle(bearing: number): void {
    const anchorPosition = this.network.nodePosition(this.anchor);
    const center = destinationPoint(anchorPosition, this.radiusKm, bearing);
    this.waypoints = Array.from({ length: INITIAL_WAYPOINTS }, (_, i) => {
      const angle = bearing + 180 + (360 / (INITIAL_WAYPOINTS + 1)) * (i + 1);
      return this.network.nearestNode(destinationPoint(center, this.radiusKm, angle));
    });
    this.legs = [];
    for (let leg = 0; leg <= this.waypoints.length; leg++) {
      this.legs.push(this.route(this.stops(this.waypoints), leg, this.legs));
    }
  }

  private stops(waypoints: number[]): number[] {
    return [this.anchor, ...waypoints, this.anchor];
  }

  private route(stops: number[], leg: number, otherLegs: Arc[][]): Arc[] {
    const mark = (value: 0 | 1) => otherLegs.forEach((arcs) => arcs.forEach((a) => (this.usedEdges[edgeOf(a)] = value)));
    mark(1);
    const path = this.network.findPath(stops[leg], stops[leg + 1], this.usedEdges);
    mark(0);
    return path;
  }

  private propose(fraction: number): { waypoints: number[]; legs: Arc[][] } {
    const waypoints = this.waypoints.slice();
    const legs = this.legs.slice();
    const reroute = (first: number, count: number) => {
      const stops = this.stops(waypoints);
      for (let leg = first; leg < first + count; leg++) {
        legs[leg] = [];
        legs[leg] = this.route(stops, leg, legs);
      }
    };

    const choice = this.random();
    if (choice < 0.1 && waypoints.length < MAX_WAYPOINTS) {
      const leg = Math.floor(this.random() * legs.length);
      const stops = this.stops(waypoints);
      waypoints.splice(leg, 0, this.nearby(this.random() < 0.5 ? stops[leg] : stops[leg + 1], fraction));
      legs.splice(leg, 1, [], []);
      reroute(leg, 2);
    } else if (choice < 0.2 && waypoints.length > 2) {
      const dropped = Math.floor(this.random() * waypoints.length);
      waypoints.splice(dropped, 1);
      legs.splice(dropped, 2, []);
      reroute(dropped, 1);
    } else if (choice < 0.23) {
      waypoints.reverse();
      legs.fill([]);
      reroute(0, legs.length);
    } else {
      const moved = Math.floor(this.random() * waypoints.length);
      waypoints[moved] = this.nearby(waypoints[moved], fraction);
      reroute(moved, 2);
    }
    return { waypoints, legs };
  }

  /**
   * A random junction near `node`, closer by as the search settles down. Sometimes aims for
   * a local summit or valley floor, since hilly races need waypoints at the ends of climbs.
   */
  private nearby(node: number, fraction: number): number {
    const center = this.network.nodePosition(node);
    const spreadKm = this.radiusKm * (0.8 * (1 - fraction) + 0.08);
    const pick = () =>
      this.network.nearestNode(destinationPoint(center, spreadKm * Math.sqrt(this.random()), this.random() * 360));
    if (this.random() > SUMMIT_OR_VALLEY_CHANCE) return pick();

    const direction = this.random() < 0.5 ? 1 : -1;
    const options = Array.from({ length: SUMMIT_OR_VALLEY_SAMPLES }, pick);
    return options.reduce((best, option) =>
      (this.network.elevationAtNode(option) - this.network.elevationAtNode(best)) * direction > 0 ? option : best
    );
  }

  private evaluate(legs: Arc[][]): Loop | null {
    const arcs = this.joinLegs(legs);
    if (arcs.length === 0) return null;

    const cumulativeKm: number[] = [];
    const elevations: number[] = [];
    const ridden = new Set<number>();
    let distanceKm = 0;
    let repeatedKm = 0;
    let costKm = 0;
    for (const arc of arcs) {
      const edge = edgeOf(arc);
      const lengthKm = this.network.lengthKm(arc);
      const { points, cumulativeKm: edgeKm } = this.network.edgeTrack(edge);
      const last = points.length - 1;
      for (let i = cumulativeKm.length === 0 ? 0 : 1; i <= last; i++) {
        const j = arc & 1 ? last - i : i;
        cumulativeKm.push(distanceKm + (arc & 1 ? lengthKm - edgeKm[j] : edgeKm[j]));
        elevations.push(points[j].ele);
      }
      distanceKm += lengthKm;
      costKm += lengthKm * this.network.costFactor(arc);
      if (ridden.has(edge)) repeatedKm += lengthKm;
      ridden.add(edge);
    }

    const turns = arcs.filter((arc, i) => i > 0 && this.network.isTurn(arcs[i - 1], arc)).length;

    const measure = measureProfile(cumulativeKm, elevations);
    const errors = compareRides(this.race, signatureOf(measure));
    const energy =
      (errors.distance < 0 ? -errors.distance * ERROR_WEIGHTS.tooShort : errors.distance * ERROR_WEIGHTS.tooLong) +
      errors.climbing * ERROR_WEIGHTS.climbing +
      errors.steepness * ERROR_WEIGHTS.steepness +
      errors.shape * ERROR_WEIGHTS.shape +
      (repeatedKm / distanceKm) * ERROR_WEIGHTS.repeatedRoad +
      (costKm / distanceKm - 1) * ERROR_WEIGHTS.roadCost +
      (turns / distanceKm) * ERROR_WEIGHTS.turnsPerKm;

    return { arcs, distanceKm, elevationGainM: measure.elevationGainM, errors, energy };
  }

  /** Strings legs together, cutting the pointless there-and-back stubs left where a waypoint sits just off the route. */
  private joinLegs(legs: Arc[][]): Arc[] {
    const joined: Arc[] = [];
    for (const leg of legs) {
      let mirrored = 0;
      let mirroredKm = 0;
      while (
        mirrored < leg.length &&
        mirrored < joined.length &&
        leg[mirrored] === reverseOf(joined[joined.length - 1 - mirrored])
      ) {
        mirroredKm += this.network.lengthKm(leg[mirrored]);
        mirrored++;
      }
      if (mirroredKm >= MIN_OUT_AND_BACK_KM) mirrored = 0;
      joined.length -= mirrored;
      for (let i = mirrored; i < leg.length; i++) joined.push(leg[i]);
    }
    return joined;
  }
}

/** Small deterministic generator (mulberry32), so a given seed always searches the same way. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
