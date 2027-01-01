import { fetchOsmWays, clearOverpassCache } from './overpass';

const BBOX = { south: 40.0, west: -105.01, north: 40.01, east: -105.0 };

const WAY_ELEMENT = {
  type: 'way',
  id: 1,
  nodes: [10, 11],
  geometry: [
    { lat: 40.0, lon: -105.0 },
    { lat: 40.001, lon: -105.0 },
  ],
  tags: { highway: 'residential' },
};

function mockOk(elements: unknown[]) {
  (global.fetch as jest.Mock).mockResolvedValue({ ok: true, json: async () => ({ elements }) });
}

AbortSignal.timeout ??= () => new AbortController().signal;

describe('fetchOsmWays', () => {
  beforeEach(() => {
    clearOverpassCache();
    global.fetch = jest.fn();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('posts an Overpass query for the bbox and returns parsed ways', async () => {
    mockOk([WAY_ELEMENT]);

    const ways = await fetchOsmWays(BBOX);

    expect(ways).toEqual([
      { id: 1, nodes: [10, 11], geometry: WAY_ELEMENT.geometry, tags: { highway: 'residential' } },
    ]);

    const [, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(init.method).toBe('POST');
    const query = decodeURIComponent(init.body.replace('data=', ''));
    expect(query).toContain('out geom');
    expect(query).not.toContain('motorway');
  });

  it('drops nodes and ways lacking geometry', async () => {
    mockOk([
      WAY_ELEMENT,
      { type: 'node', id: 10, lat: 40.0, lon: -105.0 },
      { type: 'way', id: 2, nodes: [1, 2] },
    ]);

    const ways = await fetchOsmWays(BBOX);
    expect(ways).toHaveLength(1);
    expect(ways[0].id).toBe(1);
  });

  it('serves a repeat request for the same tile from cache', async () => {
    mockOk([WAY_ELEMENT]);

    await fetchOsmWays(BBOX);
    await fetchOsmWays(BBOX);

    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('falls back to the public server when the configured one fails', async () => {
    jest.resetModules();
    process.env.OVERPASS_URL = 'https://self-hosted.example/api/interpreter';
    const overpass = await import('./overpass');
    (global.fetch as jest.Mock)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ ok: true, json: async () => ({ elements: [WAY_ELEMENT] }) });

    await expect(overpass.fetchOsmWays(BBOX)).resolves.toHaveLength(1);
    expect((global.fetch as jest.Mock).mock.calls.map(([url]) => new URL(url).host)).toEqual([
      'self-hosted.example',
      'overpass-api.de',
    ]);
    delete process.env.OVERPASS_URL;
  });

  it('reports road data as unavailable when every server fails, and does not cache the failure', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({ ok: false, status: 504 });
    await expect(fetchOsmWays(BBOX)).rejects.toThrow('Road data is unavailable');

    mockOk([WAY_ELEMENT]);
    await expect(fetchOsmWays(BBOX)).resolves.toHaveLength(1);
  });

  it('rejects partial results from a query that timed out server-side', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ elements: [WAY_ELEMENT], remark: 'runtime error: Query timed out' }),
    });
    await expect(fetchOsmWays(BBOX)).rejects.toThrow('Road data is unavailable');
  });

  it('reuses a cached superset area and coalesces concurrent identical lookups', async () => {
    let resolveFetch!: (value: unknown) => void;
    (global.fetch as jest.Mock).mockImplementation(
      () => new Promise((resolve) => (resolveFetch = resolve))
    );

    const larger = { south: 39.98, west: -105.03, north: 40.03, east: -104.98 };
    const p1 = fetchOsmWays(larger);
    const p2 = fetchOsmWays(larger);
    resolveFetch({ ok: true, json: async () => ({ elements: [WAY_ELEMENT] }) });

    await Promise.all([p1, p2]);
    await fetchOsmWays(BBOX);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('aborts the in-flight Overpass fetch when the caller cancels and does not log hostnames', async () => {
    const controller = new AbortController();
    let passedSignal: AbortSignal | undefined;
    (global.fetch as jest.Mock).mockImplementation((_url: string, init: RequestInit) => {
      passedSignal = init.signal ?? undefined;
      return new Promise((_resolve, reject) => {
        passedSignal?.addEventListener('abort', () => reject(new Error('Aborted')));
      });
    });

    const pending = fetchOsmWays(BBOX, controller.signal);
    controller.abort();
    await expect(pending).rejects.toBeDefined();
    expect(passedSignal?.aborted).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const logged = (console.error as jest.Mock).mock.calls.flat().join(' ');
    expect(logged).not.toContain('overpass-api.de');
  });
});
