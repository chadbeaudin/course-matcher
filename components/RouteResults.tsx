'use client';

import type { MatchScore } from '@/lib/match';
import type { RouteCandidate } from '@/lib/routeGenerator';
import type { Race } from '@/lib/storage';
import { formatDistance, formatElevation, type UnitSystem } from '@/lib/units';
import { Button, ErrorMessage } from './controls';

// Under this, the area rather than the search is what's holding the match back.
const WEAK_CLIMBING_MATCH = 75;

const SCORE_LABELS: { key: keyof MatchScore; label: string }[] = [
  { key: 'distance', label: 'Distance' },
  { key: 'climbing', label: 'Climbing' },
  { key: 'steepness', label: 'Steepness' },
  { key: 'shape', label: 'Hill placement' },
];

export default function RouteResults({
  race,
  candidates,
  selectedIndex,
  unitSystem,
  onSelect,
  onDownload,
  onSendToRwgps,
  isSending,
  sendError,
}: {
  race: Race;
  candidates: RouteCandidate[];
  selectedIndex: number;
  unitSystem: UnitSystem;
  onSelect: (index: number) => void;
  onDownload: () => void;
  onSendToRwgps: () => void;
  isSending: boolean;
  sendError: string | null;
}) {
  const notice = climbingNotice(race, candidates, unitSystem);

  return (
    <div>
      <h2 className="text-base font-semibold">
        {candidates.length === 1 ? '1 route' : `${candidates.length} routes`} like {race.name}
      </h2>
      <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
        Race: {formatDistance(race.stats.distanceKm, unitSystem)} ·{' '}
        {formatElevation(race.stats.elevationGainM, unitSystem)}
      </p>
      {notice && (
        <p className="mt-3 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200">
          {notice}
        </p>
      )}

      <ul className="mt-3 space-y-2">
        {candidates.map((candidate, i) => {
          const isSelected = i === selectedIndex;
          return (
            <li
              key={i}
              className={`rounded-md border ${
                isSelected ? 'border-blue-600 dark:border-blue-400' : 'border-gray-300 dark:border-gray-700'
              }`}
            >
              <button
                type="button"
                aria-pressed={isSelected}
                onClick={() => onSelect(i)}
                className="flex w-full items-center justify-between gap-3 rounded-md px-3 py-2.5 text-left hover:bg-gray-50 dark:hover:bg-gray-900"
              >
                <span>
                  <span className="block text-sm font-medium">
                    {formatDistance(candidate.matchedDistanceKm, unitSystem)} ·{' '}
                    {formatElevation(candidate.matchedElevationGainM, unitSystem)}
                  </span>
                  {candidate.approachDistanceKm > 0 && (
                    <span className="mt-0.5 block text-sm text-gray-600 dark:text-gray-400">
                      {formatDistance(candidate.totalDistanceKm, unitSystem)} total with the ride out and back
                    </span>
                  )}
                </span>
                <span className="shrink-0 text-right text-sm">
                  <span className="text-lg font-semibold">{candidate.match.overall}%</span> match
                </span>
              </button>
              {isSelected && (
                <div className="border-t border-gray-200 px-3 py-3 dark:border-gray-800">
                  <MatchBreakdown match={candidate.match} />
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button primary className="flex-1 whitespace-nowrap" onClick={onDownload}>
                      Download GPX
                    </Button>
                    <Button className="flex-1 whitespace-nowrap" onClick={onSendToRwgps} disabled={isSending}>
                      {isSending ? 'Sending…' : 'Send to RideWithGPS'}
                    </Button>
                  </div>
                  {sendError && <ErrorMessage>{sendError}</ErrorMessage>}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function MatchBreakdown({ match }: { match: MatchScore }) {
  return (
    <dl className="grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-1.5 text-sm">
      {SCORE_LABELS.map(({ key, label }) => (
        <div key={key} className="contents">
          <dt className="text-gray-600 dark:text-gray-400">{label}</dt>
          <div aria-hidden className="h-1.5 rounded-full bg-gray-200 dark:bg-gray-800">
            <div className="h-full rounded-full bg-blue-600 dark:bg-blue-400" style={{ width: `${match[key]}%` }} />
          </div>
          <dd className="text-right tabular-nums">{match[key]}%</dd>
        </div>
      ))}
    </dl>
  );
}

export function climbingNotice(race: Race, candidates: RouteCandidate[], unitSystem: UnitSystem): string | null {
  const best = candidates.reduce((a, b) => (b.match.climbing > a.match.climbing ? b : a));
  if (best.match.climbing >= WEAK_CLIMBING_MATCH) return null;

  const gain = formatElevation(best.matchedElevationGainM, unitSystem);
  const target = formatElevation(race.stats.elevationGainM, unitSystem);
  return best.matchedElevationGainM < race.stats.elevationGainM
    ? `The roads near this start are flatter than your race: the best loop found climbs ${gain} of the ${target} you need. Try starting closer to hills.`
    : `The roads near this start are hillier than your race: the gentlest loop found climbs ${gain}, against ${target} in the race. Try starting somewhere flatter.`;
}
