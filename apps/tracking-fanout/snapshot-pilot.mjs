import { request } from 'node:http';

const path = '/run/safebus-pipeline/gateway.sock';
const topicPattern = /^safebus:bus:[a-f0-9]{64}$/;
const fields = [
  'topic', 'version', 'recordedAt', 'busNumber', 'tripStatus',
  'locationState', 'latitude', 'longitude', 'accuracyM',
];

// This is a bounded private pilot, NOT a public subscription path. It must
// never be enabled for production, even if other settings are present.
export function createSnapshotPilot(env, { send = request } = {}) {
  if (env.SAFEBUS_FANOUT_SNAPSHOT_PILOT === undefined) return null;
  if (env.SAFEBUS_FANOUT_SNAPSHOT_PILOT !== '1' ||
      env.SAFEBUS_FANOUT_TARGET !== 'hosted-capacity') {
    throw Error('Snapshot pilot requires the isolated hosted-capacity target');
  }
  const pending = new Set();
  let closed = false;
  let dropped = 0, accepted = 0, failed = 0;
  function offer(topic, snapshot) {
    if (closed || pending.size >= 64) { dropped++; return false; }
    if (!topicPattern.test(topic) || snapshot?.topic !== topic ||
        !Number.isSafeInteger(snapshot.version) || snapshot.version < 1) return false;
    // Never send claims, guardian/session identifiers, admin payloads or progress.
    const body = JSON.stringify(Object.fromEntries(fields.map((f) => [f, snapshot[f] ?? null])));
    if (Buffer.byteLength(body) > 8192) return false;
    let req;
    try {
      req = send({
        socketPath: path, path: '/internal/v1/snapshot', method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
        agent: false,
      }, (res) => {
        res.resume();
        res.once('end', () => { if (res.statusCode === 204) accepted++; else failed++; });
      });
      pending.add(req);
      const deadline = setTimeout(() => req.destroy(), 1500);
      deadline.unref?.();
      req.once('error', () => { failed++; });
      req.once('close', () => { clearTimeout(deadline); pending.delete(req); });
      req.end(body);
      return true;
    } catch {
      req?.destroy();
      pending.delete(req);
      failed++;
      return false;
    }
  }
  return {
    offer,
    stats: () => ({ pending: pending.size, dropped, accepted, failed }),
    close() { closed = true; for (const req of pending) req.destroy(); },
  };
}
