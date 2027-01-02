import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { createDirectGuardianProxy } from './direct-connect.mjs';

const key = 'e'.repeat(64);
const topic = 'safebus:bus:' + 'a'.repeat(64);
const other = 'safebus:bus:' + 'b'.repeat(64);
const epoch = 'c'.repeat(32);
const now = 1800000000000;
const claims = { sub: '11111111-1111-4111-8111-111111111111',
  session_id: '22222222-2222-4222-8222-222222222222',
  role: 'authenticated', aal: 'aal1', exp: now / 1000 + 600 };
const scope = '33333333-3333-4333-8333-333333333333';
const request = { client: '44444444-4444-4444-8444-444444444444',
  transport: 'uni_http_stream', protocol: 'json', encoding: 'json', data: { topic } };
const validAuth = 'Bearer test.jwt.signature';

async function fixture(t, overrides = {}) {
  const calls = [];
  const server = createServer(createDirectGuardianProxy({
    proxyKey: key, now: () => now,
    verify: async jwt => { calls.push(['verify', jwt]); return jwt === 'test.jwt.signature' ? claims : null; },
    authorize: async (asked, viewer) => {
      calls.push(['authorize', asked, viewer.sub]);
      return asked === topic ? { topic, scope, epoch, until: null } : null;
    }, ...overrides,
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  async function post(body = request, headers = {}, path = '/centrifugo/connect') {
    const r = await fetch(base + path, { method: 'POST', headers: {
      'content-type': 'application/json', 'authorization': validAuth, 'x-safebus-proxy-key': key, ...headers,
    }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  }
  return { post, calls };
}

test('only a freshly authorized topic receives a durable epoch channel and bounded expiry', async t => {
  const { post, calls } = await fixture(t);
  const reply = await post();
  assert.deepEqual(reply, { status: 200, body: { result: {
    user: createHash('sha256').update('profile:' + claims.sub).digest('hex'),
    expire_at: now / 1000 + 300,
    channels: ['safebus-guardian-' + topic.slice(-64) + '-' + epoch],
  } } });
  assert.deepEqual(calls, [['verify', 'test.jwt.signature'], ['authorize', topic, claims.sub]]);
});

test('missing or incorrect proxy credential cannot reach verification or DB', async t => {
  const { post, calls } = await fixture(t);
  assert.equal((await post(request, { 'x-safebus-proxy-key': '' })).status, 403);
  assert.equal((await post(request, { 'x-safebus-proxy-key': 'f'.repeat(64) })).status, 403);
  assert.equal((await post(request, {}, '/centrifugo/refresh')).status, 404);
  assert.deepEqual(calls, []);
});

test('reject invalid bearer, wrong topic, client-supplied channel, and other transports', async t => {
  const { post, calls } = await fixture(t);
  for (const response of [
    await post(request, { authorization: 'Bearer invalid.jwt.signature' }),
    await post({ ...request, data: { topic: other } }),
    await post({ ...request, data: { topic, channel: 'other' } }),
    await post({ ...request, transport: 'websocket' }),
  ]) {
    assert.equal(response.status, 200);
    assert.equal(response.body.disconnect.code, 4501);
    assert.equal(response.body.result, undefined);
  }
  assert.equal(calls.filter(c => c[0] === 'authorize').length, 1);
});

test('every reconnect reauthorizes; revoked permission cannot issue a grant', async t => {
  let allowed = true;
  const { post } = await fixture(t, { authorize: async () =>
    allowed ? { topic, scope, epoch, until: now / 1000 + 20 } : null });
  assert.equal((await post()).body.result.expire_at, now / 1000 + 20);
  allowed = false;
  assert.equal((await post()).body.disconnect.code, 4501);
});

test('uncertain DB state, invalid epoch, and an expired grant never grant access', async t => {
  let value = null;
  const { post } = await fixture(t, { authorize: async () => {
    if (value === null) throw Error('unavailable');
    return value;
  } });
  assert.equal((await post()).status, 503);
  for (const grant of [
    { topic, scope, epoch: 'restored-cache', until: null },
    { topic: other, scope, epoch, until: null },
    { topic, scope, epoch, until: now / 1000 },
    { topic, scope, epoch },
  ]) {
    value = grant;
    assert.equal((await post()).body.disconnect.code, 4501);
  }
});

test('admission remains charged until timed-out authorization actually settles', async t => {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  let entered;
  const inAuthorization = new Promise(resolve => { entered = resolve; });
  const { post } = await fixture(t, { maxPending: 1, requestTimeoutMs: 80,
    authorize: async () => { entered(); await wait; return { topic, scope, epoch, until: null }; } });
  const initial = post();
  await inAuthorization;
  assert.equal((await initial).status, 503);
  assert.equal((await post()).status, 503);
  release();
});
