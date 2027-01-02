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
import { fetchOsmWays, type OSMWay } from './overpass';
import { RoadNetwork, edgeOf, reverseOf, type Arc, type RideType } from './roadNetwork';
import { loadTerrain, type ElevationAt } from './terrain';

// Roads wind, so a loop's road distance is longer than the circle its waypoints sit on.
const ROAD_WINDING_FACTOR = 1.3;
// How far from the matched course's start the search may roam, relative to the race's length.
// A circular loop needs about a quarter; the cap keeps city downloads manageable.
const REACH_PER_TARGET_KM = 0.27;
const MIN_REACH_KM = 3;
const MAX_REACH_KM = 24;

const MAX_RACE_KM = 300;
export const MAX_APPROACH_KM = 50;
// Start near 1 / ROAD_WINDING_FACTOR so straight-line probes skip unreachable 0.8-0.9 fractions on winding roads.
const HIGH_APPROACH_REACHES = [0.8, 0.9];
const LOW_APPROACH_REACHES = [0.6, 0.5, 0.4, 0.3, 0.2];
const INITIAL_APPROACH_REACH = 0.7;

const SEARCH_DIRECTIONS = 8;
const ROUNDS_PER_DIRECTION = 1500;
const SEARCH_BUDGET_MS = 12000;
const PROGRESS_INTERVAL_MS = 150;
const INITIAL_WAYPOINTS = 4;
const MAX_WAYPOINTS = 16;
const SUMMIT_OR_VALLEY_CHANCE = 0.4;
const SUMMIT_OR_VALLEY_SAMPLES = 5;
const START_TEMPERATURE = 0.25;
const END_TEMPERATURE = 0.005;
// Keep out-and-back climbs of at least 1 km; shorter stubs are usually just waypoint detours.
const MIN_OUT_AND_BACK_KM = 1;
// Gentle tie-breaker so climbs and loops can be repeated freely to match the elevation profile.
const LOOP_REUSE_COST_FACTOR = 1.15;
// Options sharing more road than this aren't a real choice.
const MAX_SHARED_ROAD = 0.6;

const ERROR_WEIGHTS = {
  // Coming up short doesn't deliver the workout; running long is easy to live with.
  tooShort: 5,
  tooLong: 4,
  climbing: 2.5,
  steepness: 1.5,
  shape: 2.5,
  repeatedRoad: 0.15,
  roadCost: 0.4,
  turnsPerKm: 0.3,
};

export interface GenerateOptions {
  start: LatLon;
  raceProfile: { distanceKm: number; elevationM: number }[];
  rideType: RideType;
  approachDistanceKm?: number;
  candidateCount?: number;
  seed?: number;
  searchBudgetMs?: number;
  onProgress?: (progress: GenerateProgress) => void;
  signal?: AbortSignal;
}

export interface GenerateProgress {
  stage: 'roads' | 'terrain' | 'search';
  fraction?: number;
}

export interface RouteCandidate {
  points: TrackPoint[];
  matchedRange: { start: number; end: number };
  totalDistanceKm: number;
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

interface ApproachPlan {
  bearing: number;
  anchor: number;
  outArcs: Arc[];
  backArcs: Arc[];
}

// Reusing the built graph across retries ("Find different routes") stays tied to the Overpass cache lifetime.
const networkCache = new WeakMap<OSMWay[], Map<RideType, { elevationAt: ElevationAt; network: RoadNetwork }>>();

function getOrBuildNetwork(ways: OSMWay[], rideType: RideType, elevationAt: ElevationAt): RoadNetwork {
  let byType = networkCache.get(ways);
  const cached = byType?.get(rideType);
  if (cached && cached.elevationAt === elevationAt) return cached.network;

  const network = RoadNetwork.fromWays(ways, rideType, elevationAt);
  if (!byType) {
    byType = new Map();
    networkCache.set(ways, byType);
  }
  byType.set(rideType, { elevationAt, network });
  return network;
}

export async function generateCandidateRoutes(options: GenerateOptions): Promise<RouteCandidate[]> {
  const { start, raceProfile, rideType, approachDistanceKm = 0, candidateCount = 3, onProgress, signal } = options;
  signal?.throwIfAborted();
  if (approachDistanceKm < 0 || approachDistanceKm > MAX_APPROACH_KM) {
    throw new Error(`Max ride to the course must be between 0 and ${MAX_APPROACH_KM} km.`);
  }
  const race = signatureOfProfile(raceProfile);
  const random = seededRandom(options.seed ?? 1);
  const searchBudgetMs = options.searchBudgetMs ?? SEARCH_BUDGET_MS;
  if (race.distanceKm > MAX_RACE_KM) {
    throw new Error('This course is too long to match in one ride. Try uploading a single stage.');
  }

  const reachKm = Math.min(MAX_REACH_KM, Math.max(MIN_REACH_KM, race.distanceKm * REACH_PER_TARGET_KM));
  const bbox = boundingBox(start, reachKm + approachDistanceKm);

  onProgress?.({ stage: 'roads' });
  const terrainLoading = loadTerrain(boundingBox(start, reachKm + approachDistanceKm + 2), signal);
  terrainLoading.catch(() => undefined);
  const ways = await fetchOsmWays(bbox, signal);
  signal?.throwIfAborted();

  onProgress?.({ stage: 'terrain' });
  const elevationAt = await terrainLoading;
  signal?.throwIfAborted();

  const network = getOrBuildNetwork(ways, rideType, elevationAt);
  if (network.isEmpty) {
    throw new Error('No rideable roads found near the start location. Try moving the start point.');
  }

  const startNode = network.nearestNode(start);
  const bearingOffset = random() * 360;
  const approaches: ApproachPlan[] = Array.from({ length: SEARCH_DIRECTIONS }, (_, i) => {
    signal?.throwIfAborted();
    const bearing = bearingOffset + (360 / SEARCH_DIRECTIONS) * i;
    if (approachDistanceKm <= 0) return { bearing, anchor: startNode, outArcs: [], backArcs: [] };
    return { bearing, ...courseStart(network, startNode, approachDistanceKm, bearing, signal) };
  });

  const found: { loop: Loop; plan: ApproachPlan }[] = [];
  for (const [i, plan] of approaches.entries()) {
    const search = new LoopSearch(network, race, plan.anchor, random);
    const loop = await search.run(plan.bearing, searchBudgetMs / SEARCH_DIRECTIONS, (fraction) => {
      signal?.throwIfAborted();
      onProgress?.({ stage: 'search', fraction: (i + fraction) / SEARCH_DIRECTIONS });
    });
    if (loop) found.push({ loop, plan });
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
    .map(({ loop, plan }) => toCandidate(network, plan, loop))
    .sort((a, b) => b.match.overall - a.match.overall);
}

function courseStart(
  network: RoadNetwork,
  startNode: number,
  maxKm: number,
  bearing: number,
  signal?: AbortSignal
): Omit<ApproachPlan, 'bearing'> {
  const origin = network.nodePosition(startNode);
  const tried = new Set<number>([startNode]);

  const tryReach = (reach: number): Omit<ApproachPlan, 'bearing'> | null => {
    signal?.throwIfAborted();
    const node = network.nearestNode(destinationPoint(origin, maxKm * reach, bearing));
    if (tried.has(node)) return null;
    tried.add(node);

    const outArcs = network.findPath(startNode, node);
    if (trackLengthKm(network, outArcs) > maxKm) return null;

    const backArcs = network.findPath(node, startNode);
    if (trackLengthKm(network, backArcs) > maxKm) return null;

    return { anchor: node, outArcs, backArcs };
  };

  let best = tryReach(INITIAL_APPROACH_REACH);
  if (best) {
    for (const reach of HIGH_APPROACH_REACHES) {
      const farther = tryReach(reach);
      if (farther) best = farther;
    }
    return best;
  }

  for (const reach of LOW_APPROACH_REACHES) {
    const candidate = tryReach(reach);
    if (candidate) return candidate;
  }
  return { anchor: startNode, outArcs: [], backArcs: [] };
}

function toCandidate(network: RoadNetwork, plan: ApproachPlan, loop: Loop): RouteCandidate {
  const { outArcs, backArcs } = plan;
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
  let sum = 0;
  for (let i = 0; i < arcs.length; i++) sum += network.lengthKm(arcs[i]);
  return sum;
}

function sharedRoad(network: RoadNetwork, a: Loop, b: Loop): number {
  const edgesOfB = new Set<number>();
  for (let i = 0; i < b.arcs.length; i++) edgesOfB.add(edgeOf(b.arcs[i]));
  let sharedKm = 0;
  for (let i = 0; i < a.arcs.length; i++) {
    if (edgesOfB.has(edgeOf(a.arcs[i]))) sharedKm += network.lengthKm(a.arcs[i]);
  }
  return sharedKm / a.distanceKm;
}

class LoopSearch {
  private waypoints: number[] = [];
  private legs: Arc[][] = [];
  private readonly usedEdges: Uint8Array;
  private readonly riddenIn: Uint32Array;
  private readonly evalKm: number[] = [];
  private readonly evalEle: number[] = [];
  private evalId = 0;
  private readonly radiusKm: number;

  constructor(
    private readonly network: RoadNetwork,
    private readonly race: RideSignature,
    private readonly anchor: number,
    private readonly random: () => number
  ) {
    this.usedEdges = new Uint8Array(network.edgeCount);
    this.riddenIn = new Uint32Array(network.edgeCount);
    this.radiusKm = race.distanceKm / (2 * Math.PI * ROAD_WINDING_FACTOR);
  }

  async run(bearing: number, budgetMs: number, onProgress: (fraction: number) => void): Promise<Loop | null> {
    this.startFromCircle(bearing);
    let current = this.evaluate(this.legs);
    let best = current;
    const startedAt = Date.now();
    let lastProgressAt = 0;

    for (let round = 0; round < ROUNDS_PER_DIRECTION; round++) {
      const now = Date.now();
      const fraction = Math.max(round / ROUNDS_PER_DIRECTION, (now - startedAt) / budgetMs);
      if (fraction >= 1) break;
      if (round % 25 === 0) {
        if (round === 0 || now - lastProgressAt >= PROGRESS_INTERVAL_MS) {
          lastProgressAt = now;
          onProgress(fraction);
        }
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
    const { usedEdges } = this;
    for (let i = 0; i < otherLegs.length; i++) {
      const arcs = otherLegs[i];
      for (let j = 0; j < arcs.length; j++) usedEdges[edgeOf(arcs[j])] = 1;
    }
    const path = this.network.findPath(stops[leg], stops[leg + 1], usedEdges, LOOP_REUSE_COST_FACTOR);
    for (let i = 0; i < otherLegs.length; i++) {
      const arcs = otherLegs[i];
      for (let j = 0; j < arcs.length; j++) usedEdges[edgeOf(arcs[j])] = 0;
    }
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
    } else if (choice < 0.18 && waypoints.length >= 2 && waypoints.length + 2 <= MAX_WAYPOINTS) {
      // Repeat an existing two-waypoint stretch as a lap to build matching climbs or profile shape.
      const idx = Math.floor(this.random() * (waypoints.length - 1));
      waypoints.splice(idx + 2, 0, waypoints[idx], waypoints[idx + 1]);
      legs.splice(idx + 2, 0, [], []);
      reroute(idx + 2, 3);
    } else if (choice < 0.28 && waypoints.length > 2) {
      const dropped = Math.floor(this.random() * waypoints.length);
      waypoints.splice(dropped, 1);
      legs.splice(dropped, 2, []);
      reroute(dropped, 1);
    } else if (choice < 0.31) {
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

  private nearby(node: number, fraction: number): number {
    const center = this.network.nodePosition(node);
    const spreadKm = this.radiusKm * (0.8 * (1 - fraction) + 0.08);
    const pick = () =>
      this.network.nearestNode(destinationPoint(center, spreadKm * Math.sqrt(this.random()), this.random() * 360));
    if (this.random() > SUMMIT_OR_VALLEY_CHANCE) return pick();

    const direction = this.random() < 0.5 ? 1 : -1;
    let best = pick();
    let bestEle = this.network.elevationAtNode(best);
    for (let i = 1; i < SUMMIT_OR_VALLEY_SAMPLES; i++) {
      const option = pick();
      const ele = this.network.elevationAtNode(option);
      if ((ele - bestEle) * direction > 0) {
        best = option;
        bestEle = ele;
      }
    }
    return best;
  }

  private evaluate(legs: Arc[][]): Loop | null {
    const arcs = this.joinLegs(legs);
    if (arcs.length === 0) return null;

    const evalId = ++this.evalId;
    const { evalKm: cumulativeKm, evalEle: elevations, riddenIn, network } = this;
    cumulativeKm.length = 0;
    elevations.length = 0;
    let distanceKm = 0;
    let repeatedKm = 0;
    let costKm = 0;
    let turns = 0;

    for (let a = 0; a < arcs.length; a++) {
      const arc = arcs[a];
      if (a > 0 && network.isTurn(arcs[a - 1], arc)) turns++;
      const edge = edgeOf(arc);
      const lengthKm = network.lengthKm(arc);
      const { points, cumulativeKm: edgeKm } = network.edgeTrack(edge);
      const last = points.length - 1;
      const reversed = (arc & 1) === 1;
      for (let i = cumulativeKm.length === 0 ? 0 : 1; i <= last; i++) {
        const j = reversed ? last - i : i;
        cumulativeKm.push(distanceKm + (reversed ? lengthKm - edgeKm[j] : edgeKm[j]));
        elevations.push(points[j].ele);
      }
      distanceKm += lengthKm;
      costKm += lengthKm * network.costFactor(arc);
      if (riddenIn[edge] === evalId) repeatedKm += lengthKm;
      else riddenIn[edge] = evalId;
    }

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
