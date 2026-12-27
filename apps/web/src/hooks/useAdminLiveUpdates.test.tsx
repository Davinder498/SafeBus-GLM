import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AdminTrackingFix, AdminTrackingSubscription } from '@/lib/trackingFanout';
import { useAdminLiveUpdates } from './useAdminLiveUpdates';

const mocks = vi.hoisted(() => ({
  user: { id: 'admin-a' },
  profile: { tenant_id: 'tenant-a', status: 'active', role: 'tenant_admin' },
  stream: vi.fn(),
  updates: vi.fn(),
  unavailable: vi.fn(),
  reconnect: vi.fn(),
  unsubscribe: vi.fn(),
  token: 'synthetic',
  authHandler: null as
    | ((event: string, session: { user: { id: string }; access_token: string } | null) => void)
    | null,
  subscription: null as AdminTrackingSubscription | null,
}));
vi.mock('@/lib/trackingFanout', () => ({
  TRACKING_FANOUT_ENABLED: true,
  runAdminTracking: (input: AdminTrackingSubscription) => mocks.stream(input),
}));
vi.mock('@/contexts/useAuth', () => ({
  useAuth: () => ({ user: mocks.user, profile: mocks.profile }),
}));
vi.mock('@/lib/supabase', () => ({
  supabase: {
    auth: {
      getSession: async () => ({
        data: { session: { access_token: mocks.token, user: mocks.user } },
      }),
      onAuthStateChange: (callback: typeof mocks.authHandler) => {
        mocks.authHandler = callback;
        return { data: { subscription: { unsubscribe: mocks.unsubscribe } } };
      },
    },
  },
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;
let root: Root;
let element: HTMLDivElement;
let frame: FrameRequestCallback | null;
let connected = false;
function Fixture() {
  connected = useAdminLiveUpdates(mocks.updates, mocks.unavailable, mocks.reconnect);
  return null;
}

beforeEach(async () => {
  mocks.stream.mockReset().mockImplementation((input: AdminTrackingSubscription) => {
    mocks.subscription = input;
    return new Promise(() => {});
  });
  mocks.updates.mockReset();
  mocks.unavailable.mockReset();
  mocks.reconnect.mockReset();
  mocks.unsubscribe.mockReset();
  mocks.token = 'synthetic';
  mocks.authHandler = null;
  mocks.profile = { tenant_id: 'tenant-a', status: 'active', role: 'tenant_admin' };
  frame = null;
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    frame = callback;
    return 1;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {
    frame = null;
  });
  element = document.createElement('div');
  document.body.append(element);
  root = createRoot(element);
  await act(async () => {
    root.render(<Fixture />);
  });
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  element.remove();
  vi.restoreAllMocks();
});

const fix: AdminTrackingFix = {
  tripId: 'trip-a',
  version: 2,
  tripStatus: 'active',
  locationState: 'fresh',
  recordedAt: '2026-12-27T10:00:03.000Z',
  latitude: 51,
  longitude: -114,
  speedMps: 4,
  accuracyM: 3,
};

it('batches fixes by trip, keeps newer versions, and clears pending coordinates on denial', async () => {
  const stream = mocks.subscription!;
  await act(async () => {
    stream.onState('connected');
  });
  expect(connected).toBe(true);
  await act(async () => {
    stream.onUpdate(fix);
    stream.onUpdate({ ...fix, version: 1, latitude: 52 });
    stream.onUpdate({ ...fix, tripId: 'trip-b' });
    frame?.(0);
  });
  expect(mocks.updates).toHaveBeenCalledWith([fix, { ...fix, tripId: 'trip-b' }]);
  await act(async () => {
    stream.onUpdate(fix);
    stream.onBlocked('revoked');
  });
  expect(stream.signal.aborted).toBe(true);
  expect(frame).toBeNull();
  expect(connected).toBe(false);
  expect(mocks.unavailable).toHaveBeenCalled();
});

it('reconnects after token expiry only when the same signed-in administrator receives a fresh token', async () => {
  const expired = mocks.subscription!;
  expect(await expired.getAccessToken()).toBe('synthetic');
  await act(async () => {
    expired.onState('connected');
    expired.onBlocked('expired');
  });
  expect(expired.signal.aborted).toBe(true);
  expect(connected).toBe(false);
  expect(mocks.stream).toHaveBeenCalledTimes(1);
  await act(async () => {
    window.dispatchEvent(new Event('online'));
  });
  expect(mocks.stream).toHaveBeenCalledTimes(1);
  await act(async () => {
    mocks.token = 'renewed';
    mocks.authHandler?.('TOKEN_REFRESHED', { user: { id: 'admin-a' }, access_token: mocks.token });
    await Promise.resolve();
  });
  expect(mocks.stream).toHaveBeenCalledTimes(2);
  const renewed = mocks.subscription!;
  expect(await renewed.getAccessToken()).toBe('renewed');
  await act(async () => {
    renewed.onState('connected');
  });
  expect(connected).toBe(true);
  expect(mocks.reconnect).toHaveBeenCalledTimes(2);
});

it('rotates an already-live stream on a fresh token and never reconnects after revocation or sign-out', async () => {
  const original = mocks.subscription!;
  await original.getAccessToken();
  await act(async () => {
    original.onState('connected');
    mocks.token = 'renewed';
    mocks.authHandler?.('TOKEN_REFRESHED', { user: { id: 'admin-a' }, access_token: mocks.token });
    await Promise.resolve();
  });
  expect(original.signal.aborted).toBe(true);
  expect(mocks.stream).toHaveBeenCalledTimes(2);
  const renewed = mocks.subscription!;
  await act(async () => {
    renewed.onBlocked('revoked');
  });
  await act(async () => {
    mocks.token = 'later';
    mocks.authHandler?.('TOKEN_REFRESHED', { user: { id: 'admin-a' }, access_token: mocks.token });
    window.dispatchEvent(new Event('online'));
    await Promise.resolve();
  });
  expect(mocks.stream).toHaveBeenCalledTimes(2);
  await act(async () => {
    mocks.authHandler?.('SIGNED_OUT', null);
    mocks.authHandler?.('TOKEN_REFRESHED', { user: { id: 'admin-a' }, access_token: 'another' });
    await Promise.resolve();
  });
  expect(mocks.stream).toHaveBeenCalledTimes(2);
});

it('aborts immediately on sign-out and ignores later token refreshes', async () => {
  const original = mocks.subscription!;
  await original.getAccessToken();
  await act(async () => {
    original.onState('connected');
    original.onUpdate(fix);
    mocks.authHandler?.('SIGNED_OUT', null);
  });
  expect(original.signal.aborted).toBe(true);
  expect(frame).toBeNull();
  expect(mocks.unavailable).toHaveBeenCalled();
  await act(async () => {
    mocks.authHandler?.('TOKEN_REFRESHED', { user: { id: 'admin-a' }, access_token: 'new-token' });
    window.dispatchEvent(new Event('online'));
    await Promise.resolve();
  });
  expect(mocks.stream).toHaveBeenCalledTimes(1);
});

it('does not retry a denied stream on refresh or connectivity changes', async () => {
  const denied = mocks.subscription!;
  await denied.getAccessToken();
  await act(async () => {
    denied.onBlocked('unauthorized');
  });
  await act(async () => {
    mocks.authHandler?.('TOKEN_REFRESHED', { user: { id: 'admin-a' }, access_token: 'new-token' });
    window.dispatchEvent(new Event('online'));
    await Promise.resolve();
  });
  expect(mocks.stream).toHaveBeenCalledTimes(1);
  expect(denied.signal.aborted).toBe(true);
});

it('invalidates cached data when the authenticated school authority changes', async () => {
  const first = mocks.subscription!;
  await act(async () => {
    mocks.profile = { ...mocks.profile, tenant_id: 'tenant-b' };
    root.render(<Fixture />);
  });
  expect(first.signal.aborted).toBe(true);
  expect(mocks.unavailable).toHaveBeenCalled();
  expect(mocks.subscription?.tenantId).toBe('tenant-b');
});
