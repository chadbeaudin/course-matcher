/** @jest-environment node */
import { GET } from './route';

describe('GET /api/rwgps/auth', () => {
  const originalClientId = process.env.RWGPS_OAUTH_CLIENT_ID;

  beforeEach(() => {
    process.env.RWGPS_OAUTH_CLIENT_ID = 'client-123';
  });

  afterEach(() => {
    if (originalClientId === undefined) delete process.env.RWGPS_OAUTH_CLIENT_ID;
    else process.env.RWGPS_OAUTH_CLIENT_ID = originalClientId;
  });

  it('redirects to RideWithGPS and stores state in an HttpOnly cookie', async () => {
    const res = await GET(new Request('https://example.com/api/rwgps/auth'));
    expect(res.status).toBe(307);
    const location = res.headers.get('location') ?? '';
    expect(location).toContain('https://ridewithgps.com/oauth/authorize');
    expect(location).toContain('client_id=client-123');
    const cookie = res.headers.get('set-cookie') ?? '';
    expect(cookie).toContain('rwgps_oauth_state=');
    expect(cookie.toLowerCase()).toContain('httponly');
    expect(cookie.toLowerCase()).toContain('samesite=lax');
  });
});
