import { timingSafeEqual } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';

function resolveBaseUrl(req: Request): string {
  if (process.env.NEXT_PUBLIC_BASE_URL) return process.env.NEXT_PUBLIC_BASE_URL;
  const parsed = new URL(req.url);
  const forwardedProto = req.headers.get('x-forwarded-proto');
  const proto = forwardedProto === 'https' || forwardedProto === 'http' ? forwardedProto : parsed.protocol.replace(':', '');
  return `${proto}://${parsed.host}`;
}

function statesMatch(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function clearStateCookie(response: NextResponse): NextResponse {
  response.cookies.set('rwgps_oauth_state', '', {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: 0,
    path: '/',
  });
  return response;
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    const code = typeof body?.code === 'string' ? body.code : '';
    const state = typeof body?.state === 'string' ? body.state : '';

    const clientId = process.env.RWGPS_OAUTH_CLIENT_ID;
    const clientSecret = process.env.RWGPS_OAUTH_CLIENT_SECRET;

    if (!clientId || !clientSecret || !code) {
      return NextResponse.json({ error: 'Missing required parameters or server configuration' }, { status: 400 });
    }

    const stateCookie = req.cookies.get('rwgps_oauth_state')?.value;
    if (!statesMatch(state, stateCookie)) {
      return clearStateCookie(NextResponse.json({ error: 'Invalid OAuth state parameter' }, { status: 400 }));
    }

    const redirectUri = `${resolveBaseUrl(req)}/rwgps-auth`;
    const params = new URLSearchParams();
    params.append('grant_type', 'authorization_code');
    params.append('code', code);
    params.append('client_id', clientId);
    params.append('client_secret', clientSecret);
    params.append('redirect_uri', redirectUri);

    const response = await fetch('https://ridewithgps.com/oauth/token.json', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });

    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.access_token) {
      return clearStateCookie(NextResponse.json({ error: 'RideWithGPS OAuth failed' }, { status: response.ok ? 502 : response.status }));
    }

    return clearStateCookie(NextResponse.json({ access_token: data.access_token }));
  } catch {
    return NextResponse.json({ error: 'RideWithGPS OAuth exchange failed' }, { status: 500 });
  }
}
