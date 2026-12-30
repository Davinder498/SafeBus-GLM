import { expect, it } from 'vitest';
import { liveOrigin } from '../../../packages/config/live-origin.js';
import { TRACKING_FANOUT_ENABLED } from '@/lib/trackingFanout';

it('loads the shared tracking client without web-only settings and defaults to fallback outside reviewed builds', () => {
  expect(TRACKING_FANOUT_ENABLED).toBe(false);
});

it('pins reviewed releases and never forwards credentials to a preview origin', () => {
  const url = 'https://ckrkfylsyihwouvesypm.supabase.co';
  expect(liveOrigin('production', url, 'reviewed')).toBe('https://safebus.kids');
  expect(liveOrigin('production', url, 'reviewed-dell')).toBe('https://tracking.safebus.kids');
  expect(liveOrigin('development', url, 'reviewed-dell')).toBe('');
  expect(liveOrigin('production', url, 'https://unreviewed.example')).toBe('');
  expect(liveOrigin('development', url, 'reviewed')).toBe('');
  expect(liveOrigin('production', url, '')).toBe('');
  expect(liveOrigin('production', url + '.invalid', 'reviewed')).toBe('');
});
