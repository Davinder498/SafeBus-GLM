import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FANOUT_CADENCES_MS,
  createFanoutCore,
  topicJitterMs,
} from '../../services/tracking-fanout/core.mjs';

const TOPIC = `safebus:bus:${'a'.repeat(64)}`;
const TOPIC_B = `safebus:bus:${'b'.repeat(64)}`;
const claims = { sub: 'guardian-a', role: 'authenticated', exp: 9999999999 };

function manualClock() {
  let current = 1_000_000;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => current,
    timers: {
      setTimeout(fn, ms) {
        const id = nextId++;
        timers.set(id, { fn, at: current + ms });
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
    },
    async advance(ms) {
      const target = current + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at);
        if (due.length === 0) break;
        const [id, timer] = due[0];
        timers.delete(id);
        current = timer.at;
        timer.fn();
        await new Promise((resolve) => setImmediate(resolve));
      }
      current = target;
    },
  };
}

function harness({ coalesceMs = 1000, maxConsecutiveDrops = 2 } = {}) {
  const clock = manualClock();
  const deliveries = [];
  const closed = [];
  const state = { version: 100, busNumber: '42', latitude: 53.5 };
  const grants = new Map([
    [TOPIC, true],
    [TOPIC_B, true],
  ]);
  let loads = 0;
  const core = createFanoutCore({
    coalesceMs,
    maxConsecutiveDrops,
    now: clock.now,
    timers: clock.timers,
    authorize: async (topic) => (grants.get(topic) ? { busNumber: '42' } : null),
    load: async (topic) => {
      loads += 1;
      return { ...state, topic, version: state.version };
    },
    onDeliver: () => true,
    onRevoke: (subscriber, reason) => closed.push({ id: subscriber.id, reason }),
    onFallback: (subscriber, reason) => closed.push({ id: subscriber.id, reason }),
  });
  const subscriber = (topic = TOPIC, extra = {}) => ({
    topic,
    claims,
    send: (sub, snapshot, kind) => {
      deliveries.push({ id: sub.id, kind, version: snapshot.version, latitude: snapshot.latitude });
      return extra.deliver === undefined ? true : extra.deliver;
    },
  });
  return { core, clock, deliveries, closed, state, grants, loads: () => loads, subscriber };
}

test('concurrent reconnects authorize each viewer but share an initial bus read', async () => {
  let reads = 0;
  let checks = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const core = createFanoutCore({
    authorize: async () => {
      checks++;
      return {};
    },
    load: async (topic) => {
      reads++;
      await gate;
      return { topic, version: 1 };
    },
    onDeliver: () => true,
  });
  const connections = Array.from({ length: 50 }, (_, index) =>
    core.addSubscriber({ topic: TOPIC, claims: { ...claims, sub: `guardian-${index}` } }),
  );
  await new Promise((resolve) => setImmediate(resolve));
  release();
  assert.equal((await Promise.all(connections)).filter((result) => result.ok).length, 50);
  assert.equal(checks, 50);
  assert.equal(reads, 1);
  core.close();
});

test('an invalidation during the first read requires a fresh snapshot', async () => {
  let release;
  let reads = 0;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const versions = [];
  const core = createFanoutCore({
    authorize: async () => ({}),
    load: async () => {
      reads++;
      if (reads === 1) {
        await gate;
        return { version: 1 };
      }
      return { version: 2 };
    },
    onDeliver: (_subscriber, snapshot) => {
      versions.push(snapshot.version);
      return true;
    },
  });
  const connection = core.addSubscriber({ topic: TOPIC, claims });
  await new Promise((resolve) => setImmediate(resolve));
  core.markDirty(TOPIC);
  release();
  assert.equal((await connection).ok, true);
  assert.equal(reads, 2);
  assert.deepEqual(versions, [2]);
  core.close();
});

test('expired or missing claims never receive a shared update', async () => {
  const clock = manualClock();
  const deliveries = [];
  const closed = [];
  let version = 0;
  const core = createFanoutCore({
    coalesceMs: 1000,
    now: clock.now,
    timers: clock.timers,
    authorize: async () => ({}),
    load: async () => ({ version: ++version, latitude: 53 }),
    onDeliver: (_sub, state) => {
      deliveries.push(state);
      return true;
    },
    onRevoke: (_sub, reason) => closed.push(reason),
  });
  assert.equal((await core.addSubscriber({ topic: TOPIC, claims: { sub: 'missing' } })).ok, false);
  assert.equal(
    (await core.addSubscriber({ topic: TOPIC, claims: { ...claims, exp: 1002 } })).ok,
    true,
  );
  assert.equal(deliveries.length, 1);
  await clock.advance(2000);
  core.markDirty(TOPIC);
  await clock.advance(1500);
  assert.equal(deliveries.length, 1);
  assert.deepEqual(closed, ['authorization_expired']);
  assert.equal(core.stats().subscribers, 0);
  core.close();
});

test('one shared read serves fifty guardians on the same bus', async () => {
  const { core, clock, deliveries, loads, subscriber, state } = harness();
  for (let index = 0; index < 50; index += 1) {
    assert.equal((await core.addSubscriber(subscriber())).ok, true);
  }
  assert.equal(deliveries.length, 50);
  assert.equal(
    deliveries.every((item) => item.kind === 'snapshot'),
    true,
  );
  assert.equal(loads(), 1, 'the connection wave shares one snapshot read per bus');
  deliveries.length = 0;
  state.version = 101;
  core.markDirty(TOPIC);
  await clock.advance(1300);
  assert.equal(loads(), 2, 'one coalesced read for the whole bus');
  assert.equal(deliveries.length, 50);
  assert.equal(
    deliveries.every((item) => item.kind === 'update'),
    true,
  );
});

test('many GPS changes inside one window produce one delivery per viewer', async () => {
  const { core, clock, deliveries, subscriber, state } = harness();
  await core.addSubscriber(subscriber());
  deliveries.length = 0;
  for (let index = 0; index < 100; index += 1) {
    state.version = 100 + index;
    core.markDirty(TOPIC);
    await clock.advance(5);
  }
  assert.equal(deliveries.length, 0, 'no delivery before the cadence elapses');
  await clock.advance(1300);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].version, 199);
});

test('older state never regresses a viewer', async () => {
  const { core, clock, deliveries, subscriber, state } = harness();
  await core.addSubscriber(subscriber());
  deliveries.length = 0;
  state.version = 100;
  core.markDirty(TOPIC);
  await clock.advance(1300);
  assert.equal(deliveries.length, 0, 'equal version is skipped');
  state.version = 90;
  core.markDirty(TOPIC);
  await clock.advance(1300);
  assert.equal(deliveries.length, 0, 'older version is skipped');
  state.version = 101;
  core.markDirty(TOPIC);
  await clock.advance(1300);
  assert.equal(deliveries.length, 1);
});

test('a reconnect always receives the current snapshot even with the same since version', async () => {
  const { core, clock, deliveries, subscriber, state } = harness();
  const result = await core.addSubscriber({ ...subscriber(), sinceVersion: 100 });
  assert.equal(result.ok, true);
  assert.equal(result.snapshot.version, 100);
  deliveries.length = 0;
  state.version = 101;
  core.markDirty(TOPIC);
  await clock.advance(1300);
  assert.equal(
    deliveries.length,
    1,
    'a later version is not suppressed by the reconnect since value',
  );
  assert.equal(deliveries[0].version, 101);
});

test('a same-version position change is delivered instead of being treated as stale', async () => {
  const { core, clock, deliveries, subscriber, state } = harness();
  await core.addSubscriber(subscriber());
  deliveries.length = 0;
  state.latitude = 53.6;
  core.markDirty(TOPIC);
  await clock.advance(1300);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].latitude, 53.6);
});

test('reconciliation reloads a committed position when its wake-up was lost', async () => {
  const { core, deliveries, subscriber, state } = harness();
  await core.addSubscriber(subscriber());
  deliveries.length = 0;
  state.version = 102;
  state.latitude = 53.7;
  assert.equal(await core.reconcileTopic(TOPIC), true);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].version, 102);
  assert.equal(deliveries[0].latitude, 53.7);
});

test('unauthorized topics are rejected without a read', async () => {
  const { core, grants, loads, subscriber } = harness();
  grants.set(TOPIC, false);
  const result = await core.addSubscriber(subscriber());
  assert.deepEqual(result, { ok: false, status: 403 });
  assert.equal(loads(), 0);
});

test('revocation removes the subscriber and reports a close reason', async () => {
  const { core, clock, deliveries, grants, closed, subscriber, state } = harness();
  await core.addSubscriber(subscriber());
  grants.set(TOPIC, false);
  assert.equal(await core.revalidateTopic(TOPIC), false);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].reason, 'unauthorized');
  assert.equal(core.stats().subscribers, 0);
  deliveries.length = 0;
  state.version = 101;
  core.markDirty(TOPIC);
  await clock.advance(1300);
  assert.equal(deliveries.length, 0, 'revoked viewers receive no later position');
});

test('backpressure drops stale updates then releases the viewer to polling', async () => {
  const { core, clock, closed, subscriber } = harness({ maxConsecutiveDrops: 2 });
  const slow = subscriber(TOPIC, { deliver: false });
  await core.addSubscriber(slow);
  assert.equal(core.stats().subscribers, 1);
  core.markDirty(TOPIC);
  await clock.advance(1300);
  core.markDirty(TOPIC);
  await clock.advance(1300);
  assert.equal(core.stats().fallbacks, 1);
  assert.equal(closed.at(-1).reason, 'backpressure');
  assert.equal(core.stats().subscribers, 0);
});

test('a bus with no viewers does not keep a coalescing timer', async () => {
  const { core, clock } = harness();
  core.markDirty(TOPIC);
  await clock.advance(5000);
  assert.equal(core.stats().flushes, 0);
  assert.equal(core.stats().buses, 0);
});

test('cadences are bounded to the three reviewed values', () => {
  assert.deepEqual(FANOUT_CADENCES_MS, [5000, 10000, 15000]);
  for (const coalesceMs of FANOUT_CADENCES_MS) {
    const core = createFanoutCore({
      coalesceMs,
      now: () => 0,
      load: async () => null,
      authorize: async () => null,
      onDeliver: () => true,
    });
    core.close();
  }
  assert.throws(
    () =>
      createFanoutCore({
        coalesceMs: 500,
        load: async () => null,
        authorize: async () => null,
        onDeliver: () => true,
      }),
    /coalesceMs/,
  );
});

test('deterministic jitter spreads a synchronized fleet inside the window', () => {
  const values = new Set();
  for (let index = 0; index < 5000; index += 1) {
    const topic = `safebus:bus:${index.toString(16).padStart(64, '0')}`;
    const jitter = topicJitterMs(topic, 10000);
    assert.ok(jitter >= 0 && jitter < 2000);
    values.add(jitter);
  }
  assert.ok(values.size > 100);
});
