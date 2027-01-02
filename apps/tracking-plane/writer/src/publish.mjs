// Pure committed-snapshot mapping and bounded post-commit delivery.
// At most one active publication and one newest waiting snapshot per topic
// within this writer. Global broker ordering remains a separate invariant.
export function createPublishQueue({ broker, maxPending = 4096, concurrency = 16, fetchImpl = fetch } = {}) {
  if (typeof broker !== 'string' || !Number.isInteger(maxPending) || maxPending < 1 ||
      !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 64) throw Error('Invalid publish queue');
  const waiting = new Map();
  const inFlight = new Map();
  const metrics = { offered: 0, superseded: 0, published: 0, dropped: 0, brokerErrors: 0 };

  function drain() {
    while (inFlight.size < concurrency) {
      // Map insertion order preserves fairness across topics. Skip work
      // currently publishing instead of racing another request for that topic.
      let next;
      for (const entry of waiting) {
        if (!inFlight.has(entry[0])) { next = entry; break; }
      }
      if (!next) return;
      const [topic, snapshot] = next;
      waiting.delete(topic);
      inFlight.set(topic, snapshot.version);
      void send(topic, snapshot);
    }
  }

  async function send(topic, snapshot) {
    try {
      const response = await fetchImpl(`${broker}/internal/v1/snapshot`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(snapshot), redirect: 'error',
        signal: AbortSignal.timeout(1500),
      });
      if (response.status === 204 || response.status === 200) metrics.published++;
      else metrics.brokerErrors++;
      void await response.body?.cancel().catch(() => {});
    } catch { metrics.brokerErrors++; }
    finally {
      inFlight.delete(topic);
      drain();
    }
  }

  return {
    offer(publish) {
      const snapshot = snapshotFromCommit(publish);
      if (!snapshot) return;
      metrics.offered++;
      const existing = waiting.get(snapshot.topic);
      const currentVersion = inFlight.get(snapshot.topic);
      if ((existing && existing.version >= snapshot.version) ||
          (currentVersion !== undefined && currentVersion >= snapshot.version)) {
        metrics.superseded++;
        return;
      }
      if (existing) metrics.superseded++;
      if (!existing && waiting.size >= maxPending) { metrics.dropped++; return; }
      waiting.set(snapshot.topic, snapshot);
      drain();
    },
    metrics: () => ({ ...metrics, waiting: waiting.size, active: inFlight.size }),
  };
}

const bounded = (value, min, max) =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;

// Only the committed database row supplies coordinates, version and shared
// progress. An older request body or legacy metadata cannot reconstruct them.
// The broker independently validates all fields before any publication.
export function snapshotFromCommit(publish) {
  if (!publish || typeof publish.topic !== 'string' ||
      !/^safebus:bus:[a-f0-9]{64}$/.test(publish.topic) ||
      typeof publish.busNumber !== 'string' || !publish.busNumber || publish.busNumber.length > 128 ||
      !Number.isSafeInteger(publish.version) || publish.version < 1 ||
      !['active', 'paused', 'inactive'].includes(publish.tripStatus) ||
      !['fresh', 'stale', 'missing', 'invalid', 'inactive'].includes(publish.locationState)) return null;

  const { topic, version, busNumber, tripStatus, locationState } = publish;
  const recordedAt = typeof publish.recordedAt === 'string' && Number.isFinite(Date.parse(publish.recordedAt))
    ? publish.recordedAt : null;
  const base = { topic, version, busNumber, tripStatus };
  if (tripStatus === 'inactive')
    return { ...base, locationState: 'inactive', recordedAt: null,
      latitude: null, longitude: null, accuracyM: null };
  if (locationState === 'inactive') return null;
  if (locationState !== 'fresh')
    return { ...base, locationState, recordedAt, latitude: null, longitude: null, accuracyM: null };
  if (!recordedAt || !bounded(publish.latitude, -90, 90) ||
      !bounded(publish.longitude, -180, 180) ||
      !(publish.accuracyM === null || bounded(publish.accuracyM, 0, 250))) return null;

  const snapshot = { ...base, locationState, recordedAt,
    latitude: publish.latitude, longitude: publish.longitude, accuracyM: publish.accuracyM };
  if (tripStatus === 'active' && publish.progress != null) snapshot.progress = publish.progress;
  return snapshot;
}

// Publication metadata is private to the writer and broker, not part of the
// driver acknowledgment. Strip it even if a database outcome is not eligible
// to publish. Preserve all existing driver-facing fields and status codes.
export function forwardCommittedBatch(committed, queue) {
  if (!(committed instanceof Map)) return committed;
  const acknowledged = new Map();
  for (const [id, outcome] of committed) {
    if (outcome?.status !== 200 || !outcome.body || !Object.hasOwn(outcome.body, 'publish')) {
      acknowledged.set(id, outcome);
      continue;
    }
    const { publish, ...body } = outcome.body;
    if (body.accepted === true && body.duplicate === false && body.stopTracking === false && publish)
      queue.offer(publish);
    acknowledged.set(id, { ...outcome, body });
  }
  return acknowledged;
}
