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

function useTrackingFanoutSnapshots(topics: readonly string[], enabled: boolean) {
  const { user } = useAuth();
  const [snapshots, setSnapshots] = useState<Map<string, FanoutSnapshot>>(() => new Map());
  const [state, setState] = useState<TrackingConnectionState>('connecting');
  const topicKey = JSON.stringify([...topics].sort());
  const userId = user?.id ?? null;
  useEffect(() => {
    const selected = JSON.parse(topicKey) as string[];
    if (!enabled || !userId || !supabase || selected.length === 0) {
      setSnapshots(new Map());
      setState('unavailable');
      return;
    }
    const client = supabase;
    const controller = new AbortController();
    void runTrackingFanout({
      topics: selected,
      signal: controller.signal,
      getAccessToken: async () =>
        (await client.auth.getSession()).data.session?.access_token ?? null,
      handlers: {
        onSnapshot: (snapshot) =>
          setSnapshots((previous) => {
            const next = new Map(previous);
            next.set(snapshot.topic, snapshot);
            return next;
          }),
        onState: setState,
        onFallback: () => setState('reconnecting'),
      },
    });
    return () => controller.abort();
  }, [enabled, userId, topicKey]);
  return { snapshots, state };
}

/** Poll the scoped RPC and revalidate on private tracking invalidations. */
export function useGuardianLiveBusLocations(
  sharedTopics: readonly string[] = [],
  surface: 'summary' | 'map' = 'summary',
): UseGuardianLiveBusLocationsResult {
  const fanout = TRACKING_FANOUT_ENABLED && surface === 'map';
  const streamed = useTrackingFanoutSnapshots(sharedTopics, fanout);
  const streamHealthy = fanout && streamed.state === 'connected';
  const intervals = {
    intervalMs: surface === 'map' ? 15_000 : 30_000,
    liveMinIntervalMs: surface === 'map' ? 3_000 : 30_000,
  };
  const result = useVerifiedGuardianData(fetchGuardianLiveBusLocations, surface, {
    sharedTopics: surface === 'map' ? sharedTopics : [],
    ...intervals,
    ...(streamHealthy ? { intervalMs: 60_000, liveMinIntervalMs: 60_000 } : {}),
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

