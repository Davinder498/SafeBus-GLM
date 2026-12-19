import { expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock('@/lib/supabase', () => ({ supabase: { rpc: mocks.rpc }, supabaseConfigError: null }));
vi.mock('@/lib/trackingFanout', () => ({ TRACKING_FANOUT_ENABLED: false }));
import { fetchGuardianBusVisibility } from './guardianLiveBusLocationService';

it('uses the existing v2 RPC when fanout is disabled', async () => {
  mocks.rpc.mockResolvedValue({ data: [], error: null });
  await expect(fetchGuardianBusVisibility()).resolves.toEqual([]);
  expect(mocks.rpc).toHaveBeenCalledOnce();
  expect(mocks.rpc).toHaveBeenCalledWith('get_guardian_bus_visibility_v2');
});
