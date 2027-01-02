import { RoadNetwork, edgeOf, roadRules, type Arc } from './roadNetwork';
import type { OSMWay } from './overpass';
import { makeGridWays } from './testFixtures';

const flat = () => 1500;
const at = (lat: number, lon: number) => ({ lat: 40 + lat / 1000, lon: -105 + lon / 1000 });

function way(id: number, nodes: [number, { lat: number; lon: number }][], tags: Record<string, string> = {}): OSMWay {
  return {
    id,
    nodes: nodes.map(([node]) => node),
    geometry: nodes.map(([, point]) => point),
    tags: { highway: 'unclassified', ...tags },
  };
}

const totalKm = (network: RoadNetwork, arcs: Arc[]) => arcs.reduce((sum, arc) => sum + network.lengthKm(arc), 0);

describe('roadRules', () => {
  it('excludes roads bikes are not allowed on', () => {
    expect(roadRules({ highway: 'motorway' }, 'road')).toBeNull();
    expect(roadRules({ highway: 'trunk', bicycle: 'no' }, 'road')).toBeNull();
  });

  it('prefers quiet pavement for road rides and dirt for gravel rides', () => {
    const cost = (tags: Record<string, string>, type: 'road' | 'gravel') => roadRules(tags, type)!.costFactor;
    const paved = { highway: 'tertiary', surface: 'asphalt' };
    const gravel = { highway: 'unclassified', surface: 'gravel' };

    expect(cost(paved, 'road')).toBeLessThan(cost(gravel, 'road'));
    expect(cost(gravel, 'gravel')).toBeLessThan(cost(paved, 'gravel'));
    expect(cost(paved, 'road')).toBeLessThan(cost({ highway: 'primary' }, 'road'));
  });

  it('treats paved and gravel roads equally for a mix', () => {
    const cost = (surface: string) => roadRules({ highway: 'unclassified', surface }, 'mixed')!.costFactor;
    expect(cost('gravel')).toBe(cost('asphalt'));
    expect(cost('mud')).toBeGreaterThan(cost('gravel'));
  });

  it('reads one-way rules, including bike exemptions', () => {
    expect(roadRules({ highway: 'residential', oneway: 'yes' }, 'road')!.oneWay).toBe(1);
    expect(roadRules({ highway: 'residential', oneway: '-1' }, 'road')!.oneWay).toBe(-1);
    expect(roadRules({ highway: 'residential', oneway: 'yes', 'oneway:bicycle': 'no' }, 'road')!.oneWay).toBe(0);
  });
});

describe('RoadNetwork', () => {
  it('finds the shortest way across a grid', () => {
    const network = RoadNetwork.fromWays(makeGridWays(5, 0.01), 'road', flat);
    const from = network.nearestNode({ lat: 40, lon: -105 });
    const to = network.nearestNode({ lat: 40.04, lon: -104.96 });
    expect(totalKm(network, network.findPath(from, to))).toBeCloseTo(4 * 1.112 + 4 * 0.852, 1);
  });

  it('does not zigzag across a grid when going straight is just as short', () => {
    const network = RoadNetwork.fromWays(makeGridWays(6, 0.01), 'road', flat);
    const path = network.findPath(
      network.nearestNode({ lat: 40, lon: -105 }),
      network.nearestNode({ lat: 40.05, lon: -104.95 })
    );
    expect(path.filter((arc, i) => i > 0 && network.isTurn(path[i - 1], arc)).length).toBeLessThanOrEqual(2);
  });

  it('takes another road when one has already been used', () => {
    const network = RoadNetwork.fromWays(makeGridWays(5, 0.01), 'road', flat);
    const from = network.nearestNode({ lat: 40, lon: -105 });
    const to = network.nearestNode({ lat: 40, lon: -104.96 });
    const out = network.findPath(from, to);
    const used = new Uint8Array(network.edgeCount);
    out.forEach((arc) => (used[edgeOf(arc)] = 1));

    const back = network.findPath(to, from, used);
    expect(back.some((arc) => used[edgeOf(arc)])).toBe(false);

    const allowedRepeat = network.findPath(to, from, used, 1.15);
    expect(allowedRepeat.some((arc) => used[edgeOf(arc)])).toBe(true);
  });

  it('never rides the wrong way down a one-way street', () => {
    // A square block, one-way clockwise.
    const ring: [number, { lat: number; lon: number }][] = [
      [1, at(0, 0)], [2, at(5, 0)], [3, at(5, 5)], [4, at(0, 5)], [1, at(0, 0)],
    ];
    const spur = way(2, [[2, at(5, 0)], [5, at(9, 0)]]);
    const network = RoadNetwork.fromWays([way(1, ring, { oneway: 'yes' }), spur, way(3, [[4, at(0, 5)], [6, at(-4, 5)]])], 'road', flat);
    const corner2 = network.nearestNode(at(5, 0));
    const corner4 = network.nearestNode(at(0, 5));

    // Both directions are two sides of the block, but each must use its own two.
    const there = network.findPath(corner2, corner4).map(edgeOf);
    const back = network.findPath(corner4, corner2).map(edgeOf);
    expect(there.some((edge) => back.includes(edge))).toBe(false);
  });

  it('snaps to the connected network, not to an isolated road that happens to be closer', () => {
    const island = way(999, [[9001, at(-3, -3)], [9002, at(-3.5, -3)]]);
    const network = RoadNetwork.fromWays([island, ...makeGridWays(5, 0.01)], 'road', flat);
    expect(network.nodePosition(network.nearestNode(at(-3, -3)))).toEqual({ lat: 40, lon: -105 });
  });

  it('finds the true largest strongly connected component even when smaller than half the graph', () => {
    const tinyIslands = Array.from({ length: 10 }, (_, i) =>
      way(i + 1, [[100 + i * 2, at(i, 0)], [101 + i * 2, at(i, 1)]])
    );
    const mainLoop = [
      way(50, [[500, at(20, 0)], [501, at(20, 1)]], { oneway: 'yes' }),
      way(51, [[501, at(20, 1)], [502, at(21, 1)]], { oneway: 'yes' }),
      way(52, [[502, at(21, 1)], [503, at(21, 0)]], { oneway: 'yes' }),
      way(53, [[503, at(21, 0)], [500, at(20, 0)]], { oneway: 'yes' }),
    ];
    const network = RoadNetwork.fromWays([...tinyIslands, ...mainLoop], 'road', flat);
    expect(network.nodePosition(network.nearestNode(at(0, 0)))).toEqual(at(20, 0));
  });

  it('is empty when nothing nearby is rideable', () => {
    expect(RoadNetwork.fromWays([], 'road', flat).isEmpty).toBe(true);
  });

  it('samples elevation along long straight roads, not just where the map has points', () => {
    const hill = ({ lat }: { lat: number }) => 1500 + 100 * Math.sin(((lat - 40) / 0.01) * Math.PI);
    const network = RoadNetwork.fromWays(makeGridWays(2, 0.01), 'road', hill);
    const path = network.findPath(
      network.nearestNode({ lat: 40, lon: -105 }),
      network.nearestNode({ lat: 40.01, lon: -105 })
    );
    const track = network.trackFor(path);
    expect(Math.max(...track.map((p) => p.ele))).toBeCloseTo(1600, 0);
  });
});
