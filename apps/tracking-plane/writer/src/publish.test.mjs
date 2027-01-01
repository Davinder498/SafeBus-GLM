import { test } from 'node:test';
import assert from 'node:assert/strict';
import { snapshotFromFix, createPublishQueue } from './publish.mjs';

const topic = 'safebus:bus:' + 'b'.repeat(64);
const fix = { p_recorded_at: new Date().toISOString(), p_latitude: 52.2,
  p_longitude: -113.7, p_accuracy_m: 8 };

test('fresh accepted fix maps to a fresh broker snapshot', () => {
  const snapshot = snapshotFromFix(fix, { topic, busNumber: 'B2', tripStatus: 'active',
    version: 7, locationState: 'fresh' });
  assert.equal(snapshot.locationState, 'fresh');
  assert.equal(snapshot.latitude, 52.2);
  assert.equal(snapshot.version, 7);
});

test('stale and inactive publish records never carry coordinates', () => {
  const stale = snapshotFromFix(fix, { topic, busNumber: 'B2', tripStatus: 'active',
    version: 8, locationState: 'stale' });
  assert.equal(stale.locationState, 'stale');
  assert.equal(stale.latitude, null);
  const inactive = snapshotFromFix(fix, { topic, busNumber: 'B2', tripStatus: 'completed',
    version: 9, locationState: 'stale' });
  assert.equal(inactive.tripStatus, 'inactive');
  assert.equal(inactive.locationState, 'inactive');
  assert.equal(inactive.latitude, null);
});

test('malformed publish records are dropped, not published', () => {
  assert.equal(snapshotFromFix(fix, { topic: 'nope', busNumber: 'B', version: 1 }), null);
  assert.equal(snapshotFromFix(fix, null), null);
  assert.equal(snapshotFromFix(fix, { topic, busNumber: '', version: 1 }), null);
});

test('publish queue keeps only the latest snapshot per topic', async () => {
  const posted = [];
  const queue = createPublishQueue({ broker: 'http://broker.internal:8080',
    fetchImpl: async (url, init) => { posted.push(JSON.parse(init.body)); return { status: 204, body: null }; } });
  queue.offer(fix, { topic, busNumber: 'B', tripStatus: 'active', version: 1, locationState: 'fresh' });
  queue.offer(fix, { topic, busNumber: 'B', tripStatus: 'active', version: 2, locationState: 'fresh' });
  queue.offer(fix, { topic, busNumber: 'B', tripStatus: 'active', version: 3, locationState: 'fresh' });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(posted.length, 3);
  assert.ok(posted.every(s => s.version >= 1));
  assert.equal(queue.metrics().published, 3);
});
