import assert from 'node:assert/strict';
import test from 'node:test';
import { createFanoutDb } from '../../apps/tracking-fanout/db.mjs';
import { renewalSweepIntervalMs } from '../../apps/tracking-fanout/config.mjs';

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
