// Fixed-path loopback edge for the reviewed Dell deployment. TLS is terminated
// by the separately reviewed public ingress. Never forward an arbitrary URL,
// database credential, client cookie or Supabase bearer to Centrifugo.
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

const origins = new Set(['https://safebus.kids', 'https://localhost']);
const relay = 'http://127.0.0.1:8092';
// Docker's internal-only networks do not publish ports. Use the same
// host-to-private-bridge route already used on Dell, with a stable private IP.
const broker = 'http://172.30.253.2:8000';
const routes = new Map([
  ['/tracking/live', { method: 'GET', upstream: relay + '/tracking/live', bearer: true }],
  ['/tracking/centrifugo/session', { method: 'POST', upstream: relay + '/tracking/centrifugo/session', bearer: true }],
  ['/tracking/centrifugo/stream', { method: 'POST', upstream: broker + '/connection/uni_http_stream', bearer: false }],
]);
const bearerPattern = /^Bearer [A-Za-z0-9._~-]{1,8192}$/;
const tokenPattern = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export function createDellEdge({ request = fetch, limit = 512 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 4096) throw Error('Invalid edge limit');
  let active = 0;
  let healthActive = 0;
  const server = createServer(async (req, res) => {
    const answer = (status, value) => {
      if (res.headersSent || res.destroyed) return;
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(value ? JSON.stringify(value) : '');
    };
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const origin = req.headers.origin;
    if (origin && !origins.has(origin)) return answer(403);
    if (origin) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
    const path = req.url ?? '';
    if (!path.startsWith('/') || path.startsWith('//') || path.length > 8192) return answer(400);
    let url;
    try { url = new URL(path, 'http://127.0.0.1'); } catch { return answer(400); }
    if (req.method === 'GET' && url.pathname === '/tracking/healthz' && !url.search) {
      if (healthActive >= 4) return answer(503, { ready: false });
      healthActive++;
      try {
        const [g,b] = await Promise.all([
          request(relay + '/healthz', { redirect:'error', signal:AbortSignal.timeout(2000) }),
          request(broker + '/health', { redirect:'error', signal:AbortSignal.timeout(2000) }),
        ]);
        const ready = g.ok && b.ok && (await g.json()).listening === true;
        await Promise.all([g.body?.cancel().catch(()=>{}), b.body?.cancel().catch(()=>{})]);
        return answer(ready ? 200 : 503, { ready });
      } catch { return answer(503, { ready: false }); }
      finally { healthActive--; }
    }
    const route = routes.get(url.pathname);
    if (!route) return answer(404);
    if (req.method === 'OPTIONS') {
      if (!origin || req.headers['access-control-request-method'] !== route.method) return answer(403);
      res.setHeader('Access-Control-Allow-Methods', route.method);
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, Cache-Control, Pragma');
      res.setHeader('Access-Control-Max-Age', '600');
      res.writeHead(204); res.end(); return;
    }
    if (req.method !== route.method || (route.method === 'POST' && url.search)) return answer(405);
    const auth = req.headers.authorization;
    if (route.bearer ? typeof auth !== 'string' || !bearerPattern.test(auth) : auth !== undefined)
      return answer(route.bearer ? 401 : 400);
    if (active >= limit) return answer(503);
    active++;
    const ctrl = new AbortController();
    const onClose = () => ctrl.abort();
    res.once('close', onClose);
    let startupTimeout;
    try {
      const headers = {};
      if (route.bearer) headers.Authorization = auth;
      let body;
      if (route.method === 'POST') {
        if (req.headers['content-type'] !== 'application/json') return answer(415);
        const chunks = []; let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 8192) { answer(413); req.destroy(); return; }
          chunks.push(chunk);
        }
        let value;
        try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { return answer(400); }
        if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 1)
          return answer(400);
        if (!route.bearer) {
          if (typeof value.token !== 'string' || value.token.length > 4096 || !tokenPattern.test(value.token))
            return answer(400);
          body = JSON.stringify({ token: value.token });
        } else {
          if (!Array.isArray(value.topics) || value.topics.length !== 1 ||
              typeof value.topics[0] !== 'string' || !/^safebus:bus:[a-f0-9]{64}$/.test(value.topics[0]))
            return answer(400);
          body = JSON.stringify({ topics: value.topics });
        }
        headers['Content-Type'] = 'application/json';
      } else {
        headers.Accept = 'text/event-stream';
      }
      startupTimeout = setTimeout(() => ctrl.abort(), 10000);
      const upstream = await request(route.upstream + url.search, {
        method: route.method, headers, body, redirect: 'error', signal: ctrl.signal,
      });
      clearTimeout(startupTimeout);
      if (!upstream.ok) {
        await upstream.body?.cancel().catch(()=>{});
        return answer([400,401,403,404,405,413,429,503].includes(upstream.status) ? upstream.status : 503);
      }
      const type = upstream.headers.get('Content-Type') ?? '';
      if (route.method === 'GET' ? !type.startsWith('text/event-stream') :
          (!type.startsWith('application/json') && !type.startsWith('application/x-ndjson') &&
           !type.startsWith('application/octet-stream'))) {
        await upstream.body?.cancel().catch(()=>{});
        return answer(502);
      }
      if (!upstream.body) return answer(502);
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control':'no-store, no-transform',
        'X-Accel-Buffering': 'no' });
      await pipeline(Readable.fromWeb(upstream.body), res, { signal:ctrl.signal });
    } catch {
      if (!res.headersSent) answer(503);
      else if (!res.destroyed) res.destroy();
    } finally {
      clearTimeout(startupTimeout);
      res.removeListener('close',onClose);
      ctrl.abort();
      active--;
    }
  });
  server.headersTimeout = 5000;
  server.requestTimeout = 15000;
  server.keepAliveTimeout = 5000;
  return server;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.platform !== 'linux' || process.getuid?.() === 0) throw Error('Separate edge identity required');
  const server = createDellEdge();
  server.listen(8093, '127.0.0.1');
  const stop = () => { server.close(); server.closeAllConnections(); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
}
