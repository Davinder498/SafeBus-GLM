import assert from 'node:assert/strict';
import test from 'node:test';
import { createFanoutDb } from '../../apps/tracking-fanout/db.mjs';
import { fanoutConfig, renewalSweepIntervalMs } from '../../apps/tracking-fanout/config.mjs';

test('three-second cadence requires the reviewed non-production capacity target', () => {
  const projectRef = 'abcdefghijklmnopqrst';
  const env = {
    SAFEBUS_FANOUT_TARGET: 'hosted-capacity',
    SAFEBUS_FANOUT_SUPABASE_URL: `https://${projectRef}.supabase.co`,
    SAFEBUS_FANOUT_PUBLISHABLE_KEY: 'sb_publishable_test',
    SAFEBUS_FANOUT_DATABASE_URL: `postgresql://safebus_tracking_fanout:test@db.${projectRef}.supabase.co/postgres`,
    SAFEBUS_FANOUT_COALESCE_MS: '3000',
  };
  assert.throws(() => fanoutConfig(env, { projectRef: null }));
  assert.throws(() => fanoutConfig(env, { projectRef: 'deladookciebwvqojhkv' }));
  assert.throws(() => fanoutConfig(env, { projectRef: 'ckrkfylsyihwouvesypm' }));
  assert.equal(fanoutConfig(env, { projectRef }).coalesceMs, 3000);
  assert.equal(fanoutConfig(env, { projectRef }).spreadRenewals, true);
  const production = 'ckrkfylsyihwouvesypm';
  assert.throws(() => fanoutConfig({
    ...env,
    SAFEBUS_FANOUT_TARGET: 'production',
    SAFEBUS_FANOUT_SUPABASE_URL: `https://${production}.supabase.co`,
    SAFEBUS_FANOUT_DATABASE_URL: `postgresql://safebus_tracking_fanout:test@db.${production}.supabase.co/postgres`,
  }, { projectRef }), /cadence/);
});

test('database read counters include failed attempts and remain instance-local', async () => {
  let count = 0;
  const db = createFanoutDb({
    pool: { query: async () => {
      if (++count === 2) throw new Error('unavailable');
      return { rows: [] };
    } },
    connectionString: 'postgresql://example.test/db',
  });
  await db.authorize('topic', {});
  await assert.rejects(db.load('topic', {}));
  await db.load('topic', {});
  assert.equal(db.health().authorizationReads, 1);
  assert.equal(db.health().snapshotReads, 2);
});

test('renewal sweeps start before the shortest supported authorization deadline', () => {
  assert.equal(renewalSweepIntervalMs(5000, 5000), 1250);
  assert.equal(renewalSweepIntervalMs(10000, 60000), 10000);
  assert.equal(renewalSweepIntervalMs(15000, 15000), 3750);
});

class FakeClient {
  static instances = [];
  constructor() {
    this.handlers = new Map();
    this.queries = [];
    FakeClient.instances.push(this);
  }
  on(event, handler) {
    this.handlers.set(event, handler);
  }
  async connect() {}
  async query(statement) {
    this.queries.push(statement);
  }
  async end() {}
  emit(event) {
    this.handlers.get(event)?.();
  }
}

test('a listener reconnect reconciles every subscribed bus exactly once', async (t) => {
  FakeClient.instances = [];
  const timers = [];
  let reconnects = 0;
  let disconnects = 0;
  const db = createFanoutDb({
    pool: { query: async () => ({ rows: [] }) },
    connectionString: 'postgresql://example.test/db',
    Client: FakeClient,
    onTopic: () => {},
    onDisconnect: () => {
      disconnects += 1;
    },
    onReconnect: async () => {
      reconnects += 1;
    },
    timers: {
      setTimeout(fn) {
        timers.push(fn);
        return timers.length;
      },
      clearTimeout() {},
    },
    log: () => {},
  });
  db.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(FakeClient.instances.length, 1);
  assert.equal(reconnects, 0, 'the first connection has no missed wake-up window');

  FakeClient.instances[0].emit('end');
  assert.equal(db.health().listening, false);
  assert.equal(disconnects, 1);
  FakeClient.instances[0].emit('error');
  assert.equal(disconnects, 1);
  assert.equal(timers.length, 1);
  await timers[0]();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(FakeClient.instances.length, 2);
  assert.equal(reconnects, 1, 'the reconnect reads committed state even without a NOTIFY');
  assert.equal(db.health().listenerEpoch, 3);
  await db.close();
});

test('saturation rejects reads before queueing and releases admission after failure', async () => {
  let fail;
  const blocked = new Promise((_,reject)=> { fail=reject; });
  let calls=0;
  const db = createFanoutDb({connectionString:'fixture', maxPendingReads:1, pool:{
    query: async () => ++calls === 1 ? blocked : {rows:[{grant:{ok:true}}]},
  }});
  const first=db.load('topic',{});
  await assert.rejects(db.authorize('topic',{}),/limit reached/);
  assert.equal(calls,1);
  assert.equal(db.health().rejectedReads,1);
  fail(Error('busy'));
  await assert.rejects(first,/busy/);
  assert.ok(await db.authorize('topic',{}));
  assert.equal(db.health().pendingReads,0);
});
