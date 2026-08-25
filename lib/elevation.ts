import type { LatLon } from './geo';

interface ElevationProvider {
  name: string;
  batchSize: number;
  /** How many batches may be in flight at once. Public APIs like Open Topo Data rate-limit aggressively, so keep this low for them. */
  maxConcurrentBatches: number;
  fetch(points: LatLon[]): Promise<number[]>;
}

/** Builds an Open-Topo-Data-shaped provider against any base URL (the public API or a self-hosted instance). */
function makeOpenTopoDataProvider(
  name: string,
  baseUrl: string,
  dataset: string,
  opts: { batchSize: number; maxConcurrentBatches: number }
): ElevationProvider {
  return {
    name,
    batchSize: opts.batchSize,
    maxConcurrentBatches: opts.maxConcurrentBatches,
    async fetch(points) {
      const locations = points.map((p) => `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`).join('|');
      const res = await fetch(`${baseUrl}/v1/${dataset}?locations=${locations}`);
      if (!res.ok) throw new Error(`${name} HTTP ${res.status}`);
      const data = await res.json();
      if (!data.results) throw new Error(`${name}: malformed response`);
      return data.results.map((r: { elevation: number }) => r.elevation);
    },
  };
}

const OpenTopoDataProvider = makeOpenTopoDataProvider(
  'Open Topo Data',
  'https://api.opentopodata.org',
  'srtm30m',
  { batchSize: 100, maxConcurrentBatches: 1 }
);

// A self-hosted Open Topo Data instance (e.g. on a home NAS, loaded with global
// Copernicus GLO-90 tiles) has no external rate limit, so it can run at much higher
// concurrency and should be preferred over the public APIs whenever it's configured.
const SELF_HOSTED_URL = process.env.OPENTOPODATA_URL;
const SELF_HOSTED_DATASET = process.env.OPENTOPODATA_DATASET ?? 'copernicus90';
const SelfHostedProvider = SELF_HOSTED_URL
  ? makeOpenTopoDataProvider('Self-hosted Open Topo Data', SELF_HOSTED_URL, SELF_HOSTED_DATASET, {
      batchSize: 100,
      // 12 uWSGI processes x 4 threads = 48 concurrent request slots on the container.
      maxConcurrentBatches: 48,
    })
  : null;

const OpenMeteoProvider: ElevationProvider = {
  name: 'Open-Meteo',
  // Open-Meteo hard-caps requests at 100 coordinates ("must not exceed 100
  // coordinates") and, empirically, at roughly ~15-20 requests/minute per IP before
  // 429ing with "Minutely API request limit exceeded" — both silently fall back to
  // the much slower Open Topo Data provider. Keep concurrency modest so a single
  // burst of batches doesn't trip the per-minute cap by itself.
  batchSize: 100,
  maxConcurrentBatches: 4,
  async fetch(points) {
    const lats = points.map((p) => p.lat.toFixed(6)).join(',');
    const lons = points.map((p) => p.lon.toFixed(6)).join(',');
    const res = await fetch(
      `https://api.open-meteo.com/v1/elevation?latitude=${lats}&longitude=${lons}`
    );
    if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}: ${await res.text()}`);
    const data = await res.json();
    if (!data.elevation) throw new Error('Open-Meteo: malformed response');
    return data.elevation;
  },
};

const PROVIDERS = [SelfHostedProvider, OpenTopoDataProvider, OpenMeteoProvider].filter(
  (p): p is ElevationProvider => p !== null
);
// For coarse, high-volume lookups (e.g. a routing elevation grid) precision matters less than
// round-trip count, so prefer the provider with the larger batch size — unless a self-hosted
// instance is available, which has neither concern.
const COARSE_PROVIDERS = [SelfHostedProvider, OpenMeteoProvider, OpenTopoDataProvider].filter(
  (p): p is ElevationProvider => p !== null
);

function isRateLimitError(err: unknown): boolean {
  return err instanceof Error && /HTTP 429/.test(err.message);
}

async function fetchBatchWithRetry(
  provider: ElevationProvider,
  points: LatLon[],
  maxRetries = 2
): Promise<number[]> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await provider.fetch(points);
    } catch (err) {
      // A 429 means "try again later" (often "in one minute") — a few seconds of
      // backoff won't help, so fail this provider immediately and let the caller
      // fall back rather than burning retries that are certain to also 429.
      if (attempt === maxRetries || isRateLimitError(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 2 ** attempt * 1000));
    }
  }
  throw new Error('unreachable');
}

/** Runs `fn` over `items`, at most `maxConcurrent` at a time, preserving result order. */
async function mapWithConcurrency<T, R>(items: T[], maxConcurrent: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const i = nextIndex++;
      results[i] = await fn(items[i]);
    }
  }

  await Promise.all(Array.from({ length: Math.min(maxConcurrent, items.length) }, worker));
  return results;
}

async function fetchWithProviders(points: LatLon[], providers: ElevationProvider[]): Promise<number[]> {
  if (points.length === 0) return [];

  let lastError: unknown;
  for (const provider of providers) {
    try {
      const batches: LatLon[][] = [];
      for (let i = 0; i < points.length; i += provider.batchSize) {
        batches.push(points.slice(i, i + provider.batchSize));
      }
      const results = await mapWithConcurrency(batches, provider.maxConcurrentBatches, (batch) =>
        fetchBatchWithRetry(provider, batch)
      );
      return results.flat();
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError instanceof Error ? lastError : new Error('All elevation providers failed');
}

/** Elevations (meters) for each point, tried against providers in order until one succeeds fully. */
export async function fetchElevations(points: LatLon[]): Promise<number[]> {
  return fetchWithProviders(points, PROVIDERS);
}

/** Like `fetchElevations`, but prefers larger-batch (fewer round-trip) providers for bulk/coarse lookups. */
export async function fetchElevationsCoarse(points: LatLon[]): Promise<number[]> {
  return fetchWithProviders(points, COARSE_PROVIDERS);
}
