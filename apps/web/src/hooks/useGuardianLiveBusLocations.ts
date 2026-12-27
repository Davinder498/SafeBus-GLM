import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { useAuth } from '@/contexts/useAuth';
import { supabase } from '@/lib/supabase';
import {
  TRACKING_FANOUT_ENABLED,
  applyBrowserFreshness,
  mergeFanoutSnapshot,
  mergeServiceLine,
  runTrackingFanout,
  type FanoutSnapshot,
} from '@/lib/trackingFanout';
import { useVerifiedGuardianData } from '@/hooks/useVerifiedGuardianData';
import type { TrackingConnectionState } from '@/hooks/useTrackingInvalidations';
import { fetchGuardianLiveBusLocations } from '@/services/guardianLiveBusLocationService';
import type {
  GuardianStudentLiveBusLocation,
  GuardianBusServiceLine,
} from '@/types/guardianLiveBusLocation';

export type GuardianLiveBusLocationsLoadState =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; locations: GuardianStudentLiveBusLocation[] };

export interface UseGuardianLiveBusLocationsResult {
  state: GuardianLiveBusLocationsLoadState;
  refreshing: boolean;
  lastRefreshedAt: string | null;
  connectionState: TrackingConnectionState;
  serviceLines?: GuardianBusServiceLine[];
  streaming?: boolean;
  refresh: () => void;
}

const EMPTY_FANOUT_SNAPSHOTS = new Map<string, FanoutSnapshot>();
const EMPTY_HIGH_WATERMARKS = new Map<string, number>();

function useTrackingFanoutSnapshots(topics: readonly string[], enabled: boolean) {
  const { user } = useAuth();
  const [tokenEpoch, renewSession] = useState(0);
  const topicKey = JSON.stringify([...new Set(topics)].sort());
  const userId = user?.id ?? null;
  const scope = enabled && userId && topics.length > 0 ? JSON.stringify([userId, topicKey]) : null;
  const [cache, setCache] = useState<{
    scope: string | null;
    userId: string | null;
    snapshots: Map<string, FanoutSnapshot>;
    highWatermarks: Map<string, number>;
    authorizationBlocked: boolean;
    state: TrackingConnectionState;
  }>({
    scope: null,
    userId: null,
    snapshots: EMPTY_FANOUT_SNAPSHOTS,
    highWatermarks: EMPTY_HIGH_WATERMARKS,
    authorizationBlocked: false,
    state: 'unavailable',
  });

  const recordDisplayed = useCallback(
    (locations: readonly GuardianStudentLiveBusLocation[]) => {
      if (!scope) return;
      setCache((previous) => {
        if (previous.scope !== scope) return previous;
        let highWatermarks = previous.highWatermarks;
        for (const location of locations) {
          if (
            location.locationState !== 'fresh' ||
            !location.trackingTopic ||
            !location.locationRecordedAt
          )
            continue;
          const time = Date.parse(location.locationRecordedAt);
          if (
            !Number.isFinite(time) ||
            time <= (highWatermarks.get(location.trackingTopic) ?? -Infinity)
          )
            continue;
          if (highWatermarks === previous.highWatermarks) highWatermarks = new Map(highWatermarks);
          highWatermarks.set(location.trackingTopic, time);
        }
        return highWatermarks === previous.highWatermarks
          ? previous
          : { ...previous, highWatermarks };
      });
    },
    [scope],
  );

  useEffect(() => {
    const selected = JSON.parse(topicKey) as string[];
    if (!scope || !supabase) {
      setCache({
        scope: null,
        userId: null,
        snapshots: EMPTY_FANOUT_SNAPSHOTS,
        highWatermarks: EMPTY_HIGH_WATERMARKS,
        authorizationBlocked: false,
        state: 'unavailable',
      });
      return;
    }
    const client = supabase;
    const controller = new AbortController();
    const selectedTopics = new Set(selected);
    setCache((previous) => ({
      scope,
      userId,
      snapshots: new Map(),
      highWatermarks:
        previous.userId === userId
          ? new Map([...previous.highWatermarks].filter(([topic]) => selectedTopics.has(topic)))
          : new Map(),
      authorizationBlocked: previous.userId === userId && previous.authorizationBlocked,
      state: 'connecting',
    }));
    void runTrackingFanout({
      topics: selected,
      signal: controller.signal,
      getAccessToken: async () => {
        const session = (await client.auth.getSession()).data.session;
        return session?.user?.id === userId ? session.access_token : null;
      },
      handlers: {
        onSnapshot: (snapshot) => {
          if (controller.signal.aborted || !selectedTopics.has(snapshot.topic)) return;
          setCache((previous) => {
            if (controller.signal.aborted || previous.scope !== scope) return previous;
            const existing = previous.snapshots.get(snapshot.topic);
            if (existing && snapshot.version < existing.version) return previous;
            if (
              existing?.recordedAt &&
              snapshot.recordedAt &&
              existing.locationState === 'fresh' &&
              snapshot.locationState === 'fresh' &&
              (Date.parse(snapshot.recordedAt) < Date.parse(existing.recordedAt) ||
                (snapshot.version === existing.version &&
                  (snapshot.latitude !== existing.latitude ||
                    snapshot.longitude !== existing.longitude)))
            ) {
              return previous;
            }
            const snapshots = new Map(previous.snapshots);
            snapshots.set(snapshot.topic, snapshot);
            const highWatermarks = new Map(previous.highWatermarks);
            if (snapshot.locationState === 'fresh' && snapshot.recordedAt) {
              const recordedAt = Date.parse(snapshot.recordedAt);
              if (Number.isFinite(recordedAt)) {
                highWatermarks.set(
                  snapshot.topic,
                  Math.max(recordedAt, highWatermarks.get(snapshot.topic) ?? -Infinity),
                );
              }
            }
            return {
              ...previous,
              snapshots,
              highWatermarks,
              authorizationBlocked: previous.authorizationBlocked,
            };
          });
        },
        onState: (state) => {
          if (controller.signal.aborted) return;
          setCache((previous) => {
            if (controller.signal.aborted || previous.scope !== scope) return previous;
            const highWatermarks = new Map(previous.highWatermarks);
            if (previous.state === 'connected' && state !== 'connected') {
              for (const topic of selectedTopics)
                highWatermarks.set(topic, Math.max(highWatermarks.get(topic) ?? 0, Date.now() + 1));
            }
            return {
              ...previous,
              highWatermarks,
              state,
              // HTTP 200 requires a fresh server grant for every requested topic.
              authorizationBlocked: state === 'connected' ? false : previous.authorizationBlocked,
              snapshots: state === 'connected' ? previous.snapshots : new Map(),
            };
          });
        },
        onFallback: (reason) => {
          if (controller.signal.aborted) return;
          setCache((previous) => {
            if (controller.signal.aborted || previous.scope !== scope) return previous;
            const authorizationBlocked =
              previous.authorizationBlocked ||
              [
                'revoked',
                'unauthorized',
                'authorization_expired',
                'authorization_unavailable',
                'permissions_changed',
              ].includes(reason);
            const highWatermarks = new Map(previous.highWatermarks);
            for (const topic of selectedTopics)
              highWatermarks.set(topic, Math.max(highWatermarks.get(topic) ?? 0, Date.now() + 1));
            return {
              ...previous,
              state: 'reconnecting',
              snapshots: new Map(),
              highWatermarks,
              authorizationBlocked,
            };
          });
        },
      },
    });
    const { data } =
      client.auth.onAuthStateChange?.((event, session) => {
        if (controller.signal.aborted) return;
        if (event === 'SIGNED_OUT' || (session && session.user.id !== userId)) {
          controller.abort();
          setCache((previous) => ({
            ...previous,
            snapshots: new Map(),
            authorizationBlocked: true,
            state: 'unavailable',
          }));
        } else if (event === 'TOKEN_REFRESHED' && session?.user.id === userId) {
          // Expired subscriptions require a new, independently authorized connection.
          renewSession((n) => n + 1);
        }
      }) ?? {};
    return () => {
      controller.abort();
      data?.subscription.unsubscribe();
    };
  }, [scope, topicKey, userId, tokenEpoch]);

  // A new identity or topic set must never render the previous scope's cache,
  // even before React runs effect cleanup or starts the next subscription.
  return cache.scope === scope && scope !== null
    ? { ...cache, recordDisplayed }
    : {
        snapshots: EMPTY_FANOUT_SNAPSHOTS,
        highWatermarks:
          scope && cache.userId === userId
            ? new Map([...cache.highWatermarks].filter(([topic]) => topics.includes(topic)))
            : EMPTY_HIGH_WATERMARKS,
        authorizationBlocked: Boolean(
          scope && cache.userId === userId && cache.authorizationBlocked,
        ),
        recordDisplayed,
        state: scope ? ('connecting' as const) : ('unavailable' as const),
      };
}

/** Poll the scoped RPC and revalidate on private tracking invalidations. */
export function useGuardianLiveBusLocations(
  sharedTopics: readonly string[] = [],
  surface: 'summary' | 'map' = 'summary',
  lines?: GuardianBusServiceLine[],
): UseGuardianLiveBusLocationsResult {
  const fanout = TRACKING_FANOUT_ENABLED && surface === 'map';
  const streamed = useTrackingFanoutSnapshots(sharedTopics, fanout);
  const { recordDisplayed } = streamed;
  // Keep the fast fallback for rows that have no reviewed tracking topic.

  const intervals = {
    intervalMs: surface === 'map' ? 15_000 : 30_000,
    liveMinIntervalMs: surface === 'map' ? 3_000 : 30_000,
  };
  const result = useVerifiedGuardianData(fetchGuardianLiveBusLocations, surface, {
    sharedTopics: surface === 'map' ? sharedTopics : [],
    ...intervals,
    streaming: (rows) =>
      fanout &&
      streamed.state === 'connected' &&
      rows.some((row) => row.hasActiveTrip) &&
      rows.every(
        (row) =>
          !row.hasActiveTrip ||
          Boolean(
            row.trackingTopic &&
            sharedTopics.includes(row.trackingTopic) &&
            streamed.snapshots.has(row.trackingTopic),
          ),
      ),
    jitterMs: surface === 'map' ? 1_000 : 5_000,
    recoveryJitterMs: surface === 'map' ? 5_000 : 0,
    maxRetryMs: surface === 'map' ? 15_000 : 120_000,
    throttleLocationOnly: true,
  });

  const [freshnessNow, setFreshnessNow] = useState(() => Date.now());
  useEffect(() => {
    if (result.state.kind === 'ready') setFreshnessNow(Date.now());
  }, [result.state]);
  useEffect(() => {
    if (result.state.kind !== 'ready') return;
    const timer = window.setInterval(() => setFreshnessNow(Date.now()), 5_000);
    return () => window.clearInterval(timer);
  }, [result.state.kind]);
  const state = useMemo<GuardianLiveBusLocationsLoadState>(() => {
    if (result.state.kind !== 'ready') return result.state;
    let locations = applyBrowserFreshness(result.state.data, freshnessNow);
    for (const snapshot of streamed.snapshots.values())
      locations = mergeFanoutSnapshot(locations, snapshot, Math.max(freshnessNow, Date.now()));
    locations = locations.map((location) => {
      const topic = location.trackingTopic;
      const highWatermark = topic ? streamed.highWatermarks.get(topic) : undefined;
      const recordedAt = location.locationRecordedAt
        ? Date.parse(location.locationRecordedAt)
        : NaN;
      const older =
        highWatermark !== undefined && (!Number.isFinite(recordedAt) || recordedAt < highWatermark);
      if (!streamed.authorizationBlocked && !older) return location;
      return {
        ...location,
        latitude: null,
        longitude: null,
        locationState: location.locationState === 'fresh' ? 'stale' : location.locationState,
      };
    });
    return { kind: 'ready', locations: applyBrowserFreshness(locations, freshnessNow) };
  }, [
    result.state,
    streamed.snapshots,
    streamed.highWatermarks,
    streamed.authorizationBlocked,
    freshnessNow,
  ]);
  useLayoutEffect(() => {
    if (state.kind === 'ready') recordDisplayed(state.locations);
  }, [state, recordDisplayed]);
  return {
    ...result,
    streaming:
      fanout &&
      streamed.state === 'connected' &&
      sharedTopics.length > 0 &&
      sharedTopics.every((t) => streamed.snapshots.has(t)),
    serviceLines:
      lines && fanout
        ? projectServiceLines(lines, streamed, Math.max(freshnessNow, Date.now()))
        : lines,
    state,
    connectionState:
      fanout && streamed.state === 'connected' ? 'connected' : result.connectionState,
  };
}

export function projectServiceLines(
  lines: GuardianBusServiceLine[],
  stream: ReturnType<typeof useTrackingFanoutSnapshots>,
  now: number,
) {
  return lines.map((line) => {
    const topic = line.trackingTopic;
    if (!topic) return line;
    const snapshot = stream.snapshots.get(topic);
    const displayed = stream.highWatermarks.get(topic) ?? -Infinity;
    const current = Date.parse(snapshot?.recordedAt ?? line.locationRecordedAt ?? '');
    return mergeServiceLine(
      line,
      snapshot,
      now,
      stream.authorizationBlocked ||
        (Number.isFinite(displayed) && (!Number.isFinite(current) || current < displayed)),
    );
  });
}

// One stream per foreground surface; never turn individual GPS fixes into family RPCs.
export function useBusDetailsStream(
  lines: GuardianBusServiceLine[] | null,
  rows: GuardianStudentLiveBusLocation[],
) {
  const topics = (lines ?? []).flatMap((line) => (line.trackingTopic ? [line.trackingTopic] : []));
  const stream = useTrackingFanoutSnapshots(topics, TRACKING_FANOUT_ENABLED);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!TRACKING_FANOUT_ENABLED || !topics.length) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [topics.length]);
  const time = Math.max(now, Date.now());
  let locations = applyBrowserFreshness(rows, time);
  for (const sample of stream.snapshots.values())
    locations = mergeFanoutSnapshot(locations, sample, time);
  const { recordDisplayed } = stream;
  useLayoutEffect(() => recordDisplayed(locations), [locations, recordDisplayed]);
  return {
    streaming:
      stream.state === 'connected' &&
      topics.length > 0 &&
      topics.every((topic) => stream.snapshots.has(topic)),
    locations: locations.map((row) => {
      const seen = row.trackingTopic ? stream.highWatermarks.get(row.trackingTopic) : undefined;
      if (
        !stream.authorizationBlocked &&
        (seen === undefined || Date.parse(row.locationRecordedAt ?? '') >= seen)
      )
        return row;
      return { ...row, latitude: null, longitude: null, locationState: 'stale' as const };
    }),
    lines: lines && TRACKING_FANOUT_ENABLED ? projectServiceLines(lines, stream, time) : lines,
  };
}
