import { searchPlaces } from './geocode';

describe('searchPlaces', () => {
  it('queries the geocode proxy and returns valid places', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => [
        { lat: 39.75, lon: -105, name: 'Union Station, Denver' },
        { lat: NaN, lon: -105, name: 'Invalid' },
      ],
    });

    await expect(searchPlaces('union station & co')).resolves.toEqual([
      { lat: 39.75, lon: -105, name: 'Union Station, Denver' },
    ]);
    expect((global.fetch as jest.Mock).mock.calls[0][0]).toBe('/api/geocode?q=union+station+%26+co');
  });
});
