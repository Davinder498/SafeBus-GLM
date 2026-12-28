import { useEffect, useRef, useState } from 'react';
import { useAuth } from '@/contexts/useAuth';
import { supabase } from '@/lib/supabase';
import {
  TRACKING_FANOUT_ENABLED,
  runAdminTracking,
  type AdminTrackingFix,
} from '@/lib/trackingFanout';

/** Deliver only the latest fix for each affected trip once per animation frame. */
export function useAdminLiveUpdates(
  onUpdates: (updates: readonly AdminTrackingFix[]) => void,
  onUnavailable: () => void,
  onReconnect?: () => void,
): boolean {
  const { profile, user } = useAuth();
  const tenantId = profile?.tenant_id ?? null;
  const userId = user?.id ?? null;
  const active =
    profile?.status === 'active' &&
    (profile.role === 'tenant_admin' || profile.role === 'transportation_admin');
  const callbacks = useRef({ onUpdates, onUnavailable, onReconnect });
  const previousScope = useRef<string | null>(null);
  callbacks.current = { onUpdates, onUnavailable, onReconnect };
  const [connectedScope, setConnectedScope] = useState<string | null>(null);
  const scope =
    TRACKING_FANOUT_ENABLED && active && tenantId && userId ? `${userId}:${tenantId}` : null;

  useEffect(() => {
    if (previousScope.current && previousScope.current !== scope) callbacks.current.onUnavailable();
    previousScope.current = scope;
    if (!scope || !tenantId || !userId || !supabase) return;
    const client = supabase;
    const approvedTenantId = tenantId;
    const approvedUserId = userId;
    let controller: AbortController | null = null;
    let frame: number | null = null;
    let disposed = false;
    let streamConnected = false;
    let blocked: 'expired' | 'revoked' | 'unauthorized' | 'unavailable' | null = null;
    let streamToken: string | null = null;
    let refreshedToken: string | null = null;
    const pending = new Map<string, AdminTrackingFix>();

    function clear() {
      pending.clear();
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      streamConnected = false;
      setConnectedScope(null);
      callbacks.current.onUnavailable();
    }

    function reconcile() {
      if (disposed) return;
      if (!navigator.onLine || document.visibilityState !== 'visible') {
        controller?.abort();
        controller = null;
        clear();
        return;
      }
      if (
        controller ||
        blocked === 'revoked' ||
        blocked === 'unauthorized' ||
        blocked === 'expired'
      )
        return;
      const current = new AbortController();
      controller = current;
      void runAdminTracking({
        tenantId: approvedTenantId,
        getAccessToken: async () => {
          const session = (await client.auth.getSession()).data.session;
          if (!session || session.user.id !== approvedUserId) return null;
          streamToken = session.access_token;
          return streamToken;
        },
        signal: current.signal,
        onUpdate(update) {
          if (disposed || current.signal.aborted) return;
          const previous = pending.get(update.tripId);
          if (previous && update.version < previous.version) return;
          pending.set(update.tripId, update);
          if (frame !== null) return;
          frame = requestAnimationFrame(() => {
            frame = null;
            const updates = [...pending.values()];
            pending.clear();
            if (!disposed && !current.signal.aborted) callbacks.current.onUpdates(updates);
          });
        },
        onBlocked(reason) {
          if (!disposed && !current.signal.aborted) {
            blocked = reason;
            current.abort();
            controller = null;
            clear();
            if (reason === 'expired' && refreshedToken && refreshedToken !== streamToken) {
              blocked = null;
              queueMicrotask(reconcile);
            }
          }
        },
        onState(state) {
          if (disposed || current.signal.aborted) return;
          if (state === 'connected') {
            if (!streamConnected) callbacks.current.onReconnect?.();
            streamConnected = true;
            setConnectedScope(scope);
          } else if (state === 'unavailable') clear();
          else {
            streamConnected = false;
            setConnectedScope(null);
          }
        },
      }).catch(() => {
        if (!disposed && !current.signal.aborted) clear();
      });
    }

    const {
      data: { subscription },
    } = client.auth.onAuthStateChange((event, session) => {
      if (disposed) return;
      if (event === 'SIGNED_OUT' || (session && session.user.id !== approvedUserId)) {
        blocked = 'revoked';
        controller?.abort();
        controller = null;
        refreshedToken = null;
        clear();
        return;
      }
      if (
        event !== 'TOKEN_REFRESHED' ||
        !session?.access_token ||
        session.user.id !== approvedUserId ||
        blocked === 'revoked' ||
        blocked === 'unauthorized'
      )
        return;
      refreshedToken = session.access_token;
      if (refreshedToken === streamToken) return;
      blocked = null;
      controller?.abort();
      controller = null;
      clear();
      // Supabase auth callbacks must return before starting another auth query.
      queueMicrotask(reconcile);
    });
    reconcile();
    document.addEventListener('visibilitychange', reconcile);
    window.addEventListener('online', reconcile);
    window.addEventListener('offline', reconcile);
    return () => {
      disposed = true;
      subscription.unsubscribe();
      controller?.abort();
      if (frame !== null) cancelAnimationFrame(frame);
      document.removeEventListener('visibilitychange', reconcile);
      window.removeEventListener('online', reconcile);
      window.removeEventListener('offline', reconcile);
    };
  }, [scope, tenantId, userId]);

  return !!scope && connectedScope === scope;
}
