jest.mock('@/lib/generateClient');
jest.mock('next/dynamic', () => () => function MapStub({ onStartChange }: { onStartChange?: (lat: number, lon: number) => void }) {
  return <button onClick={() => onStartChange?.(40, -105)}>map</button>;
});

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import Home from './page';
import { formatAppVersion } from '@/components/controls';
import { requestRoutes } from '@/lib/generateClient';
import { parseGpx } from '@/lib/gpx';
import type { RouteCandidate } from '@/lib/routeGenerator';
import { SAMPLE_GPX } from '@/lib/testFixtures';

const mockRequestRoutes = requestRoutes as jest.MockedFunction<typeof requestRoutes>;

const points = parseGpx(SAMPLE_GPX);
const route = (overrides: Partial<RouteCandidate> = {}): RouteCandidate => ({
  points,
  matchedRange: { start: 0, end: points.length },
  totalDistanceKm: 3.8,
  matchedDistanceKm: 3.8,
  matchedElevationGainM: 260,
  approachDistanceKm: 0,
  match: { overall: 91, distance: 95, climbing: 96, steepness: 90, shape: 60 },
  ...overrides,
});

const uploadRace = (contents = SAMPLE_GPX, name = 'sample_race.gpx') =>
  fireEvent.change(screen.getByLabelText('Race GPX file'), { target: { files: [new File([contents], name)] } });

async function findRoutes(routes: RouteCandidate[]) {
  mockRequestRoutes.mockResolvedValue(routes);
  render(<Home />);
  uploadRace();
  await screen.findByText('sample race');
  fireEvent.click(screen.getByText('map'));
  fireEvent.click(screen.getByRole('button', { name: 'Find matching routes' }));
  await screen.findByText(/like sample race/);
}

describe('planning a ride', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    window.matchMedia = jest.fn().mockReturnValue({ matches: false });
    global.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    document.documentElement.classList.remove('dark');
    Object.defineProperty(navigator, 'language', { value: 'de-DE', configurable: true });
  });

  it('explains that a ride can start anywhere', () => {
    render(<Home />);
    expect(screen.getByText(/pick any starting point/)).toBeInTheDocument();
  });

  it('says what is still needed before routes can be found', async () => {
    render(<Home />);
    const find = screen.getByRole('button', { name: 'Find matching routes' });
    expect(find).toBeDisabled();
    expect(screen.getByText('Add your race to get started.')).toBeInTheDocument();

    uploadRace();
    expect(await screen.findByText('Choose where you want to start.')).toBeInTheDocument();
    fireEvent.click(screen.getByText('map'));
    expect(find).toBeEnabled();
  });

  it('accepts a dropped GPX file', async () => {
    render(<Home />);
    fireEvent.drop(screen.getByText(/drop your race/i), {
      dataTransfer: { files: [new File([SAMPLE_GPX], 'dropped.gpx')] },
    });
    expect(await screen.findByText('dropped')).toBeInTheDocument();
  });

  it('explains an unreadable file', async () => {
    render(<Home />);
    uploadRace('not gpx', 'bad.gpx');
    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid GPX file');
  });

  it('shows the matches and lets you switch between them', async () => {
    await findRoutes([
      route(),
      route({ matchedDistanceKm: 4.1, approachDistanceKm: 1, totalDistanceKm: 6.1, match: { ...route().match, overall: 84 } }),
    ]);

    expect(screen.getByText('91%')).toBeInTheDocument();
    expect(screen.getByText('6.1 km total with the ride out and back')).toBeInTheDocument();
    const second = screen.getByRole('button', { name: /4.1 km/ });
    fireEvent.click(second);
    expect(second).toHaveAttribute('aria-pressed', 'true');
  });

  it('downloads the selected route as GPX', async () => {
    URL.createObjectURL = jest.fn().mockReturnValue('blob:route');
    URL.revokeObjectURL = jest.fn();
    const click = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    await findRoutes([route()]);

    fireEvent.click(screen.getByRole('button', { name: 'Download GPX' }));

    expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe('Training route for sample race.gpx');
  });

  it('asks for different routes with a new seed', async () => {
    await findRoutes([route()]);
    fireEvent.click(screen.getByRole('button', { name: 'Find different routes' }));
    await waitFor(() => expect(mockRequestRoutes).toHaveBeenCalledTimes(2));
    const [first, second] = mockRequestRoutes.mock.calls.map(([request]) => request.seed);
    expect(second).not.toBe(first);
    await screen.findByRole('button', { name: 'Find different routes' });
  });

  it('says so when the area cannot supply enough climbing', async () => {
    await findRoutes([route({ matchedElevationGainM: 100, match: { ...route().match, climbing: 40 } })]);
    expect(screen.getByText(/flatter than your race/)).toBeInTheDocument();
  });

  it('shows why finding routes failed', async () => {
    mockRequestRoutes.mockRejectedValue(new Error('No rideable roads found'));
    render(<Home />);
    uploadRace();
    await screen.findByText('sample race');
    fireEvent.click(screen.getByText('map'));
    fireEvent.click(screen.getByRole('button', { name: 'Find matching routes' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('No rideable roads found');
  });

  it('can be cancelled without showing an error', async () => {
    mockRequestRoutes.mockImplementation(
      (_, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))))
    );
    render(<Home />);
    uploadRace();
    await screen.findByText('sample race');
    fireEvent.click(screen.getByText('map'));
    fireEvent.click(screen.getByRole('button', { name: 'Find matching routes' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(await screen.findByRole('button', { name: 'Find matching routes' })).toBeEnabled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('remembers the start point and road type for next time', async () => {
    const { unmount } = render(<Home />);
    fireEvent.click(screen.getByText('map'));
    fireEvent.click(screen.getByRole('button', { name: 'Mostly gravel' }));
    unmount();

    render(<Home />);
    expect(screen.getByRole('button', { name: 'Mostly gravel' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/drag the pin/)).toBeInTheDocument();
  });

  it('brings results back after leaving to connect RideWithGPS', async () => {
    mockRequestRoutes.mockResolvedValue([route()]);
    const { unmount } = render(<Home />);
    uploadRace();
    await screen.findByText('sample race');
    fireEvent.click(screen.getByText('map'));
    fireEvent.click(screen.getByRole('button', { name: 'Find matching routes' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Send to RideWithGPS' }));
    expect(screen.getByRole('button', { name: 'Connect to RideWithGPS' })).toBeInTheDocument();
    unmount();

    render(<Home />);
    expect(await screen.findByText(/like sample race/)).toBeInTheDocument();
  });

  it('opens the route name dialog and shows the RideWithGPS route link after OAuth return', async () => {
    mockRequestRoutes.mockResolvedValue([route()]);
    const { unmount } = render(<Home />);
    uploadRace();
    await screen.findByText('sample race');
    fireEvent.click(screen.getByText('map'));
    fireEvent.click(screen.getByRole('button', { name: 'Find matching routes' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Send to RideWithGPS' }));
    unmount();

    localStorage.setItem('rwgps_settings', JSON.stringify({ accessToken: 'tok-123' }));
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ routeId: 42, routeUrl: 'https://ridewithgps.com/routes/42' }),
    });

    render(<Home />);
    expect(await screen.findByText('Name your route')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Training route for sample race')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    const link = await screen.findByRole('link', { name: 'View route' });
    expect(link).toHaveAttribute('href', 'https://ridewithgps.com/routes/42');
  });

  it('explains each road option and requests routes with the chosen one', async () => {
    mockRequestRoutes.mockResolvedValue([route()]);
    render(<Home />);
    expect(screen.getByText('Stays on pavement wherever it can.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Any mix' }));
    expect(screen.getByText('Uses paved and gravel roads equally.')).toBeInTheDocument();

    uploadRace();
    await screen.findByText('sample race');
    fireEvent.click(screen.getByText('map'));
    fireEvent.click(screen.getByRole('button', { name: 'Find matching routes' }));
    await screen.findByText(/like sample race/);
    expect(mockRequestRoutes.mock.calls[0][0].rideType).toBe('mixed');
  });

  it('sends how far the rider will go to reach the course', async () => {
    mockRequestRoutes.mockResolvedValue([route()]);
    render(<Home />);
    fireEvent.change(screen.getByLabelText(/max ride to the course/i), { target: { value: '5' } });
    uploadRace();
    await screen.findByText('sample race');
    fireEvent.click(screen.getByText('map'));
    fireEvent.click(screen.getByRole('button', { name: 'Find matching routes' }));
    await screen.findByText(/like sample race/);
    expect(mockRequestRoutes.mock.calls[0][0].approachDistanceKm).toBe(5);
  });

  it('switches and remembers units', async () => {
    render(<Home />);
    uploadRace();
    expect(await screen.findByText(/3\.6 km/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'mi' }));
    expect(screen.getByText(/2\.2 mi/)).toBeInTheDocument();
    expect(localStorage.getItem('course-matcher:unitSystem')).toBe('imperial');
  });

  it('switches and remembers the theme', () => {
    render(<Home />);
    fireEvent.click(screen.getByRole('button', { name: /switch to dark theme/i }));
    expect(document.documentElement).toHaveClass('dark');
    expect(localStorage.getItem('course-matcher:theme')).toBe('dark');
  });

  it('displays the app version in the header', () => {
    expect(formatAppVersion('0.1.1')).toBe('v0.1.1');
    expect(formatAppVersion('')).toBe('');

    const origVersion = process.env.NEXT_PUBLIC_APP_VERSION;
    process.env.NEXT_PUBLIC_APP_VERSION = '0.1.1';
    try {
      render(<Home />);
      expect(screen.getByLabelText('App version')).toHaveTextContent('v0.1.1');
    } finally {
      if (origVersion === undefined) delete process.env.NEXT_PUBLIC_APP_VERSION;
      else process.env.NEXT_PUBLIC_APP_VERSION = origVersion;
    }
  });

  it('rejects oversized GPX files and survives corrupt saved preferences', async () => {
    localStorage.setItem('course-matcher:preferences', '{not valid json');
    render(<Home />);

    const bigFile = new File(['x'], 'huge.gpx');
    Object.defineProperty(bigFile, 'size', { value: 11 * 1024 * 1024 });
    fireEvent.change(screen.getByLabelText('Race GPX file'), { target: { files: [bigFile] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('too large');
  });
});
