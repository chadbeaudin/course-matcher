'use client';

import type { GenerateProgress } from '@/lib/routeGenerator';
import { Button } from './controls';

// Loading roads is a single download with no progress of its own, so it gets a fixed early slice of the bar.
const STAGES: Record<GenerateProgress['stage'], { label: string; from: number; to: number }> = {
  roads: { label: 'Loading nearby roads…', from: 0.05, to: 0.05 },
  terrain: { label: 'Reading the terrain…', from: 0.3, to: 0.3 },
  search: { label: 'Finding loops that ride like your race…', from: 0.35, to: 1 },
};

export default function GenerateStatus({ progress, onCancel }: { progress: GenerateProgress; onCancel: () => void }) {
  const { label, from, to } = STAGES[progress.stage];
  const percent = Math.round((from + (to - from) * (progress.fraction ?? 0)) * 100);

  return (
    <div>
      <div className="flex items-center justify-between gap-3">
        <p role="status" className="text-sm">
          {label}
        </p>
        <Button onClick={onCancel}>Cancel</Button>
      </div>
      <div
        role="progressbar"
        aria-label="Finding routes"
        aria-valuenow={percent}
        aria-valuemin={0}
        aria-valuemax={100}
        className="mt-2 h-1.5 overflow-hidden rounded-full bg-gray-200 dark:bg-gray-800"
      >
        <div className="h-full rounded-full bg-blue-600 transition-[width] duration-300" style={{ width: `${percent}%` }} />
      </div>
      {progress.stage === 'roads' && (
        <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">Cities have the most roads and take the longest.</p>
      )}
    </div>
  );
}
