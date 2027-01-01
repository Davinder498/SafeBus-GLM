import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSessions } from './sessions.mjs';

const topic = 'safebus:bus:' + 'a'.repeat(64);
const claims = { sub: '11111111-1111-1111-1111-111111111111',
  session_id: '22222222-2222-2222-2222-222222222222', role: 'authenticated',
  aal: 'aal1', exp: Math.floor(Date.now() / 1000) + 3600 };
const snapshot = { topic, busNumber: 'B1', tripStatus: 'active', version: 42,
  recordedAt: new Date().toISOString(), latitude: 52.1, longitude: -113.8,
  accuracyM: 5, locationState: 'fresh', progress: null };

function fakeDb({ allow = true, listening = true } = {}) {
  return {
    health: () => ({ listening }),
    authorize: async () => allow ? { busNumber: 'B1', scope: '33333333-3333-3333-3333-333333333333', until: null } : null,
    readAudience: async (t, viewers) => ({
      snapshot: allow ? snapshot : null,
      allowed: viewers.map(() => allow),
    }),
  };
}
function fakeBroker() {
  const calls = [];
  return { calls,
    registerGeneration: async (t, c, s) => { calls.push(['register', t, c, s]); return 204; },
    retireGeneration: async t => { calls.push(['retire', t]); return 204; },
    disconnect: async u => { calls.push(['disconnect', u]); return 204; },
    publish: async snap => { calls.push(['publish', snap.channel, snap.version]); return 204; },
  };
}
const setup = ({ allow } = {}) => {
  const broker = fakeBroker();
  const sessions = createSessions({ db: fakeDb({ allow }),
    verify: async () => claims, signingKey: 'k'.repeat(64), broker,
    maxConnections: 100, revalidateMs: 60000 });
  return { sessions, broker };
};

test('issue returns a token, channel map and snapshot, and registers the generation', async () => {
  const { sessions, broker } = setup();
  const grant = await sessions.issue('Bearer x', [topic]);
  assert.ok(grant.token.split('.').length === 3);
  assert.equal(grant.channels[topic].startsWith('safebus-guardian-' + 'a'.repeat(64) + '-'), true);
  assert.equal(grant.snapshots.length, 1);
  const registered = broker.calls.find(c => c[0] === 'register');
  assert.equal(registered[1], topic);
  assert.equal(registered[2], grant.channels[topic]);
  assert.ok(registered[3] >= 60 && registered[3] <= 900);
  const published = broker.calls.find(c => c[0] === 'publish');
  assert.equal(published[1], grant.channels[topic]);
  sessions.close();
});

test('a denied viewer receives no grant and nothing is registered', async () => {
  const { sessions, broker } = setup({ allow: false });
  const grant = await sessions.issue('Bearer x', [topic]);
  assert.equal(grant, null);
  assert.equal(broker.calls.length, 0);
  sessions.close();
});

test('ACL invalidation retires the generation and disconnects members', async () => {
  const { sessions, broker } = setup();
  const grant = await sessions.issue('Bearer x', [topic]);
  const crypto = await import('node:crypto');
  const key = crypto.createHash('sha256').update('profile:' + claims.sub).digest('hex');
  sessions.invalidate(key);
  assert.ok(broker.calls.some(c => c[0] === 'retire' && c[1] === topic));
  assert.ok(broker.calls.some(c => c[0] === 'disconnect'));
  assert.equal(sessions.stats().sessions, 0);
  sessions.close();
});

test('revalidation sweep retires a bus when a member is denied, refreshes otherwise', async () => {
  const db = fakeDb();
  let allow = true;
  db.readAudience = async (t, viewers) => ({ snapshot, allowed: viewers.map(() => allow) });
  const broker = fakeBroker();
  const sessions = createSessions({ db, verify: async () => claims,
    signingKey: 'k'.repeat(64), broker, maxConnections: 100, revalidateMs: 60000 });
  await sessions.issue('Bearer x', [topic]);
  allow = false;
  await sessions.revalidate();
  assert.ok(broker.calls.some(c => c[0] === 'retire' && c[1] === topic));
  assert.equal(sessions.stats().sessions, 0);
  sessions.close();
});

test('three failed sweeps fail closed and retire everything', async () => {
  const db = fakeDb();
  let failing = false;
  db.readAudience = async (t, viewers) => {
    if (failing) throw Error('database unavailable');
    return { snapshot, allowed: viewers.map(() => true) };
  };
  const broker = fakeBroker();
  const sessions = createSessions({ db, verify: async () => claims,
    signingKey: 'k'.repeat(64), broker, maxConnections: 100, revalidateMs: 60000 });
  await sessions.issue('Bearer x', [topic]);
  failing = true;
  await sessions.revalidate();
  await sessions.revalidate();
  assert.equal(sessions.stats().sessions, 1); // not yet
  await sessions.revalidate();
  assert.equal(sessions.stats().sessions, 0); // fail closed
  sessions.close();
});
