import assert from 'node:assert/strict';
import test from 'node:test';
import { createFanoutCore } from '../../services/tracking-fanout/core.mjs';
import { createFanoutServer } from '../../apps/tracking-fanout/server.mjs';
import { createRelayClaimsVerifier } from '../../scripts/lib/recovery-relay-viewers.mjs';

const TOPIC = `safebus:bus:${'c'.repeat(64)}`;
const claims = { sub: 'guardian-a', role: 'authenticated', exp: 9999999999 };

function build({ authorized = true, verify, authorize, maxConnections = 10 } = {}) {
  const state = { version: 10, busNumber: '42', locationState: 'fresh' };
  const core = createFanoutCore({
    coalesceMs: 1000,
    now: () => Date.now(),
    authorize: async () => (authorized ? { busNumber: '42' } : null),
    load: async (topic) => ({ ...state, topic }),
    onDeliver: () => true,
  });
  const server = createFanoutServer({
    core,
    authorize:
      authorize ?? (async () => (authorized ? { busNumber: '42' } : null)),
    verify: verify ?? (async (token) => (token === 'good' ? claims : null)),
    heartbeatMs: 60000,
    maxConnections,
  });
  return { core, server, state };
}

function hs256Token(sub) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      sub,
      session_id: '00000000-0000-0000-0000-000000000001',
      role: 'authenticated',
      aal: 'aal1',
      exp: 9999999999,
    }),
  ).toString('base64url');
  return `${header}.${payload}.signature`;
}

async function readEvents(response, count, timeoutMs = 3000) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events = [];
  const deadline = Date.now() + timeoutMs;
  while (events.length < count && Date.now() < deadline) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const raw = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      boundary = buffer.indexOf('\n\n');
      const event = raw
        .split('\n')
        .find((line) => line.startsWith('event: '))
        ?.slice(7);
      const data = raw
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => line.slice(6))
        .join('\n');
      if (event && data) events.push({ event, data: JSON.parse(data) });
    }
  }
  await reader.cancel();
  return events;
}

test('fanout stream requires a verified token and a reviewed topic', async (t) => {
  const { core, server } = build();
  t.after(async () => {
    core.close();
    await server.close();
  });
  const address = await server.listen(0);
  const base = `http://127.0.0.1:${address.port}`;
  assert.equal((await fetch(`${base}/tracking/live?topics=${TOPIC}`)).status, 401);
  assert.equal(
    (
      await fetch(`${base}/tracking/live?topics=not-a-topic`, {
        headers: { Authorization: 'Bearer good' },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await fetch(`${base}/tracking/live?topics=${TOPIC}`, {
        headers: { Authorization: 'Bearer bad' },
      })
    ).status,
    401,
  );
});

test('unauthorized guardians receive 403 and no state', async (t) => {
  const { core, server } = build({ authorized: false });
  t.after(async () => {
    core.close();
    await server.close();
  });
  const address = await server.listen(0);
  const response = await fetch(
    `http://127.0.0.1:${address.port}/tracking/live?topics=${TOPIC}`,
    { headers: { Authorization: 'Bearer good' } },
  );
  assert.equal(response.status, 403);
});

test('stream sends the current snapshot with the requested since version', async (t) => {
  const { core, server } = build();
  t.after(async () => {
    core.close();
    await server.close();
  });
  const address = await server.listen(0);
  const response = await fetch(
    `http://127.0.0.1:${address.port}/tracking/live?topics=${TOPIC}&since=9`,
    { headers: { Authorization: 'Bearer good' } },
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const initial = await readEvents(response, 1);
  assert.equal(initial[0].event, 'snapshot');
  assert.equal(initial[0].data.version, 10);
  assert.equal(initial[0].data.busNumber, '42');
});

test('health endpoint reports connection and coalescing counters without coordinates', async (t) => {
  const { core, server } = build();
  t.after(async () => {
    core.close();
    await server.close();
  });
  const address = await server.listen(0);
  const response = await fetch(`http://127.0.0.1:${address.port}/healthz`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(typeof body.deliveries, 'number');
  assert.equal(JSON.stringify(body).includes('latitude'), false);
  assert.equal(JSON.stringify(body).includes('longitude'), false);
});

test('a 31-viewer HS256 cohort does not re-verify through the rate-limited /user endpoint', async (t) => {
  const tokens = Array.from({ length: 31 }, (_, i) => hs256Token(`guardian-${i}`));
  const trusted = new Map(
    tokens.map((token) => [
      token,
      { sub: 'guardian', session_id: '00000000-0000-0000-0000-000000000001', role: 'authenticated', aal: 'aal1', exp: 9999999999 },
    ]),
  );
  let remoteCalls = 0;
  const verify = createRelayClaimsVerifier({
    trusted,
    remote: async () => {
      remoteCalls++;
      throw Object.assign(Error('AUTH_UNAVAILABLE'), { authStatus: 429 });
    },
  });
  const { core, server } = build({ verify, maxConnections: 50 });
  t.after(async () => {
    core.close();
    await server.close();
  });
  const address = await server.listen(0);
  const base = `http://127.0.0.1:${address.port}`;
  const statuses = await Promise.all(
    tokens.map(async (token) => {
      const response = await fetch(`${base}/tracking/live?topics=${TOPIC}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      await response.body?.cancel();
      return response.status;
    }),
  );
  assert.deepEqual(statuses, Array(31).fill(200));
  assert.equal(remoteCalls, 0);
  assert.equal(server.diagnostics().statuses['200'], 31);
  assert.equal(server.diagnostics().verificationUnavailable, 0);
});

test('verification and authorization failures expose only sanitized diagnostics', async (t) => {
  const verifyFailure = build({
    verify: async () => {
      throw Object.assign(Error('AUTH_UNAVAILABLE'), { authStatus: 429 });
    },
  });
  t.after(async () => {
    verifyFailure.core.close();
    await verifyFailure.server.close();
  });
  let address = await verifyFailure.server.listen(0);
  let response = await fetch(`http://127.0.0.1:${address.port}/tracking/live?topics=${TOPIC}`, {
    headers: { Authorization: 'Bearer token' },
  });
  assert.equal(response.status, 503);
  assert.deepEqual(verifyFailure.server.diagnostics(), {
    statuses: { 503: 1 },
    verificationUnavailable: 1,
    verificationDenied: 0,
    verificationErrorStatuses: { 429: 1 },
    authorizationErrors: 0,
    authorizationDenied: 0,
    authorizationSqlStates: {},
    connectionLimit: 0,
    missingBearer: 0,
    invalidTopic: 0,
    subscriberFailures: 0,
  });
  await verifyFailure.server.close();

  const authorizeFailure = build({
    authorize: async () => {
      throw Object.assign(Error('denied'), { code: '42501' });
    },
  });
  t.after(async () => {
    authorizeFailure.core.close();
    await authorizeFailure.server.close();
  });
  address = await authorizeFailure.server.listen(0);
  response = await fetch(`http://127.0.0.1:${address.port}/tracking/live?topics=${TOPIC}`, {
    headers: { Authorization: 'Bearer good' },
  });
  assert.equal(response.status, 403);
  assert.equal(authorizeFailure.server.diagnostics().authorizationErrors, 1);
  assert.deepEqual(authorizeFailure.server.diagnostics().authorizationSqlStates, { 42501: 1 });
  assert.equal(JSON.stringify(authorizeFailure.server.diagnostics()).includes('denied'), false);
});

test('authorization database failures return 503 instead of a false 403', async (t) => {
  const authorizeFailure = build({
    authorize: async () => {
      throw Error('connection reset');
    },
  });
  t.after(async () => {
    authorizeFailure.core.close();
    await authorizeFailure.server.close();
  });
  const address = await authorizeFailure.server.listen(0);
  const response = await fetch(
    `http://127.0.0.1:${address.port}/tracking/live?topics=${TOPIC}`,
    { headers: { Authorization: 'Bearer good' } },
  );
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('retry-after'), '5');
  assert.deepEqual(authorizeFailure.server.diagnostics().statuses, { 503: 1 });
  assert.equal(authorizeFailure.server.diagnostics().authorizationErrors, 1);
  assert.equal(authorizeFailure.server.diagnostics().authorizationDenied, 0);
  assert.equal(JSON.stringify(authorizeFailure.server.diagnostics()).includes('reset'), false);
});
