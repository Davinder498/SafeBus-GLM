import { expect, it } from 'vitest';
import { TRACKING_FANOUT_ENABLED } from '@/lib/trackingFanout';

it('loads the shared tracking client without web-only settings and keeps mobile on polling', () => {
  expect(TRACKING_FANOUT_ENABLED).toBe(false);
});
