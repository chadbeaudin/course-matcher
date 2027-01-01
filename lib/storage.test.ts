import { loadPreferences, savePreferences, saveSession, takeSession } from './storage';

describe('storage', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  it('returns null instead of throwing on corrupt JSON or invalid shapes', () => {
    localStorage.setItem('course-matcher:preferences', '{bad json');
    sessionStorage.setItem('course-matcher:session', '{bad json');
    expect(loadPreferences()).toBeNull();
    expect(takeSession()).toBeNull();

    localStorage.setItem('course-matcher:preferences', JSON.stringify({ rideType: 'boat', start: null }));
    expect(loadPreferences()).toBeNull();
  });

  it('ignores storage quota errors without throwing', () => {
    const spy = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError');
    });
    expect(() => savePreferences({ start: { lat: 40, lon: -105 }, rideType: 'road' })).not.toThrow();
    expect(() =>
      saveSession({
        race: { name: 'r', stats: { profile: [], distanceKm: 0, elevationGainM: 0, climbSegments: [] } },
        candidates: [],
        selectedIndex: 0,
      })
    ).not.toThrow();
    spy.mockRestore();
  });
});
