import { describe, expect, it, vi } from 'vitest';
import {
  applyBrowserFreshness,
  mergeServiceLine,
  mergeFanoutSnapshot,
  parseFanoutSnapshot,
  parseSseFrame,
  runTrackingFanout,
  type FanoutSnapshot,
} from './trackingFanout';
import type {
  GuardianStudentLiveBusLocation,
  GuardianBusServiceLine,
} from '@/types/guardianLiveBusLocation';

const topic = `safebus:bus:${'a'.repeat(64)}`;
const base: GuardianStudentLiveBusLocation = {
  studentId: 'student-a',
  studentName: 'Synthetic Student',
  studentGrade: '4',
  assignmentState: 'assigned',
  busNumber: '42',
  trackingTopic: topic,
  licensePlate: 'TEST',
  hasActiveTrip: true,
  locationState: 'fresh',
  latitude: 51,
  longitude: -114,
  locationRecordedAt: '2026-11-30T12:00:00.000Z',
  locationAgeSeconds: 5,
  etaStatus: 'available',
  etaLabel: '4 min',
  studentTripStatus: 'not_picked_up',
  pickupEventTime: null,
  dropoffEventTime: null,
  lastEventTime: null,
};

const snapshot = (overrides: Partial<FanoutSnapshot> = {}): FanoutSnapshot => ({
  topic,
  busNumber: '42',
  tripStatus: 'active',
  version: Date.parse('2026-11-30T12:00:05.000Z'),
  recordedAt: '2026-11-30T12:00:05.000Z',
  latitude: 51.1,
  longitude: -114.1,
  accuracyM: 6,
  locationState: 'fresh',
  ...overrides,
});

describe('SSE parsing', () => {
  it('reads id, event and data without trusting comments', () => {
    expect(parseSseFrame(': ping\nid: 7\nevent: update\ndata: {"a":1}\ndata: {"b":2}')).toEqual({
      id: '7',
      event: 'update',
      data: '{"a":1}\n{"b":2}',
    });
    expect(parseSseFrame(': ping')).toBeNull();
  });

  it('rejects malformed or unsafe snapshots', () => {
    expect(parseFanoutSnapshot('not json')).toBeNull();
    expect(parseFanoutSnapshot(JSON.stringify({ ...snapshot(), topic: 1 }))).toBeNull();
    expect(parseFanoutSnapshot(JSON.stringify({ ...snapshot(), version: 0 }))).toBeNull();
    expect(
      parseFanoutSnapshot(JSON.stringify({ ...snapshot(), locationState: 'live' })),
    ).toBeNull();
    expect(parseFanoutSnapshot(JSON.stringify({ ...snapshot(), latitude: null }))).toBeNull();
    expect(parseFanoutSnapshot(JSON.stringify({ ...snapshot(), latitude: 91 }))).toBeNull();
    expect(parseFanoutSnapshot(JSON.stringify({ ...snapshot(), recordedAt: null }))).toBeNull();
    expect(parseFanoutSnapshot(JSON.stringify(snapshot()))).toEqual(snapshot());
  });
});

describe('merging shared state', () => {
  it('moves only the matching bus and keeps student, ETA and stop detail', () => {
    const merged = mergeFanoutSnapshot([base], snapshot(), Date.parse('2026-11-30T12:00:10.000Z'));
    expect(merged[0]).toMatchObject({
      studentName: 'Synthetic Student',
      etaLabel: '4 min',
      latitude: 51.1,
      longitude: -114.1,
      locationState: 'fresh',
      locationAgeSeconds: 5,
    });
    const other = { ...base, trackingTopic: `safebus:bus:${'b'.repeat(64)}` };
    expect(mergeFanoutSnapshot([other], snapshot())).toEqual([other]);
    expect(mergeFanoutSnapshot([{ ...base, trackingTopic: null }], snapshot())).toEqual([
      { ...base, trackingTopic: null },
    ]);
  });

  it('never regresses an older sample', () => {
    const merged = mergeFanoutSnapshot(
      [base],
      snapshot({ recordedAt: '2026-11-30T11:59:00.000Z', latitude: 1 }),
    );
    expect(merged[0].latitude).toBe(51);
  });

  it('clears coordinates when the trip ends or the sample is stale', () => {
    const ended = mergeFanoutSnapshot(
      [base],
      snapshot({ tripStatus: 'inactive', locationState: 'stale' }),
    );
    expect(ended[0].locationState).toBe('inactive');
    expect(ended[0].latitude).toBeNull();
    const stale = mergeFanoutSnapshot([base], snapshot({ locationState: 'stale' }));
    expect(stale[0].locationState).toBe('stale');
    expect(stale[0].latitude).toBeNull();
  });

  it('does not let cached fresh coordinates revive a database-stale position', () => {
    const cachedAt = '2026-11-30T12:00:00.000Z';
    const stale = {
      ...base,
      locationState: 'stale' as const,
      latitude: null,
      longitude: null,
      locationRecordedAt: cachedAt,
      locationAgeSeconds: 180,
    };
    const merged = mergeFanoutSnapshot(
      [stale],
      snapshot({ recordedAt: cachedAt }),
      Date.parse('2026-11-30T12:03:00.000Z'),
    );
    expect(merged[0]).toMatchObject({
      locationState: 'stale',
      latitude: null,
      longitude: null,
      locationAgeSeconds: 180,
    });
  });

  it('applies a stale marker even when its sample is older than cached coordinates', () => {
    const merged = mergeFanoutSnapshot(
      [base],
      snapshot({ recordedAt: '2026-11-30T11:59:00.000Z', locationState: 'stale' }),
      Date.parse('2026-11-30T12:03:00.000Z'),
    );
    expect(merged[0]).toMatchObject({
      locationState: 'stale',
      latitude: null,
      longitude: null,
      locationAgeSeconds: 180,
    });
  });

  it('does not revive a three-minute-old cached position from a one-second-newer fresh snapshot', () => {
    const cached = {
      ...base,
      locationState: 'stale' as const,
      latitude: null,
      longitude: null,
      locationRecordedAt: '2026-11-30T12:00:00.000Z',
      locationAgeSeconds: 180,
    };
    const merged = mergeFanoutSnapshot(
      [cached],
      snapshot({
        recordedAt: '2026-11-30T12:00:01.000Z',
        latitude: 51.2,
        longitude: -114.2,
        locationState: 'fresh',
      }),
      Date.parse('2026-11-30T12:03:00.000Z'),
    );
    expect(merged[0]).toMatchObject({
      locationState: 'stale',
      latitude: null,
      longitude: null,
      locationAgeSeconds: 179,
    });
  });

  it('expires an open-map position after two minutes and restores it on a fresh update', () => {
    const expired = applyBrowserFreshness([base], Date.parse('2026-11-30T12:02:01.000Z'));
    expect(expired[0]).toMatchObject({
      locationState: 'stale',
      latitude: null,
      longitude: null,
      locationAgeSeconds: 121,
    });
    const restored = applyBrowserFreshness([expired[0]], Date.parse('2026-11-30T12:02:01.000Z'));
    expect(restored[0].locationState).toBe('stale');
    const merged = mergeFanoutSnapshot(
      restored,
      snapshot({ recordedAt: '2026-11-30T12:02:00.000Z', latitude: 51.3, longitude: -114.3 }),
      Date.parse('2026-11-30T12:02:01.000Z'),
    );
    expect(merged[0]).toMatchObject({
      locationState: 'fresh',
      latitude: 51.3,
      longitude: -114.3,
      locationAgeSeconds: 1,
    });
  });
});

describe('stream transport', () => {
  it('sends the bearer token in a header, never in the URL', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const controller = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        const encoder = new TextEncoder();
        stream.enqueue(encoder.encode(`event: snapshot\ndata: ${JSON.stringify(snapshot())}\n\n`));
        stream.close();
      },
    });
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    const seen: FanoutSnapshot[] = [];
    await runTrackingFanout({
      topics: [topic],
      getAccessToken: async () => 'secret-token',
      handlers: {
        onSnapshot: (value) => {
          seen.push(value);
          controller.abort();
        },
        onState: () => {},
        onFallback: () => {},
      },
      signal: controller.signal,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      random: () => 0,
      retryBaseMs: 1,
      retryMaxMs: 2,
    });
    expect(seen).toHaveLength(1);
    expect(calls[0].url).not.toContain('secret-token');
    expect(calls[0].url).toContain(encodeURIComponent(topic));
    expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe(
      'Bearer secret-token',
    );
  });

  it.each([401, 403])('blocks cached data when the server returns %s', async (status) => {
    const fetchImpl = vi.fn(async () => new Response('', { status }));
    const states: string[] = [];
    const fallback = vi.fn();
    await runTrackingFanout({
      topics: [topic],
      getAccessToken: async () => 'secret-token',
      handlers: {
        onSnapshot: () => {},
        onState: (state) => states.push(state),
        onFallback: fallback,
      },
      signal: new AbortController().signal,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(states.at(-1)).toBe('unavailable');
    expect(fallback).toHaveBeenCalledWith('unauthorized');
  });

  it('falls back when no session token is available', async () => {
    const states: string[] = [];
    const fallback = vi.fn();
    await runTrackingFanout({
      topics: [topic],
      getAccessToken: async () => null,
      handlers: {
        onSnapshot: () => {},
        onState: (state) => states.push(state),
        onFallback: fallback,
      },
      signal: new AbortController().signal,
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });
    expect(states).toEqual(['connecting', 'unavailable']);
    expect(fallback).toHaveBeenCalledWith('unauthorized');
  });
});

describe('shared service line', () => {
  const line: GuardianBusServiceLine = {
    trackingTopic: topic,
    lineRevision: 'b'.repeat(64),
    busNumber: '42',
    licensePlate: null,
    routeName: 'Local',
    tripName: 'Morning',
    direction: 'forward',
    tripStatus: 'active',
    locationState: 'fresh',
    latitude: 51,
    longitude: -114,
    locationRecordedAt: base.locationRecordedAt,
    progressPosition: 0,
    progressPercent: 0,
    progressSource: null,
    nextStopName: null,
    nextStopOrder: null,
    etaUpdatedAt: null,
    stops: [1, 2].map((order) => ({
      order,
      name: 'Stop ' + order,
      latitude: null,
      longitude: null,
      pickupStudentNames: ['Private label'],
      dropoffStudentNames: [],
      plannedArrivalTime: null,
      serviceState: 'unavailable',
      etaStatus: 'unavailable',
      etaMinMinutes: null,
      etaMaxMinutes: null,
      etaLabel: '',
    })),
  };
  const update = snapshot({
    progress: {
      revision: 'b'.repeat(64),
      position: 0.5,
      source: 'stop_sequence',
      stops: [
        { order: 1, serviceState: 'passed', etaStatus: 'passed', etaMinMinutes: null },
        { order: 2, serviceState: 'next', etaStatus: 'available', etaMinMinutes: 4 },
      ],
    },
  });
  const now = update.version;
  it('moves the marker and progress together and preserves private labels', () => {
    const fix = parseFanoutSnapshot(JSON.stringify(update));
    expect(fix).not.toBeNull();
    const result = mergeServiceLine(line, fix!, now);
    expect(result).toMatchObject({
      latitude: update.latitude,
      progressPercent: 50,
      nextStopName: 'Stop 2',
    });
    expect(result.stops[1]).toMatchObject({
      pickupStudentNames: ['Private label'],
      etaMinMinutes: 4,
    });
    expect(line.progressPercent).toBe(0);
  });
  it('rejects invalid positions and never reuses progress on a changed route or revoked grant', () => {
    expect(
      parseFanoutSnapshot(
        JSON.stringify({ ...update, progress: { ...update.progress, position: 2 } }),
      ),
    ).toBeNull();
    for (const result of [
      mergeServiceLine({ ...line, lineRevision: 'c'.repeat(64) }, update, now),
      mergeServiceLine(line, update, now, true),
      mergeServiceLine(line, update, now + 121000),
      mergeServiceLine(line, { ...update, tripStatus: 'paused' }, now),
    ]) {
      expect(result).toMatchObject({ progressPosition: null, latitude: null, nextStopName: null });
      expect(result.stops[1].etaStatus).toBe('unavailable');
    }
  });
});

it('cancels a silent relay and hands control back to the secured fallback',async()=>{
  vi.useFakeTimers();
  const controller=new AbortController();
  const fallback=vi.fn(()=>controller.abort());
  try{
    const request=runTrackingFanout({
      topics:[topic],signal:controller.signal,getAccessToken:async()=> 'synthetic',
      handlers:{onSnapshot:vi.fn(),onState:vi.fn(),onFallback:fallback},
      fetchImpl:async (_url,options)=>new Response(new ReadableStream({
        start(stream){options?.signal?.addEventListener('abort',()=>stream.error(new Error('stalled')));}
      }),{headers:{'content-type':'text/event-stream'}})
    });
    await vi.advanceTimersByTimeAsync(35_001);
    await request;
    expect(fallback).toHaveBeenCalledWith('tracking_unavailable');
  }finally{controller.abort();vi.useRealTimers();}
});
