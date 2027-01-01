# course-matcher

Upload the GPX file for a race you're training for, and course-matcher generates a route near you that matches its distance and elevation gain — so you can train on something that actually resembles race day, without traveling to the race location.

**Live:** [race-course-matcher.vercel.app](https://race-course-matcher.vercel.app/)

## How it works

1. Drop in your race's GPX file to see its distance, climbing and elevation profile.
2. Pick where you'll start: search for an address, use your location, or click the map. Choose mostly paved, mostly gravel, or any mix, and optionally how far you're willing to ride from your start before the course begins, for example to get out of a city first.
3. Get up to three loops on real roads, each scored on how closely its distance, climbing, steepness and hill placement match the race.
4. Compare them on the map and against the race's elevation profile, then download the GPX or send it to RideWithGPS.

## How matching works

Roads near the start become a graph that respects one-way streets and bike access, with every road weighted by how pleasant it is for the chosen ride type. From eight directions, a simulated-annealing search (`lib/routeGenerator.ts`) nudges a handful of waypoints around, re-routes between them, and keeps what brings the whole loop closer to the race, while avoiding repeated roads, busy roads and needless turns. Race and route elevations go through the same resampling and smoothing (`lib/gpx.ts`), so their numbers are directly comparable.

## Stack

- Next.js (App Router) + TypeScript + Tailwind
- Leaflet / React Leaflet for maps
- Recharts for elevation profiles
- [Overpass API](https://wiki.openstreetmap.org/wiki/Overpass_API) for OSM road data
- [AWS Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) for elevation
- [Nominatim](https://nominatim.org/) for address search

## Getting started

```bash
npm install
npm run dev
```

Open [http://localhost:3889](http://localhost:3889).

Set `OVERPASS_URL` in `.env.local` to use your own Overpass API instance. The public `https://overpass-api.de/api/interpreter` is the default, and the fallback when your instance is unreachable.

Live at [race-course-matcher.vercel.app](https://race-course-matcher.vercel.app/).

## Scripts

- `npm run dev` — dev server on port 3889
- `npm run build` / `npm start` — production build / serve
- `npm run lint`
- `npm test` — unit and integration tests (Jest)

## Design notes

See [spec.md](spec.md) for the original product spec and open design questions.
