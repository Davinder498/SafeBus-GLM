import { connectRelayViewer } from './recovery-relay-viewers.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { createFanoutCore } from '../../services/tracking-fanout/core.mjs';
import { createFanoutServer } from '../../apps/tracking-fanout/server.mjs';
import { createFanoutDb } from '../../apps/tracking-fanout/db.mjs';

const TOPIC_PREFIX = 'safebus:bus:';
const claims = (index) => ({
  sub: `00000000-0000-0000-0000-${String(index).padStart(12, '0')}`,
  role: 'authenticated',
  exp: Math.floor(Date.now() / 1000) + 600,
});

class ReceiverClient {
  static instances = [];
  constructor() {
    this.handlers = new Map();
    this.queries = [];
    ReceiverClient.instances.push(this);
  }
  on(event, handler) {
    this.handlers.set(event, handler);
  }
  async connect() {}
  async query(statement) {
    this.queries.push(statement);
  }
  async end() {
    this.emit('end');
  }
  emit(event, payload) {
    this.handlers.get(event)?.(payload);
  }
}

async function waitFor(predicate, timeoutMs = 8000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(25);
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

async function connectViewer({ base, topic, token, signal, onSnapshot, onFallback, onState, onRetry, onFailure }) {
  const response = await connectRelayViewer(
    async (connectSignal) => fetch(
      `${base}/tracking/live?topics=${encodeURIComponent(topic)}&since=0`,
      {
        headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
        redirect: 'error',
        signal: connectSignal,
      },
    ).catch((error) => {
      onFailure(error.cause?.code ?? error.name);
      throw error;
    }),
    {
      signal,
      timeoutMs: 5000,
      onRetry,
      wait: (ms, waitSignal) => delay(ms, undefined, { signal: waitSignal }),
    },
  );
  onState('connected');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || signal.aborted) return;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const raw = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf('\n\n');
        let event = 'message';
        const data = [];
        for (const line of raw.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
        }
        if (!data.length) continue;
        if (event === 'snapshot' || event === 'update') {
          try {
            onSnapshot(JSON.parse(data.join('\n')));
          } catch {
            // Ignore malformed frames; the server contract is tested elsewhere.
          }
        } else if (event === 'fallback' || event === 'revoked') {
          let reason = event;
          try {
            reason = JSON.parse(data.join('\n')).reason ?? reason;
          } catch {
            // Keep the event name.
          }
          onFallback(reason);
          if (event === 'revoked') return;
        }
      }
    }
  } catch {
    if (!signal.aborted) onState('unavailable');
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function runTrackingRelayRehearsal({ buses = 10, viewersPerBus = 5, rampBatch = 0 } = {}) {
  if (!Number.isInteger(buses) || buses < 1 || buses > 100) throw new Error('buses must be 1..100');
  if (!Number.isInteger(viewersPerBus) || viewersPerBus < 1 || viewersPerBus > 50)
    throw new Error('viewersPerBus must be 1..50');
  if (![0, 50, 100].includes(rampBatch)) throw Error("Invalid admission batch");
  ReceiverClient.instances = [];
  const topics = Array.from(
    { length: buses },
    (_, index) => TOPIC_PREFIX + String(index).padStart(64, '0'),
  );
  const grants = new Map(topics.map((topic) => [topic, true]));
  const states = new Map();
  const commits = new Map();
  let reconnects = 0;
  const commit = (index, sequence, latitude, longitude, notify = true) => {
    const topic = topics[index];
    const recordedAt = new Date(
      Date.parse('2026-11-30T12:00:00.000Z') + sequence * 1000,
    ).toISOString();
    states.set(topic, {
      topic,
      busNumber: String(index + 1),
      tripStatus: 'active',
      version: sequence,
      recordedAt,
      latitude,
      longitude,
      accuracyM: 5,
      locationState: 'fresh',
    });
    commits.set(topic, { sequence, latitude, longitude, recordedAt });
    if (notify)
      ReceiverClient.instances[0]?.emit('notification', {
        channel: 'safebus_tracking',
        payload: topic,
      });
  };
  for (let index = 0; index < buses; index += 1)
    commit(index, 1, 51 + index / 1000, -114 - index / 1000, false);

  let core;
  const receiver = createFanoutDb({
    pool: { query: async () => ({ rows: [] }) },
    connectionString: 'postgresql://synthetic.invalid/recovery',
    Client: ReceiverClient,
    onTopic: (topic) => core?.markDirty(topic),
    onReconnect: async () => {
      reconnects += 1;
      await core?.reconcileAll();
    },
    log: () => {},
  });
  core = createFanoutCore({
    coalesceMs: 1000,
    revalidateMs: 60_000,
    snapshotCacheMs: 0,
    authorize: async (topic, viewerClaims) =>
      grants.get(topic) && viewerClaims?.sub ? { busNumber: states.get(topic)?.busNumber } : null,
    load: async (topic) => states.get(topic) ?? null,
    onDeliver: () => true,
  });
  const server = createFanoutServer({
    core,
    authorize: async (topic, viewerClaims) =>
      grants.get(topic) && viewerClaims?.sub ? { busNumber: states.get(topic)?.busNumber } : null,
    verify: async (token) =>
      /^viewer-[0-9]+$/.test(token) ? claims(Number(token.slice(7)) + 1) : null,
    heartbeatMs: 30_000,
    maxConnections: buses * viewersPerBus + 10,
  });
  receiver.start();
  await waitFor(() => ReceiverClient.instances.length === 1, 2000, 'receiver listener');
  const address = await server.listen(0);
  const base = `http://127.0.0.1:${address.port}`;
  const viewers = [];
  const controllers = [];
  const readers = [];
  let connectionFailure;
  const startedAt = Date.now();
  let retryCount = 0;
  const failuresByCode = {};
  try {
    for (let bus = 0; bus < buses; bus += 1) {
      for (let viewer = 0; viewer < viewersPerBus; viewer += 1) {
        const entry = { bus, viewer, events: [], fallbacks: [], states: [] };
        const controller = new AbortController();
        controllers.push(controller);
        viewers.push(entry);
        const reader = connectViewer({
          base,
          topic: topics[bus],
          token: `viewer-${bus * viewersPerBus + viewer}`,
          signal: controller.signal,
          onRetry: () => retryCount++,
          onFailure: (code) => { failuresByCode[code] = (failuresByCode[code] ?? 0) + 1; },
          onSnapshot: (snapshot) => entry.events.push(snapshot),
          onState: (state) => entry.states.push(state),
          onFallback: (reason) => entry.fallbacks.push(reason),
        }).catch((error) => {
          if (!controller.signal.aborted) connectionFailure ??= error;
        });
        readers.push(reader);
        if (rampBatch && viewers.length % rampBatch === 0) {
          await waitFor(() => {
            if (connectionFailure) throw connectionFailure;
            return viewers.every((v) => v.events.length > 0);
          }, 5000, "connection batch");
        }
      }
    }
    await waitFor(
      () => {
        if (connectionFailure) throw connectionFailure;
        return viewers.every((entry) => entry.events.some((event) => event.version === 1));
      },
      5000,
      'initial viewer snapshots',
    );

    for (let round = 2; round <= 3; round += 1)
      for (let bus = 0; bus < buses; bus += 1)
        commit(bus, round, 51 + bus / 1000 + round / 10_000, -114 - bus / 1000 - round / 10_000);
    await waitFor(
      () => viewers.every((entry) => entry.events.some((event) => event.version === 3)),
      8000,
      'coalesced viewer updates',
    );

    commit(0, 4, 52.4, -113.4, false);
    await core.reconcileTopic(topics[0]);
    await waitFor(
      () =>
        viewers
          .filter((entry) => entry.bus === 0)
          .every((entry) => entry.events.some((event) => event.version === 4)),
      4000,
      'missed-publish reconciliation',
    );

    commit(1, 4, 52.5, -113.5, false);
    ReceiverClient.instances[0].emit('end');
    await waitFor(() => ReceiverClient.instances.length === 2, 4000, 'receiver restart');
    await waitFor(() => reconnects >= 1, 4000, 'receiver reconnect callback');
    await waitFor(
      () =>
        viewers
          .filter((entry) => entry.bus === 1)
          .every((entry) => entry.events.some((event) => event.version === 4)),
      4000,
      'restart reconciliation',
    );

    grants.set(topics[2], false);
    await core.revalidateTopic(topics[2]);
    await waitFor(
      () =>
        viewers
          .filter((entry) => entry.bus === 2)
          .every((entry) => entry.fallbacks.includes('unauthorized')),
      4000,
      'revocation fallback',
    );
    commit(2, 4, 52.6, -113.6);
    await delay(1600);
    if (
      viewers.some((entry) => entry.bus === 2 && entry.events.some((event) => event.version === 4))
    )
      throw new Error('Revoked viewer received a later position.');

    const final = [];
    for (let bus = 0; bus < buses; bus += 1) {
      if (bus === 2) continue;
      const expected = commits.get(topics[bus]);
      for (const entry of viewers.filter((viewer) => viewer.bus === bus)) {
        const last = entry.events.at(-1);
        if (
          !last ||
          last.version !== expected.sequence ||
          last.latitude !== expected.latitude ||
          last.longitude !== expected.longitude
        )
          throw new Error(`Final position mismatch for bus ${bus}.`);
      }
      final.push({ bus, ...expected });
    }
    return {
      buses,
      viewers: viewers.length,
      connections: viewers.length,
      initialRetries: retryCount,
      rampBatch,
      failedAttempts: failuresByCode,
      elapsedMs: Date.now() - startedAt,
      rounds: 3,
      missedPublishReconciled: true,
      restartReconciled: true,
      revokedViewersStopped: true,
      final,
      receiverQueries: ReceiverClient.instances[0].queries,
    };
  } finally {
    for (const controller of controllers) controller.abort();
    await Promise.all(readers);
    core.close();
    await server.close();
    await receiver.close();
  }
}
