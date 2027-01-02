import { test } from 'node:test';
import assert from 'node:assert/strict';
import { snapshotFromCommit, createPublishQueue, forwardCommittedBatch } from './publish.mjs';

const topic = 'safebus:bus:' + 'b'.repeat(64);
const progress = { revision: 'a'.repeat(64), position: 0.5, source: 'route_shape', stops: [
  { order: 1, serviceState: 'passed', etaStatus: 'passed', etaMinMinutes: null },
  { order: 2, serviceState: 'next', etaStatus: 'available', etaMinMinutes: 2 },
] };
const committed = (version, extra = {}) => ({ topic, busNumber: 'B2', tripStatus: 'active',
  locationState: 'fresh', recordedAt: new Date().toISOString(), latitude: 52.2,
  longitude: -113.7, accuracyM: 8, progress, version, ...extra });

test('one committed snapshot delivers matching fresh map and shared progress data', () => {
  const payload = committed(7);
  assert.deepEqual(snapshotFromCommit(payload), payload);
});

test('stale, missing, invalid and inactive commit metadata clears coordinates and progress', () => {
  for (const state of ['stale', 'missing', 'invalid']) {
    const snapshot = snapshotFromCommit(committed(8, { locationState: state }));
    assert.equal(snapshot.locationState, state);
    for (const key of ['latitude', 'longitude', 'accuracyM']) assert.equal(snapshot[key], null);
    assert.equal(snapshot.progress, undefined);
  }
  const inactive = snapshotFromCommit(committed(9, { tripStatus: 'inactive', locationState: 'inactive' }));
  assert.equal(inactive.locationState, 'inactive');
  assert.equal(inactive.recordedAt, null);
  assert.equal(inactive.latitude, null);
  assert.equal(inactive.progress, undefined);
  const paused = snapshotFromCommit(committed(10, { tripStatus: 'paused' }));
  assert.equal(paused.progress, undefined);
});

test('legacy or invalid fresh metadata is not reconstructed from a driver request', () => {
  assert.equal(snapshotFromCommit({ topic, busNumber: 'B2', tripStatus: 'active',
    version: 7, locationState: 'fresh' }), null);
  assert.equal(snapshotFromCommit(committed(7, { topic: 'nope' })), null);
  assert.equal(snapshotFromCommit(null), null);
  assert.equal(snapshotFromCommit(committed(7, { busNumber: '' })), null);
  assert.equal(snapshotFromCommit(committed(7, { latitude: 91 })), null);
  assert.equal(snapshotFromCommit(committed(7, { accuracyM: -1 })), null);
  assert.equal(snapshotFromCommit(committed(7, { recordedAt: 'not a date' })), null);
});

test('one active publication per topic; newer waiting commits supersede older arrivals', async () => {
  const posted = [];
  const completions = [];
  const queue = createPublishQueue({ broker: 'http://broker.internal:8080', concurrency: 2,
    fetchImpl: (_url, init) => {
      posted.push(JSON.parse(init.body));
      return new Promise(resolve => completions.push(() => resolve({ status: 204, body: null })));
    } });
  queue.offer(committed(1));
  queue.offer(committed(3));
  queue.offer(committed(2));
  queue.offer(committed(1));
  const other = 'safebus:bus:' + 'c'.repeat(64);
  queue.offer(committed(4, { topic: other }));
  assert.deepEqual(posted.map(s => [s.topic, s.version]), [[topic, 1], [other, 4]]);
  assert.equal(queue.metrics().waiting, 1);
  completions.shift()();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(posted.map(s => [s.topic, s.version]), [[topic, 1], [other, 4], [topic, 3]]);
  for (const complete of completions) complete();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(queue.metrics().published, 3);
  assert.equal(queue.metrics().superseded, 2);
  assert.equal(queue.metrics().active, 0);
  assert.equal(queue.metrics().waiting, 0);
});

test('queue is bounded and drains after a broker failure', async () => {
  let fail;
  const posted = [];
  const queue = createPublishQueue({ broker: 'http://broker.internal:8080', concurrency: 1, maxPending: 1,
    fetchImpl: (_url, init) => {
      const snapshot = JSON.parse(init.body);
      posted.push(snapshot.version);
      if (snapshot.version === 1) return new Promise((_resolve, reject) => { fail = reject; });
      return Promise.resolve({ status: 204, body: null });
    } });
  queue.offer(committed(1));
  queue.offer(committed(2));
  queue.offer(committed(3, { topic: 'safebus:bus:' + 'd'.repeat(64) }));
  assert.equal(queue.metrics().dropped, 1);
  fail(new Error('broker unavailable'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(posted, [1, 2]);
  assert.equal(queue.metrics().brokerErrors, 1);
  assert.equal(queue.metrics().published, 1);
});

test('private publication metadata never changes or leaks into driver ACKs', () => {
  const offered = [];
  const publish = committed(7);
  const accepted = { accepted: true, duplicate: false, stopTracking: false, nextPingInMs: 3000 };
  const duplicate = { ...accepted, duplicate: true };
  const stopped = { ...accepted, stopTracking: true };
  const rejected = { ...accepted, accepted: false };
  const denied = { status: 403, body: { error: 'forbidden' } };
  const entries = new Map([
    ['new', { status: 200, body: { ...accepted, publish } }],
    ['duplicate', { status: 200, body: { ...duplicate, publish } }],
    ['stopped', { status: 200, body: { ...stopped, publish } }],
    ['rejected', { status: 200, body: { ...rejected, publish } }],
    ['denied', denied],
  ]);
  const acks = forwardCommittedBatch(entries, { offer: entry => offered.push(entry) });
  assert.deepEqual(offered, [publish]);
  assert.deepEqual([...acks.values()], [
    { status: 200, body: accepted }, { status: 200, body: duplicate },
    { status: 200, body: stopped }, { status: 200, body: rejected }, denied,
  ]);
  assert.equal(entries.get('new').body.publish, publish);
});
