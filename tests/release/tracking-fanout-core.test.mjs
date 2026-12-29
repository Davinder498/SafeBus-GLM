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

test('sweeps renew viewers proactively and keep individual revocations isolated', async () => {
  const clock = manualClock();
  const delivered = [];
  const checks = [];
  let version = 1;
  const core = createFanoutCore({
    coalesceMs: 1000,
    revalidateMs: 10000,
    now: clock.now,
    timers: clock.timers,
    authorize: async (_topic, viewer) => {
      checks.push(viewer.sub);
      return viewer.sub === 'revoked' && checks.length > 2 ? null : {};
    },
    load: async () => ({ version }),
    onDeliver: (viewer) => {
      delivered.push(viewer.claims.sub);
      return true;
    },
  });
  await core.addSubscriber({ topic: TOPIC, claims: { ...claims, sub: 'revoked' } });
  await core.addSubscriber({ topic: TOPIC, claims: { ...claims, sub: 'valid' } });
  await clock.advance(5000);
  await core.sweepExpired();
  assert.deepEqual(checks, ['revoked', 'valid', 'revoked', 'valid']);
  assert.equal(core.stats().subscribers, 1);
  delivered.length = 0;
  version++;
  core.markDirty(TOPIC);
  await clock.advance(1300);
  assert.deepEqual(delivered, ['valid']);
  core.close();
});

test('test capacity renewals are distributed before the original grant deadline', async () => {
  const clock = manualClock();
  const checks = [];
  const core = createFanoutCore({
    coalesceMs: 1000,
    revalidateMs: 10000,
    spreadRenewals: true,
    now: clock.now,
    timers: clock.timers,
    authorize: async (_topic, viewer) => { checks.push(viewer.sub); return {}; },
    load: async () => ({ version: 1 }),
    onDeliver: () => true,
  });
  for (let index = 0; index < 50; index++)
    await core.addSubscriber({ topic: TOPIC, claims: { ...claims, sub: `viewer-${index}` } });
  checks.length = 0;
  await clock.advance(3000);
  await core.sweepExpired();
  assert.ok(checks.length > 0 && checks.length < 50);
  await clock.advance(2000);
  await core.sweepExpired();
  assert.equal(checks.length, 50);
  core.close();
});

test('stalled reauthorization is bounded across overlapping sweeps and late results', async () => {
  const clock = manualClock();
  let hold = false;
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const core = createFanoutCore({
    coalesceMs: 1000,
    revalidateMs: 10000,
    reauthorizationConcurrency: 1,
    reauthorizationTimeoutMs: 1000,
    now: clock.now,
    timers: clock.timers,
    authorize: async () => {
      calls++;
      if (hold) await gate;
      return {};
    },
    load: async () => ({ version: 1 }),
    onDeliver: () => true,
  });
  await core.addSubscriber({ topic: TOPIC, claims });
  await core.addSubscriber({ topic: TOPIC_B, claims: { ...claims, sub: 'guardian-b' } });
  hold = true;
  await clock.advance(5000);
  const first = core.sweepExpired();
  assert.equal(core.sweepExpired(), first);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 3);
  await clock.advance(1000);
  await first;
  assert.equal(calls, 3, 'a timed-out underlying call retains its slot');
  assert.equal(core.stats().authTimeouts, 1);
  assert.equal(core.stats().authSaturated, 1);
  assert.equal(core.stats().subscribers, 1, 'saturation does not revoke a still-valid grant');
  await clock.advance(4000);
  await core.sweepExpired();
  assert.equal(core.stats().subscribers, 0, 'the original grant deadline is never extended');
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(core.stats().subscribers, 0, 'late success cannot resurrect access');
  core.close();
});

test('earliest expiry is renewed first with one lane', async () => {
  const clock = manualClock();
  const order = [];
  const core = createFanoutCore({
    coalesceMs: 1000,
    revalidateMs: 10000,
    reauthorizationConcurrency: 1,
    now: clock.now,
    timers: clock.timers,
    authorize: async (_topic, viewer) => {
      order.push(viewer.sub);
      return {};
    },
    load: async () => ({ version: 1 }),
    onDeliver: () => true,
  });
  await core.addSubscriber({ topic: TOPIC, claims: { ...claims, sub: 'later' } });
  await core.addSubscriber({ topic: TOPIC_B, claims: { ...claims, sub: 'sooner', exp: 1009 } });
  order.length = 0;
  await clock.advance(5000);
  await core.sweepExpired();
  assert.deepEqual(order, ['sooner', 'later']);
  core.close();
});

test('a flush-triggered revalidation shares the sweep check and cannot resurrect a removed viewer', async () => {
  const clock = manualClock();
  let hold = false;
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const core = createFanoutCore({
    coalesceMs: 1000,
    revalidateMs: 10000,
    now: clock.now,
    timers: clock.timers,
    authorize: async () => {
      calls++;
      if (hold) await gate;
      return {};
    },
    load: async () => ({ version: 1 }),
    onDeliver: () => true,
  });
  const viewer = await core.addSubscriber({ topic: TOPIC, claims });
  hold = true;
  await clock.advance(5000);
  const sweep = core.sweepExpired();
  await new Promise((resolve) => setImmediate(resolve));
  const explicit = core.revalidateTopic(TOPIC);
  assert.equal(calls, 2, 'the viewer has one initial check and one shared renewal');
  core.removeSubscriber(viewer.id);
  await Promise.all([sweep, explicit]);
  assert.equal(core.stats().subscribers, 0);
  release();
  core.close();
});

test('a saturated renewal preserves a cadence-bounded retry of the last position', async () => {
  const clock = manualClock();
  let hold = false;
  let missOnce = false;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const deliveries = [];
  const core = createFanoutCore({
    coalesceMs: 1000,
    revalidateMs: 10000,
    reauthorizationConcurrency: 1,
    now: clock.now,
    timers: clock.timers,
    authorize: async (topic) => {
      if (hold && topic === TOPIC) await gate;
      return {};
    },
    load: async (topic) => {
      if (topic === TOPIC_B && missOnce) {
        missOnce = false;
        return null;
      }
      return { version: hold ? 2 : 1 };
    },
    onDeliver: (viewer, snapshot, kind) => {
      deliveries.push([viewer.topic, snapshot.version, kind]);
      return true;
    },
  });
  await core.addSubscriber({ topic: TOPIC, claims });
  await core.addSubscriber({ topic: TOPIC_B, claims: { ...claims, sub: 'guardian-b' } });
  deliveries.length = 0;
  hold = true;
  missOnce = true;
  const pending = core.revalidateTopic(TOPIC);
  await new Promise((resolve) => setImmediate(resolve));
  core.markDirty(TOPIC_B);
  await clock.advance(1300);
  assert.equal(core.stats().authSaturated, 1);
  assert.deepEqual(deliveries, []);
  release();
  await pending;
  await clock.advance(1300);
  assert.deepEqual(deliveries, [[TOPIC_B, 2, 'update']]);
  core.close();
});

test('two unavailable snapshots after successful renewal close the affected stream', async () => {
  const clock = manualClock();
  let available = true;
  const closed = [];
  const core = createFanoutCore({
    coalesceMs: 1000,
    now: clock.now,
    timers: clock.timers,
    authorize: async () => ({}),
    load: async () => (available ? { version: 1 } : null),
    onDeliver: () => true,
    onRevoke: (_viewer, reason) => closed.push(reason),
  });
  await core.addSubscriber({ topic: TOPIC, claims });
  available = false;
  core.markDirty(TOPIC);
  await clock.advance(1300);
  assert.deepEqual(closed, ['tracking_unavailable']);
  assert.equal(core.stats().subscribers, 0);
  core.close();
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

test('immediate committed wake-up rechecks the actual audience, including more than one batch', async ()=>{
 const clock=manualClock();
 const batches=[];
 let fix=1;
 const received=[];
 const disconnected=[];
 let authorized=true;
 const core=createFanoutCore({
   coalesceMs:0,now:clock.now,timers:clock.timers,
   load:async(topic)=>({topic,version:fix,busNumber:'42'}),
   authorize:async()=>({busNumber:'42'}),
   authorizedViewers:async(_,viewers)=>{
     batches.push(viewers.length);
     return viewers.map((user)=>authorized||user.sub!=='0');
   },
   onDeliver:()=>true,
 });
 for (let n=0;n<513;n++){
  assert.ok((await core.addSubscriber({
    topic:TOPIC,claims:{...claims,sub:String(n)},
    send:(_,snapshot,kind)=>{if(kind==='update')received.push(snapshot.version);return true;},
    onClose:reason=>disconnected.push(reason),
  })).ok);
 }
 authorized=false;
 fix=2;
 core.markDirty(TOPIC);
 await clock.advance(0);
 assert.deepEqual(batches,[512,1]);
 assert.deepEqual(disconnected,['unauthorized']);
 assert.deepEqual(received,Array(512).fill(2));
 core.invalidateAccess();
 assert.equal(core.stats().subscribers,0);
 assert.equal(disconnected.length,513);
 core.close();
});

test('immediate mode refuses absent or malformed grants and never spins on DAL failure',async()=>{
 const clock=manualClock();
 let calls=0;
 const defaults={coalesceMs:0,now:clock.now,timers:clock.timers,
  load:async()=>({topic:TOPIC, version:++calls}), authorize:async()=>({busNumber:'42'}),onDeliver:()=>true};
 assert.throws(()=>createFanoutCore(defaults));
 const core=createFanoutCore({...defaults,authorizedViewers:async()=>[1]});
 const incoming=[];
 await core.addSubscriber({topic:TOPIC,claims,send:(_,fix)=>{incoming.push(fix.version);return true;}});
 core.markDirty(TOPIC);
 await clock.advance(0);
 assert.deepEqual(incoming,[1]);
 assert.equal(core.stats().subscribers,0);
 core.close();
});

test('change committed during an earlier snapshot drains without a second GPS clock',async()=>{
 const clock=manualClock();
 let release,version=0;
 const pending = new Promise(resolve=>{release=resolve});
 const fixes=[];
 const core=createFanoutCore({
   coalesceMs:0,now:clock.now,timers:clock.timers,
   load:async(topic)=>{
     const captured=++version;
     if(captured===2) await pending;
     return {topic,version:captured,busNumber:'42'};
   },
   authorize:async()=>({busNumber:'42'}),
   authorizedViewers:async()=>[true],
   onDeliver:(_,fix)=>{fixes.push(fix.version);return true;},
 });
 await core.addSubscriber({topic:TOPIC,claims});
 core.markDirty(TOPIC);
 await clock.advance(0);
 core.markDirty(TOPIC);
 release();
 await new Promise(resolve=>setImmediate(resolve));
 await clock.advance(0);
 assert.deepEqual(fixes,[1,2,3]);
 core.close();
});

test('combined read binds each decision to its original viewer during churn', async () => {
 const clock=manualClock();
 const sent=[];
 let release;
 const firstRead=new Promise(resolve=>{release=resolve;});
 let reads=0;
 const core=createFanoutCore({
   coalesceMs:0,now:clock.now,timers:clock.timers,
   authorize:async()=>({busNumber:'42'}),
   load:async()=>({topic:TOPIC,version:1}),
   authorizedViewers:async()=>assert.fail('unexpected second read'),
   readAudience:async(_,people)=>{
     reads++;
     if(reads===1) await firstRead;
     return {snapshot:{topic:TOPIC,version:reads+1},allowed:people.map(person=>person.sub!=='blocked')};
   },
   onDeliver:()=>true,
 });
 const join=sub=>core.addSubscriber({topic:TOPIC,claims:{...claims,sub},send:(_,fix,kind)=>{if(kind==='update')sent.push([sub,fix.version]);return true}});
 const early=await join('early');
 await join('blocked');
 await join('staying');
 core.markDirty(TOPIC);
 await clock.advance(0);
 core.removeSubscriber(early.id);
 await join('late');
 release();
 await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(sent,[['staying',2]]);
 assert.equal(core.stats().subscribers,2);
 core.markDirty(TOPIC);
 await clock.advance(0);
 assert.deepEqual(sent,[['staying',2],['staying',3],['late',3]]);
 assert.equal(reads,2);
 core.close();
});
