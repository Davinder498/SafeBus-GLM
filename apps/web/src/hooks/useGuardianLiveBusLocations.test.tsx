import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  useGuardianLiveBusLocations,
  type UseGuardianLiveBusLocationsResult,
} from './useGuardianLiveBusLocations';
import type { GuardianStudentLiveBusLocation } from '@/types/guardianLiveBusLocation';
import type * as TrackingFanoutModule from '@/lib/trackingFanout';
import type { FanoutSnapshot } from '@/lib/trackingFanout';

const mocks = vi.hoisted(() => ({
  user: { id: 'guardian-a' } as { id: string } | null,
  fetch: vi.fn(),
  stream: vi.fn(),
  streams: [] as unknown[],
  disconnect: () => {},
  invalidate: (_kind?: 'location' | 'change') => {},
  sharedInvalidate: (_kind?: 'location' | 'change') => {},
}));
vi.mock('@/lib/supabase', () => ({
  supabase: {
    auth: { getSession: async () => ({ data: { session: { access_token: 'synthetic' } } }) },
  },
}));
vi.mock('@/lib/trackingFanout', async (original) => ({
  ...(await original<typeof TrackingFanoutModule>()),
  TRACKING_FANOUT_ENABLED: true,
  runTrackingFanout: mocks.stream,
}));
vi.mock('@/contexts/useAuth', () => ({ useAuth: () => ({ user: mocks.user }) }));
vi.mock('@/services/guardianLiveBusLocationService', () => ({
  fetchGuardianLiveBusLocations: mocks.fetch,
}));
vi.mock('@/hooks/useTrackingInvalidations', () => ({
  useTrackingInvalidations: (options: {
    onDisconnected: () => void;
    onInvalidate: (kind?: 'location' | 'change') => void;
  }) => {
    mocks.disconnect = options.onDisconnected;
    mocks.invalidate = options.onInvalidate;
    return 'connected';
  },
}));

vi.mock('@/hooks/useSharedBusTracking', () => ({
  useSharedBusTracking: (
    _user: unknown,
    _topics: unknown,
    invalidate: typeof mocks.sharedInvalidate,
  ) => {
    mocks.sharedInvalidate = invalidate;
    return true;
  },
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

function deferred() {
  let resolve!: (value: GuardianStudentLiveBusLocation[]) => void;
  const promise = new Promise<GuardianStudentLiveBusLocation[]>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const location: GuardianStudentLiveBusLocation = {
  studentId: 'student-a',
  studentName: 'Synthetic Student',
  studentGrade: '4',
  assignmentState: 'assigned',
  busNumber: '42',
  licensePlate: 'TEST',
  hasActiveTrip: true,
  locationState: 'fresh',
  latitude: 51,
  longitude: -114,
  locationRecordedAt: new Date().toISOString(),
  locationAgeSeconds: 0,
  etaStatus: null,
  etaLabel: null,
  studentTripStatus: 'not_picked_up',
  pickupEventTime: null,
  dropoffEventTime: null,
  lastEventTime: null,
};

let surface: 'map' | 'summary' = 'map';
let topics: string[] = [];
let renders: UseGuardianLiveBusLocationsResult[] = [];
let root: Root;
let result: UseGuardianLiveBusLocationsResult;
function Probe() {
  result = useGuardianLiveBusLocations(topics, surface);
  renders.push(result);
  return null;
}
async function render(strict = false) {
  await act(async () =>
    root.render(
      strict ? (
        <StrictMode>
          <Probe />
        </StrictMode>
      ) : (
        <Probe />
      ),
    ),
  );
}
async function advance(ms: number) {
  await act(async () => vi.advanceTimersByTimeAsync(ms));
}

beforeEach(() => {
  vi.useFakeTimers();
  surface = 'map';
  topics = [];
  renders = [];
  mocks.streams = [];
  mocks.stream.mockReset().mockImplementation((options) => {
    mocks.streams.push(options);
    return Promise.resolve();
  });
  vi.spyOn(Math, 'random').mockReturnValue(0);
  mocks.user = { id: 'guardian-a' };
  mocks.fetch.mockReset().mockResolvedValue([location]);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  root = createRoot(document.createElement('div'));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type StreamRun = {
  signal: AbortSignal;
  handlers: {
    onSnapshot: (snapshot: FanoutSnapshot) => void;
    onState: (state: 'connected' | 'unavailable') => void;
    onFallback: (reason: string) => void;
  };
};
const topicA = `safebus:bus:${'a'.repeat(64)}`;
const topicB = `safebus:bus:${'b'.repeat(64)}`;
function streamSnapshot(topic: string, latitude = 52) {
  return {
    topic,
    busNumber: '42',
    tripStatus: 'active' as const,
    version: 1,
    recordedAt: new Date().toISOString(),
    latitude,
    longitude: -113,
    accuracyM: 5,
    locationState: 'fresh' as const,
  };
}
function position(value: UseGuardianLiveBusLocationsResult) {
  return value.state.kind === 'ready' ? value.state.locations[0]?.latitude : undefined;
}

describe('fanout snapshot scope', () => {
  it('does not replace a newer displayed sample with an older sample', async () => {
    topics = [topicA];
    mocks.fetch.mockResolvedValue([{ ...location, trackingTopic: topicA }]);
    await render();
    const stream = mocks.streams[0] as StreamRun;
    const newest = streamSnapshot(topicA, 52);
    await act(async () => {
      stream.handlers.onState('connected');
      stream.handlers.onSnapshot(newest);
      // A replay with the same version is not a fresh fix.
      stream.handlers.onSnapshot({ ...newest, latitude: 53 });
      stream.handlers.onSnapshot({
        ...newest,
        version: newest.version + 1,
        latitude: 53,
        recordedAt: new Date(Date.parse(newest.recordedAt) - 1000).toISOString(),
      });
    });
    expect(position(result)).toBe(52);
  });

  it('excludes previous user data synchronously and ignores late callbacks', async () => {
    topics = [topicA];
    mocks.fetch.mockResolvedValue([{ ...location, trackingTopic: topicA }]);
    await render();
    const first = mocks.streams[0] as StreamRun;
    await act(async () => {
      first.handlers.onSnapshot(streamSnapshot(topicA));
      first.handlers.onState('connected');
    });
    expect(position(result)).toBe(52);
    renders = [];
    mocks.user = { id: 'guardian-b' };
    await render();
    expect(first.signal.aborted).toBe(true);
    expect(renders.every((value) => position(value) !== 52)).toBe(true);
    const second = mocks.streams.at(-1) as StreamRun;
    await act(async () => {
      first.handlers.onSnapshot(streamSnapshot(topicA, 53));
      first.handlers.onState('connected');
    });
    expect(position(result)).not.toBe(53);
    await act(async () => {
      second.handlers.onSnapshot(streamSnapshot(topicA, 54));
      second.handlers.onState('connected');
    });
    expect(position(result)).toBe(54);
  });

  it('excludes prior topics before effect cleanup and ignores old or unrequested topics', async () => {
    topics = [topicA];
    mocks.fetch.mockResolvedValue([{ ...location, trackingTopic: topicA }]);
    await render();
    const first = mocks.streams[0] as StreamRun;
    await act(async () => {
      first.handlers.onSnapshot(streamSnapshot(topicA));
      first.handlers.onState('connected');
    });
    expect(position(result)).toBe(52);
    renders = [];
    topics = [topicB];
    await render();
    expect(first.signal.aborted).toBe(true);
    expect(renders.every((value) => position(value) !== 52)).toBe(true);
    const second = mocks.streams.at(-1) as StreamRun;
    await act(async () => {
      first.handlers.onSnapshot(streamSnapshot(topicA, 53));
      second.handlers.onSnapshot(streamSnapshot(topicA, 54));
      second.handlers.onState('connected');
    });
    expect(position(result)).toBe(51);
  });

  it('retains the timestamp for a bus still selected when the topic set changes', async () => {
    topics = [topicA];
    mocks.fetch.mockResolvedValue([
      {
        ...location,
        trackingTopic: topicA,
        locationRecordedAt: new Date(Date.now() - 5000).toISOString(),
      },
    ]);
    await render();
    const stream = mocks.streams[0] as StreamRun;
    await act(async () => {
      stream.handlers.onState('connected');
      stream.handlers.onSnapshot(streamSnapshot(topicA));
    });
    expect(position(result)).toBe(52);
    renders = [];
    topics = [topicA, topicB];
    await render();
    expect(renders.every((value) => position(value) !== 51)).toBe(true);
    expect(position(result)).toBeNull();
  });

  it('remembers an RPC position when a later RPC response is older', async () => {
    topics = [topicA];
    mocks.fetch.mockResolvedValue([
      {
        ...location,
        trackingTopic: topicA,
        latitude: 54,
        locationRecordedAt: new Date(Date.now()).toISOString(),
      },
    ]);
    await render();
    expect(position(result)).toBe(54);
    mocks.fetch.mockResolvedValue([
      {
        ...location,
        trackingTopic: topicA,
        latitude: 51,
        locationRecordedAt: new Date(Date.now() - 5000).toISOString(),
      },
    ]);
    await act(async () => result.refresh());
    expect(position(result)).toBeNull();
  });

  it('keeps the current RPC-only position visible at its recorded timestamp', async () => {
    topics = [topicA];
    mocks.fetch.mockResolvedValue([{ ...location, trackingTopic: topicA }]);
    await render();
    expect(position(result)).toBe(51);
  });

  it('keeps map verification cadence when v2 locations lack topics', async () => {
    topics = [topicA];
    mocks.fetch.mockResolvedValue([location]);
    await render();
    const stream = mocks.streams[0] as StreamRun;
    await act(async () => stream.handlers.onState('connected'));
    const calls = mocks.fetch.mock.calls.length;
    await advance(15_000);
    expect(mocks.fetch).toHaveBeenCalledTimes(calls + 1);
  });

  it('hides older RPC coordinates after a disconnect until a newer authorized fix', async () => {
    topics = [topicA];
    const older = new Date(Date.now() - 5_000).toISOString();
    mocks.fetch.mockResolvedValue([
      { ...location, trackingTopic: topicA, locationRecordedAt: older },
    ]);
    await render();
    const stream = mocks.streams[0] as StreamRun;
    await act(async () => {
      stream.handlers.onSnapshot(streamSnapshot(topicA));
      stream.handlers.onState('connected');
    });
    expect(position(result)).toBe(52);
    await act(async () => stream.handlers.onFallback('tracking_unavailable'));
    expect(position(result)).toBeNull();
    mocks.fetch.mockResolvedValue([
      {
        ...location,
        trackingTopic: topicA,
        latitude: 54,
        locationRecordedAt: new Date(Date.now() + 1000).toISOString(),
      },
    ]);
    await act(async () => result.refresh());
    expect(position(result)).toBe(54);
  });

  it('does not expose RPC coordinates after stream authorization is revoked', async () => {
    topics = [topicA];
    mocks.fetch.mockResolvedValue([{ ...location, trackingTopic: topicA }]);
    await render();
    const stream = mocks.streams[0] as StreamRun;
    await act(async () => {
      stream.handlers.onState('connected');
      stream.handlers.onSnapshot(streamSnapshot(topicA));
      stream.handlers.onFallback('unauthorized');
    });
    expect(position(result)).toBeNull();
    mocks.fetch.mockResolvedValue([
      {
        ...location,
        trackingTopic: topicA,
        latitude: 54,
        locationRecordedAt: new Date(Date.now() + 1000).toISOString(),
      },
    ]);
    await act(async () => result.refresh());
    expect(position(result)).toBeNull();
  });

  it('clears revoked data until a new, independently authorized stream supplies a newer fix', async () => {
    topics = [topicA];
    mocks.fetch.mockResolvedValue([{ ...location, trackingTopic: topicA }]);
    await render();
    const stream = mocks.streams[0] as StreamRun;
    await act(async () => {
      stream.handlers.onState('connected');
      stream.handlers.onSnapshot(streamSnapshot(topicA));
      stream.handlers.onFallback('permissions_changed');
    });
    expect(position(result)).toBeNull();
    await act(async () => stream.handlers.onState('connected'));
    expect(position(result)).toBeNull();
    await act(async () =>
      stream.handlers.onSnapshot({
        ...streamSnapshot(topicA, 54),
        recordedAt: new Date(Date.now() + 3000).toISOString(),
      }),
    );
    expect(position(result)).toBe(54);
  });

  it('hides previously fetched RPC data when authorization fails before a stream sample', async () => {
    topics = [topicA];
    mocks.fetch.mockResolvedValue([{ ...location, trackingTopic: topicA }]);
    await render();
    expect(position(result)).toBe(51);
    const stream = mocks.streams[0] as StreamRun;
    await act(async () => {
      stream.handlers.onFallback('unauthorized');
      stream.handlers.onState('unavailable');
    });
    expect(position(result)).toBeNull();
  });
});

describe('guardian location verification lifecycle', () => {
  it('refreshes on each three-second live update without an extra fixed-interval poll', async () => {
    await render();
    for (let i = 0; i < 5; i++) {
      await advance(3_000);
      await act(async () => mocks.invalidate());
    }
    // One initial verification and five real change signals; no sixth refresh at 15 seconds.
    expect(mocks.fetch).toHaveBeenCalledTimes(6);
    await advance(14_999);
    expect(mocks.fetch).toHaveBeenCalledTimes(6);
    await advance(1);
    expect(mocks.fetch).toHaveBeenCalledTimes(7);
  });

  it('schedules fallback from a completed verification rather than page mount', async () => {
    const slow = deferred();
    mocks.fetch.mockReturnValueOnce(slow.promise);
    await render();
    await advance(5_000);
    await act(async () => slow.resolve([location]));
    await advance(14_999);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  it('retains exactly one follow-up for live changes during an active request', async () => {
    await render();
    const slow = deferred();
    mocks.fetch.mockReturnValueOnce(slow.promise);
    await act(async () => mocks.invalidate());
    for (let i = 0; i < 3; i++) {
      await advance(1_000);
      await act(async () => mocks.invalidate());
    }
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    mocks.fetch.mockResolvedValue([]);
    await act(async () => slow.resolve([location]));
    await advance(0);
    expect(mocks.fetch).toHaveBeenCalledTimes(3);
    expect(result.state).toEqual({ kind: 'ready', locations: [] });
  });

  it('clears data on a failed live verification and retries after the fallback interval', async () => {
    await render();
    mocks.fetch.mockRejectedValueOnce(new Error('synthetic revoked access'));
    await act(async () => mocks.invalidate());
    expect(result.state.kind).toBe('error');
    await advance(14_999);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    mocks.fetch.mockResolvedValue([]);
    await advance(1);
    expect(result.state).toEqual({ kind: 'ready', locations: [] });
  });

  it('does not keep a successful response when a queued authorization recheck fails', async () => {
    const slow = deferred();
    mocks.fetch.mockReturnValueOnce(slow.promise);
    await render();
    await act(async () => mocks.invalidate());
    mocks.fetch.mockRejectedValueOnce(new Error('synthetic expired guardian link'));
    await act(async () => slow.resolve([location]));
    await advance(0);
    expect(result.state.kind).toBe('error');
  });

  it('does not fetch live signals while hidden and verifies immediately on return', async () => {
    await render();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    for (let i = 0; i < 5; i++) {
      await advance(3_000);
      await act(async () => mocks.invalidate());
    }
    expect(result.state.kind).toBe('error');
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(result.state.kind).toBe('ready');
  });

  it('cancels polling while a live verification is in progress', async () => {
    await render();
    await advance(14_000);
    const slow = deferred();
    mocks.fetch.mockReturnValueOnce(slow.promise);
    await act(async () => mocks.invalidate());
    await advance(2_000);
    await act(async () => slow.resolve([location]));
    await advance(0);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    await advance(15_000);
    expect(mocks.fetch).toHaveBeenCalledTimes(3);
  });

  it('clears previously fresh data when a refresh hangs, and permits recovery', async () => {
    await render();
    expect(result.state.kind).toBe('ready');
    const slow = deferred();
    mocks.fetch.mockReturnValueOnce(slow.promise);
    await act(async () => {
      result.refresh();
    });
    await advance(10_000);
    expect(result.state.kind).toBe('error');
    expect(result.refreshing).toBe(false);
    await act(async () => {
      result.refresh();
    });
    expect(result.state.kind).toBe('ready');
    await act(async () => slow.resolve([]));
    expect(result.state).toEqual({ kind: 'ready', locations: [location] });
  });

  it('discards an old guardian response after switching accounts', async () => {
    const old = deferred();
    mocks.fetch.mockReturnValueOnce(old.promise);
    await render();
    mocks.user = { id: 'guardian-b' };
    mocks.fetch.mockResolvedValue([]);
    await render();
    expect(result.state).toEqual({ kind: 'ready', locations: [] });
    await act(async () => old.resolve([location]));
    expect(result.state).toEqual({ kind: 'ready', locations: [] });
  });

  it('clears hidden-page data and revalidates on return', async () => {
    await render();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(result.state.kind).toBe('error');
    const calls = mocks.fetch.mock.calls.length;
    await advance(60_000);
    expect(mocks.fetch).toHaveBeenCalledTimes(calls);
    mocks.fetch.mockResolvedValue([]);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(result.state).toEqual({ kind: 'ready', locations: [] });
  });

  it('does not restore disconnected data from an in-flight response', async () => {
    vi.mocked(Math.random).mockReturnValue(0.5);
    await render();
    const slow = deferred();
    mocks.fetch.mockReturnValueOnce(slow.promise);
    await act(async () => {
      result.refresh();
    });
    await act(async () => mocks.disconnect());
    await act(async () => slow.resolve([location]));
    expect(result.state.kind).toBe('error');
    await act(async () => {
      result.refresh();
    });
    expect(result.state.kind).toBe('ready');
  });

  it('does not fetch while signed out', async () => {
    mocks.user = null;
    await render();
    await advance(30_000);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('survives StrictMode cleanup and polls without duplicate timers', async () => {
    mocks.fetch.mockResolvedValue([]);
    await render(true);
    expect(result.state).toEqual({ kind: 'ready', locations: [] });
    const calls = mocks.fetch.mock.calls.length;
    await advance(15_000);
    expect(mocks.fetch).toHaveBeenCalledTimes(calls + 1);
  });

  it('coalesces refresh bursts and cancels the active transport on unmount', async () => {
    const slow = deferred();
    mocks.fetch.mockReturnValueOnce(slow.promise);
    await render();
    await act(async () => {
      result.refresh();
      result.refresh();
      result.refresh();
    });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    await act(async () => slow.resolve([]));
    await advance(0);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    const pending = deferred();
    mocks.fetch.mockReturnValueOnce(pending.promise);
    await act(async () => {
      result.refresh();
    });
    const signal = mocks.fetch.mock.calls.at(-1)?.[0] as AbortSignal;
    expect(signal.aborted).toBe(false);
    await act(async () => root.unmount());
    expect(signal.aborted).toBe(true);
    const calls = mocks.fetch.mock.calls.length;
    await act(async () => pending.resolve([location]));
    await advance(30_000);
    expect(mocks.fetch).toHaveBeenCalledTimes(calls);
  });

  it('clears data while offline and revalidates when the connection returns', async () => {
    await render();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    await act(async () => window.dispatchEvent(new Event('offline')));
    expect(result.state.kind).toBe('error');
    const calls = mocks.fetch.mock.calls.length;
    await advance(30_000);
    expect(mocks.fetch).toHaveBeenCalledTimes(calls);
    mocks.fetch.mockResolvedValue([]);
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    await act(async () => window.dispatchEvent(new Event('online')));
    expect(result.state).toEqual({ kind: 'ready', locations: [] });
  });
});

it('caps map GPS bursts at one read per three seconds and ignores legacy GPS even before shared join', async () => {
  await render();
  for (let i = 0; i < 29; i++) {
    await advance(100);
    await act(async () => {
      mocks.sharedInvalidate('location');
      mocks.invalidate('location');
    });
  }
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
  await advance(100);
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
  await act(async () => mocks.invalidate('change'));
  expect(mocks.fetch).toHaveBeenCalledTimes(3);
});

it('summary screens ignore legacy GPS, poll with jitter, and immediately recheck control changes', async () => {
  vi.mocked(Math.random).mockReturnValue(0.5);
  surface = 'summary';
  await render();
  for (let i = 0; i < 10; i++) {
    await advance(3_000);
    await act(async () => mocks.invalidate('location'));
  }
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
  await advance(2_500);
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
  await act(async () => mocks.invalidate('change'));
  expect(mocks.fetch).toHaveBeenCalledTimes(3);
});

it('expires a fresh map position while open and restores it on a genuinely fresh update', async () => {
  await render();
  if (result.state.kind !== 'ready') throw new Error('expected ready state');
  expect(result.state.locations[0]).toMatchObject({
    locationState: 'fresh',
    latitude: 51,
    longitude: -114,
  });

  await advance(121_000);
  if (result.state.kind !== 'ready') throw new Error('expected ready state');
  expect(result.state.locations[0]).toMatchObject({
    locationState: 'stale',
    latitude: null,
    longitude: null,
  });

  const fresh = {
    ...location,
    latitude: 52,
    longitude: -113,
    locationRecordedAt: new Date().toISOString(),
  };
  mocks.fetch.mockResolvedValue([fresh]);
  await act(async () => mocks.sharedInvalidate('location'));
  await advance(3_000);
  if (result.state.kind !== 'ready') throw new Error('expected ready state');
  expect(result.state.locations[0]).toMatchObject({
    locationState: 'fresh',
    latitude: 52,
    longitude: -113,
  });
});
