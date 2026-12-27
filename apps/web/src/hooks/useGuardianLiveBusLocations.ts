import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { useAuth } from '@/contexts/useAuth';
import { supabase } from '@/lib/supabase';
import {
  TRACKING_FANOUT_ENABLED,
  applyBrowserFreshness,
  mergeFanoutSnapshot,
  runTrackingFanout,
  type FanoutSnapshot,
} from '@/lib/trackingFanout';
import { useVerifiedGuardianData } from '@/hooks/useVerifiedGuardianData';
import type { TrackingConnectionState } from '@/hooks/useTrackingInvalidations';
import { fetchGuardianLiveBusLocations } from '@/services/guardianLiveBusLocationService';
import type { GuardianStudentLiveBusLocation } from '@/types/guardianLiveBusLocation';

export type GuardianLiveBusLocationsLoadState =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; locations: GuardianStudentLiveBusLocation[] };

export interface UseGuardianLiveBusLocationsResult {
  state: GuardianLiveBusLocationsLoadState;
  refreshing: boolean;
  lastRefreshedAt: string | null;
  connectionState: TrackingConnectionState;
  refresh: () => void;
}

const EMPTY_FANOUT_SNAPSHOTS = new Map<string, FanoutSnapshot>();
const EMPTY_HIGH_WATERMARKS = new Map<string, number>();

function useTrackingFanoutSnapshots(topics: readonly string[], enabled: boolean) {
  const { user } = useAuth();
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

  const recordDisplayed = useCallback((locations: readonly GuardianStudentLiveBusLocation[]) => {
    if (!scope) return;
    setCache((previous) => {
      if (previous.scope !== scope) return previous;
      let highWatermarks = previous.highWatermarks;
      for (const location of locations) {
        if (location.locationState !== 'fresh' || !location.trackingTopic || !location.locationRecordedAt)
          continue;
        const time = Date.parse(location.locationRecordedAt);
        if (!Number.isFinite(time) || time <= (highWatermarks.get(location.trackingTopic) ?? -Infinity))
          continue;
        if (highWatermarks === previous.highWatermarks) highWatermarks = new Map(highWatermarks);
        highWatermarks.set(location.trackingTopic, time);
      }
      return highWatermarks === previous.highWatermarks ? previous : { ...previous, highWatermarks };
    });
  }, [scope]);

  useEffect(() => {
    const selected = JSON.parse(topicKey) as string[];
    if (!scope || !supabase) {
      setCache({ scope: null, userId: null, snapshots: EMPTY_FANOUT_SNAPSHOTS,
        highWatermarks: EMPTY_HIGH_WATERMARKS, authorizationBlocked: false, state: 'unavailable' });
      return;
    }
    const client = supabase;
    const controller = new AbortController();
    const selectedTopics = new Set(selected);
    setCache((previous) => ({
      scope,
      userId,
      snapshots: new Map(),
      highWatermarks: previous.userId === userId
        ? new Map([...previous.highWatermarks].filter(([topic]) => selectedTopics.has(topic)))
        : new Map(),
      authorizationBlocked: previous.userId === userId && previous.authorizationBlocked,
      state: 'connecting',
    }));
    void runTrackingFanout({
      topics: selected,
      signal: controller.signal,
      getAccessToken: async () =>
        (await client.auth.getSession()).data.session?.access_token ?? null,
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
                highWatermarks.set(snapshot.topic,
                  Math.max(recordedAt, highWatermarks.get(snapshot.topic) ?? -Infinity));
              }
            }
            return { ...previous, snapshots, highWatermarks, authorizationBlocked: false };
          });
        },
        onState: (state) => {
          if (controller.signal.aborted) return;
          setCache((previous) => {
            if (controller.signal.aborted || previous.scope !== scope) return previous;
            return {
              ...previous,
              state,
              snapshots: state === 'connected' ? previous.snapshots : new Map(),
            };
          });
        },
        onFallback: (reason) => {
          if (controller.signal.aborted) return;
          setCache((previous) => {
            if (controller.signal.aborted || previous.scope !== scope) return previous;
            const authorizationBlocked = previous.authorizationBlocked ||
              ['revoked', 'unauthorized', 'authorization_expired', 'authorization_unavailable'].includes(reason);
            return { ...previous, state: 'reconnecting', snapshots: new Map(), authorizationBlocked };
          });
        },
      },
    });
    return () => controller.abort();
  }, [scope, topicKey, userId]);

  // A new identity or topic set must never render the previous scope's cache,
  // even before React runs effect cleanup or starts the next subscription.
  return cache.scope === scope && scope !== null
    ? { ...cache, recordDisplayed }
    : {
        snapshots: EMPTY_FANOUT_SNAPSHOTS,
        highWatermarks: scope && cache.userId === userId
          ? new Map([...cache.highWatermarks].filter(([topic]) => topics.includes(topic)))
          : EMPTY_HIGH_WATERMARKS,
        authorizationBlocked: Boolean(scope && cache.userId === userId && cache.authorizationBlocked),
        recordDisplayed,
        state: scope ? ('connecting' as const) : ('unavailable' as const),
      };
}

/** Poll the scoped RPC and revalidate on private tracking invalidations. */
export function useGuardianLiveBusLocations(
  sharedTopics: readonly string[] = [],
  surface: 'summary' | 'map' = 'summary',
): UseGuardianLiveBusLocationsResult {
  const fanout = TRACKING_FANOUT_ENABLED && surface === 'map';
  const streamed = useTrackingFanoutSnapshots(sharedTopics, fanout);
  const { recordDisplayed } = streamed;
  // Until the visibility RPC proves per-location topic coverage, keep the
  // existing verification cadence even if a fanout stream connects.
  const intervals = {
    intervalMs: surface === 'map' ? 15_000 : 30_000,
    liveMinIntervalMs: surface === 'map' ? 3_000 : 30_000,
  };
  const result = useVerifiedGuardianData(fetchGuardianLiveBusLocations, surface, {
    sharedTopics: surface === 'map' ? sharedTopics : [],
    ...intervals,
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
      locations = mergeFanoutSnapshot(locations, snapshot, freshnessNow);
    locations = locations.map((location) => {
      const topic = location.trackingTopic;
      const highWatermark = topic ? streamed.highWatermarks.get(topic) : undefined;
      const recordedAt = location.locationRecordedAt ? Date.parse(location.locationRecordedAt) : NaN;
      const older = highWatermark !== undefined &&
        (!Number.isFinite(recordedAt) || recordedAt < highWatermark);
      if (!streamed.authorizationBlocked && !older) return location;
      return { ...location, latitude: null, longitude: null,
        locationState: location.locationState === 'fresh' ? 'stale' : location.locationState };
    });
    return { kind: 'ready', locations: applyBrowserFreshness(locations, freshnessNow) };
  }, [result.state, streamed.snapshots, streamed.highWatermarks, streamed.authorizationBlocked, freshnessNow]);
  useLayoutEffect(() => {
    if (state.kind === 'ready') recordDisplayed(state.locations);
  }, [state, recordDisplayed]);
  return {
    ...result,
    state,
    connectionState:
      fanout && streamed.state === 'connected' ? 'connected' : result.connectionState,
  };
}
