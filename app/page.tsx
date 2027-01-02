'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import ElevationProfileChart, { computeElevationDomainM, relativeToStart } from '@/components/ElevationProfileChart';
import GenerateStatus from '@/components/GenerateStatus';
import RacePicker from '@/components/RacePicker';
import RouteResults from '@/components/RouteResults';
import StartPicker from '@/components/StartPicker';
import { Button, ErrorMessage, formatAppVersion, SegmentedControl, ThemeToggle } from '@/components/controls';
import { useRwgpsExport } from '@/components/useRwgpsExport';
import { requestRoutes } from '@/lib/generateClient';
import type { LatLon } from '@/lib/geo';
import { buildGpxCourse, computeElevationProfile } from '@/lib/gpx';
import type { RideType } from '@/lib/roadNetwork';
import type { GenerateProgress, RouteCandidate } from '@/lib/routeGenerator';
import { loadPreferences, savePreferences, saveSession, takeSession, type Race } from '@/lib/storage';
import { applyTheme, detectDefaultTheme, loadStoredTheme, storeTheme, type Theme } from '@/lib/theme';
import {
  detectDefaultUnitSystem,
  distanceUnitLabel,
  loadStoredUnitSystem,
  miToKm,
  storeUnitSystem,
  type UnitSystem,
} from '@/lib/units';

const MapView = dynamic(() => import('@/components/Map'), {
  ssr: false,
  loading: () => (
    <div className="flex h-full items-center justify-center text-sm text-gray-500 dark:text-gray-400">
      Loading map…
    </div>
  ),
});

const DEFAULT_MAP_CENTER: [number, number] = [39.7392, -104.9903];
const DEFAULT_ZOOM = 9;
const START_ZOOM = 13;

const ROAD_OPTIONS: { value: RideType; label: string; description: string }[] = [
  { value: 'road', label: 'Mostly paved', description: 'Stays on pavement wherever it can.' },
  { value: 'mixed', label: 'Any mix', description: 'Uses paved and gravel roads equally.' },
  { value: 'gravel', label: 'Mostly gravel', description: 'Seeks out gravel, using pavement to connect it.' },
];

export default function Home() {
  const [unitSystem, setUnitSystem] = useState<UnitSystem>('metric');
  const [theme, setTheme] = useState<Theme>('light');

  const [race, setRace] = useState<Race | null>(null);
  const [start, setStart] = useState<LatLon | null>(null);
  const [rideType, setRideType] = useState<RideType>('road');
  const [approachInput, setApproachInput] = useState('0');

  const [progress, setProgress] = useState<GenerateProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<RouteCandidate[] | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const request = useRef<AbortController | null>(null);
  const seed = useRef(1);

  const [chartPoint, setChartPoint] = useState<LatLon | null>(null);
  const [mapPoint, setMapPoint] = useState<LatLon | null>(null);

  const defaultRouteName = race ? `Training route for ${race.name}` : '';
  const selected = candidates?.[selectedIndex] ?? null;
  const rwgps = useRwgpsExport({ points: selected?.points ?? null, defaultName: defaultRouteName });
  const { resumeIfConnected } = rwgps;

  useEffect(() => {
    // Hydrate browser-only preferences and one-time session after SSR so server and initial client HTML match.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setUnitSystem(loadStoredUnitSystem() ?? detectDefaultUnitSystem());
    setTheme(loadStoredTheme() ?? detectDefaultTheme());

    const preferences = loadPreferences();
    if (preferences) {
      setStart(preferences.start);
      setRideType(preferences.rideType);
    }
    const session = takeSession();
    if (session) {
      setRace(session.race);
      setCandidates(session.candidates);
      setSelectedIndex(session.selectedIndex);
      resumeIfConnected();
    }
    return () => request.current?.abort();
  }, [resumeIfConnected]);

  useEffect(() => {
    // Connecting leaves this page, so keep the results to come back to.
    if (rwgps.isConnecting && race && candidates) saveSession({ race, candidates, selectedIndex });
  }, [rwgps.isConnecting, race, candidates, selectedIndex]);

  const handleStartChange = useCallback(
    (next: LatLon) => {
      setStart(next);
      savePreferences({ start: next, rideType });
    },
    [rideType]
  );

  const handleMapStartChange = useCallback(
    (lat: number, lon: number) => handleStartChange({ lat, lon }),
    [handleStartChange]
  );

  function handleRideTypeChange(next: RideType) {
    setRideType(next);
    savePreferences({ start, rideType: next });
  }

  function handleThemeToggle() {
    const next: Theme = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    storeTheme(next);
    applyTheme(next);
  }

  async function findRoutes() {
    if (!race || !start) return;
    const controller = new AbortController();
    request.current = controller;
    setError(null);
    setProgress({ stage: 'roads' });

    const approach = Math.max(0, parseFloat(approachInput) || 0);
    try {
      const routes = await requestRoutes(
        {
          startLat: start.lat,
          startLon: start.lon,
          raceProfile: race.stats.profile.map(({ distanceKm, elevationM }) => ({ distanceKm, elevationM })),
          rideType,
          approachDistanceKm: unitSystem === 'imperial' ? miToKm(approach) : approach,
          seed: seed.current++,
        },
        { onProgress: setProgress, signal: controller.signal }
      );
      setCandidates(routes);
      setSelectedIndex(0);
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : 'Route generation failed');
    } finally {
      setProgress(null);
    }
  }

  function downloadSelected() {
    if (!selected || !race) return;
    const url = URL.createObjectURL(
      new Blob([buildGpxCourse(selected.points, defaultRouteName)], { type: 'application/gpx+xml' })
    );
    const link = document.createElement('a');
    link.href = url;
    link.download = `${defaultRouteName}.gpx`;
    link.click();
    URL.revokeObjectURL(url);
  }

  const routeOptions = useMemo(
    () =>
      (candidates ?? []).map(({ points, matchedRange }, id) => ({
        id,
        points: points.map((p): [number, number] => [p.lat, p.lon]),
        matchedRange,
      })),
    [candidates]
  );
  const raceProfile = useMemo(() => (race ? relativeToStart(race.stats.profile) : null), [race]);
  const routeProfiles = useMemo(
    () =>
      (candidates ?? []).map(({ points, matchedRange }) =>
        relativeToStart(computeElevationProfile(points.slice(matchedRange.start, matchedRange.end)))
      ),
    [candidates]
  );
  const elevationDomainM = useMemo(
    () => (raceProfile ? computeElevationDomainM([raceProfile, ...routeProfiles]) : undefined),
    [raceProfile, routeProfiles]
  );

  const missing = !race ? 'Add your race to get started.' : !start ? 'Choose where you want to start.' : null;

  const appVersion = formatAppVersion(process.env.NEXT_PUBLIC_APP_VERSION);

  return (
    <div className="flex min-h-screen flex-col md:h-screen md:flex-row">
      <aside className="order-2 flex flex-col border-gray-200 md:order-1 md:w-96 md:shrink-0 md:border-r dark:border-gray-800">
        <header className="flex items-center justify-between gap-2 border-b border-gray-200 px-4 py-3 dark:border-gray-800">
          <div className="flex items-baseline gap-2">
            <h1 className="text-base font-semibold">course-matcher</h1>
            {appVersion && (
              <span aria-label="App version" className="text-xs tabular-nums text-gray-500 dark:text-gray-400">
                {appVersion}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <SegmentedControl
              label="Units"
              options={[
                { value: 'metric', label: 'km' },
                { value: 'imperial', label: 'mi' },
              ]}
              value={unitSystem}
              onChange={(system) => {
                setUnitSystem(system);
                storeUnitSystem(system);
              }}
            />
            <ThemeToggle theme={theme} onToggle={handleThemeToggle} />
          </div>
        </header>

        <div className="flex-1 space-y-6 px-4 py-4 md:overflow-y-auto">
          {race && candidates ? (
            <RouteResults
              race={race}
              candidates={candidates}
              selectedIndex={selectedIndex}
              unitSystem={unitSystem}
              onSelect={setSelectedIndex}
              onDownload={downloadSelected}
              onSendToRwgps={rwgps.start}
              isSending={rwgps.isSending}
              sendError={rwgps.error}
            />
          ) : (
            <>
              <p className="text-sm text-gray-600 dark:text-gray-400">
                Upload a race course, pick any starting point, and get a route there with similar distance and climbing.
                Train for your race near home, on a trip, or wherever you ride.
              </p>
              <Step title="Your race">
                <RacePicker race={race} unitSystem={unitSystem} onChange={setRace} />
              </Step>
              <Step title="Where you'll start">
                <StartPicker start={start} onChange={handleStartChange} />
                <label className="mt-3 flex items-center justify-between gap-3 text-sm">
                  <span>
                    Max ride to the course
                    <span className="block text-gray-600 dark:text-gray-400">
                      How far you&apos;re willing to ride from your start before the course begins. Use 0 to begin right
                      there.
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2">
                    <input
                      type="number"
                      min="0"
                      max={unitSystem === 'imperial' ? '30' : '50'}
                      step="0.5"
                      value={approachInput}
                      onChange={(e) => setApproachInput(e.target.value)}
                      className="w-20 rounded-md border border-gray-300 bg-transparent px-2 py-1.5 dark:border-gray-700"
                    />
                    {distanceUnitLabel(unitSystem)}
                  </span>
                </label>
              </Step>
              <Step title="Roads">
                <SegmentedControl
                  label="Road type"
                  options={ROAD_OPTIONS}
                  value={rideType}
                  onChange={handleRideTypeChange}
                />
                <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">
                  {ROAD_OPTIONS.find((option) => option.value === rideType)?.description}
                </p>
              </Step>
            </>
          )}
        </div>

        <footer className="sticky bottom-0 z-[1000] border-t border-gray-200 bg-white px-4 py-3 dark:border-gray-800 dark:bg-gray-950">
          {progress ? (
            <GenerateStatus progress={progress} onCancel={() => request.current?.abort()} />
          ) : candidates ? (
            <div className="flex gap-2">
              <Button className="flex-1" onClick={() => setCandidates(null)}>
                Change setup
              </Button>
              <Button className="flex-1" onClick={findRoutes}>
                Find different routes
              </Button>
            </div>
          ) : (
            <>
              <Button primary className="w-full" disabled={missing !== null} onClick={findRoutes}>
                Find matching routes
              </Button>
              {missing && <p className="mt-2 text-center text-sm text-gray-600 dark:text-gray-400">{missing}</p>}
            </>
          )}
          {error && <ErrorMessage>{error}</ErrorMessage>}
        </footer>
      </aside>

      <main className="order-1 flex flex-col md:order-2 md:min-w-0 md:flex-1">
        <div className="relative z-0 h-[45vh] md:h-auto md:min-h-0 md:flex-1">
          <MapView
            center={start ? [start.lat, start.lon] : DEFAULT_MAP_CENTER}
            zoom={start ? START_ZOOM : DEFAULT_ZOOM}
            markerPosition={start ? [start.lat, start.lon] : null}
            onStartChange={candidates || progress ? undefined : handleMapStartChange}
            routeOptions={routeOptions}
            highlightedRouteId={selectedIndex}
            onRouteOptionClick={setSelectedIndex}
            hoveredPoint={chartPoint}
            onRouteHover={setMapPoint}
          />
        </div>
        {raceProfile && (
          <section
            aria-label="Elevation profile"
            className="shrink-0 border-t border-gray-200 px-2 py-2 dark:border-gray-800"
          >
            <h2 className="px-2 text-sm text-gray-600 dark:text-gray-400">Elevation relative to the start</h2>
            <div className="h-48">
              <ElevationProfileChart
                profile={routeProfiles[selectedIndex] ?? raceProfile}
                targetProfile={selected ? raceProfile : undefined}
                unitSystem={unitSystem}
                theme={theme}
                onHoverPoint={selected ? setChartPoint : undefined}
                highlightPoint={selected ? mapPoint : null}
                elevationDomainM={elevationDomainM}
              />
            </div>
          </section>
        )}
      </main>

      {rwgps.dialogs}
    </div>
  );
}

function Step({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h2 className="mb-2 text-sm font-semibold">{title}</h2>
      {children}
    </section>
  );
}
