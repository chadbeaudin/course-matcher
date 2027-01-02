import { haversineKm, type LatLon } from './geo';
import type { TrackPoint } from './gpx';
import type { OSMWay } from './overpass';
import type { ElevationAt } from './terrain';

export type RideType = 'road' | 'mixed' | 'gravel';

export const isRideType = (value: unknown): value is RideType =>
  value === 'road' || value === 'mixed' || value === 'gravel';

const KM_PER_DEGREE = 111.195;
const MAX_POINT_SPACING_KM = 0.05;
// Discourages riding the same road twice without forbidding it; sometimes it's the only way through.
const REUSE_COST_FACTOR = 4;
// Over-estimating the remaining cost a little makes A* explore far fewer roads; real roads
// wind and are rarely ideal, so the paths it finds are still close to the best ones.
const HEURISTIC_WEIGHT = 1.3;
// What a turn is worth avoiding, as extra distance; without it routes zigzag across city grids.
const TURN_COST_KM = 0.15;
const TURN_ANGLE_DEGREES = 50;
const STRAIGHT_ON_ALIGNMENT = Math.cos((TURN_ANGLE_DEGREES * Math.PI) / 180);
// Far enough along a road to read its direction past the curve of the junction itself.
const HEADING_SAMPLE_KM = 0.02;
const CELL_KM = 0.5;
const CELL_KEY_OFFSET = 524_288;
const CELL_KEY_STRIDE = 1_048_576;

const UNPAVED_SURFACE =
  /^(unpaved|gravel|fine_gravel|compacted|dirt|ground|earth|grass|sand|mud|pebblestone|rock|woodchips)/;
const ROUGH_SURFACE = /^(grass|sand|mud|rock|woodchips)/;

const ROAD_COST: Record<RideType, Record<string, number>> = {
  road: {
    cycleway: 1, tertiary: 1, unclassified: 1, living_street: 1.2, residential: 1.2,
    path: 1.3, footway: 1.5, secondary: 1.3, primary: 2, trunk: 4, track: 6,
  },
  mixed: {
    cycleway: 1, tertiary: 1, unclassified: 1, track: 1.2, living_street: 1.2, residential: 1.2,
    path: 1.3, footway: 1.5, secondary: 1.3, primary: 2, trunk: 4,
  },
  gravel: {
    track: 1, unclassified: 1.2, tertiary: 1.4, cycleway: 1.3, living_street: 1.5, residential: 1.5,
    path: 1.3, footway: 1.5, secondary: 2, primary: 3, trunk: 5,
  },
};

interface RoadRules {
  costFactor: number;
  oneWay: 0 | 1 | -1;
}

export function roadRules(tags: Record<string, string>, rideType: RideType): RoadRules | null {
  if (tags.bicycle === 'no' || tags.motorroad === 'yes') return null;

  let costFactor = ROAD_COST[rideType][tags.highway?.replace('_link', '')];
  if (costFactor === undefined) return null;

  const surface = tags.surface ?? '';
  if (UNPAVED_SURFACE.test(surface)) {
    costFactor = rideType === 'road' ? Math.max(costFactor, 6) : 1;
    if (ROUGH_SURFACE.test(surface)) costFactor = Math.max(costFactor, 4);
  } else if (surface && tags.highway === 'track') {
    costFactor = 1.3;
  }
  if (/^grade[45]$/.test(tags.tracktype ?? '')) costFactor = Math.max(costFactor, 4);

  const contraflow = tags['oneway:bicycle'] === 'no';
  let oneWay: RoadRules['oneWay'] = 0;
  if (!contraflow) {
    if (tags.oneway === '-1') oneWay = -1;
    else if (tags.oneway === 'yes' || tags.junction === 'roundabout') oneWay = 1;
  }
  return { costFactor, oneWay };
}

interface RoadEdge {
  from: number;
  to: number;
  lengthKm: number;
  costFactor: number;
  oneWay: RoadRules['oneWay'];
  geometry: LatLon[];
}

export interface EdgeTrack {
  points: TrackPoint[];
  cumulativeKm: number[];
}

export type Arc = number;
export const edgeOf = (arc: Arc): number => arc >> 1;
export const reverseOf = (arc: Arc): Arc => arc ^ 1;

export class RoadNetwork {
  private readonly nodeCount: number;
  private readonly kmPerLonDegree: number;
  private readonly x: Float64Array;
  private readonly y: Float64Array;
  private readonly arcOffsets: Int32Array;
  private readonly arcs: Int32Array;
  private readonly arcHeads: Int32Array;
  private readonly arcCosts: Float64Array;
  private readonly headings: Float32Array;
  private readonly cells = new Map<number, number[]>();
  private readonly tracks = new Map<number, EdgeTrack>();

  private readonly bestCost: Float64Array;
  private readonly arrivedBy: Int32Array;
  private readonly seenIn: Uint32Array;
  private readonly queue = new MinQueue();
  private searchId = 0;

  private constructor(
    private readonly nodes: LatLon[],
    private readonly edges: RoadEdge[],
    private readonly elevationAt: ElevationAt
  ) {
    this.nodeCount = nodes.length;
    this.kmPerLonDegree = KM_PER_DEGREE * Math.cos(((nodes[0]?.lat ?? 0) * Math.PI) / 180);
    this.x = Float64Array.from(nodes, (n) => n.lon * this.kmPerLonDegree);
    this.y = Float64Array.from(nodes, (n) => n.lat * KM_PER_DEGREE);
    this.bestCost = new Float64Array(this.nodeCount);
    this.arrivedBy = new Int32Array(this.nodeCount);
    this.seenIn = new Uint32Array(this.nodeCount);

    const usable = largestMutuallyReachable(this.nodeCount, edges);
    const adjacency = buildAdjacency(this.nodeCount, edges, (n) => usable[n] === 1);
    this.arcOffsets = adjacency.offsets;
    this.arcs = adjacency.arcs;
    this.arcHeads = this.arcs.map((arc) => (arc & 1 ? edges[edgeOf(arc)].from : edges[edgeOf(arc)].to));
    this.arcCosts = Float64Array.from(this.arcs, (arc) => edges[edgeOf(arc)].lengthKm * edges[edgeOf(arc)].costFactor);

    this.headings = new Float32Array(edges.length * 4);
    for (let i = 0; i < edges.length; i++) {
      const { geometry } = edges[i];
      this.writeHeadingInto(geometry, false, i * 4);
      this.writeHeadingInto(geometry, true, i * 4 + 2);
    }

    for (let n = 0; n < this.nodeCount; n++) {
      if (!usable[n]) continue;
      const key = this.cellKey(Math.floor(this.x[n] / CELL_KM), Math.floor(this.y[n] / CELL_KM));
      const cell = this.cells.get(key);
      if (cell) cell.push(n);
      else this.cells.set(key, [n]);
    }
  }

  static fromWays(ways: OSMWay[], rideType: RideType, elevationAt: ElevationAt): RoadNetwork {
    const rideable = ways.flatMap((way) => {
      const rules = roadRules(way.tags ?? {}, rideType);
      return rules && way.nodes.length > 1 ? [{ way, rules }] : [];
    });

    const uses = new Map<number, number>();
    for (const { way } of rideable) {
      const last = way.nodes.length - 1;
      for (let i = 0; i <= last; i++) {
        const id = way.nodes[i];
        const isEnd = i === 0 || i === last;
        uses.set(id, (uses.get(id) ?? 0) + (isEnd ? 2 : 1));
      }
    }

    const nodes: LatLon[] = [];
    const indexOf = new Map<number, number>();
    const junctionIndex = (osmId: number, point: LatLon): number => {
      let index = indexOf.get(osmId);
      if (index === undefined) {
        index = nodes.length;
        nodes.push(point);
        indexOf.set(osmId, index);
      }
      return index;
    };

    const edges: RoadEdge[] = [];
    for (const { way, rules } of rideable) {
      let start = 0;
      let lengthKm = 0;
      for (let i = 1; i < way.nodes.length; i++) {
        lengthKm += haversineKm(way.geometry[i - 1], way.geometry[i]);
        if (uses.get(way.nodes[i])! < 2) continue;
        if (lengthKm > 0) {
          edges.push({
            from: junctionIndex(way.nodes[start], way.geometry[start]),
            to: junctionIndex(way.nodes[i], way.geometry[i]),
            lengthKm,
            ...rules,
            geometry: way.geometry.slice(start, i + 1),
          });
        }
        start = i;
        lengthKm = 0;
      }
    }

    return new RoadNetwork(nodes, edges, elevationAt);
  }

  get isEmpty(): boolean {
    return this.cells.size === 0;
  }

  nodePosition(node: number): LatLon {
    return this.nodes[node];
  }

  elevationAtNode(node: number): number {
    return this.elevationAt(this.nodes[node]);
  }

  lengthKm(arc: Arc): number {
    return this.edges[edgeOf(arc)].lengthKm;
  }

  costFactor(arc: Arc): number {
    return this.edges[edgeOf(arc)].costFactor;
  }

  isTurn(arc: Arc, next: Arc): boolean {
    // Arriving along an arc is heading opposite to the way its reverse sets out.
    const arriving = reverseOf(arc) * 2;
    const leaving = next * 2;
    const alignment =
      -this.headings[arriving] * this.headings[leaving] - this.headings[arriving + 1] * this.headings[leaving + 1];
    return alignment < STRAIGHT_ON_ALIGNMENT;
  }

  nearestNode(point: LatLon): number {
    const px = point.lon * this.kmPerLonDegree;
    const py = point.lat * KM_PER_DEGREE;
    const cx = Math.floor(px / CELL_KM);
    const cy = Math.floor(py / CELL_KM);
    const { x, y, cells } = this;

    let best = -1;
    let bestDistSq = Infinity;
    for (let ring = 0; ring < 400; ring++) {
      if (ring > 0) {
        const minRingDist = (ring - 1) * CELL_KM;
        if (bestDistSq <= minRingDist * minRingDist) break;
      }
      for (let dx = -ring; dx <= ring; dx++) {
        for (let dy = -ring; dy <= ring; dy++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
          const cell = cells.get(this.cellKey(cx + dx, cy + dy));
          if (!cell) continue;
          for (let i = 0; i < cell.length; i++) {
            const n = cell[i];
            const ddx = x[n] - px;
            const ddy = y[n] - py;
            const distSq = ddx * ddx + ddy * ddy;
            if (distSq < bestDistSq) {
              bestDistSq = distSq;
              best = n;
            }
          }
        }
      }
    }
    if (best < 0) throw new Error('Could not find a road near the start location');
    return best;
  }

  findPath(from: number, to: number, usedEdges?: Uint8Array, reuseFactor = REUSE_COST_FACTOR): Arc[] {
    const searchId = ++this.searchId;
    const { x, y, bestCost, arrivedBy, seenIn, arcs, arcOffsets, arcHeads, arcCosts, headings, queue } = this;
    queue.clear();
    const toX = x[to];
    const toY = y[to];

    seenIn[from] = searchId;
    bestCost[from] = 0;
    arrivedBy[from] = -1;
    queue.push(0, from, 0);

    while (queue.size > 0) {
      const costSoFar = queue.topCost;
      const node = queue.pop();
      if (node === to) break;
      if (costSoFar > bestCost[node]) continue;

      const hasArriving = node !== from;
      let arrX = 0;
      let arrY = 0;
      if (hasArriving) {
        const arriving = (arrivedBy[node] ^ 1) * 2;
        arrX = -headings[arriving];
        arrY = -headings[arriving + 1];
      }

      const endOffset = arcOffsets[node + 1];
      for (let i = arcOffsets[node]; i < endOffset; i++) {
        const arc = arcs[i];
        const next = arcHeads[i];
        const reused = usedEdges !== undefined && usedEdges[arc >> 1] === 1;
        const leaving = arc * 2;
        const turning = hasArriving && arrX * headings[leaving] + arrY * headings[leaving + 1] < STRAIGHT_ON_ALIGNMENT;
        const cost =
          costSoFar + (reused ? arcCosts[i] * reuseFactor : arcCosts[i]) + (turning ? TURN_COST_KM : 0);
        if (seenIn[next] === searchId && cost >= bestCost[next]) continue;
        seenIn[next] = searchId;
        bestCost[next] = cost;
        arrivedBy[next] = arc;
        const dx = x[next] - toX;
        const dy = y[next] - toY;
        queue.push(cost + Math.sqrt(dx * dx + dy * dy) * HEURISTIC_WEIGHT, next, cost);
      }
    }

    const path: Arc[] = [];
    for (let node = to; node !== from; ) {
      const arc = arrivedBy[node];
      path.push(arc);
      const edge = this.edges[edgeOf(arc)];
      node = arc & 1 ? edge.to : edge.from;
    }
    return path.reverse();
  }

  get edgeCount(): number {
    return this.edges.length;
  }

  edgeTrack(edge: number): EdgeTrack {
    let track = this.tracks.get(edge);
    if (!track) {
      track = this.densify(this.edges[edge].geometry);
      this.tracks.set(edge, track);
    }
    return track;
  }

  trackFor(arcs: Arc[]): TrackPoint[] {
    const points: TrackPoint[] = [];
    for (const arc of arcs) {
      const track = this.edgeTrack(edgeOf(arc)).points;
      const ordered = arc & 1 ? track.slice().reverse() : track;
      points.push(...(points.length > 0 ? ordered.slice(1) : ordered));
    }
    return points;
  }

  private writeHeadingInto(geometry: LatLon[], reverse: boolean, offset: number): void {
    const last = geometry.length - 1;
    const origin = reverse ? geometry[last] : geometry[0];
    const sampleSq = HEADING_SAMPLE_KM * HEADING_SAMPLE_KM;
    let dx = 0;
    let dy = 0;

    if (reverse) {
      for (let j = last - 1; j >= 0; j--) {
        dx = (geometry[j].lon - origin.lon) * this.kmPerLonDegree;
        dy = (geometry[j].lat - origin.lat) * KM_PER_DEGREE;
        if (dx * dx + dy * dy >= sampleSq) break;
      }
    } else {
      for (let j = 1; j <= last; j++) {
        dx = (geometry[j].lon - origin.lon) * this.kmPerLonDegree;
        dy = (geometry[j].lat - origin.lat) * KM_PER_DEGREE;
        if (dx * dx + dy * dy >= sampleSq) break;
      }
    }

    const length = Math.hypot(dx, dy) || 1;
    this.headings[offset] = dx / length;
    this.headings[offset + 1] = dy / length;
  }

  private densify(geometry: LatLon[]): EdgeTrack {
    const track: EdgeTrack = { points: [], cumulativeKm: [] };
    const add = (lat: number, lon: number, km: number) => {
      track.points.push({ lat, lon, ele: this.elevationAt({ lat, lon }) });
      track.cumulativeKm.push(km);
    };
    let travelledKm = 0;
    add(geometry[0].lat, geometry[0].lon, 0);
    for (let i = 1; i < geometry.length; i++) {
      const a = geometry[i - 1];
      const b = geometry[i];
      const segmentKm = haversineKm(a, b);
      const steps = Math.max(1, Math.ceil(segmentKm / MAX_POINT_SPACING_KM));
      for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        add(a.lat + (b.lat - a.lat) * t, a.lon + (b.lon - a.lon) * t, travelledKm + segmentKm * t);
      }
      travelledKm += segmentKm;
    }
    return track;
  }

  private cellKey(cx: number, cy: number): number {
    return cx * CELL_KEY_STRIDE + (cy + CELL_KEY_OFFSET);
  }
}

function buildAdjacency(
  nodeCount: number,
  edges: RoadEdge[],
  include: (node: number) => boolean,
  reversed = false
) {
  const offsets = new Int32Array(nodeCount + 1);
  let arcCount = 0;
  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i];
    if (!include(edge.from) || !include(edge.to)) continue;
    if (edge.oneWay >= 0) {
      offsets[(reversed ? edge.to : edge.from) + 1]++;
      arcCount++;
    }
    if (edge.oneWay <= 0) {
      offsets[(reversed ? edge.from : edge.to) + 1]++;
      arcCount++;
    }
  }

  for (let n = 0; n < nodeCount; n++) offsets[n + 1] += offsets[n];
  const next = offsets.slice();
  const ordered = new Int32Array(arcCount);
  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i];
    if (!include(edge.from) || !include(edge.to)) continue;
    if (edge.oneWay >= 0) {
      const tail = reversed ? edge.to : edge.from;
      ordered[next[tail]++] = reversed ? i * 2 + 1 : i * 2;
    }
    if (edge.oneWay <= 0) {
      const tail = reversed ? edge.from : edge.to;
      ordered[next[tail]++] = reversed ? i * 2 : i * 2 + 1;
    }
  }
  return { offsets, arcs: ordered };
}

// Iterative Kosaraju SCC: linear O(V + E) to find the largest mutually reachable component.
function largestMutuallyReachable(nodeCount: number, edges: RoadEdge[]): Uint8Array {
  const usable = new Uint8Array(nodeCount);
  if (nodeCount < 2 || edges.length === 0) return usable;

  const forward = buildAdjacency(nodeCount, edges, () => true, false);
  const backward = buildAdjacency(nodeCount, edges, () => true, true);

  const visited = new Uint8Array(nodeCount);
  const order = new Int32Array(nodeCount);
  const stackNode = new Int32Array(nodeCount);
  const stackEdge = new Int32Array(nodeCount);
  let orderLen = 0;

  for (let start = 0; start < nodeCount; start++) {
    if (visited[start]) continue;
    visited[start] = 1;
    let top = 0;
    stackNode[0] = start;
    stackEdge[0] = forward.offsets[start];
    while (top >= 0) {
      const u = stackNode[top];
      const edgeIdx = stackEdge[top];
      if (edgeIdx < forward.offsets[u + 1]) {
        stackEdge[top] = edgeIdx + 1;
        const arc = forward.arcs[edgeIdx];
        const edge = edges[arc >> 1];
        const v = arc & 1 ? edge.from : edge.to;
        if (!visited[v]) {
          visited[v] = 1;
          top++;
          stackNode[top] = v;
          stackEdge[top] = forward.offsets[v];
        }
      } else {
        order[orderLen++] = u;
        top--;
      }
    }
  }

  const compId = new Int32Array(nodeCount).fill(-1);
  let bestComp = -1;
  let bestSize = 1;
  let currentComp = 0;

  for (let idx = orderLen - 1; idx >= 0; idx--) {
    const start = order[idx];
    if (compId[start] !== -1) continue;
    compId[start] = currentComp;
    let top = 0;
    stackNode[0] = start;
    let size = 0;
    while (top >= 0) {
      const u = stackNode[top--];
      size++;
      const end = backward.offsets[u + 1];
      for (let i = backward.offsets[u]; i < end; i++) {
        const arc = backward.arcs[i];
        const edge = edges[arc >> 1];
        const v = arc & 1 ? edge.from : edge.to;
        if (compId[v] === -1) {
          compId[v] = currentComp;
          stackNode[++top] = v;
        }
      }
    }
    if (size > bestSize) {
      bestSize = size;
      bestComp = currentComp;
    }
    currentComp++;
  }

  if (bestComp !== -1) {
    for (let n = 0; n < nodeCount; n++) {
      if (compId[n] === bestComp) usable[n] = 1;
    }
  }
  return usable;
}

class MinQueue {
  private readonly priorities: number[] = [];
  private readonly nodes: number[] = [];
  private readonly costs: number[] = [];

  get size(): number {
    return this.nodes.length;
  }

  get topCost(): number {
    return this.costs[0];
  }

  clear(): void {
    this.priorities.length = 0;
    this.nodes.length = 0;
    this.costs.length = 0;
  }

  push(priority: number, node: number, cost: number): void {
    let i = this.nodes.length;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.priorities[parent] <= priority) break;
      this.place(i, this.priorities[parent], this.nodes[parent], this.costs[parent]);
      i = parent;
    }
    this.place(i, priority, node, cost);
  }

  pop(): number {
    const top = this.nodes[0];
    const priority = this.priorities.pop()!;
    const node = this.nodes.pop()!;
    const cost = this.costs.pop()!;
    const size = this.nodes.length;
    if (size === 0) return top;

    let i = 0;
    for (;;) {
      let child = i * 2 + 1;
      if (child >= size) break;
      if (child + 1 < size && this.priorities[child + 1] < this.priorities[child]) child++;
      if (this.priorities[child] >= priority) break;
      this.place(i, this.priorities[child], this.nodes[child], this.costs[child]);
      i = child;
    }
    this.place(i, priority, node, cost);
    return top;
  }

  private place(i: number, priority: number, node: number, cost: number): void {
    this.priorities[i] = priority;
    this.nodes[i] = node;
    this.costs[i] = cost;
  }
}
