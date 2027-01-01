import {
  parseGpx,
  buildGpxCourse,
  computeElevationProfile,
  computeRouteStats,
  resampleProfile,
  segmentClimbs,
  type ProfilePoint,
  type TrackPoint,
} from './gpx';
import { SAMPLE_GPX } from './testFixtures';

describe('parseGpx', () => {
  it('parses track points with lat/lon/elevation', () => {
    const points = parseGpx(SAMPLE_GPX);
    expect(points).toHaveLength(19);
    expect(points[0]).toEqual({ lat: 40.0, lon: -105.0, ele: 1500 });
  });

  it('throws on malformed GPX', () => {
    expect(() => parseGpx('<not-gpx>')).toThrow();
  });

  it('explains when the file has no elevation', () => {
    const gpx = '<gpx><trk><trkseg><trkpt lat="40" lon="-105"/><trkpt lat="40.1" lon="-105"/></trkseg></trk></gpx>';
    expect(() => parseGpx(gpx)).toThrow('no elevation data');
  });

  it('uses only the track when a file also contains the same course as a route', () => {
    const point = (tag: string) => `<${tag} lat="40" lon="-105"><ele>1500</ele></${tag}>`;
    const gpx = `<gpx><rte>${point('rtept')}</rte><trk><trkseg>${point('trkpt')}</trkseg></trk></gpx>`;
    expect(parseGpx(gpx)).toHaveLength(1);
  });

  it('throws when there are no track points', () => {
    expect(() => parseGpx('<gpx></gpx>')).toThrow('No track points found in GPX file');
  });

  it('rejects non-finite or out-of-range coordinates', () => {
    const badLat = '<gpx><trk><trkseg><trkpt lat="abc" lon="-105"><ele>1500</ele></trkpt></trkseg></trk></gpx>';
    const outOfRange = '<gpx><trk><trkseg><trkpt lat="95" lon="-105"><ele>1500</ele></trkpt></trkseg></trk></gpx>';
    expect(() => parseGpx(badLat)).toThrow('Invalid coordinates');
    expect(() => parseGpx(outOfRange)).toThrow('Invalid coordinates');
  });
});

describe('computeRouteStats', () => {
  it('computes distance, elevation gain/loss, and climb segments', () => {
    const stats = computeRouteStats(parseGpx(SAMPLE_GPX));

    expect(stats.distanceKm).toBeCloseTo(3.59, 1);
    expect(stats.elevationGainM).toBeGreaterThan(240);
    expect(stats.elevationGainM).toBeLessThan(310);
    expect(stats.climbSegments).toHaveLength(2);
    expect(stats.profile[0].distanceKm).toBe(0);
  });

  it('measures the same gain however densely the track was recorded', () => {
    const track = (points: number): TrackPoint[] =>
      Array.from({ length: points }, (_, i) => {
        const km = (10 * i) / (points - 1);
        // The dense track also carries the jitter a once-a-second recording has.
        const jitter = points > 1000 ? (i % 2) * 0.8 : 0;
        return { lat: 40 + km / 111.195, lon: -105, ele: 1500 + 100 * Math.sin(km * 1.5) + jitter };
      });
    const sparse = computeRouteStats(track(200)).elevationGainM;
    const dense = computeRouteStats(track(8000)).elevationGainM;

    expect(Math.abs(dense - sparse) / sparse).toBeLessThan(0.03);
  });

  it('returns zero distance and gain for a single point', () => {
    const stats = computeRouteStats([{ lat: 40, lon: -105, ele: 1500 }]);
    expect(stats.distanceKm).toBe(0);
    expect(stats.elevationGainM).toBe(0);
    expect(stats.climbSegments).toHaveLength(0);
  });

  it('computeElevationProfile produces the same profile as computeRouteStats', () => {
    const points = parseGpx(SAMPLE_GPX);
    expect(computeElevationProfile(points)).toEqual(computeRouteStats(points).profile);
  });
});

describe('resampleProfile', () => {
  const profile: ProfilePoint[] = [
    { distanceKm: 0, elevationM: 100, lat: 40, lon: -105 },
    { distanceKm: 1, elevationM: 200, lat: 41, lon: -105 },
    { distanceKm: 2, elevationM: 100, lat: 42, lon: -105 },
  ];

  it('interpolates elevation and position at each bin distance', () => {
    const result = resampleProfile(profile, [0, 0.5, 1, 1.5, 2]);
    expect(result.map((p) => p?.elevationM)).toEqual([100, 150, 200, 150, 100]);
    expect(result.map((p) => p?.lat)).toEqual([40, 40.5, 41, 41.5, 42]);
  });

  it('returns null past the profile\'s own total distance', () => {
    expect(resampleProfile(profile, [2.5, 3])).toEqual([null, null]);
  });

  it('returns all nulls for an empty profile', () => {
    expect(resampleProfile([], [0, 1])).toEqual([null, null]);
  });
});

describe('segmentClimbs', () => {
  // [distanceKm, elevationM] corners, filled in every 50 m.
  function profileThrough(corners: [number, number][]): ProfilePoint[] {
    const total = corners[corners.length - 1][0];
    const points = corners.map(([distanceKm, elevationM]) => ({ distanceKm, elevationM, lat: 40, lon: -105 }));
    const bins = Array.from({ length: Math.round(total / 0.05) + 1 }, (_, i) => Math.min(total, i * 0.05));
    return resampleProfile(points, bins).map((p) => p!);
  }

  it('finds each separate climb with its length and grade', () => {
    const climbs = segmentClimbs(profileThrough([[0, 0], [1, 60], [3, 0], [4, 60], [6, 0]]));
    expect(climbs).toHaveLength(2);
    expect(climbs[0].elevationGainM).toBeGreaterThan(45);
    expect(climbs[0].gradePercent).toBeGreaterThan(3);
    expect(climbs[1].startDistanceKm).toBeGreaterThan(2.4);
  });

  it('treats a climb with a brief flat spot as one climb', () => {
    expect(segmentClimbs(profileThrough([[0, 0], [1, 60], [1.3, 58], [2.3, 118], [5, 0]]))).toHaveLength(1);
  });

  it('ignores bumps too small to count', () => {
    expect(segmentClimbs(profileThrough([[0, 0], [0.3, 8], [2, 0]]))).toHaveLength(0);
  });
});

describe('buildGpxCourse', () => {
  const points: TrackPoint[] = [
    { lat: 40.0, lon: -105.0, ele: 1500 },
    { lat: 40.001, lon: -105.001, ele: 1510 },
  ];

  it('round-trips through parseGpx to the same points', () => {
    const gpx = buildGpxCourse(points, 'Test Route');
    expect(parseGpx(gpx)).toEqual(points);
  });

  it('escapes special characters in the route name', () => {
    const gpx = buildGpxCourse(points, 'Ride & <Climb>');
    expect(gpx).toContain('Ride &amp; &lt;Climb&gt;');
    expect(gpx).not.toContain('<Climb>');
  });
});
