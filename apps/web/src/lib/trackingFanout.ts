import type {
  GuardianStudentLiveBusLocation,
  GuardianBusServiceLine,
  GuardianBusServiceStop,
} from '@/types/guardianLiveBusLocation';

declare const __SAFEBUS_CAPACITY_FANOUT_ORIGINS__: string[];

declare const __SAFEBUS_LIVE_ORIGIN__: string;
const liveOrigin = typeof __SAFEBUS_LIVE_ORIGIN__ === 'string' ? __SAFEBUS_LIVE_ORIGIN__ : '';
const appOrigin = typeof window === 'undefined' ? '' : window.location.origin;
export const TRACKING_FANOUT_ENABLED = Boolean(
  (liveOrigin && (appOrigin === liveOrigin || appOrigin === 'https://localhost')) ||
  (typeof __SAFEBUS_CAPACITY_FANOUT_ORIGINS__ !== 'undefined' &&
    __SAFEBUS_CAPACITY_FANOUT_ORIGINS__.includes(appOrigin)),
);
export const TRACKING_FANOUT_PATH = (liveOrigin || '') + '/tracking/live';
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
  speedMps?: number | null;
  tripId?: string;
  progress?: SharedProgress | null;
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
    if (!value || typeof value !== 'object') return null;
    if (
      typeof value.topic !== 'string' ||
      typeof value.busNumber !== 'string' ||
      !Number.isSafeInteger(value.version) ||
      (value.version as number) <= 0 ||
      !['active', 'paused', 'inactive'].includes(value.tripStatus as string) ||
      !['fresh', 'stale', 'missing', 'invalid', 'inactive'].includes(value.locationState as string)
    )
      return null;
    if (value.accuracyM != null && (!Number.isFinite(value.accuracyM) || value.accuracyM < 0))
      return null;
    if (value.locationState === 'fresh') {
      if (!Number.isFinite(value.latitude) || !Number.isFinite(value.longitude)) return null;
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
    if (value.locationState !== 'fresh' && (value.latitude != null || value.longitude != null))
      return null;
    if (value.progress != null && !validProgress(value.progress)) return null;
    if (value.speedMps != null && (!Number.isFinite(value.speedMps) || value.speedMps < 0))
      return null;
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

export interface SharedProgress {
  revision: string;
  position: number | null;
  source: GuardianBusServiceLine['progressSource'];
  stops: {
    order: number;
    serviceState: GuardianBusServiceStop['serviceState'];
    etaStatus: GuardianBusServiceStop['etaStatus'];
    etaMinMinutes: number | null;
  }[];
}

function validProgress(progress: SharedProgress) {
  return (
    progress !== null &&
    Array.isArray(progress.stops) &&
    typeof progress.revision === 'string' &&
    /^[a-f0-9]{64}$/.test(progress.revision) &&
    (progress.position === null ||
      (Number.isFinite(progress.position) &&
        progress.position >= 0 &&
        progress.position <= progress.stops.length - 1)) &&
    (progress.source === null ||
      progress.source === 'route_shape' ||
      progress.source === 'stop_sequence') &&
    progress.stops.every(
      (s) =>
        s &&
        Number.isSafeInteger(s.order) &&
        ['passed', 'at_stop', 'next', 'upcoming', 'unavailable'].includes(s.serviceState) &&
        ['available', 'arriving_soon', 'passed', 'paused', 'unavailable'].includes(s.etaStatus) &&
        (s.etaMinMinutes === null || (Number.isInteger(s.etaMinMinutes) && s.etaMinMinutes >= 0)),
    )
  );
}

function sharedStop(stop: GuardianBusServiceStop, update: SharedProgress['stops'][number]) {
  const { serviceState, etaStatus, etaMinMinutes } = update;
  const etaMaxMinutes =
    etaMinMinutes === null
      ? null
      : etaMinMinutes === 0
        ? 0
        : Math.min(90, etaMinMinutes + Math.max(3, Math.ceil(etaMinMinutes * 0.35)));
  let etaLabel = 'ETA unavailable';
  if (etaStatus === 'passed') etaLabel = 'Passed';
  if (etaStatus === 'paused') etaLabel = 'ETA paused';
  if (etaStatus === 'arriving_soon')
    etaLabel = serviceState === 'at_stop' ? 'Arriving now' : 'Arriving soon';
  if (etaStatus === 'available' && etaMinMinutes !== null)
    etaLabel = String(etaMinMinutes) + '–' + etaMaxMinutes + ' min';
  return { ...stop, serviceState, etaStatus, etaMinMinutes, etaMaxMinutes, etaLabel };
}

/** Preserve only previously authorized labels and family-specific stop details. */
export function mergeServiceLine(
  line: GuardianBusServiceLine,
  fix: FanoutSnapshot | undefined,
  now: number,
  blocked = false,
): GuardianBusServiceLine {
  if (!line.trackingTopic) return line;
  const match = fix?.topic === line.trackingTopic && fix.busNumber === line.busNumber ? fix : null;
  const prior = parsedTime(line.locationRecordedAt);
  const sample = parsedTime(match?.recordedAt ?? null);
  const stale = line.locationState === 'fresh' && !sampleIsFresh(prior, now);
  if (
    !blocked &&
    (!match ||
      (match.locationState === 'fresh' && prior !== null && (sample === null || sample < prior))) &&
    !stale
  )
    return line;
  const current =
    !blocked &&
    match?.tripStatus === 'active' &&
    match.locationState === 'fresh' &&
    sampleIsFresh(sample, now) &&
    (prior === null || sample! > prior || (sample === prior && line.locationState === 'fresh'));
  const progress = current ? match?.progress : null;
  const compatible =
    progress &&
    progress.revision === line.lineRevision &&
    progress.stops.length === line.stops.length &&
    progress.stops.every((s, i) => s.order === line.stops[i]?.order);
  const position = compatible ? progress.position : null;
  const stops = line.stops.map((stop, i) =>
    compatible
      ? sharedStop(stop, progress.stops[i])
      : sharedStop(stop, {
          order: stop.order,
          serviceState: 'unavailable',
          etaStatus: 'unavailable',
          etaMinMinutes: null,
        }),
  );
  const next = stops.find((stop) => stop.serviceState === 'next');
  return {
    ...line,
    stops,
    locationState: current ? 'fresh' : 'stale',
    tripStatus: match?.tripStatus ?? line.tripStatus,
    latitude: current && position !== null ? match!.latitude : null,
    longitude: current && position !== null ? match!.longitude : null,
    locationRecordedAt: current ? match!.recordedAt : line.locationRecordedAt,
    progressPosition: position,
    progressPercent:
      position !== null && stops.length > 1 ? (position * 100) / (stops.length - 1) : null,
    progressSource: compatible ? progress.source : null,
    etaUpdatedAt: position !== null ? match!.recordedAt : null,
    nextStopName: next?.name ?? null,
    nextStopOrder: next?.order ?? null,
  };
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
    const request = new AbortController();
    const cancelRequest = () => request.abort();
    signal.addEventListener('abort', cancelRequest, {once:true});
    // A half-open mobile socket must not keep the UI in streaming mode.
    // The relay sends comments every 15s, even when the driver is stationary.
    let timeout = setTimeout(cancelRequest, 35_000);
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
        credentials: 'omit',
        redirect: 'error',
        signal: request.signal,
      });
      if (response.status === 401 || response.status === 403) {
        handlers.onFallback('unauthorized');
        handlers.onState('unavailable');
        return;
      }
      if (
        !response.ok ||
        !response.body ||
        !response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream')
      ) {
        retryAfter = Number(response.headers.get('Retry-After') ?? 0) * 1000 || retryBaseMs;
        throw new Error('fanout unavailable');
      }
      handlers.onState('connected');
      attempts = 0;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        clearTimeout(timeout);
        timeout = setTimeout(cancelRequest, 35_000);
        const { done, value } = await reader.read();
        if (signal.aborted) return;
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > 2_000_000) {
          await reader.cancel();
          throw new Error('Frame limit exceeded');
        }
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const raw = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf('\n\n');
          const frame = parseSseFrame(raw);
          if (!frame) continue;
          if (frame.event === 'snapshot' || frame.event === 'update') {
            const snapshot = parseFanoutSnapshot(frame.data);
            if (snapshot && topics.includes(snapshot.topic) && !signal.aborted) {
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
            if (
              frame.event === 'revoked' ||
              ['authorization_expired', 'unauthorized', 'authorization_unavailable'].includes(
                reason,
              )
            ) {
              await reader.cancel().catch(() => {});
              handlers.onState('unavailable');
              return;
            }
          }
        }
      }
      if (signal.aborted) return;
      handlers.onFallback('tracking_unavailable');
      handlers.onState('reconnecting');
    } catch {
      if (signal.aborted) return;
      handlers.onFallback('tracking_unavailable');
      handlers.onState(attempts === 0 ? 'reconnecting' : 'unavailable');
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', cancelRequest);
      request.abort();
    }
    attempts = Math.min(attempts + 1, 8);
    const backoff = Math.min(retryMaxMs, retryAfter * 2 ** (attempts - 1));
    const jittered = backoff + Math.floor(random() * Math.max(250, backoff / 4));
    await new Promise<void>((resolve) => {
      function finish() {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      }
      const timer = setTimeout(finish, jittered);
      signal.addEventListener('abort', finish, { once: true });
      if (signal.aborted) finish();
    });
  }
}

export interface AdminTrackingFix {
  tripId: string;
  version: number;
  tripStatus: 'active' | 'paused' | 'inactive';
  locationState: FanoutSnapshot['locationState'];
  recordedAt: string | null;
  latitude: number | null;
  longitude: number | null;
  speedMps: number | null;
  accuracyM: number | null;
}

export interface AdminTrackingSubscription {
  tenantId: string;
  signal: AbortSignal;
  getAccessToken: () => Promise<string | null>;
  onUpdate: (update: AdminTrackingFix) => void;
  onBlocked: (reason: 'expired' | 'revoked' | 'unauthorized' | 'unavailable') => void;
  onState: (state: 'connected' | 'connecting' | 'unavailable') => void;
}

const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export async function runAdminTracking(input: AdminTrackingSubscription): Promise<void> {
  if (!uuidPattern.test(input.tenantId)) {
    input.onBlocked('unauthorized');
    return;
  }
  const topic = 'safebus:admin:' + input.tenantId;
  await runTrackingFanout({
    topics: [topic],
    signal: input.signal,
    getAccessToken: input.getAccessToken,
    handlers: {
      onState: (state) => input.onState(state === 'reconnecting' ? 'unavailable' : state),
      onFallback: (reason) => {
        if (
          [
            'unauthorized',
            'revoked',
            'authorization_expired',
            'authorization_unavailable',
          ].includes(reason)
        )
          input.onBlocked(
            reason === 'authorization_expired'
              ? 'expired'
              : reason === 'unauthorized'
                ? 'unauthorized'
                : reason === 'authorization_unavailable'
                  ? 'unavailable'
                  : 'revoked',
          );
        else input.onState('unavailable');
      },
      onSnapshot: (state) => {
        if (!state.tripId || !uuidPattern.test(state.tripId)) return;
        input.onUpdate({
          tripId: state.tripId,
          version: state.version,
          tripStatus: state.tripStatus,
          locationState: state.locationState,
          recordedAt: state.recordedAt,
          latitude: state.locationState === 'fresh' ? state.latitude : null,
          longitude: state.locationState === 'fresh' ? state.longitude : null,
          accuracyM: state.accuracyM,
          speedMps: state.speedMps ?? null,
        });
      },
    },
  });
}
