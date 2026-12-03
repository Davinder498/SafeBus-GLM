import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  RELAY_VIEWERS_PLAN,
  relayViewerPlan,
  relaySnapshotFromRow,
  relayViewerMismatches,
  delayPercentiles,
} from '../../scripts/lib/recovery-relay-viewers.mjs';
import {
  capacityAccountCount,
  assertCapacityScope,
} from '../../scripts/lib/recovery-capacity-cleanup.mjs';

const topic = 'safebus:bus:' + 'a'.repeat(64);
const row = {
  topic,
  bus_number: 'CAP-1',
  trip_status: 'active',
  version: '1800000000000000',
  sequence: '7',
  recorded_at: '2026-11-30T12:00:00.000Z',
  latitude: 52.26,
  longitude: -113.81,
  accuracy_m: 5,
};

test('the bounded relay profile is exactly ten buses and 500 viewers', () => {
  assert.deepEqual(relayViewerPlan(), {
    buses: 10,
    viewersPerBus: 50,
    viewers: 500,
    confirmation: 'RUN_RECOVERY_RELAY_VIEWERS_500',
  });
  assert.equal(RELAY_VIEWERS_PLAN.viewers, 500);
  assert.throws(() => relayViewerPlan(11, 50), /RELAY_VIEWER_BUSES_INVALID/);
  assert.throws(() => relayViewerPlan(10, 51), /RELAY_VIEWER_COUNT_INVALID/);
});

test('the larger synthetic guardian scope is accepted only with its matching account count', () => {
  const scope = {
    run: '123-1',
    buses: 10,
    guardianCount: 500,
    tenantIds: ['a'.repeat(36), 'b'.repeat(36)],
    emails: Array.from({ length: 511 }, (_, i) => `capacity-load-123-1-${i}@example.test`),
  };
  assert.equal(capacityAccountCount(10, 500), 511);
  assert.doesNotThrow(() => assertCapacityScope(scope));
  assert.throws(
    () => assertCapacityScope({ ...scope, emails: scope.emails.slice(0, 510) }),
    /CAPACITY_SCOPE_INVALID/,
  );
});

test('the relay snapshot preserves fresh coordinates and expires stale samples', () => {
  const fresh = relaySnapshotFromRow(row, Date.parse('2026-11-30T12:00:30.000Z'));
  assert.equal(fresh.locationState, 'fresh');
  assert.equal(fresh.sequence, 7);
  assert.equal(fresh.latitude, 52.26);
  const stale = relaySnapshotFromRow(
    { ...row, recorded_at: '2026-11-30T11:57:00.000Z' },
    Date.parse('2026-11-30T12:00:30.000Z'),
  );
  assert.equal(stale.locationState, 'stale');
  assert.equal(stale.latitude, null);
  assert.equal(stale.longitude, null);
  const missing = relaySnapshotFromRow({ ...row, recorded_at: null });
  assert.equal(missing.locationState, 'missing');
  assert.equal(missing.latitude, null);
});

test('all 500 viewer final positions must match their bus sequence and coordinates', () => {
  const expected = {
    [topic]: { sequence: 3, latitude: 52.26, longitude: -113.81 },
  };
  const viewers = Array.from({ length: 50 }, () => ({
    topic,
    last: { sequence: 3, latitude: 52.26, longitude: -113.81 },
  }));
  assert.deepEqual(relayViewerMismatches(viewers, expected), []);
  viewers[49].last = { sequence: 2, latitude: 52.26, longitude: -113.81 };
  assert.deepEqual(relayViewerMismatches(viewers, expected), [
    { topic, reason: 'sequence' },
  ]);
  assert.deepEqual(delayPercentiles([5, 10, 20, 40]).p99, 40);
});

test('the protected Recovery workflow exposes only the reviewed relay profile', async () => {
  const workflow = await readFile(
    new URL('../../.github/workflows/run-recovery-candidate.yml', import.meta.url),
    'utf8',
  );
  assert.match(workflow, /relay-viewers-500/);
  assert.match(workflow, /workload=relay_viewers/);
  assert.match(workflow, /RUN_RECOVERY_RELAY_VIEWERS_500/);
  assert.match(workflow, /run-recovery-relay-viewers\.mjs/);
  assert.match(workflow, /SAFEBUS_RELAY_VIEWERS_PER_BUS: '50'/);
});
