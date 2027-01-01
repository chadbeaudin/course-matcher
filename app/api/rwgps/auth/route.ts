import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

function resolveBaseUrl(req: Request): string {
  if (process.env.NEXT_PUBLIC_BASE_URL) return process.env.NEXT_PUBLIC_BASE_URL;
  const parsed = new URL(req.url);
  const forwardedProto = req.headers.get('x-forwarded-proto');
  const proto = forwardedProto === 'https' || forwardedProto === 'http' ? forwardedProto : parsed.protocol.replace(':', '');
  return `${proto}://${parsed.host}`;
}

export async function GET(req: Request) {
  const clientId = process.env.RWGPS_OAUTH_CLIENT_ID;
  if (!clientId) {
    return NextResponse.json({ error: 'RideWithGPS OAuth client ID not configured on server.' }, { status: 500 });
  }

  const redirectUri = `${resolveBaseUrl(req)}/rwgps-auth`;
  const state = crypto.randomUUID();
  const authorizeUrl = `https://ridewithgps.com/oauth/authorize?client_id=${encodeURIComponent(clientId)}&response_type=code&redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}`;

  const response = NextResponse.redirect(authorizeUrl);
  response.cookies.set('rwgps_oauth_state', state, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: 600,
    path: '/',
  });
  return response;
}
