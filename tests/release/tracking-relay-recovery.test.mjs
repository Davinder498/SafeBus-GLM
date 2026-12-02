import assert from 'node:assert/strict';
import test from 'node:test';
import { runTrackingRelayRehearsal } from '../../scripts/lib/tracking-relay-rehearsal.mjs';

test(
  'relay catches up after missed publishes and restarts, revokes viewers, and preserves final positions',
  { timeout: 30000 },
  async () => {
    const evidence = await runTrackingRelayRehearsal({ buses: 10, viewersPerBus: 50 });
    assert.equal(evidence.connections, 500);
    assert.equal(evidence.missedPublishReconciled, true);
    assert.equal(evidence.restartReconciled, true);
    assert.equal(evidence.revokedViewersStopped, true);
    assert.equal(evidence.final.length, 9);
    for (const bus of evidence.final) {
      assert.equal(typeof bus.sequence, 'number');
      assert.equal(typeof bus.latitude, 'number');
      assert.equal(typeof bus.longitude, 'number');
    }
    assert.match(evidence.receiverQueries[0], /listen safebus_tracking/);
    console.log(JSON.stringify({ relayRehearsal: evidence }));
  },
);
