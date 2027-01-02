'use client';

import { useCallback, useState } from 'react';
import type { TrackPoint } from '@/lib/gpx';
import RouteNameDialog from './RouteNameDialog';
import RwgpsConnectDialog from './RwgpsConnectDialog';
import RwgpsSuccessDialog from './RwgpsSuccessDialog';

function readStoredAccessToken(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const saved = localStorage.getItem('rwgps_settings');
    const token = saved ? JSON.parse(saved)?.accessToken : null;
    return typeof token === 'string' && token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

export function useRwgpsExport({ points, defaultName }: { points: TrackPoint[] | null; defaultName: string }) {
  const [accessToken] = useState<string | null>(readStoredAccessToken);
  const [step, setStep] = useState<'idle' | 'connect' | 'name' | 'sending'>('idle');
  const [error, setError] = useState<string | null>(null);
  const [routeUrl, setRouteUrl] = useState<string | null>(null);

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

  const resumeIfConnected = useCallback(() => {
    if (readStoredAccessToken()) setStep('name');
  }, []);

  return {
    start: () => setStep(accessToken ? 'name' : 'connect'),
    resumeIfConnected,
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
