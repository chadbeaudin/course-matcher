'use client';

import { useState } from 'react';
import { computeRouteStats, parseGpx } from '@/lib/gpx';
import type { Race } from '@/lib/storage';
import { formatDistance, formatElevation, type UnitSystem } from '@/lib/units';
import { ErrorMessage } from './controls';

const MAX_GPX_BYTES = 10 * 1024 * 1024;

export default function RacePicker({
  race,
  unitSystem,
  onChange,
}: {
  race: Race | null;
  unitSystem: UnitSystem;
  onChange: (race: Race) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  async function loadFile(file: File | undefined) {
    if (!file) return;
    setError(null);
    if (file.size > MAX_GPX_BYTES) {
      setError('GPX file is too large (10 MB max).');
      return;
    }
    try {
      const stats = computeRouteStats(parseGpx(await file.text()));
      onChange({ name: file.name.replace(/\.gpx$/i, '').replace(/_/g, ' '), stats });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not read that GPX file');
    }
  }

  return (
    <div>
      <label
        onDragOver={(e) => {
          e.preventDefault();
          setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setIsDragging(false);
          loadFile(e.dataTransfer.files[0]);
        }}
        className={`block cursor-pointer rounded-md border focus-within:ring-2 focus-within:ring-blue-500 ${
          race ? 'px-3 py-2' : 'border-dashed px-4 py-6 text-center'
        } ${
          isDragging
            ? 'border-blue-500 bg-blue-50 dark:bg-blue-950'
            : 'border-gray-300 hover:bg-gray-50 dark:border-gray-700 dark:hover:bg-gray-900'
        }`}
      >
        {race ? (
          <span className="flex items-start justify-between gap-3">
            <span className="min-w-0">
              <span className="block truncate text-sm font-medium">{race.name}</span>
              <span className="mt-0.5 block text-sm text-gray-600 dark:text-gray-400">
                {formatDistance(race.stats.distanceKm, unitSystem)} ·{' '}
                {formatElevation(race.stats.elevationGainM, unitSystem)} · {race.stats.climbSegments.length}{' '}
                {race.stats.climbSegments.length === 1 ? 'climb' : 'climbs'}
              </span>
            </span>
            <span className="text-sm text-blue-600 dark:text-blue-400">Change</span>
          </span>
        ) : (
          <>
            <span className="block text-sm font-medium">Drop your race&apos;s GPX file here</span>
            <span className="mt-1 block text-sm text-blue-600 dark:text-blue-400">or choose a file</span>
          </>
        )}
        <input
          type="file"
          accept=".gpx"
          aria-label="Race GPX file"
          className="sr-only"
          onChange={(e) => {
            loadFile(e.target.files?.[0]);
            // Otherwise picking the same file again doesn't fire a change.
            e.target.value = '';
          }}
        />
      </label>
      {error && <ErrorMessage>{error}</ErrorMessage>}
    </div>
  );
}
