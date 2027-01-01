/** @jest-environment node */
import type { NextRequest } from 'next/server';
import { GET } from './route';

function makeRequest(query: string): NextRequest {
  return { nextUrl: new URL(`http://localhost/api/geocode?q=${encodeURIComponent(query)}`) } as unknown as NextRequest;
}

describe('GET /api/geocode', () => {
  beforeEach(() => {
    global.fetch = jest.fn();
  });

  it('rejects empty or overly long queries', async () => {
    expect((await GET(makeRequest('   '))).status).toBe(400);
    expect((await GET(makeRequest('a'.repeat(201)))).status).toBe(400);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('proxies to Nominatim with a User-Agent and deduplicates valid places', async () => {
    const station = { lat: '39.75', lon: '-105.00', display_name: 'Union Station, Denver' };
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => [station, { ...station, lat: '39.76' }, { lat: 'bad', lon: '-105', display_name: 'Broken' }],
    });

    const res = await GET(makeRequest('union station & co'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([{ lat: 39.75, lon: -105, name: 'Union Station, Denver' }]);

    const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(url).toContain('nominatim.openstreetmap.org/search');
    expect(url).toContain('q=union+station+%26+co');
    expect(init.headers['User-Agent']).toContain('course-matcher');
  });

  it('returns 502 when Nominatim fails', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({ ok: false, status: 429 });
    expect((await GET(makeRequest('Boulder'))).status).toBe(502);
  });
});
