const points = [
  { lat: 40.0, lon: -105.0 },
  { lat: 40.001, lon: -105.001 },
];

describe('self-hosted elevation provider', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.resetModules();
    global.fetch = jest.fn();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('is preferred over the public providers when OPENTOPODATA_URL is set', async () => {
    process.env.OPENTOPODATA_URL = 'http://nas.local:5000';
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ results: [{ elevation: 10 }, { elevation: 20 }] }),
    });

    const { fetchElevations } = await import('./elevation');
    const result = await fetchElevations(points);

    expect(result).toEqual([10, 20]);
    const url = (global.fetch as jest.Mock).mock.calls[0][0];
    expect(url).toContain('http://nas.local:5000/v1/copernicus90');
  });

  it('uses OPENTOPODATA_DATASET to name the dataset when given', async () => {
    process.env.OPENTOPODATA_URL = 'http://nas.local:5000';
    process.env.OPENTOPODATA_DATASET = 'glo90';
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ results: [{ elevation: 10 }, { elevation: 20 }] }),
    });

    const { fetchElevations } = await import('./elevation');
    await fetchElevations(points);

    const url = (global.fetch as jest.Mock).mock.calls[0][0];
    expect(url).toContain('/v1/glo90');
  });

  it('falls back to the public providers when the self-hosted instance fails', async () => {
    process.env.OPENTOPODATA_URL = 'http://nas.local:5000';
    (global.fetch as jest.Mock)
      .mockRejectedValueOnce(new Error('connection refused'))
      .mockRejectedValueOnce(new Error('connection refused'))
      .mockRejectedValueOnce(new Error('connection refused'))
      .mockResolvedValueOnce({ ok: true, json: async () => ({ results: [{ elevation: 10 }, { elevation: 20 }] }) });

    const { fetchElevations } = await import('./elevation');
    const result = await fetchElevations(points);

    expect(result).toEqual([10, 20]);
    const lastCallUrl = (global.fetch as jest.Mock).mock.calls.at(-1)![0];
    expect(lastCallUrl).toContain('api.opentopodata.org');
  }, 10000);

  it('is not used when OPENTOPODATA_URL is unset', async () => {
    delete process.env.OPENTOPODATA_URL;
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ results: [{ elevation: 10 }, { elevation: 20 }] }),
    });

    const { fetchElevations } = await import('./elevation');
    await fetchElevations(points);

    const url = (global.fetch as jest.Mock).mock.calls[0][0];
    expect(url).toContain('api.opentopodata.org');
  });
});
