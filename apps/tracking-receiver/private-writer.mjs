import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { validFix } from '../../services/tracking-ingestion/direct-batch.mjs';

const unauthorized = () => ({ status: 401, body: { error: 'unauthorized' } });
const invalid = () => ({ status: 400, body: { error: 'invalid_request' } });
const unavailable = () => ({ status: 503, body: { error: 'temporarily_unavailable' } });
const validBearer = (s) =>
  typeof s === 'string' && s.length <= 8192 && /^Bearer [A-Za-z0-9._~-]+$/.test(s);
const validOutcome = (x) =>
  x && [200, 401, 403].includes(x.status) &&
  (x.status !== 200 ||
    (typeof x.body?.accepted === 'boolean' && typeof x.body?.stopTracking === 'boolean'));

// The Go receiver batches transport only. This private writer independently
// verifies every bearer and exact driver fix and keeps the existing commit RPC.
export function createPrivateGpsWriter({ verify, write, maxActive = 4, forwardBearer = false } = {}) {
  if (typeof verify !== 'function' || typeof write !== 'function' ||
      typeof forwardBearer !== 'boolean' || !Number.isInteger(maxActive) || maxActive < 1 || maxActive > 4)
    throw Error('Invalid private GPS writer configuration');
  let active = 0;
  let closed = false;
  const devices = new Set();
  const principals = new Set();

  async function submit(items) {
    if (!Array.isArray(items) || items.length < 1 || items.length > 100) return null;
    if (closed || active >= maxActive) return items.map(unavailable);
    active++;
    const outcomes = items.map(unavailable);
    const admitted = [];
    try {
      await Promise.all(items.map(async (item, index) => {
        if (!item || typeof item !== 'object' || Array.isArray(item) ||
            Object.keys(item).length !== 2 || !Object.hasOwn(item, 'bearer') ||
            !Object.hasOwn(item, 'fix')) { outcomes[index] = invalid(); return; }
        if (!validBearer(item.bearer)) { outcomes[index] = unauthorized(); return; }
        if (!validFix(item.fix)) { outcomes[index] = invalid(); return; }
        let claims;
        try { claims = await verify(item.bearer.slice(7)); } catch { return; }
        if (!claims) { outcomes[index] = unauthorized(); return; }
        const device = item.fix.p_device_credential;
        const principal = claims.sub;
        if (closed || !principal || devices.has(device) || principals.has(principal)) return;
        devices.add(device);
        principals.add(principal);
        admitted.push({ index, device, principal, item: { id: randomUUID(), claims, fix: item.fix, ...(forwardBearer ? {bearer:item.bearer} : {}) } });
      }));
      if (!admitted.length) return outcomes;
      // Never respond with success before the selected writer confirms commit.
      const committed = await write(admitted.map(entry => entry.item));
      if (!(committed instanceof Map)) return outcomes;
      for (const entry of admitted) {
        const result = committed.get(entry.item.id);
        if (validOutcome(result)) outcomes[entry.index] = result;
      }
      return outcomes;
    } catch { return outcomes; }
    finally {
      for (const entry of admitted) {
        devices.delete(entry.device);
        principals.delete(entry.principal);
      }
      active--;
    }
  }
  const server = createServer({
    requestTimeout: 5000, headersTimeout: 1000, maxHeaderSize: 8192,
  }, async (req, res) => {
    const respond = (status, body = null) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(body === null ? '' : JSON.stringify(body));
    };
    if (req.method !== 'POST' || req.url !== '/internal/v1/gps-batch')
      return respond(404);
    if (req.headers['content-type'] !== 'application/json') return respond(415);
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1_300_000) { respond(413); req.destroy(); return; }
        chunks.push(chunk);
      }
      let items;
      try { items = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { return respond(400); }
      const result = await submit(items);
      return result ? respond(200, result) : respond(400);
    } catch { return respond(503); }
  });
  // The Go receiver has four workers. The writer is not a public endpoint.
  server.maxConnections = 16;
  return {
    server, submit,
    async close() {
      closed = true;
      if (server.listening) await new Promise((resolve, reject) =>
        server.close(error => error ? reject(error) : resolve()));
    },
  };
}
