import assert from 'node:assert/strict';
import test from 'node:test';
import { createFanoutCore } from '../../services/tracking-fanout/core.mjs';
import { createFanoutServer } from '../../apps/tracking-fanout/server.mjs';

const TOPIC = `safebus:bus:${'c'.repeat(64)}`;
const claims = { sub: 'guardian-a', role: 'authenticated', exp: 9999999999 };

function build({ authorized = true } = {}) {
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
    authorize: async () => (authorized ? { busNumber: '42' } : null),
    verify: async (token) => (token === 'good' ? claims : null),
    heartbeatMs: 60000,
    maxConnections: 10,
  });
  return { core, server, state };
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
