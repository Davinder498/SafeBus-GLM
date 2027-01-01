// Guardian session control plane for the Fly tracking plane. One database
// authorization per session issue; per-bus generations registered with the
// broker; a periodic batched revalidation sweep (with a progress-enriched
// snapshot publication) as the backstop; ACL notifications retire instantly.
// This module never touches per-fix data: positions flow writer -> broker ->
// Centrifugo without the gateway.
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { parseIntegrationScope, scopeActive } from '../../../../services/tracking-integration/scope.mjs';

const topicPattern = /^safebus:bus:[a-f0-9]{64}$/;
const hash = value => createHash('sha256').update(value).digest('hex');
const json = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const maxTopics = 1; // Multi-bus and administrator screens stay on existing RPC surfaces.
const maxAudience = 512;
const generationTtlSeconds = 600;

export function createSessions({
  db, verify, signingKey, broker,
  maxConnections = 5000, grantSeconds = 300, revalidateMs = 60000,
  maxPending = 32, sweepFailLimit = 3, integrationScope = null, now = Date.now,
} = {}) {
  if (!db || typeof verify !== 'function' || typeof broker?.registerGeneration !== 'function' ||
      typeof signingKey !== 'string' || signingKey.length < 32 ||
      !Number.isSafeInteger(maxConnections) || maxConnections < 1 ||
      !Number.isSafeInteger(revalidateMs) || revalidateMs < 5000 || revalidateMs > 3600000 ||
      !Number.isSafeInteger(sweepFailLimit) || sweepFailLimit < 1)
    throw Error('Invalid session control plane configuration');
  const scope = integrationScope;
  let closed = false; let epoch = 0; let pending = 0; let sweepFailures = 0;
  const buses = new Map();
  const sessions = new Map();
  const byIdentity = new Map();

  function issueToken(session) {
    const header = json({ alg: 'HS256', typ: 'JWT' });
    const payload = json({ sub: session.id, iss: 'safebus-tracking-pilot',
      aud: 'centrifugo-tracking-pilot', exp: session.exp, iat: Math.floor(now() / 1000),
      channels: [...session.topics.values()].map(bus => bus.channel) });
    return header + '.' + payload + '.' +
      createHmac('sha256', signingKey).update(header + '.' + payload).digest('base64url');
  }
  function getBus(topic) {
    let bus = buses.get(topic);
    if (!bus) {
      bus = { topic, channel: 'safebus-guardian-' + topic.slice(-64) + '-' + randomUUID().replaceAll('-', ''),
        members: new Set(), lastPublishedVersion: 0, registered: false };
      buses.set(topic, bus);
    }
    return bus;
  }
  function unlink(session) {
    sessions.delete(session.id);
    if (byIdentity.get(session.identity) === session) byIdentity.delete(session.identity);
    for (const bus of session.topics.values()) {
      bus.members.delete(session);
      if (!bus.members.size && buses.get(bus.topic) === bus) {
        void broker.retireGeneration(bus.topic);
        buses.delete(bus.topic);
      }
    }
    session.topics.clear();
  }
  // Retiring a generation stops all further publications to it even if the
  // Centrifugo disconnect API is unavailable: the old token never receives
  // new data. Affected members are disconnected best effort.
  function retire(start) {
    const queue = [...start]; const seen = new Set(); const affected = new Set();
    for (let i = 0; i < queue.length; i++) {
      const bus = queue[i];
      if (!bus || seen.has(bus) || buses.get(bus.topic) !== bus) continue;
      seen.add(bus);
      buses.delete(bus.topic);
      void broker.retireGeneration(bus.topic);
      for (const session of bus.members) {
        if (affected.has(session)) continue;
        affected.add(session);
        for (const other of session.topics.values()) if (!seen.has(other)) queue.push(other);
      }
    }
    for (const session of affected) {
      unlink(session);
      try { void broker.disconnect(session.id); } catch { /* best effort */ }
    }
  }
  function invalidate(key) {
    epoch++;
    if (!/^[a-f0-9]{64}$/.test(key)) { retire(buses.values()); return; }
    const affected = [];
    for (const session of sessions.values())
      if (session.keys.has(key)) affected.push(...session.topics.values());
    retire(affected);
  }
  function disconnected() { epoch++; retire(buses.values()); }

  async function issue(bearer, topics) {
    if (closed || !db.health().listening || pending >= maxPending) throw Error('Control plane unavailable');
    if (typeof bearer !== 'string' || !bearer.length || bearer.length > 8192 ||
        !Array.isArray(topics) || topics.length < 1 || topics.length > maxTopics ||
        topics.some(t => typeof t !== 'string' || !topicPattern.test(t)) ||
        new Set(topics).size !== topics.length) return null;
    if (scope && (!scopeActive(scope, now()) || topics[0] !== scope.topic)) return null;
    pending++;
    const captured = epoch;
    try {
      const claims = await verify(bearer);
      if (!claims || !claims.sub || !claims.session_id || !Number.isSafeInteger(claims.exp)) return null;
      if (scope && !scope.guardianIds.includes(claims.sub)) return null;
      const selected = [...topics].sort();
      const identity = claims.session_id + ':' + selected.join(',');
      let exp = Math.min(claims.exp, Math.floor(now() / 1000) + grantSeconds);
      if (scope) exp = Math.min(exp, scope.expiresAt);
      const keys = new Set([hash('profile:' + claims.sub)]);
      const snapshots = [];
      for (const topic of selected) {
        const grant = await db.authorize(topic, claims);
        if (!grant || typeof grant.scope !== 'string' || (scope && grant.scope !== scope.tenantId)) return null;
        if (grant.until != null) {
          if (!Number.isFinite(grant.until)) return null;
          exp = Math.min(exp, Math.floor(grant.until));
        }
        keys.add(hash('tenant:' + grant.scope));
        const result = await db.readAudience(topic, [claims], claims);
        if (!result?.snapshot || result.snapshot.topic !== topic ||
            result.allowed?.length !== 1 || result.allowed[0] !== true) return null;
        snapshots.push(result.snapshot);
      }
      if (closed || captured !== epoch || !db.health().listening || exp <= now() / 1000) return null;
      let session = byIdentity.get(identity);
      if (!session && sessions.size >= maxConnections) throw Error('Admission limit');
      for (const topic of selected) {
        const bus = buses.get(topic);
        if (bus && bus.members.size >= maxAudience && !bus.members.has(session))
          throw Error('Audience limit');
      }
      if (session && (session.claims.sub !== claims.sub || session.topics.size !== selected.length))
        return null;
      if (!session) {
        session = { id: randomUUID(), identity, claims, keys, exp, topics: new Map() };
        for (const topic of selected) {
          const bus = getBus(topic); bus.members.add(session); session.topics.set(topic, bus);
        }
        sessions.set(session.id, session); byIdentity.set(identity, session);
      } else { session.claims = claims; session.keys = keys; session.exp = exp; }
      // Register (or refresh) the generation the broker will publish to. A
      // failed registration fails the issue: no audience may exist without a
      // live generation registered by this control plane.
      for (const topic of selected) {
        const bus = buses.get(topic);
        if ((await broker.registerGeneration(topic, bus.channel, generationTtlSeconds)) !== 204)
          { retire([bus]); return null; }
        bus.registered = true;
      }
      // First subscriber of a fresh generation publishes the authorized
      // snapshot immediately, so progress lines have data before the sweep.
      for (const [topic, bus] of session.topics) {
        const snapshot = snapshots.find(s => s.topic === topic);
        if (snapshot && snapshot.version > 0 && bus.lastPublishedVersion < snapshot.version) {
          if ((await broker.publish({ ...snapshot, channel: bus.channel })) === 204)
            bus.lastPublishedVersion = snapshot.version;
        }
      }
      const token = issueToken(session);
      const reply = { token, expiresAt: exp,
        channels: Object.fromEntries([...session.topics].map(([t, b]) => [t, b.channel])), snapshots };
      if (Buffer.byteLength(JSON.stringify(reply)) > 60000) { retire(session.topics.values()); return null; }
      return reply;
    } finally { pending--; }
  }

  // Batched revalidation backstop: one audience read per subscribed bus per
  // sweep, never per guardian and never per fix. A denied member retires the
  // generation; a healthy sweep also republishes the authorized snapshot so
  // progress lines refresh. Repeated database failure retires everything
  // (fail closed) because token expiry alone is not an access check.
  async function revalidate() {
    if (closed || !db.health().listening) return;
    let failed = false;
    for (const bus of [...buses.values()]) {
      const members = [...bus.members];
      if (!members.length) continue;
      if (members.some(s => s.exp <= now() / 1000)) { retire([bus]); continue; }
      try {
        const claims = members.map(s => s.claims);
        const result = await db.readAudience(bus.topic, claims, claims[0]);
        if (!result?.snapshot || result.snapshot.topic !== bus.topic ||
            !Array.isArray(result.allowed) || result.allowed.length !== members.length ||
            result.allowed.some(x => x !== true) || members.some(s => s.exp <= now() / 1000)) {
          retire([bus]); continue;
        }
        if ((await broker.registerGeneration(bus.topic, bus.channel, generationTtlSeconds)) !== 204) {
          retire([bus]); continue;
        }
        if (result.snapshot.version >= bus.lastPublishedVersion) {
          if ((await broker.publish({ ...result.snapshot, channel: bus.channel })) === 204)
            bus.lastPublishedVersion = result.snapshot.version;
        }
      } catch { failed = true; }
    }
    sweepFailures = failed ? sweepFailures + 1 : 0;
    if (sweepFailures >= 3) disconnected();
  }

  function sweepExpired() {
    const expired = [...sessions.values()].filter(s => s.exp <= now() / 1000);
    if (expired.length) retire(expired.flatMap(s => [...s.topics.values()]));
  }
  const expiredTimer = setInterval(sweepExpired, 1000); expiredTimer.unref?.();
  const sweepTimer = setInterval(() => { void revalidate(); }, revalidateMs); sweepTimer.unref?.();
  return { issue, invalidate, disconnected, revalidate, sweepExpired,
    close() { closed = true; clearInterval(expiredTimer); clearInterval(sweepTimer); disconnected(); },
    stats: () => ({ sessions: sessions.size, buses: buses.size, pending, sweepFailures }) };
}

export { parseIntegrationScope };
