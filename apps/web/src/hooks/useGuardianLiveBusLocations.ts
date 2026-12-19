import { useEffect, useMemo, useState } from 'react';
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

function useTrackingFanoutSnapshots(topics: readonly string[], enabled: boolean) {
  const { user } = useAuth();
  const topicKey = JSON.stringify([...new Set(topics)].sort());
  const userId = user?.id ?? null;
  const scope = enabled && userId && topics.length > 0 ? JSON.stringify([userId, topicKey]) : null;
  const [cache, setCache] = useState<{
    scope: string | null;
    snapshots: Map<string, FanoutSnapshot>;
    state: TrackingConnectionState;
  }>({ scope: null, snapshots: EMPTY_FANOUT_SNAPSHOTS, state: 'unavailable' });

  useEffect(() => {
    const selected = JSON.parse(topicKey) as string[];
    if (!scope || !supabase) {
      setCache({ scope: null, snapshots: EMPTY_FANOUT_SNAPSHOTS, state: 'unavailable' });
      return;
    }
    const client = supabase;
    const controller = new AbortController();
    const selectedTopics = new Set(selected);
    setCache({ scope, snapshots: new Map(), state: 'connecting' });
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
            const snapshots = new Map(previous.snapshots);
            snapshots.set(snapshot.topic, snapshot);
            return { ...previous, snapshots };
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
        onFallback: () => {
          if (controller.signal.aborted) return;
          setCache((previous) => {
            if (controller.signal.aborted || previous.scope !== scope) return previous;
            return { ...previous, state: 'reconnecting', snapshots: new Map() };
          });
        },
      },
    });
    return () => controller.abort();
  }, [scope, topicKey]);

  // A new identity or topic set must never render the previous scope's cache,
  // even before React runs effect cleanup or starts the next subscription.
  return cache.scope === scope && scope !== null
    ? cache
    : {
        snapshots: EMPTY_FANOUT_SNAPSHOTS,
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
    return { kind: 'ready', locations: applyBrowserFreshness(locations, freshnessNow) };
  }, [result.state, streamed.snapshots, freshnessNow]);
  return {
    ...result,
    state,
    connectionState:
      fanout && streamed.state === 'connected' ? 'connected' : result.connectionState,
  };
}
