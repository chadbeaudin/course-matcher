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
const singleClimbAt = (startKm: number) => (km: number) => {
  if (km < startKm || km > startKm + 6) return 0;
  const x = km - startKm;
  return x <= 3 ? x * 100 : (6 - x) * 100;
};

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

  it('only marks down hill placement when the same hills come in a different part of the ride', () => {
    const early = ride(singleClimbAt(2));
    const late = ride(singleClimbAt(32));
    const errors = compareRides(early, late);
    expect(errors.climbing).toBeCloseTo(0, 1);
    expect(errors.steepness).toBeLessThan(0.05);
    expect(scoreMatch(errors).shape).toBe(0);
  });

  it('gives partial placement credit and a smooth gradient as climbs move closer', () => {
    const race = ride(singleClimbAt(4));
    const shiftedSlightly = compareRides(race, ride(singleClimbAt(8)));
    const shiftedMid = compareRides(race, ride(singleClimbAt(20)));
    const shiftedFar = compareRides(race, ride(singleClimbAt(32)));

    expect(scoreMatch(shiftedSlightly).shape).toBeGreaterThan(60);
    expect(scoreMatch(shiftedSlightly).shape).toBeLessThan(95);
    expect(shiftedSlightly.shape).toBeLessThan(shiftedMid.shape);
    expect(shiftedMid.shape).toBeLessThan(shiftedFar.shape);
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
});
