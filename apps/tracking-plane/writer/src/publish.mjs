// Pure post-commit publication mapping and queue. No database, broker or
// client dependency: testable in isolation and shared verbatim with CI.
// Latest-only per topic; bounded; never blocks the commit path. A dropped or
// superseded snapshot is republished by the device's next fix (3 s cadence).
export function createPublishQueue({ broker, maxPending = 4096, concurrency = 16, fetchImpl = fetch } = {}) {
  if (typeof broker !== 'string' || !Number.isInteger(maxPending) || maxPending < 1 ||
      !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 64) throw Error('Invalid publish queue');
  const waiting = new Map(); // topic -> snapshot (latest wins)
  let active = 0;
  const metrics = { offered: 0, superseded: 0, published: 0, dropped: 0, brokerErrors: 0 };
  async function drain() {
    while (active < concurrency && waiting.size > 0) {
      const [topic, snapshot] = waiting.size > 1
        ? [...waiting.entries()].reduce((a, b) => (a[1].version <= b[1].version ? a : b))
        : [...waiting.entries()][0];
      waiting.delete(topic);
      active++;
      try {
        const response = await fetchImpl(`${broker}/internal/v1/snapshot`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(snapshot), redirect: 'error',
          signal: AbortSignal.timeout(1500),
        });
        if (response.status === 204 || response.status === 200) { metrics.published++; void await response.body?.cancel().catch(() => {}); }
        else { metrics.brokerErrors++; void await response.body?.cancel().catch(() => {}); }
      } catch { metrics.brokerErrors++; }
      finally { active--; }
    }
  }
  return {
    offer(fix, publish) {
      const snapshot = snapshotFromFix(fix, publish);
      if (!snapshot) return;
      metrics.offered++;
      const existing = waiting.get(snapshot.topic);
      if (existing) metrics.superseded++;
      if (!existing && waiting.size >= maxPending) { metrics.dropped++; return; }
      waiting.set(snapshot.topic, snapshot);
      void drain();
    },
    metrics: () => ({ ...metrics, waiting: waiting.size, active }),
  };
}

// Same shape and freshness contract as tracking_fanout_snapshot. The broker
// re-validates every field; invalid or inactive trips become coordinate-free.
export function snapshotFromFix(fix, publish) {
  if (!fix || !publish || typeof publish.topic !== 'string' ||
      !/^safebus:bus:[a-f0-9]{64}$/.test(publish.topic) ||
      typeof publish.busNumber !== 'string' || !publish.busNumber ||
      !Number.isSafeInteger(publish.version) || publish.version < 1) return null;
  const tripStatus = publish.tripStatus === 'active' || publish.tripStatus === 'paused'
    ? publish.tripStatus : 'inactive';
  const base = { topic: publish.topic, version: publish.version, busNumber: publish.busNumber, tripStatus };
  if (tripStatus === 'inactive')
    return { ...base, locationState: 'inactive', recordedAt: null, latitude: null, longitude: null, accuracyM: null };
  const fresh = publish.locationState === 'fresh' &&
    typeof fix.p_recorded_at === 'string' && Number.isFinite(Date.parse(fix.p_recorded_at));
  if (!fresh)
    return { ...base, locationState: 'stale', recordedAt: fix.p_recorded_at ?? null, latitude: null, longitude: null, accuracyM: null };
  return { ...base, locationState: 'fresh', recordedAt: fix.p_recorded_at,
    latitude: fix.p_latitude, longitude: fix.p_longitude, accuracyM: fix.p_accuracy_m };
}
