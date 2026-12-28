import test from 'node:test';
import assert from 'node:assert/strict';
import { createFanoutCore } from '../../services/tracking-fanout/core.mjs';
import { createFixMonitor, GPS_INTERVAL_MS } from '../../scripts/lib/production-capacity.mjs';

// A deterministic local seam drill, not a fleet-size workload or production test.
async function drill({ missing = 0, slow = 0 } = {}) {
  const topic = `safebus:bus:${'a'.repeat(64)}`;
  const claims = { sub: 'synthetic-guardian', role: 'authenticated', exp: 9999999999 };
  let now = 100000;
  let state = { topic, version: 1, latitude: 51, longitude: -113 };
  const monitor = createFixMonitor({
    topic,
    bus: 0,
    seat: 0,
    profile: claims.sub,
    authority: 'synthetic',
    cycles: 3,
  });
  const core = createFanoutCore({
    coalesceMs: 0,
    now: () => now,
    authorize: async () => ({ busNumber: '42' }),
    authorizedViewers: async (_topic, viewers) => viewers.map(() => true),
    load: async () => state,
    onDeliver: () => true,
  });
  try {
    let subscriptionId;
    let delivered;
    for (let sequence = 1; sequence <= 3; sequence++) {
      // The first fix is on the map. Navigate before the second fix. Do not
      // count the fresh baseline on the newly opened screen as another GPS fix.
      if (sequence <= 2) {
        if (subscriptionId !== undefined) core.removeSubscriber(subscriptionId);
        assert.equal(core.stats().subscribers, 0);
        const surface = sequence === 1 ? 'map' : 'progress';
        const result = await core.addSubscriber({
          topic,
          claims,
          send: (_subscriber, snapshot, kind) => {
            if (kind === 'update') {
              monitor.receive({
                ...snapshot,
                surface,
                sequence: snapshot.version - 1,
                viewedAt: now,
              });
              delivered.resolve();
            }
            return true;
          },
        });
        assert.equal(result.ok, true);
        subscriptionId = result.id;
      }
      assert.equal(core.stats().subscribers, 1);
      const capturedAt = 100000 + sequence * GPS_INTERVAL_MS;
      const committedAt = capturedAt + (sequence === slow ? 3001 : 100);
      now = committedAt;
      if (sequence === missing) continue;
      state = {
        topic,
        version: sequence + 1,
        capturedAt,
        committedAt,
        latitude: 51 + sequence * 0.001,
        longitude: -113,
      };
      delivered = Promise.withResolvers();
      core.markDirty(topic);
      await delivered.promise;
    }
    const maxHealthyGapMs =
      missing === 2 ? GPS_INTERVAL_MS * 2 : slow === 2 ? GPS_INTERVAL_MS + 3001 : GPS_INTERVAL_MS;
    return monitor.summary({ maxHealthyGapMs });
  } finally {
    core.close();
  }
}

test(
  'one guardian switches from map to progress without overlapping subscriptions or counting a replay',
  { timeout: 5000 },
  async () => {
    const summary = await drill();
    assert.deepEqual(
      summary.segments.map((s) => [s.surface, s.slots, s.received, s.withinThreeSeconds]),
      [
        ['map', 1, 1, 1],
        ['progress', 2, 2, 2],
      ],
    );
    for (const part of summary.segments) {
      assert.equal(part.maxCaptureToCommitMs, 100);
      assert.equal(part.maxCommitToViewMs, 0);
    }
  },
);

test(
  'a lost or late fix at navigation is charged only to the scheduled screen',
  { timeout: 5000 },
  async () => {
    const missing = await drill({ missing: 2 });
    assert.equal(missing.segments[0].received, 1);
    assert.equal(missing.segments[1].slots, 2);
    assert.equal(missing.segments[1].received, 1);
    const slow = await drill({ slow: 2 });
    assert.equal(slow.segments[0].withinThreeSeconds, 1);
    assert.equal(slow.segments[1].received, 2);
    assert.equal(slow.segments[1].withinThreeSeconds, 1);
    assert.equal(slow.segments[1].maxCaptureToCommitMs, 3001);
  },
);
