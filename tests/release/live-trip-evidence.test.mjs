import test from 'node:test';
import assert from 'node:assert/strict';
import { createFanoutCore } from '../../services/tracking-fanout/core.mjs';
import { createFixMonitor } from '../../scripts/lib/production-capacity.mjs';

// A deterministic local seam drill, not a fleet-size workload or production test.
async function drill({ missing = 0, slow = 0 } = {}) {
  const topic = `safebus:bus:${'a'.repeat(64)}`;
  const claims = { sub: 'synthetic-guardian', role: 'authenticated', exp: 9999999999 };
  let now = 100000;
  let state = { topic, version: 1, latitude: 51, longitude: -113 };
  const monitors = ['map', 'progress'].map((surface) => createFixMonitor({
    topic, bus: 0, seat: 0, profile: claims.sub, authority: 'synthetic', surface, cycles: 3,
  }));
  let loads = 0;
  const core = createFanoutCore({
    coalesceMs: 0, now: () => now,
    authorize: async () => ({ busNumber: '42' }),
    authorizedViewers: async (_topic, viewers) => viewers.map(() => true),
    load: async () => { loads++; return state; },
    onDeliver: () => true,
  });
  try {
    for (const monitor of monitors) {
      const result = await core.addSubscriber({ topic, claims, send: (_subscriber, snapshot, kind) => {
        if (kind === 'update') monitor.receive({ ...snapshot, sequence: snapshot.version - 1,
          viewedAt: now });
        return true;
      } });
      assert.equal(result.ok, true);
    }
    for (let sequence = 1; sequence <= 3; sequence++) {
      const capturedAt = 100000 + sequence * 5000;
      const committedAt = capturedAt + (sequence === slow ? 3001 : 100);
      now = committedAt;
      if (sequence === missing) continue;
      state = { topic, version: sequence + 1, capturedAt, committedAt,
        latitude: 51 + sequence * 0.001, longitude: -113 };
      core.markDirty(topic);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return { summaries: monitors.map((monitor) => monitor.summary({ maxHealthyGapMs: 5000 })), loads };
  } finally {
    core.close();
  }
}

test('a committed synthetic driver fix reaches both evidence monitors through the real shared core', async () => {
  const { summaries, loads } = await drill();
  assert.equal(loads, 4, 'one initial read and one per commit, shared across views');
  for (const summary of summaries) {
    assert.equal(summary.received, 3);
    assert.equal(summary.withinThreeSeconds, 3);
    assert.equal(summary.maxCaptureToCommitMs, 100);
    assert.equal(summary.maxCommitToViewMs, 0);
  }
});

test('missing fixes and late commits remain visible in each screen denominator', async () => {
  for (const summary of (await drill({ missing: 2 })).summaries) {
    assert.equal(summary.slots, 3);
    assert.equal(summary.received, 2);
    assert.equal(summary.withinThreeSeconds, 2);
  }
  for (const summary of (await drill({ slow: 2 })).summaries) {
    assert.equal(summary.received, 3);
    assert.equal(summary.withinThreeSeconds, 2);
    assert.equal(summary.maxCaptureToCommitMs, 3001);
  }
});
