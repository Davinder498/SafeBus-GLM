import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createTrackingGateway } from '../../apps/tracking-fanout/gateway.mjs';
import { connectGateway, serveGateway } from '../../apps/tracking-fanout/private-link.mjs';
import { createFanoutServer } from '../../apps/tracking-fanout/server.mjs';
import { createFanoutCore } from '../../services/tracking-fanout/core.mjs';
import { createFanoutDb } from '../../apps/tracking-fanout/db.mjs';
import {
  fanoutConfig,
  renewalSweepIntervalMs,
  relayConfig,
} from '../../apps/tracking-fanout/config.mjs';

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
  assert.throws(() => relayConfig(env, { projectRef }), /forbidden/);
  const { SAFEBUS_FANOUT_DATABASE_URL, ...safe } = env;
  assert.ok(SAFEBUS_FANOUT_DATABASE_URL);
  assert.equal('connectionString' in relayConfig(safe, { projectRef }), false);
  assert.throws(() => relayConfig({ ...safe, PGPASSWORD: 'fixture' }, { projectRef }), /forbidden/);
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

const busTopic = 'safebus:bus:' + 'a'.repeat(64);
const adminTopic = 'safebus:admin:00000000-0000-0000-0000-000000000001';
const signed = {
  sub: 'viewer',
  role: 'authenticated',
  session_id: 'signed-session',
  aal: 'aal1',
  exp: 9999999999,
};

test('private gateway refuses arbitrary operations, forged, expired and cross-link sessions', async () => {
  let reads = 0;
  let time = 1000;
  const db = {
    health: () => ({ listening: true }),
    authorize: async (topic, claims) => {
      reads++;
      assert.deepEqual(claims, signed);
      return { scope: 'one' };
    },
  };
  const options = {
    db,
    verify: async (token) => (token === 'signed' ? signed : null),
    maxConnections: 1,
    now: () => time,
  };
  const gateway = createTrackingGateway(options);
  assert.equal(await gateway.request(['verify', { ...signed }]), null);
  assert.equal(await gateway.request(['verify', 'invalid']), null);
  const grant = await gateway.request(['verify', 'signed']);
  assert.deepEqual(Object.keys(grant).sort(), ['exp', 'handle', 'sub']);
  const other = createTrackingGateway(options);
  await assert.rejects(other.request(['authorize', busTopic, grant.handle]));
  for (const msg of [
    ['query', 'select 1'],
    ['snapshot', 'net.http_request_queue', grant.handle],
    ['authorize', busTopic, signed],
    ['authorize', adminTopic, grant.handle, signed],
    ['snapshot', busTopic, grant.handle, [signed]],
    ['snapshot', busTopic, null, Array(513).fill(grant.handle)],
    ['snapshot', adminTopic + ':untrusted', grant.handle],
    ['listen', 'net'],
    ['verify', 'signed'],
  ])
    await assert.rejects(gateway.request(msg), /Invalid private/);
  assert.equal(reads, 0);
  assert.ok(await gateway.request(['authorize', busTopic, grant.handle]));
  time = signed.exp * 1000;
  await assert.rejects(gateway.request(['authorize', busTopic, grant.handle]));
  assert.equal(reads, 1);
  gateway.close();
  await assert.rejects(gateway.request(['verify', 'signed']));
});

test('private transport binds verified sessions, forwards committed wakes and cuts off on lost listener', async (t) => {
  const name = 'safebus-' + randomUUID();
  const path =
    process.platform === 'win32' ? '\\\\.\\pipe\\' + name : join(tmpdir(), name + '.sock');
  const events = [];
  let online = true;
  const calls = [];
  const db = {
    health: () => ({ listening: online }),
    authorize: async (topic, claims) => (claims.sub === 'viewer' ? { scope: 'one' } : null),
    load: async (topic, claims) => ({ topic, owner: claims.sub, version: 1 }),
    readAudience: async (topic, viewers, source) => {
      calls.push([topic, viewers.map((v) => v.sub), source.sub]);
      return { snapshot: { topic, version: 9 }, allowed: viewers.map((v) => v.sub === 'viewer') };
    },
    authorizedViewers: async (_, viewers) => viewers.map((v) => v.sub === 'viewer'),
  };
  const server = serveGateway({
    db,
    project: 'fixture',
    verify: async (token) => (token === 'signed' ? signed : { ...signed, sub: 'other' }),
    maxConnections: 5,
  });
  await server.listen(path);
  const client = connectGateway({
    path,
    project:'fixture',
    onTopic: (key) => events.push(['bus', key]),
    onAccessChanged: (key) => {
      events.push(['acl', key]);
      http.accessChanged(key);
    },
    onAdmin: (key) => events.push(['admin', key]),
    onDisconnect: () => {
      events.push(['disconnect']);
      http.listenerDisconnected();
    },
  });
  const core = createFanoutCore({
    coalesceMs: 0,
    authorize: client.authorize,
    load: client.load,
    authorizedViewers: client.authorizedViewers,
    readAudience: client.readAudience,
    onDeliver: () => true,
  });
  const http = createFanoutServer({
    core,
    authorize: client.authorize,
    verify: client.verify,
    health: client.health,
    releaseSession: client.releaseSession,
  });
  const { port } = await http.listen(0);
  const stream = async (bearer) =>
    fetch(`http://127.0.0.1:${port}/tracking/live?topics=${busTopic}`, {
      headers: { Authorization: 'Bearer ' + bearer },
      signal: AbortSignal.timeout(6000),
    });
  t.after(async () => {
    await http.close();
    core.close();
    client.close();
    await server.close();
  });
  assert.equal(client.health().listening, false);
  client.start();
  const until = async (condition) => {
    for (let i = 0; i < 200; i++) {
      if (condition()) return;
      await delay(10);
    }
    assert.fail('listener state did not arrive');
  };
  await until(() => client.health().listening);
  assert.equal((await stream('foreign')).status, 403);
  const original = await stream('signed');
  assert.equal(original.status, 200);
  const a = await client.verify('signed');
  const b = await client.verify('foreign');
  assert.deepEqual(await client.authorize(busTopic, a), { scope: 'one' });
  assert.equal(await client.authorize(busTopic, b), null);
  assert.deepEqual((await client.readAudience(busTopic, [a, b, a], a)).allowed, [
    true,
    false,
    true,
  ]);
  assert.deepEqual(calls, [[busTopic, ['viewer', 'other', 'viewer'], 'viewer']]);
  assert.deepEqual(await client.authorizedViewers(busTopic, [b, a]), [false, true]);
  const adminBatch = adminTopic + ':' + '1'.repeat(64);
  assert.equal((await client.load(adminBatch, a)).topic, adminBatch);
  server.notify('topic', busTopic);
  server.notify('admin', '2'.repeat(64) + ':' + '3'.repeat(64));
  server.notify('acl', 'recheck');
  await until(() => events.length === 3);
  assert.deepEqual(
    events.map(([kind]) => kind),
    ['bus', 'admin', 'acl'],
  );
  assert.match(await original.text(), /permissions_changed/);
  const reopened = await stream('signed');
  assert.equal(reopened.status, 200);
  const replacement = await client.verify('signed');
  client.releaseSession(a);
  assert.deepEqual((await client.readAudience(busTopic, [a, b, replacement], a)).allowed, [
    false,
    false,
    true,
  ]);
  await assert.rejects(client.authorize(busTopic, a));
  online = false;
  server.disconnect();
  await until(() => events.some(([kind]) => kind === 'disconnect'));
  assert.equal(client.health().listening, false);
  assert.match(await reopened.text(), /tracking_unavailable/);
  assert.equal((await stream('signed')).status, 503);
  await assert.rejects(client.load(busTopic, b));
  online = true;
  await until(() => client.health().listening);
  await assert.rejects(client.authorize(busTopic, b));
  assert.ok(await client.verify('signed'));
});
