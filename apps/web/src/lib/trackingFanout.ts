import type {
  GuardianStudentLiveBusLocation,
  GuardianBusServiceLine,
  GuardianBusServiceStop,
} from '@/types/guardianLiveBusLocation';

declare const __SAFEBUS_CAPACITY_FANOUT_ORIGINS__: string[];
declare const __SAFEBUS_CENTRIFUGO_PILOT__: boolean;

declare const __SAFEBUS_LIVE_ORIGIN__: string;
const liveOrigin = typeof __SAFEBUS_LIVE_ORIGIN__ === 'string' ? __SAFEBUS_LIVE_ORIGIN__ : '';
const appOrigin = typeof window === 'undefined' ? '' : window.location.origin;
const dellDelivery = liveOrigin === 'https://tracking.safebus.kids' &&
  (appOrigin === 'https://safebus.kids' || appOrigin === 'https://localhost');
export const TRACKING_FANOUT_ENABLED = Boolean(
  dellDelivery || (liveOrigin === 'https://safebus.kids' && (appOrigin === liveOrigin || appOrigin === 'https://localhost')) ||
  (typeof __SAFEBUS_CAPACITY_FANOUT_ORIGINS__ !== 'undefined' &&
    __SAFEBUS_CAPACITY_FANOUT_ORIGINS__.includes(appOrigin)),
);
const CENTRIFUGO_PILOT_ENABLED = dellDelivery || (
  typeof __SAFEBUS_CENTRIFUGO_PILOT__ !== 'undefined' &&
  __SAFEBUS_CENTRIFUGO_PILOT__ === true &&
  typeof __SAFEBUS_CAPACITY_FANOUT_ORIGINS__ !== 'undefined' &&
  __SAFEBUS_CAPACITY_FANOUT_ORIGINS__.includes(appOrigin) &&
  !liveOrigin);
const BUS_TOPIC = /^safebus:bus:[a-f0-9]{64}$/;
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

// The hosted-capacity rehearsal stays same-origin; only reviewed real app
// builds use the dedicated first-party Dell HTTPS edge.
const CENT_SESSION_PATH = (dellDelivery ? liveOrigin : '') + '/tracking/centrifugo/session';
const CENT_STREAM_PATH = (dellDelivery ? liveOrigin : '') + '/tracking/centrifugo/stream';
const streamFrameLimit = 128_000;

type PilotGrant = {
  token: string;
  expiresAt: number;
  channel: string;
  snapshot: FanoutSnapshot;
};
function objectValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function parsePilotGrant(value: unknown, topic: string): PilotGrant {
  if (!objectValue(value) || !objectValue(value.channels) ||
      Object.keys(value.channels).length !== 1 ||
      typeof value.token !== 'string' || value.token.length > 4096 ||
      !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value.token) ||
      typeof value.expiresAt !== 'number' || !Number.isSafeInteger(value.expiresAt) ||
      value.expiresAt * 1000 <= Date.now() + 2000 ||
      value.expiresAt * 1000 > Date.now() + 310_000 ||
      !Array.isArray(value.snapshots) || value.snapshots.length !== 1)
    throw new Error('Invalid tracking grant');
  const channel = value.channels[topic];
  const prefix = 'safebus-guardian-' + topic.slice(-64) + '-';
  if (typeof channel !== 'string' || !channel.startsWith(prefix) ||
      !/^[a-f0-9]{32}$/.test(channel.slice(prefix.length)))
    throw new Error('Invalid tracking channel');
  const snapshot = parseFanoutSnapshot(JSON.stringify(value.snapshots[0]));
  if (!snapshot || snapshot.topic !== topic) throw new Error('Invalid tracking snapshot');
  return { token: value.token, expiresAt: value.expiresAt, channel, snapshot };
}

class PilotDenied extends Error {}
class PilotRevoked extends Error {}

// Each connection receives a dedicated tracking token. The Supabase bearer
// is sent only to the fixed, authorized session endpoint, never the broker.
async function readPilotGrant(
  options: FanoutStreamOptions, topic: string, signal: AbortSignal,
): Promise<PilotGrant> {
  const token = await options.getAccessToken();
  if (!token) throw new PilotDenied();
  if (signal.aborted) throw new Error('Connection cancelled');
  const response = await (options.fetchImpl ?? fetch)(CENT_SESSION_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ topics: [topic] }),
    cache: 'no-store', credentials: 'omit', redirect: 'error', signal,
  });
  if (response.status === 401 || response.status === 403) throw new PilotDenied();
  if (!response.ok || !response.body ||
      !response.headers.get('Content-Type')?.toLowerCase().startsWith('application/json'))
    throw new Error('Tracking grant unavailable');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let data = '';
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 65_536) throw new Error('Tracking grant exceeds limit');
      data += decoder.decode(value, { stream: true });
    }
    return parsePilotGrant(JSON.parse(data + decoder.decode()), topic);
  } finally {
    void reader.cancel().catch(() => {});
  }
}

function pilotDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
    if (signal.aborted) finish();
  });
}

/** Isolated single-bus guardian pilot. Centrifugo's unidirectional protocol
 * sends newline-delimited JSON. No client subscribe/publish command is used.
 * The second authorized snapshot, read AFTER the connect frame, closes the
 * initial snapshot/subscribe race; earlier buffered publications cannot roll
 * the map backwards. Existing SSE remains the default for every other build. */
export async function runCentrifugoTracking(options: FanoutStreamOptions): Promise<void> {
  const { topics, handlers, signal, fetchImpl = fetch, random = Math.random,
    retryBaseMs = 1000, retryMaxMs = 30000 } = options;
  const topic = topics[0];
  if (topics.length !== 1 || !topic || !BUS_TOPIC.test(topic) || signal.aborted) return;
  let attempts = 0;
  let latestVersion = options.sinceVersion ?? 0;
  let latest: FanoutSnapshot | undefined;
  handlers.onState('connecting');

  function deliver(snapshot: FanoutSnapshot): boolean {
    if (snapshot.topic !== topic || snapshot.version < latestVersion) return false;
    if (latest && snapshot.version === latest.version && snapshot.locationState === 'fresh' &&
        (latest.locationState !== 'fresh' || latest.latitude !== snapshot.latitude ||
          latest.longitude !== snapshot.longitude)) return false;
    if (latest?.recordedAt && snapshot.recordedAt &&
        Date.parse(snapshot.recordedAt) < Date.parse(latest.recordedAt) &&
        snapshot.locationState === 'fresh') return false;
    latestVersion = snapshot.version;
    latest = snapshot;
    handlers.onSnapshot(snapshot);
    return true;
  }

  while (!signal.aborted) {
    const request = new AbortController();
    const abort = () => request.abort();
    signal.addEventListener('abort', abort, { once: true });
    let watchdog = setTimeout(abort, 8000);
    let renewal: ReturnType<typeof setTimeout> | undefined;
    let renew = false;
    let fallbackSent = false;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const grant = await readPilotGrant(options, topic, request.signal);
      const remaining = grant.expiresAt * 1000 - Date.now();
      const advance = Math.min(15_000 + Math.floor(random() * 15_000), remaining / 3);
      renewal = setTimeout(() => { renew = true; abort(); }, Math.max(250, remaining - advance));
      const response = await fetchImpl(CENT_STREAM_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: grant.token }),
        cache: 'no-store', credentials: 'omit', redirect: 'error', signal: request.signal,
      });
      if (response.status === 401 || response.status === 403) throw new PilotRevoked();
      if (!response.ok || !response.body) throw new Error('Tracking stream unavailable');
      reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let buffer = '';
      let connected = false;
      while (!request.signal.aborted && !signal.aborted) {
        const { done, value } = await reader.read();
        if (done) throw new Error('Tracking stream closed');
        if (request.signal.aborted || signal.aborted) break;
        buffer += decoder.decode(value, { stream: true });
        let end = buffer.indexOf('\n');
        while (end !== -1) {
          if (end > streamFrameLimit) throw new Error('Tracking frame exceeds limit');
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          end = buffer.indexOf('\n');
          const frame: unknown = JSON.parse(line);
          if (!objectValue(frame)) throw new Error('Invalid tracking frame');
          if ('disconnect' in frame || 'unsubscribe' in frame)
            throw new PilotRevoked();
          if (!connected) {
            if (!objectValue(frame.connect) || !objectValue(frame.connect.subs) ||
                Object.keys(frame.connect.subs).length !== 1 ||
                !Object.hasOwn(frame.connect.subs, grant.channel))
              throw new Error('Tracking subscription not authorized');
            // No positions are rendered until a fresh session grant confirms
            // the same channel generation after the subscription is active.
            const confirmed = await readPilotGrant(options, topic, request.signal);
            if (request.signal.aborted || signal.aborted) break;
            if (confirmed.channel !== grant.channel) throw new PilotRevoked();
            // A confirmation can return a shorter grant. Never let an existing
            // connection outlive either of its fresh authorization decisions.
            if (confirmed.expiresAt < grant.expiresAt) {
              clearTimeout(renewal);
              renewal = setTimeout(() => { renew = true; abort(); },
                Math.max(0, confirmed.expiresAt * 1000 - Date.now() - 1000));
            }
            if (!deliver(confirmed.snapshot)) throw new Error('Snapshot regressed');
            connected = true;
            attempts = 0;
            handlers.onState('connected');
          } else if ('pub' in frame) {
            if (frame.channel !== grant.channel || !objectValue(frame.pub))
              throw new PilotRevoked();
            const snapshot = parseFanoutSnapshot(JSON.stringify(frame.pub.data));
            if (!snapshot || snapshot.topic !== topic) throw new PilotRevoked();
            deliver(snapshot);
          } else if (Object.keys(frame).length !== 0) {
            throw new Error('Unexpected tracking frame');
          }
          clearTimeout(watchdog);
          watchdog = setTimeout(abort, 35_000);
          if (request.signal.aborted || signal.aborted) break;
        }
        if (buffer.length > streamFrameLimit) throw new Error('Tracking frame exceeds limit');
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof PilotDenied) {
        handlers.onFallback('unauthorized');
        handlers.onState('unavailable');
        return;
      }
      fallbackSent = true;
      if (error instanceof PilotRevoked) {
        handlers.onFallback('permissions_changed');
      } else {
        handlers.onFallback(renew ? 'authorization_expired' : 'tracking_unavailable');
      }
    } finally {
      clearTimeout(watchdog);
      clearTimeout(renewal);
      signal.removeEventListener('abort', abort);
      request.abort();
      void reader?.cancel().catch(() => {});
    }
    if (signal.aborted) return;
    // Handles both silent expiry and a read loop ended by the renewal timer.
    if (!fallbackSent) handlers.onFallback(renew ? 'authorization_expired' : 'tracking_unavailable');
    handlers.onState('reconnecting');
    attempts = Math.min(attempts + 1, 8);
    const delay = Math.min(retryMaxMs, retryBaseMs * 2 ** (attempts - 1));
    await pilotDelay(delay + Math.floor(random() * Math.max(250, delay / 4)), signal);
  }
}

/** Fetch-based SSE so the bearer token never enters a URL or a log. */
export async function runTrackingFanout(options: FanoutStreamOptions): Promise<void> {
  if (CENTRIFUGO_PILOT_ENABLED && options.path === undefined &&
      options.topics.length === 1 && BUS_TOPIC.test(options.topics[0] ?? '')) {
    return runCentrifugoTracking(options);
  }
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

