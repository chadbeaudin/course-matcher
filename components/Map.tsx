'use client';

import { Fragment, useEffect, useMemo, useRef } from 'react';
import { MapContainer, TileLayer, Polyline, Marker, useMap, useMapEvents } from 'react-leaflet';
import 'leaflet/dist/leaflet.css';
import L from 'leaflet';

// Leaflet's default marker icon paths don't survive bundling; point at a CDN instead.
// @ts-expect-error - _getIconUrl is a private Leaflet API this workaround intentionally removes
delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-icon-2x.png',
  iconUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-icon.png',
  shadowUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.7.1/images/marker-shadow.png',
});

interface LatLon {
  lat: number;
  lon: number;
}

interface RouteOption {
  id: number;
  points: [number, number][];
  /** Index range of the matched course; anything outside it is the ride out and back. */
  matchedRange: { start: number; end: number };
}

interface MapProps {
  center: [number, number];
  zoom: number;
  markerPosition: [number, number] | null;
  /** When given, clicking the map or dragging the marker moves the start point. */
  onStartChange?: (lat: number, lon: number) => void;
  /** A point (e.g. from hovering an elevation chart) to highlight on the map. */
  hoveredPoint: LatLon | null;
  /** Called with the nearest point on the highlighted route as the mouse moves over it, or null when it leaves. */
  onRouteHover: (point: LatLon | null) => void;
  routeOptions: RouteOption[];
  highlightedRouteId: number;
  onRouteOptionClick: (id: number) => void;
}

function ClickHandler({ onStartChange }: { onStartChange: (lat: number, lon: number) => void }) {
  useMapEvents({
    click(e) {
      onStartChange(e.latlng.lat, e.latlng.lng);
    },
  });
  return null;
}

/** Leaflet only measures its container once, so tell it whenever the layout around it changes. */
function FollowContainerSize() {
  const map = useMap();
  useEffect(() => {
    const observer = new ResizeObserver(() => map.invalidateSize());
    observer.observe(map.getContainer());
    return () => observer.disconnect();
  }, [map]);
  return null;
}

function RecenterOnChange({ center, zoom }: { center: [number, number]; zoom: number }) {
  const map = useMap();
  const [lat, lon] = center;
  useEffect(() => {
    // Leave the view alone when the new start is already on screen, e.g. after a map click.
    if (map.getZoom() >= zoom && map.getBounds().contains([lat, lon])) return;
    map.setView([lat, lon], Math.max(zoom, map.getZoom()));
  }, [lat, lon, zoom, map]);
  return null;
}

/** Brings every route into view whenever a new set of routes arrives. */
function FitRouteBounds({ routeOptions }: { routeOptions: RouteOption[] }) {
  const map = useMap();
  useEffect(() => {
    const allPoints = routeOptions.flatMap((option) => option.points);
    if (allPoints.length < 2) return;
    map.invalidateSize();
    map.fitBounds(L.latLngBounds(allPoints), { padding: [32, 32] });
  }, [map, routeOptions]);
  return null;
}

const HOVER_ICON = L.divIcon({
  className: '',
  html: '<div style="width:16px;height:16px;background:#f59e0b;border:3px solid white;border-radius:50%;box-shadow:0 0 8px rgba(0,0,0,0.5);"></div>',
  iconSize: [16, 16],
  iconAnchor: [8, 8],
});

function HoverMarker({ point }: { point: LatLon | null | undefined }) {
  if (!point) return null;
  return <Marker position={[point.lat, point.lon]} icon={HOVER_ICON} zIndexOffset={1000} interactive={false} />;
}

function RouteHoverTracker({
  route,
  onRouteHover,
}: {
  route: [number, number][];
  onRouteHover: (point: LatLon | null) => void;
}) {
  const map = useMap();
  const lastRef = useRef<LatLon | null>(null);

  useEffect(() => {
    let minLat = Infinity;
    let maxLat = -Infinity;
    let minLon = Infinity;
    let maxLon = -Infinity;
    for (let i = 0; i < route.length; i++) {
      const [lat, lon] = route[i];
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
    }

    let rafId: number | null = null;
    let pendingEvent: L.LeafletMouseEvent | null = null;

    const clearHover = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      pendingEvent = null;
      if (lastRef.current !== null) {
        lastRef.current = null;
        onRouteHover(null);
      }
    };

    const processMove = () => {
      rafId = null;
      const e = pendingEvent;
      if (!e || route.length < 2) return;

      const paddingDeg = 0.05;
      if (
        e.latlng.lat < minLat - paddingDeg ||
        e.latlng.lat > maxLat + paddingDeg ||
        e.latlng.lng < minLon - paddingDeg ||
        e.latlng.lng > maxLon + paddingDeg
      ) {
        clearHover();
        return;
      }

      const cosLat = Math.cos((e.latlng.lat * Math.PI) / 180);
      const cx = e.latlng.lng * cosLat;
      const cy = e.latlng.lat;

      let best: LatLon | null = null;
      let bestDistSq = Infinity;

      for (let i = 0; i < route.length - 1; i++) {
        const ax = route[i][1] * cosLat;
        const ay = route[i][0];
        const bx = route[i + 1][1] * cosLat;
        const by = route[i + 1][0];
        const dx = bx - ax;
        const dy = by - ay;
        const lenSq = dx * dx + dy * dy;
        let t = lenSq === 0 ? 0 : ((cx - ax) * dx + (cy - ay) * dy) / lenSq;
        t = Math.max(0, Math.min(1, t));
        const px = ax + t * dx;
        const py = ay + t * dy;
        const distSq = (cx - px) ** 2 + (cy - py) ** 2;
        if (distSq < bestDistSq) {
          bestDistSq = distSq;
          best = { lat: py, lon: px / cosLat };
        }
      }

      if (!best) return;

      const routePx = map.latLngToContainerPoint(L.latLng(best.lat, best.lon));
      const cursorPx = map.latLngToContainerPoint(e.latlng);
      if (routePx.distanceTo(cursorPx) > 20) {
        clearHover();
        return;
      }

      const last = lastRef.current;
      if (!last || Math.abs(last.lat - best.lat) > 1e-6 || Math.abs(last.lon - best.lon) > 1e-6) {
        lastRef.current = best;
        onRouteHover(best);
      }
    };

    const handleMove = (e: L.LeafletMouseEvent) => {
      pendingEvent = e;
      if (rafId === null) rafId = requestAnimationFrame(processMove);
    };

    map.on('mousemove', handleMove);
    map.on('mouseout', clearHover);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      map.off('mousemove', handleMove);
      map.off('mouseout', clearHover);
    };
  }, [map, route, onRouteHover]);

  return null;
}

export default function Map({
  center,
  zoom,
  markerPosition,
  onStartChange,
  hoveredPoint,
  onRouteHover,
  routeOptions,
  highlightedRouteId,
  onRouteOptionClick,
}: MapProps) {
  const highlighted = routeOptions.find((option) => option.id === highlightedRouteId);
  const others = routeOptions.filter((option) => option !== highlighted);
  const highlightedMatchedPoints = useMemo(
    () => (highlighted ? highlighted.points.slice(highlighted.matchedRange.start, highlighted.matchedRange.end) : null),
    [highlighted]
  );

  return (
    <MapContainer center={center} zoom={zoom} className="h-full w-full">
      <TileLayer
        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
        url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
      />
      <FollowContainerSize />
      <RecenterOnChange center={center} zoom={zoom} />
      <FitRouteBounds routeOptions={routeOptions} />
      {onStartChange && <ClickHandler onStartChange={onStartChange} />}
      {markerPosition && (
        <Marker
          key={onStartChange ? 'draggable' : 'fixed'}
          position={markerPosition}
          draggable={!!onStartChange}
          eventHandlers={{
            dragend(e) {
              const { lat, lng } = (e.target as L.Marker).getLatLng();
              onStartChange?.(lat, lng);
            },
          }}
        />
      )}
      {others.map((option) => (
        <Fragment key={option.id}>
          {/* Wide, invisible line so clicking near a thin route doesn't require pixel-precision. */}
          <Polyline
            positions={option.points}
            pathOptions={{ opacity: 0, weight: 20 }}
            eventHandlers={{ click: () => onRouteOptionClick(option.id) }}
          />
          <Polyline
            positions={option.points}
            pathOptions={{ color: '#c026d3', weight: 3, opacity: 0.55 }}
            interactive={false}
          />
        </Fragment>
      ))}
      {highlighted && <HighlightedRoute key={`highlighted-${highlighted.id}`} route={highlighted} />}
      {highlightedMatchedPoints && (
        <RouteHoverTracker route={highlightedMatchedPoints} onRouteHover={onRouteHover} />
      )}
      <HoverMarker point={hoveredPoint} />
    </MapContainer>
  );
}

function HighlightedRoute({ route }: { route: RouteOption }) {
  const { points, matchedRange } = route;
  const approach = { color: '#2563eb', weight: 4, opacity: 0.8, dashArray: '2 8' };
  return (
    <>
      <Polyline positions={points.slice(0, matchedRange.start + 1)} pathOptions={approach} interactive={false} />
      <Polyline positions={points.slice(matchedRange.end - 1)} pathOptions={approach} interactive={false} />
      <Polyline
        positions={points.slice(matchedRange.start, matchedRange.end)}
        pathOptions={{ color: '#2563eb', weight: 5, opacity: 0.9 }}
        interactive={false}
      />
    </>
  );
}
