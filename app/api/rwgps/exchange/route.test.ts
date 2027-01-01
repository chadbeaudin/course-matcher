/** @jest-environment node */
import type { NextRequest } from 'next/server';
import { POST } from './route';

function makeRequest(body: unknown, stateCookie?: string): NextRequest {
  return {
    url: 'https://example.com/api/rwgps/exchange',
    headers: new Headers(),
    cookies: { get: (name: string) => (name === 'rwgps_oauth_state' && stateCookie ? { value: stateCookie } : undefined) },
    json: async () => body,
  } as unknown as NextRequest;
}

describe('POST /api/rwgps/exchange', () => {
  const originalClientId = process.env.RWGPS_OAUTH_CLIENT_ID;
  const originalSecret = process.env.RWGPS_OAUTH_CLIENT_SECRET;

  beforeEach(() => {
    process.env.RWGPS_OAUTH_CLIENT_ID = 'client-123';
    process.env.RWGPS_OAUTH_CLIENT_SECRET = 'secret-456';
    global.fetch = jest.fn();
  });

  afterEach(() => {
    if (originalClientId === undefined) delete process.env.RWGPS_OAUTH_CLIENT_ID;
    else process.env.RWGPS_OAUTH_CLIENT_ID = originalClientId;
    if (originalSecret === undefined) delete process.env.RWGPS_OAUTH_CLIENT_SECRET;
    else process.env.RWGPS_OAUTH_CLIENT_SECRET = originalSecret;
  });

  it('rejects requests whose state does not match the HttpOnly cookie', async () => {
    const res = await POST(makeRequest({ code: 'abc', state: 'wrong' }, 'expected'));
    expect(res.status).toBe(400);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('exchanges the code when state matches and clears the state cookie', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ access_token: 'tok-999' }),
    });

    const res = await POST(makeRequest({ code: 'abc', state: 'state-xyz' }, 'state-xyz'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ access_token: 'tok-999' });
    expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
  });

  it('hides upstream error details on failure', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ error_description: 'internal secret debug info' }),
    });

    const res = await POST(makeRequest({ code: 'abc', state: 'state-xyz' }, 'state-xyz'));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'RideWithGPS OAuth failed' });
  });
});
