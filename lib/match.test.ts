import { compareRides, scoreMatch, signatureOfProfile } from './match';

/** A 40 km ride sampled every 50 m. */
function ride(elevation: (km: number) => number, distanceKm = 40) {
  const count = Math.round(distanceKm / 0.05);
  return signatureOfProfile(
    Array.from({ length: count + 1 }, (_, i) => {
      const km = (i / count) * distanceKm;
      return { distanceKm: km, elevationM: elevation(km) };
    })
  );
}

const rolling = (km: number) => 100 * Math.sin((km / 40) * 2 * Math.PI * 4);
const arch = (km: number) => 400 * Math.sin((km / 40) * Math.PI);

describe('compareRides', () => {
  it('scores a ride against itself as a perfect match', () => {
    const race = ride(rolling);
    expect(scoreMatch(compareRides(race, race))).toEqual({
      overall: 100, distance: 100, climbing: 100, steepness: 100, shape: 100,
    });
  });

  it('ignores the altitude the ride happens at', () => {
    expect(scoreMatch(compareRides(ride(rolling), ride((km) => 1600 + rolling(km)))).overall).toBe(100);
  });

  it('marks a shorter route as negative distance error', () => {
    expect(compareRides(ride(rolling), ride(rolling, 30)).distance).toBeCloseTo(-0.25, 5);
  });

  it('scores an inverted profile as 0% hill placement while keeping an uncapped gradient', () => {
    const peak = ride(arch);
    const valley = ride((km) => -arch(km));
    const flat = ride(() => 0);

    const inverted = compareRides(peak, valley);
    const uncorrelated = compareRides(peak, flat);
    expect(scoreMatch(inverted).shape).toBe(0);
    expect(inverted.shape).toBeCloseTo(2, 2);
    expect(uncorrelated.shape).toBe(1);
    expect(inverted.shape).toBeGreaterThan(uncorrelated.shape);
  });

  it('scores partial profile matches proportionally instead of pegging at 0%', () => {
    const race = ride((km) => Math.sin((km / 40) * 2 * Math.PI) * 200);
    // Shifted by 1/6 of a cycle: correlation cos(60 deg) = 0.5 -> 50% placement.
    const shifted = ride((km) => Math.sin(((km / 40) + 1 / 6) * 2 * Math.PI) * 200);
    const errors = compareRides(race, shifted);
    expect(scoreMatch(errors).shape).toBeCloseTo(50, -1);
  });

  it('notices when equal gain comes from steeper, shorter climbs', () => {
    const steep = ride((km) => (km % 10 < 1 ? 200 * (km % 10) : km % 10 < 2 ? 200 * (2 - (km % 10)) : 0));
    const errors = compareRides(ride(rolling), steep);
    expect(errors.climbing).toBeLessThan(0.1);
    expect(errors.steepness).toBeGreaterThan(0.4);
  });

  it('compares a point-to-point race by its hills, not its net descent', () => {
    expect(compareRides(ride((km) => rolling(km) - km * 10), ride(rolling)).shape).toBeLessThan(0.05);
  });

  it('stays finite for a completely flat race', () => {
    expect(scoreMatch(compareRides(ride(() => 0), ride(() => 0))).overall).toBe(100);
  });

  it('weights elevation profile placement heavily in overall score', () => {
    const perfectProfile = scoreMatch({ distance: 0, climbing: 0, steepness: 0, shape: 0 }).overall;
    const wrongProfile = scoreMatch({ distance: 0, climbing: 0, steepness: 0, shape: 1 }).overall;
    expect(perfectProfile - wrongProfile).toBe(30);
  });
});
