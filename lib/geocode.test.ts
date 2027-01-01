import { searchPlaces } from './geocode';

describe('searchPlaces', () => {
  it('returns each distinct place once, with numeric coordinates', async () => {
    const station = { lat: '39.75', lon: '-105.00', display_name: 'Union Station, Denver' };
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => [station, { ...station, lat: '39.76' }] });

    await expect(searchPlaces('union station & co')).resolves.toEqual([
      { lat: 39.75, lon: -105, name: 'Union Station, Denver' },
    ]);
    expect((global.fetch as jest.Mock).mock.calls[0][0]).toContain('q=union+station+%26+co');
  });
});
