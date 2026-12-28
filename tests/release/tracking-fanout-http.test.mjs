import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createFanoutCore } from '../../services/tracking-fanout/core.mjs';
import { createFanoutServer } from '../../apps/tracking-fanout/server.mjs';
import {
  createRelayClaimsVerifier,
  connectRelayViewer,
} from '../../scripts/lib/recovery-relay-viewers.mjs';

const TOPIC = `safebus:bus:${'c'.repeat(64)}`;
const claims = { sub: 'guardian-a', role: 'authenticated', exp: 9999999999 };

function build({
  authorized = true,
  verify,
  authorize,
  maxConnections = 10,
  health,
  load,
  setupTimeoutMs,
} = {}) {
  const state = { version: 10, busNumber: '42', locationState: 'fresh' };
  const core = createFanoutCore({
    coalesceMs: 1000,
    now: () => Date.now(),
    authorize: async () => (authorized ? { busNumber: '42' } : null),
    load: load ?? (async (topic) => ({ ...state, topic })),
    onDeliver: () => true,
  });
  const server = createFanoutServer({
    core,
    authorize: authorize ?? (async () => (authorized ? { busNumber: '42' } : null)),
    verify: verify ?? (async (token) => (token === 'good' ? claims : null)),
    heartbeatMs: 60000,
    maxConnections,
    ...(health ? { health } : {}),
    ...(setupTimeoutMs ? { setupTimeoutMs } : {}),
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
  let timer;
  try {
    while (events.length < count && Date.now() < deadline) {
      const { done, value } = await Promise.race([
        reader.read(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error('EVENT_READ_TIMEOUT')), deadline - Date.now());
        }),
      ]).finally(() => clearTimeout(timer));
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
    return events;
  } finally {
    await reader.cancel();
  }
}

test('synthetic event reader stops when a stream stops delivering', async () => {
  const response = new Response(new ReadableStream({ start() {} }));
  await assert.rejects(readEvents(response, 1, 50), /EVENT_READ_TIMEOUT/);
});

test('500 synthetic viewer streams reconcile through transient authorization failures', { timeout: 45000 }, async (t) => {
  const topics = Array.from(
    { length: 10 },
    (_, index) => `safebus:bus:${index.toString(16).padStart(64, '0')}`,
  );
  let version = 1;
  const failedOnce = new Set();
  const authorize = async (_topic, viewer) => {
    if (viewer.sub === 'unlinked') return null;
    if (viewer.sub.startsWith('transient-') && !failedOnce.has(viewer.sub)) {
      failedOnce.add(viewer.sub);
      throw Error('synthetic connection error');
    }
    return { busNumber: 'synthetic' };
  };
  const core = createFanoutCore({
    coalesceMs: 1000,
    authorize,
    load: async (topic) => ({
      topic,
      version,
      sequence: version,
      latitude: 52 + version / 100,
      longitude: -113 - version / 100,
    }),
    onDeliver: () => true,
  });
  const server = createFanoutServer({
    core,
    authorize,
    verify: async (token) => ({ ...claims, sub: token }),
    maxConnections: 550,
  });
  t.after(async () => {
    core.close();
    await server.close();
  });
  const { port } = await server.listen(0);
  const request = (topic, token) => fetch(
    `http://127.0.0.1:${port}/tracking/live?topics=${topic}`,
    { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(40000) },
  );
  const unlinked = await request(topics[0], 'unlinked');
  assert.equal(unlinked.status, 403);
  await unlinked.body?.cancel();
  const retries = [];
  const viewers = await Promise.all(Array.from({ length: 500 }, async (_, index) => {
    const topic = topics[index % topics.length];
    const token = index < 20 ? `transient-${index}` : `guardian-${index}`;
    const response = await connectRelayViewer(() => request(topic, token), {
      random: Math.random,
      wait: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
      onRetry: (retry) => retries.push(retry),
    });
    assert.equal(response.status, 200);
    return { topic, events: readEvents(response, 2, 20000) };
  }));
  assert.equal(retries.filter((retry) => retry.status === 503).length, 20);
  assert.equal(core.stats().subscribers, 500);
  version = 2;
  for (const topic of topics) core.markDirty(topic);
  for (const viewer of viewers) {
    const events = await viewer.events;
    assert.equal(events.length, 2);
    assert.equal(events[1].data.topic, viewer.topic);
    assert.equal(events[1].data.sequence, 2);
    assert.equal(events[1].data.latitude, 52.02);
    assert.equal(events[1].data.longitude, -113.02);
  }
  assert.equal(server.diagnostics().authorizationDenied, 1);
  assert.equal(server.diagnostics().authorizationErrors, 20);
});

test('listener readiness gates setup and changed listener epochs reject in-flight requests', async (t) => {
  const state = { listening: false, listenerEpoch: 0 };
  let release;
  let started;
  const entered = new Promise((resolve) => {
    started = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { core, server } = build({
    health: () => state,
    verify: async () => {
      started();
      await gate;
      return claims;
    },
  });
  t.after(async () => {
    release();
    core.close();
    await server.close();
  });
  const address = await server.listen(0);
  const url = `http://127.0.0.1:${address.port}/tracking/live?topics=${TOPIC}`;
  const options = { headers: { Authorization: 'Bearer good' } };
  assert.equal((await fetch(url, options)).status, 503);
  state.listening = true;
  state.listenerEpoch = 1;
  const request = fetch(url, options);
  await entered;
  state.listenerEpoch = 3;
  release();
  assert.equal((await request).status, 503);
});

test('listener loss closes established streams and rejects further admissions', async (t) => {
  const state = { listening: true, listenerEpoch: 1 };
  const { core, server } = build({ health: () => state });
  t.after(async () => {
    core.close();
    await server.close();
  });
  const address = await server.listen(0);
  const url = `http://127.0.0.1:${address.port}/tracking/live?topics=${TOPIC}`;
  const options = { headers: { Authorization: 'Bearer good' } };
  const response = await fetch(url, options);
  assert.equal(response.status, 200);
  state.listening = false;
  state.listenerEpoch++;
  server.listenerDisconnected();
  const frames = await response.text();
  assert.match(frames, /event: fallback/);
  assert.equal((await fetch(url, options)).status, 503);
  assert.equal(core.stats().subscribers, 0);
});

test('listener loss while initial snapshot is in flight removes late subscriber', async (t) => {
  const state = { listening: true, listenerEpoch: 1 };
  let release;
  let started;
  const entered = new Promise((resolve) => {
    started = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { core, server } = build({
    health: () => state,
    load: async (topic) => {
      started();
      await gate;
      return { topic, version: 1 };
    },
  });
  t.after(async () => {
    release();
    core.close();
    await server.close();
  });
  const address = await server.listen(0);
  const responsePromise = fetch(`http://127.0.0.1:${address.port}/tracking/live?topics=${TOPIC}`, {
    headers: { Authorization: 'Bearer good' },
  });
  await entered;
  state.listening = false;
  state.listenerEpoch++;
  server.listenerDisconnected();
  const response = await responsePromise;
  assert.equal(response.status, 503);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(core.stats().subscribers, 0);
});

test('stalled second snapshot times out without leaking first bus data', async (t) => {
  const other = `safebus:bus:${'d'.repeat(64)}`;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { core, server } = build({
    setupTimeoutMs: 40,
    load: async (topic) => {
      if (topic === other) await gate;
      return { topic, version: 1, latitude: 53 };
    },
  });
  t.after(async () => {
    release();
    core.close();
    await server.close();
  });
  const address = await server.listen(0);
  const response = await fetch(
    `http://127.0.0.1:${address.port}/tracking/live?topics=${TOPIC},${other}`,
    {
      headers: { Authorization: 'Bearer good' },
    },
  );
  assert.equal(response.status, 503);
  assert.equal(await response.text(), '');
  assert.equal(core.stats().subscribers, 0);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(core.stats().subscribers, 0);
});

test('token expiry during multi-bus setup sends no snapshots', async (t) => {
  const other = `safebus:bus:${'d'.repeat(64)}`;
  let release;
  let started;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const entered = new Promise((resolve) => {
    started = resolve;
  });
  const expiring = { ...claims, exp: Math.floor(Date.now() / 1000) + 1 };
  const { core, server } = build({
    verify: async () => expiring,
    load: async (topic) => {
      if (topic === other) {
        started();
        await gate;
      }
      return { topic, version: 1, latitude: 53 };
    },
  });
  t.after(async () => {
    release();
    core.close();
    await server.close();
  });
  const address = await server.listen(0);
  const pending = fetch(`http://127.0.0.1:${address.port}/tracking/live?topics=${TOPIC},${other}`, {
    headers: { Authorization: 'Bearer good' },
  });
  await entered;
  await new Promise((resolve) =>
    setTimeout(resolve, Math.max(0, expiring.exp * 1000 - Date.now()) + 10),
  );
  release();
  const response = await pending;
  assert.equal(response.status, 503);
  assert.equal(await response.text(), '');
  assert.equal(core.stats().subscribers, 0);
});

test(
  'established stream never sends a location after its token expires',
  { timeout: 8000 },
  async (t) => {
    const expiring = { ...claims, exp: Math.floor(Date.now() / 1000) + 2 };
    let version = 0;
    const { core, server } = build({
      verify: async () => expiring,
      load: async (topic) => ({ topic, version: ++version }),
    });
    t.after(async () => {
      core.close();
      await server.close();
    });
    const address = await server.listen(0);
    const response = await fetch(`http://127.0.0.1:${address.port}/tracking/live?topics=${TOPIC}`, {
      headers: { Authorization: 'Bearer good' },
    });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    let initial = '';
    while (!initial.includes('event: snapshot')) {
      const item = await reader.read();
      assert.equal(item.done, false);
      initial += new TextDecoder().decode(item.value);
    }
    await new Promise((resolve) =>
      setTimeout(resolve, Math.max(0, expiring.exp * 1000 - Date.now()) + 10),
    );
    core.markDirty(TOPIC);
    let tail = '';
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      tail += new TextDecoder().decode(item.value);
    }
    assert.match(tail, /event: fallback/);
    assert.doesNotMatch(tail, /event: update/);
  },
);

test('stalled authentication gets a bounded retryable response', async (t) => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { core, server } = build({
    setupTimeoutMs: 40,
    verify: async () => {
      await gate;
      return claims;
    },
  });
  t.after(async () => {
    release();
    core.close();
    await server.close();
  });
  const address = await server.listen(0);
  const response = await fetch(`http://127.0.0.1:${address.port}/tracking/live?topics=${TOPIC}`, {
    headers: { Authorization: 'Bearer good' },
  });
  assert.equal(response.status, 503);
  assert.equal(await response.text(), '');
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(core.stats().subscribers, 0);
});

test('successful multi-bus setup emits all snapshots after establishment', async (t) => {
  const other = `safebus:bus:${'d'.repeat(64)}`;
  const { core, server } = build();
  t.after(async () => {
    core.close();
    await server.close();
  });
  const address = await server.listen(0);
  const response = await fetch(
    `http://127.0.0.1:${address.port}/tracking/live?topics=${TOPIC},${other}`,
    {
      headers: { Authorization: 'Bearer good' },
    },
  );
  assert.equal(response.status, 200);
  const events = await readEvents(response, 2);
  assert.deepEqual(new Set(events.map((event) => event.data.topic)), new Set([TOPIC, other]));
});

test('aborted clients do not release a stalled verification admission', async (t) => {
  let release;
  let started;
  let calls = 0;
  const entered = new Promise((resolve) => {
    started = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { core, server } = build({
    maxConnections: 1,
    verify: async () => {
      calls++;
      if (calls === 1) {
        started();
        await gate;
      }
      return claims;
    },
  });
  t.after(async () => {
    release();
    core.close();
    await server.close();
  });
  const address = await server.listen(0);
  const url = `http://127.0.0.1:${address.port}/tracking/live?topics=${TOPIC}`;
  const controller = new AbortController();
  const first = fetch(url, {
    headers: { Authorization: 'Bearer good' },
    signal: controller.signal,
  });
  await entered;
  controller.abort();
  await assert.rejects(first);
  assert.equal((await fetch(url, { headers: { Authorization: 'Bearer good' } })).status, 503);
  assert.equal(calls, 1);
  release();
});

test('connection admission includes in-flight verification and releases denied slots', async (t) => {
  let release;
  let started;
  let calls = 0;
  const entered = new Promise((resolve) => {
    started = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { core, server } = build({
    maxConnections: 1,
    verify: async () => {
      calls++;
      if (calls === 1) {
        started();
        await gate;
        return null;
      }
      return claims;
    },
  });
  t.after(async () => {
    release();
    core.close();
    await server.close();
  });
  const address = await server.listen(0);
  const url = `http://127.0.0.1:${address.port}/tracking/live?topics=${TOPIC}`;
  const options = { headers: { Authorization: 'Bearer good' } };
  const first = fetch(url, options);
  await entered;
  assert.equal((await fetch(url, options)).status, 503);
  assert.equal(calls, 1);
  release();
  assert.equal((await first).status, 401);
  const next = await fetch(url, options);
  assert.equal(next.status, 200);
  await next.body.cancel();
});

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
  const response = await fetch(`http://127.0.0.1:${address.port}/tracking/live?topics=${TOPIC}`, {
    headers: { Authorization: 'Bearer good' },
  });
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
      {
        sub: 'guardian',
        session_id: '00000000-0000-0000-0000-000000000001',
        role: 'authenticated',
        aal: 'aal1',
        exp: 9999999999,
      },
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
  assert.equal(response.status, 503);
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
  const response = await fetch(`http://127.0.0.1:${address.port}/tracking/live?topics=${TOPIC}`, {
    headers: { Authorization: 'Bearer good' },
  });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('retry-after'), '5');
  assert.deepEqual(authorizeFailure.server.diagnostics().statuses, { 503: 1 });
  assert.equal(authorizeFailure.server.diagnostics().authorizationErrors, 1);
  assert.equal(authorizeFailure.server.diagnostics().authorizationDenied, 0);
  assert.equal(JSON.stringify(authorizeFailure.server.diagnostics()).includes('reset'), false);
});

test('any topic authorization error retries the entire request instead of omitting a bus', async (t) => {
  const other = `safebus:bus:${'d'.repeat(64)}`;
  const { core, server } = build({
    authorize: async (topic) => {
      if (topic === other) throw Object.assign(Error('database failure'), { code: '42501' });
      return true;
    },
  });
  t.after(async () => {
    core.close();
    await server.close();
  });
  const address = await server.listen(0);
  for (const topics of [`${TOPIC},${other}`, `${other},${TOPIC}`]) {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/tracking/live?topics=${topics}`,
      {
        headers: { Authorization: 'Bearer good' },
      },
    );
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('retry-after'), '5');
    assert.equal(core.stats().subscribers, 0);
  }
});

test('failed snapshot setup closes the entire multi-bus stream in either order', async (t) => {
  const other = `safebus:bus:${'d'.repeat(64)}`;
  const core = createFanoutCore({
    authorize: async () => true,
    load: async (topic) => {
      if (topic === other) throw Error('synthetic database failure');
      return { version: 1, topic };
    },
    onDeliver: () => true,
  });
  const server = createFanoutServer({
    core,
    authorize: async () => true,
    verify: async () => claims,
  });
  t.after(async () => {
    core.close();
    await server.close();
  });
  const address = await server.listen(0);
  for (const topics of [`${TOPIC},${other}`, `${other},${TOPIC}`]) {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/tracking/live?topics=${topics}`,
      {
        headers: { Authorization: 'Bearer good' },
      },
    );
    assert.equal(response.status, 503);
    assert.equal(await response.text(), '');
    assert.equal(core.stats().subscribers, 0);
  }
});

test('rejects oversized and invalid topic sets rather than silently omitting buses', async (t) => {
  const { core, server } = build();
  t.after(async () => {
    core.close();
    await server.close();
  });
  const address = await server.listen(0);
  const valid = Array.from(
    { length: 11 },
    (_, i) => `safebus:bus:${i.toString(16).padStart(64, '0')}`,
  );
  for (const topics of [valid.join(','), `${TOPIC},invalid`]) {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/tracking/live?topics=${topics}`,
      {
        headers: { Authorization: 'Bearer good' },
      },
    );
    assert.equal(response.status, 400);
    assert.equal(core.stats().subscribers, 0);
  }
});

test('does not mark a stream ready if one requested bus is denied', async (t) => {
  const other = `safebus:bus:${'d'.repeat(64)}`;
  const { core, server } = build({ authorize: async (topic) => topic !== other });
  t.after(async () => {
    core.close();
    await server.close();
  });
  const address = await server.listen(0);
  const response = await fetch(
    `http://127.0.0.1:${address.port}/tracking/live?topics=${TOPIC},${other}`,
    {
      headers: { Authorization: 'Bearer good' },
    },
  );
  assert.equal(response.status, 403);
  assert.equal(core.stats().subscribers, 0);
});

test('an idle access change closes only the affected profile or authority', async (t) => {
  const {core,server}=build({
    verify: async bearer=>({...claims,sub:bearer}),
    authorize:async(_,actor)=>({scope:actor.sub==='other'?'north':'south'})
  });
  t.after(async () => {
    core.close();
    await server.close();
  });
  const address = await server.listen(0);
  const url = `http://127.0.0.1:${address.port}/tracking/live?topics=${TOPIC}`;


  const open=identity=>fetch(url,{headers:{Authorization:'Bearer '+identity}});
  const first=await open('one');
  const second=await open('two');
  const other=await open('other');
  const hash=value=>createHash('sha256').update(value).digest('hex');
  server.accessChanged(hash('profile:one'));
  assert.match(await first.text(), /permissions_changed/);
  assert.equal(core.stats().subscribers,2);
  server.accessChanged(hash('tenant:south'));
  assert.match(await second.text(), /permissions_changed/);
  assert.equal(core.stats().subscribers,1);
  await other.body.cancel();
});

test('idle viewer is cut off at the database deadline without a new GPS write',{timeout:5000},async(t)=>{
  const {core,server}=build({authorize:async()=>({scope:'north',until:(Date.now()+350)/1000})});
  t.after(async () => {
    core.close();
    await server.close();
  });
  const address = await server.listen(0);
  const url = `http://127.0.0.1:${address.port}/tracking/live?topics=${TOPIC}`;
  const options = { headers: { Authorization: 'Bearer good' } };

  const response=await fetch(url,options);
  assert.equal(response.status,200);
  assert.match(await response.text(), /authorization_expired/);
  assert.equal(core.stats().subscribers,0);
});
