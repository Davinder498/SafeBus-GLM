// Private tokenless Centrifugo connect-proxy boundary. Never enable direct
// guardian delivery until the injected authority and publication fence use
// the same durable access epoch. No client-provided channel or cached grant.
import { createHash, timingSafeEqual } from 'node:crypto';

const topicPattern = /^safebus:bus:[a-f0-9]{64}$/;
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const epochPattern = /^[a-f0-9]{32}$/;
const keyPattern = /^[a-f0-9]{64}$/;
const bearerPattern = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/;
const requestLimit = 8192;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const deny = () => ({ disconnect: { code: 4501, reason: 'unauthorized' } });
const header = (req, name) => {
  const values = req.headersDistinct?.[name];
  if (values && values.length !== 1) return null;
  const value = req.headers[name];
  return typeof value === 'string' ? value : null;
};

// Admission is bounded for the whole HTTP request, including slow uploads.
// The injected authorize function must read the authoritative DB grant and
// durable epoch together. It returns {topic, scope, epoch, until}, or null.
// Epochs are never generated locally or accepted from client data.
export function createDirectGuardianProxy({
  proxyKey, verify, authorize, maxPending = 32, requestTimeoutMs = 3000,
  grantSeconds = 300, now = Date.now,
} = {}) {
  if (typeof proxyKey !== 'string' || !keyPattern.test(proxyKey) ||
      typeof verify !== 'function' || typeof authorize !== 'function' ||
      !Number.isSafeInteger(maxPending) || maxPending < 1 ||
      !Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1 ||
      !Number.isSafeInteger(grantSeconds) || grantSeconds < 1 || grantSeconds > 300)
    throw Error('Invalid direct guardian proxy configuration');
  const key = Buffer.from(proxyKey, 'hex');
  let pending = 0;

  function trusted(req) {
    const supplied = header(req, 'x-safebus-proxy-key');
    return typeof supplied === 'string' && keyPattern.test(supplied) &&
      timingSafeEqual(key, Buffer.from(supplied, 'hex'));
  }

  async function connect(req, body) {
    // Centrifugo supplies the client ID and transport fields. The topic is
    // untrusted connection data and cannot identify an authorized channel.
    if (!object(body) || !uuidPattern.test(body.client ?? '') ||
        body.transport !== 'uni_http_stream' || body.protocol !== 'json' ||
        body.encoding !== 'json' || !object(body.data) ||
        Object.keys(body.data).length !== 1 ||
        typeof body.data.topic !== 'string' || !topicPattern.test(body.data.topic))
      return deny();
    const auth = header(req, 'authorization');
    if (!auth || auth.length > 8192) return deny();
    const match = bearerPattern.exec(auth);
    if (!match) return deny();
    const claims = await verify(match[1]); // Supabase getClaims expects the JWT, not the Bearer prefix.
    if (!claims || !uuidPattern.test(claims.sub ?? '') ||
        !uuidPattern.test(claims.session_id ?? '') || claims.role !== 'authenticated' ||
        !['aal1', 'aal2'].includes(claims.aal) ||
        !Number.isSafeInteger(claims.exp) || claims.exp <= now() / 1000)
      return deny();
    const topic = body.data.topic;
    const grant = await authorize(topic, claims);
    if (!grant || grant.topic !== topic || typeof grant.scope !== 'string' ||
        !uuidPattern.test(grant.scope) || typeof grant.epoch !== 'string' ||
        !epochPattern.test(grant.epoch) ||
        (grant.until !== null && !Number.isFinite(grant.until)))
      return deny();
    const expires = Math.min(claims.exp, Math.floor(now() / 1000) + grantSeconds,
      grant.until === null ? Infinity : Math.floor(grant.until));
    if (expires <= now() / 1000) return deny();
    // Profile-scoped opaque identifier enables cross-node disconnects via
    // the existing hashed profile invalidation key, without leaking user IDs.
    const user = createHash('sha256').update('profile:' + claims.sub).digest('hex');
    const channel = 'safebus-guardian-' + topic.slice(-64) + '-' + grant.epoch;
    return { result: { user, expire_at: expires, channels: [channel] } };
  }

  return async function directGuardianProxy(req, res) {
    function answer(status, body) {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, {
        'content-type': 'application/json', 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        ...(status === 503 ? { 'retry-after': '1' } : {}),
      });
      res.end(JSON.stringify(body));
    }
    // Dedicated private endpoint; only Centrifugo sends the static key.
    if (req.method !== 'POST' || req.url !== '/centrifugo/connect')
      return answer(404, {});
    if (!trusted(req)) return answer(403, {});
    if (header(req, 'content-type')?.split(';')[0] !== 'application/json')
      return answer(415, {});
    if (pending >= maxPending) return answer(503, {});
    pending++;
    // Abort a stalled request/response but keep admission charged until any
    // ongoing DB operation settles. The DB pool must have its own deadline.
    const timeout = setTimeout(() => {
      if (!req.complete) req.destroy();
      else answer(503, {});
    }, requestTimeoutMs);
    timeout.unref?.();
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > requestLimit) {
          answer(413, {});
          req.destroy();
          return;
        }
        chunks.push(chunk);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { return answer(400, {}); }
      if (res.destroyed || res.writableEnded) return;
      const result = await connect(req, body);
      return answer(200, result);
    } catch {
      // A database/verification outage is never converted into permission.
      return answer(503, {});
    } finally {
      clearTimeout(timeout);
      pending--;
    }
  };
}
