'use client';

import { useEffect, useState } from 'react';
import type { TrackPoint } from '@/lib/gpx';
import RouteNameDialog from './RouteNameDialog';
import RwgpsConnectDialog from './RwgpsConnectDialog';
import RwgpsSuccessDialog from './RwgpsSuccessDialog';

/** The "send to RideWithGPS" flow: connect the account if needed, confirm a name, upload. */
export function useRwgpsExport({ points, defaultName }: { points: TrackPoint[] | null; defaultName: string }) {
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [step, setStep] = useState<'idle' | 'connect' | 'name' | 'sending'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [routeUrl, setRouteUrl] = useState<string | null>(null);

  useEffect(() => {
    try {
      const saved = localStorage.getItem('rwgps_settings');
      const token = saved ? JSON.parse(saved)?.accessToken : null;
      setAccessToken(typeof token === 'string' && token.length > 0 ? token : null);
    } catch {
      setAccessToken(null);
    }
  }, []);

  async function upload(name: string) {
    setStep('sending');
    setError(null);
    try {
      const res = await fetch('/api/export/rwgps', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ points, name, accessToken }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'RideWithGPS upload failed');
      setRouteUrl(data.routeUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'RideWithGPS upload failed');
    } finally {
      setStep('idle');
    }
  }

  return {
    start: () => setStep(accessToken ? 'name' : 'connect'),
    isSending: step === 'sending',
    isConnecting: step === 'connect',
    error,
    dialogs: (
      <>
        <RwgpsConnectDialog isOpen={step === 'connect'} onClose={() => setStep('idle')} />
        <RouteNameDialog
          isOpen={step === 'name'}
          initialName={defaultName}
          onClose={() => setStep('idle')}
          onConfirm={upload}
        />
        {routeUrl && <RwgpsSuccessDialog routeUrl={routeUrl} onClose={() => setRouteUrl(null)} />}
      </>
    ),
  };
}
