'use client';

import { useState } from 'react';
import type { LatLon } from '@/lib/geo';
import { searchPlaces, type Place } from '@/lib/geocode';
import { Button, ErrorMessage } from './controls';

export default function StartPicker({
  start,
  onChange,
}: {
  start: LatLon | null;
  onChange: (start: LatLon) => void;
}) {
  const [query, setQuery] = useState('');
  const [places, setPlaces] = useState<Place[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [isBusy, setIsBusy] = useState(false);

  function choose(place: Place) {
    onChange({ lat: place.lat, lon: place.lon });
    setQuery(place.name);
    setPlaces([]);
  }

  async function handleSearch(e: React.FormEvent) {
    e.preventDefault();
    if (!query.trim()) return;
    setError(null);
    setIsBusy(true);
    try {
      const results = await searchPlaces(query.trim());
      if (results.length === 1) choose(results[0]);
      else setPlaces(results);
      if (results.length === 0) setError('No places found. Try adding a city or state.');
    } catch {
      setError('Address search is unavailable right now. You can still click the map.');
    } finally {
      setIsBusy(false);
    }
  }

  function handleUseMyLocation() {
    setError(null);
    setIsBusy(true);
    navigator.geolocation.getCurrentPosition(
      ({ coords }) => {
        setIsBusy(false);
        setQuery('');
        onChange({ lat: coords.latitude, lon: coords.longitude });
      },
      () => {
        setIsBusy(false);
        setError('Could not get your location. Search for an address or click the map instead.');
      }
    );
  }

  return (
    <div>
      <form onSubmit={handleSearch} className="flex gap-2">
        <input
          type="search"
          aria-label="Start address"
          placeholder="Address or place"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="min-w-0 flex-1 rounded-md border border-gray-300 bg-transparent px-3 py-1.5 text-sm dark:border-gray-700"
        />
        <Button type="submit" disabled={isBusy}>
          Search
        </Button>
      </form>
      {places.length > 0 && (
        <ul className="mt-1 divide-y divide-gray-200 rounded-md border border-gray-300 text-sm dark:divide-gray-800 dark:border-gray-700">
          {places.map((place) => (
            <li key={`${place.lat},${place.lon}`}>
              <button
                type="button"
                onClick={() => choose(place)}
                className="w-full px-3 py-2 text-left hover:bg-gray-100 dark:hover:bg-gray-800"
              >
                {place.name}
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">
        <button
          type="button"
          onClick={handleUseMyLocation}
          disabled={isBusy}
          className="text-blue-600 hover:underline disabled:opacity-40 dark:text-blue-400"
        >
          Use my location
        </button>
        {start ? ', or drag the pin to adjust.' : ', or click the map.'}
      </p>
      {error && <ErrorMessage>{error}</ErrorMessage>}
    </div>
  );
}
