import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock('@/lib/supabase', () => ({ supabase: { rpc: mocks.rpc }, supabaseConfigError: null }));
vi.mock('@/lib/trackingFanout', () => ({ TRACKING_FANOUT_ENABLED: true }));
import { fetchGuardianBusVisibility } from './guardianLiveBusLocationService';

const topic = `safebus:bus:${'a'.repeat(64)}`;
const reply = (data: unknown, error: unknown = null) => Promise.resolve({ data, error });

describe('guardian tracking topic compatibility', () => {
  beforeEach(() => mocks.rpc.mockReset());
  it('maps the opaque topic supplied by v3', async () => {
    mocks.rpc.mockReturnValueOnce(reply([{ student_id: 's', tracking_topic: topic }]));
    expect((await fetchGuardianBusVisibility())[0].trackingTopic).toBe(topic);
    expect(mocks.rpc).toHaveBeenCalledWith('get_guardian_bus_visibility_v3');
  });
  it('falls back only when the requested v3 function is missing', async () => {
    mocks.rpc
      .mockReturnValueOnce(
        reply(null, { code: 'PGRST202', message: 'get_guardian_bus_visibility_v3 missing' }),
      )
      .mockReturnValueOnce(reply([{ student_id: 's' }]));
    expect((await fetchGuardianBusVisibility())[0].trackingTopic).toBeNull();
    expect(mocks.rpc).toHaveBeenLastCalledWith('get_guardian_bus_visibility_v2');
  });
  it('does not hide an authorization failure or unrelated missing dependency', async () => {
    for (const error of [
      { code: '42501', message: 'denied' },
      { code: '42883', message: 'internal dependency missing' },
    ]) {
      mocks.rpc.mockReset().mockReturnValueOnce(reply(null, error));
      await expect(fetchGuardianBusVisibility()).rejects.toThrow();
      expect(mocks.rpc).toHaveBeenCalledTimes(1);
    }
  });
});
