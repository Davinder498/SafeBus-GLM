import type { GuardianStudentLiveBusLocation } from '@/types/guardianLiveBusLocation';

declare const __SAFEBUS_CAPACITY_FANOUT_ORIGINS__: string[];

/**
 * The fan-out transport is additive. Until the dedicated service is deployed,
 * the existing authorized RPC polling remains the only source of positions.
 * Enablement is a reviewed deployment step, not a runtime toggle.
 */
export const TRACKING_FANOUT_ENABLED =
  typeof window !== 'undefined' &&
  // Mobile reuses this module without the web-only build definition.
  typeof __SAFEBUS_CAPACITY_FANOUT_ORIGINS__ !== 'undefined' &&
  __SAFEBUS_CAPACITY_FANOUT_ORIGINS__.includes(window.location.origin);
export const TRACKING_FANOUT_PATH = '/tracking/live';
/** Matches the existing administrative and guardian two-minute GPS boundary. */
export const LOCATION_FRESH_MS = 120_000;
const FUTURE_TOLERANCE_MS = 30_000;

export interface FanoutSnapshot {
  topic: string;
  busNumber: string;
  tripStatus: 'active' | 'paused' | 'inactive';
  version: number;
  recordedAt: string | null;
  latitude: number | null;
  longitude: number | null;
  accuracyM: number | null;
  locationState: 'fresh' | 'stale' | 'missing' | 'invalid' | 'inactive';
}

export interface SseFrame {
  id: string | null;
  event: string;
  data: string;
}

export function parseSseFrame(raw: string): SseFrame | null {
  let id: string | null = null;
  let event = 'message';
  const data: string[] = [];
  for (const line of raw.split('\n')) {
    if (line.startsWith(':')) continue;
    const index = line.indexOf(':');
    const field = index === -1 ? line : line.slice(0, index);
    const value = index === -1 ? '' : line.slice(index + 1).replace(/^ /, '');
    if (field === 'id') id = value;
    else if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  }
  if (data.length === 0) return null;
  return { id, event, data: data.join('\n') };
}

export function parseFanoutSnapshot(data: string): FanoutSnapshot | null {
  try {
    const value = JSON.parse(data) as Partial<FanoutSnapshot>;
    if (
      typeof value.topic !== 'string' ||
      typeof value.busNumber !== 'string' ||
      !Number.isSafeInteger(value.version) ||
      (value.version as number) <= 0 ||
      !['active', 'paused', 'inactive'].includes(value.tripStatus as string) ||
      !['fresh', 'stale', 'missing', 'invalid', 'inactive'].includes(
        value.locationState as string,
      )
    )
      return null;
    if (value.locationState === 'fresh') {
      if (
        typeof value.latitude !== 'number' ||
        typeof value.longitude !== 'number' ||
        Math.abs(value.latitude) > 90 ||
        Math.abs(value.longitude) > 180 ||
        typeof value.recordedAt !== 'string' ||
        !Number.isFinite(Date.parse(value.recordedAt))
      )
        return null;
    }
    return value as FanoutSnapshot;
  } catch {
    return null;
  }
}

function parsedTime(value: string | null): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function sampleIsFresh(recorded: number | null, now: number): boolean {
  return (
    recorded !== null &&
    now - recorded <= LOCATION_FRESH_MS &&
    recorded - now <= FUTURE_TOLERANCE_MS
  );
}

/** Browser-side guard for positions that were fresh when fetched but age while
 * the map remains open. A fresh state is only kept while the sample is within
 * the existing two-minute boundary. */
export function applyBrowserFreshness(
  locations: readonly GuardianStudentLiveBusLocation[],
  now = Date.now(),
): GuardianStudentLiveBusLocation[] {
  return locations.map((location) => {
    if (location.locationState !== 'fresh') return location;
    const recorded = parsedTime(location.locationRecordedAt);
    if (sampleIsFresh(recorded, now)) return location;
    return {
      ...location,
      locationState: 'stale',
      latitude: null,
      longitude: null,
      locationAgeSeconds:
        recorded === null ? null : Math.max(0, Math.round((now - recorded) / 1000)),
    };
  });
}

/** Merge only shared bus state. Student names, ETA and stop detail stay from
 * the last authorized RPC. A stale/missing/inactive marker is authoritative
 * even when its last sample is not newer, so cached coordinates cannot revive
 * a position the database has already marked stale. */
export function mergeFanoutSnapshot(
  locations: readonly GuardianStudentLiveBusLocation[],
  snapshot: FanoutSnapshot,
  now = Date.now(),
): GuardianStudentLiveBusLocation[] {
  return locations.map((location) => {
    if (!location.trackingTopic || location.trackingTopic !== snapshot.topic) return location;
    const active = snapshot.tripStatus === 'active' || snapshot.tripStatus === 'paused';
    const locationState = active ? snapshot.locationState : 'inactive';
    const snapshotRecorded = parsedTime(snapshot.recordedAt);
    const locationRecorded = parsedTime(location.locationRecordedAt);
    const sampleIsNewer =
      snapshotRecorded !== null &&
      (locationRecorded === null || snapshotRecorded >= locationRecorded);
    if (locationState === 'fresh') {
      const strictlyNewer =
        snapshotRecorded !== null &&
        (locationRecorded === null || snapshotRecorded > locationRecorded);
      if (!sampleIsNewer || (location.locationState !== 'fresh' && !strictlyNewer)) return location;
    }
    const recorded =
      snapshotRecorded !== null &&
      (locationRecorded === null || snapshotRecorded >= locationRecorded)
        ? snapshotRecorded
        : locationRecorded;
    const effectiveState =
      locationState === 'fresh' && !sampleIsFresh(snapshotRecorded, now) ? 'stale' : locationState;
    return {
      ...location,
      hasActiveTrip: snapshot.tripStatus === 'active' || location.hasActiveTrip,
      locationState: effectiveState,
      latitude: effectiveState === 'fresh' ? snapshot.latitude : null,
      longitude: effectiveState === 'fresh' ? snapshot.longitude : null,
      locationRecordedAt:
        recorded === null ? location.locationRecordedAt : new Date(recorded).toISOString(),
      locationAgeSeconds:
        recorded === null ? null : Math.max(0, Math.round((now - recorded) / 1000)),
    };
  });
}

export interface FanoutHandlers {
  onSnapshot: (snapshot: FanoutSnapshot) => void;
  onState: (state: 'connecting' | 'connected' | 'reconnecting' | 'unavailable') => void;
  onFallback: (reason: string) => void;
}

export interface FanoutStreamOptions {
  topics: readonly string[];
  getAccessToken: () => Promise<string | null>;
  handlers: FanoutHandlers;
  signal: AbortSignal;
  sinceVersion?: number;
  path?: string;
  fetchImpl?: typeof fetch;
  retryBaseMs?: number;
  retryMaxMs?: number;
  random?: () => number;
}

/** Fetch-based SSE so the bearer token never enters a URL or a log. */
export async function runTrackingFanout(options: FanoutStreamOptions): Promise<void> {
  const {
    topics,
    getAccessToken,
    handlers,
    signal,
    sinceVersion = 0,
    path = TRACKING_FANOUT_PATH,
    fetchImpl = fetch,
    retryBaseMs = 1000,
    retryMaxMs = 30000,
    random = Math.random,
  } = options;
  if (topics.length === 0 || signal.aborted) return;
  let attempts = 0;
  let since = sinceVersion;
  handlers.onState('connecting');
  while (!signal.aborted) {
    let retryAfter = retryBaseMs;
    try {
      const token = await getAccessToken();
      if (!token) {
        handlers.onFallback('unauthorized');
        handlers.onState('unavailable');
        return;
      }
      const query = new URLSearchParams({ topics: topics.join(','), since: String(since) });
      const response = await fetchImpl(`${path}?${query.toString()}`, {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          Authorization: `Bearer ${token}`,
        },
        cache: 'no-store',
        signal,
      });
      if (response.status === 401 || response.status === 403) {
        handlers.onFallback('unauthorized');
        handlers.onState('unavailable');
        return;
      }
      if (!response.ok || !response.body) {
        retryAfter = Number(response.headers.get('Retry-After') ?? 0) * 1000 || retryBaseMs;
        throw new Error('fanout unavailable');
      }
      handlers.onState('connected');
      attempts = 0;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done || signal.aborted) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const raw = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf('\n\n');
          const frame = parseSseFrame(raw);
          if (!frame) continue;
          if (frame.event === 'snapshot' || frame.event === 'update') {
            const snapshot = parseFanoutSnapshot(frame.data);
            if (snapshot && topics.includes(snapshot.topic)) {
              since = Math.max(since, snapshot.version);
              handlers.onSnapshot(snapshot);
            }
          } else if (frame.event === 'fallback' || frame.event === 'revoked') {
            let reason = frame.event;
            try {
              reason = (JSON.parse(frame.data) as { reason?: string }).reason ?? reason;
            } catch {
              // Keep the event name.
            }
            handlers.onFallback(reason);
            if (frame.event === 'revoked') {
              handlers.onState('unavailable');
              return;
            }
          }
        }
      }
      if (signal.aborted) return;
      handlers.onState('reconnecting');
    } catch {
      if (signal.aborted) return;
      handlers.onState(attempts === 0 ? 'reconnecting' : 'unavailable');
    }
    attempts = Math.min(attempts + 1, 8);
    const backoff = Math.min(retryMaxMs, retryAfter * 2 ** (attempts - 1));
    const jittered = backoff + Math.floor(random() * Math.max(250, backoff / 4));
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, jittered);
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });
  }
}
