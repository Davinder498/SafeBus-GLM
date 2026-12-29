import { randomUUID } from 'node:crypto';

const bus = /^safebus:bus:[a-f0-9]{64}$/;
const admin = /^safebus:admin:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const ids = /^[a-f0-9]{64}(?:,[a-f0-9]{64}){0,127}$/;
const denied = () => {
  throw Error('Invalid private tracking request');
};

// One capability table per private connection. Only the signed verifier can
// populate it. No claims, SQL, account IDs or channel names from the relay
// are forwarded to Postgres. Identity is not a cached access decision.
export function createTrackingGateway({ db, verify, maxConnections, now = Date.now, onAuthorizedSnapshot, issueCentrifugoSession, sessionOnly = false }) {
  if (
    !Number.isSafeInteger(maxConnections) ||
    maxConnections < 1 ||
    typeof verify !== 'function' ||
    !db
  )
    throw Error('Invalid gateway configuration');
  const sessions = new Map();
  let closed = false;
  const resolve = (ticket) => {
    const claims = sessions.get(ticket);
    if (!claims || claims.exp * 1000 <= now()) return denied();
    return claims;
  };

  async function request(message) {
    if (closed || !db.health().listening || !Array.isArray(message)) return denied();
    const [action, subject, ticket, viewers] = message;
    if (action === 'centrifugo-session' && message.length === 3) {
      if (typeof issueCentrifugoSession !== 'function') return denied();
      return issueCentrifugoSession(subject, ticket);
    }
    if (sessionOnly) return denied();
    if (action === 'verify' && message.length === 2) {
      if (typeof subject !== 'string' || !subject.length || subject.length > 8192) return null;
      const claims = await verify(subject);
      if (!claims || !Number.isSafeInteger(claims.exp) || claims.exp * 1000 <= now()) return null;
      if (closed || !db.health().listening || sessions.size >= maxConnections) return denied();
      const handle = randomUUID();
      sessions.set(handle, claims);
      return { handle, sub: claims.sub, exp: claims.exp };
    }
    if (action === 'release' && message.length === 2) {
      sessions.delete(subject);
      return null;
    }
    const topic = subject;
    if (typeof topic !== 'string' || topic.length > 8400) return denied();
    const shared = bus.test(topic);
    if (action === 'authorize' && message.length === 3 && (shared || admin.test(topic)))
      return db.authorize(topic, resolve(ticket));

    if (action !== 'snapshot') return denied();
    if (message.length === 3) {
      const parts = topic.split(':');
      const scoped =
        parts.length === 4 && admin.test(parts.slice(0, 3).join(':')) && ids.test(parts[3]);
      if (!shared && !scoped) return denied();
      return db.load(topic, resolve(ticket));
    }
    if (
      !shared ||
      message.length !== 4 ||
      !Array.isArray(viewers) ||
      viewers.length < 1 ||
      viewers.length > 512
    )
      return denied();
    if (ticket !== null && (typeof ticket !== 'string' || ticket.length !== 36)) return denied();
    // Audience order is immutable during the read. Missing/expired sessions
    // get a negative decision without disrupting other families on the bus.
    const audience = [];
    const positions = viewers.map((key) => {
      if (typeof key !== 'string' || key.length !== 36) return denied();
      const claims = sessions.get(key);
      if (!claims || claims.exp * 1000 <= now()) return -1;
      audience.push(claims);
      return audience.length - 1;
    });
    const expand = (allowed) => {
      if (
        !Array.isArray(allowed) ||
        allowed.length !== audience.length ||
        allowed.some((v) => typeof v !== 'boolean')
      )
        return null;
      return positions.map((index) => index !== -1 && allowed[index]);
    };
    if (!audience.length) {
      const allowed = viewers.map(() => false);
      return ticket === null ? allowed : { snapshot: null, allowed };
    }
    if (ticket === null) return expand(await db.authorizedViewers(topic, audience));
    // A disconnected representative may already have been released. Fall back
    // only to a current viewer; the snapshot RPC checks that session again.
    const representative = sessions.get(ticket);
    const result = await db.readAudience(
      topic,
      audience,
      representative && representative.exp * 1000 > now() ? representative : audience[0],
    );
    const allowed = expand(result.allowed);
    // Pilot only: the sink cannot authorize a viewer or change the response.
    // Emit once for the shared bus read, not for each member of its audience.
    if (!closed && db.health().listening && result.snapshot && allowed?.some(Boolean)) {
      try { onAuthorizedSnapshot?.(topic, result.snapshot); } catch { /* existing delivery stays authoritative */ }
    }
    return { snapshot: result.snapshot, allowed };
  }
  return {
    request,
    close() {
      closed = true;
      sessions.clear();
    },
  };
}

