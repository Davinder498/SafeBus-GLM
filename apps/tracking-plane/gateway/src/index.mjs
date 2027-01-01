// Fly tracking-plane control gateway. Issues guardian Centrifugo sessions,
// proxies the unidirectional stream, bridges ACL notifications, and runs the
// batched revalidation sweep. Public endpoints: session issue and stream only.
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createClient } from '@supabase/supabase-js';
import pg from 'pg';
import { createFanoutDb } from '../../../tracking-fanout/db.mjs';
import { initializeGatewaySession, gatewayDatabaseRoleAllowed, initializeGatewayConnection } from '../../../tracking-fanout/database-role.mjs';
import { createSupabaseClaimsVerifier } from '../../../services/tracking-ingestion/direct-batch.mjs';
import { loadIntegrationScope } from '../../../services/tracking-integration/scope.mjs';
import { createBrokerClient } from './broker-client.mjs';
import { createSessions } from './sessions.mjs';

const productionProject = 'ckrkfylsyihwouvesypm';

function gatewayConfig(env) {
  const forbidden = Object.keys(env).filter(name => /DATABASE_URL|^PG|SERVICE_ROLE|SUPABASE_SECRET/.test(name));
  if (forbidden.length || !env.CREDENTIALS_DIRECTORY?.startsWith('/'))
    throw Error('Private gateway credential required');
  const url = env.SAFEBUS_GATEWAY_SUPABASE_URL;
  if (url !== `https://${productionProject}.supabase.co`)
    throw Error('Gateway targets the production project only');
  const key = env.SAFEBUS_GATEWAY_PUBLISHABLE_KEY;
  if (!key?.startsWith('sb_publishable_')) throw Error('Invalid gateway auth configuration');
  const port = Number(env.SAFEBUS_GATEWAY_PORT ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid gateway port');
  const broker = env.SAFEBUS_GATEWAY_BROKER ?? 'http://broker.internal:8080';
  const centrifugo = env.SAFEBUS_GATEWAY_CENTRIFUGO ?? 'http://centrifugo.internal:8000';
  const address = /^http:\/\/[a-z0-9][a-z0-9.-]*\.[a-z0-9-]+:[0-9]{1,5}$/;
  if (!address.test(broker) || !address.test(centrifugo)) throw Error('Invalid private plane address');
  const maxConnections = Number(env.SAFEBUS_GATEWAY_MAX_CONNECTIONS ?? 5000);
  const streamLimit = Number(env.SAFEBUS_GATEWAY_STREAM_LIMIT ?? 512);
  const revalidateMs = Number(env.SAFEBUS_GATEWAY_REVALIDATE_MS ?? 60000);
  if (!Number.isInteger(maxConnections) || maxConnections < 1 || maxConnections > 1000000 ||
      !Number.isInteger(streamLimit) || streamLimit < 1 || streamLimit > 100000 ||
      !Number.isInteger(revalidateMs) || revalidateMs < 5000 || revalidateMs > 3600000)
    throw Error('Invalid gateway limits');
  const origins = new Set(['https://safebus.kids', 'https://localhost']);
  if (env.SAFEBUS_GATEWAY_ALLOWED_ORIGIN) origins.add(env.SAFEBUS_GATEWAY_ALLOWED_ORIGIN);
  return { url, key, port, broker, centrifugo, maxConnections, streamLimit, revalidateMs, origins };
}

function validateDsn(raw) {
  const database = new URL(raw);
  const role = 'safebus_tracking_fanout';
  const direct = database.hostname === `db.${productionProject}.supabase.co` && database.username === role;
  const pooled = database.hostname.endsWith('.pooler.supabase.com') &&
    database.username === `${role}.${productionProject}`;
  if (!(direct || pooled) || (direct && database.port && database.port !== '5432') ||
      (pooled && database.port !== '5432') || !['postgresql:', 'postgres:'].includes(database.protocol) ||
      database.search || database.hash || !database.password || !['', '/', '/postgres'].includes(database.pathname))
    throw Error('Invalid gateway database configuration');
  return database.href;
}

const bearerPattern = /^Bearer [A-Za-z0-9._~-]{1,8192}$/;
const tokenPattern = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

async function start() {
  const config = gatewayConfig(process.env);
  const directory = process.env.CREDENTIALS_DIRECTORY;
  const dsn = validateDsn((await readFile(directory + '/tracking-dsn', 'utf8')).trim());
  const signingKey = (await readFile(directory + '/signing-key', 'utf8')).trim();
  if (signingKey.length < 32) throw Error('Invalid signing key');
  const ca = await readFile(directory + '/database-ca.pem', 'utf8');
  if (!ca.includes('-----BEGIN CERTIFICATE-----')) throw Error('Invalid tracking CA');
  const scope = process.env.SAFEBUS_GATEWAY_INTEGRATION_SCOPE_DIR
    ? await loadIntegrationScope(process.env.SAFEBUS_GATEWAY_INTEGRATION_SCOPE_DIR) : null;
  const pool = new pg.Pool({
    connectionString: dsn, ssl: { ca, rejectUnauthorized: true },
    options: '-c default_transaction_read_only=on -c search_path=pg_catalog',
    max: 8, query_timeout: 2400, statement_timeout: 2200, connectionTimeoutMillis: 2000,
    application_name: 'safebus-plane-gateway',
    onConnect: async client => {
      if (!await initializeGatewaySession(client)) throw Error('Unexpected gateway session settings');
      if (!await gatewayDatabaseRoleAllowed(client)) throw Error('Unexpected gateway role');
    },
  });
  pool.on('error', () => console.error('Idle gateway database connection failed'));
  const { auth } = createClient(config.url, config.key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: (input, init) => fetch(input, { ...init, redirect: 'error',
      signal: AbortSignal.any([AbortSignal.timeout(3000), init?.signal].filter(Boolean)) }) },
  });
  if (!await gatewayDatabaseRoleAllowed(pool))
    throw Error('Gateway database role failed the startup privilege check');
  const broker = createBrokerClient({ base: config.broker });
  let sessionsRef = null;
  const db = createFanoutDb({
    pool, connectionString: dsn, ssl: { ca, rejectUnauthorized: true },
    checkListener: initializeGatewayConnection,
    onAccessChanged: key => sessionsRef?.invalidate(key),
    onDisconnect: () => sessionsRef?.disconnected(),
  });
  const sessions = createSessions({
    db,
    verify: createSupabaseClaimsVerifier({ auth, issuer: config.url + '/auth/v1' }),
    signingKey, broker, maxConnections: config.maxConnections,
    revalidateMs: config.revalidateMs, integrationScope: scope,
  });
  sessionsRef = sessions;
  let streamActive = 0;
  const server = createServer({
    requestTimeout: 0, headersTimeout: 10000, maxHeaderSize: 16384,
  }, async (req, res) => {
    const answer = (status, value) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
        ...(status === 503 ? { 'Retry-After': '1' } : {}) });
      res.end(value === undefined ? '' : JSON.stringify(value));
    };
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const origin = req.headers.origin;
    if (origin && !config.origins.has(origin)) return answer(403);
    if (origin) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
    const path = req.url ?? '';
    if (path.includes('..') || path.length > 512) return answer(400);

    if (req.method === 'GET' && path === '/tracking/healthz') {
      const healthy = db.health().listening;
      return answer(healthy ? 200 : 503, { listening: healthy, ...sessions.stats() });
    }
    if (req.method === 'POST' && path === '/tracking/centrifugo/session') {
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return answer(415);
      const auth = req.headers.authorization;
      if (typeof auth !== 'string' || !bearerPattern.test(auth)) return answer(401);
      try {
        const chunks = []; let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 8192) { answer(413); req.destroy(); return; }
          chunks.push(chunk);
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return answer(400); }
        if (!body || typeof body !== 'object' || Array.isArray(body) ||
            !Array.isArray(body.topics) || body.topics.length !== 1 ||
            typeof body.topics[0] !== 'string' || !/^safebus:bus:[a-f0-9]{64}$/.test(body.topics[0]))
          return answer(400);
        const grant = await sessions.issue(auth, body.topics);
        if (!grant) return answer(403);
        return answer(200, grant);
      } catch { return answer(503); }
    }
    if (req.method === 'POST' && path === '/tracking/centrifugo/stream') {
      if (req.headers.authorization !== undefined) return answer(400);
      if (req.headers['content-type'] !== 'application/json') return answer(415);
      if (streamActive >= config.streamLimit) return answer(503);
      streamActive++;
      const ctrl = new AbortController();
      const onClose = () => ctrl.abort();
      res.once('close', onClose);
      let startupTimeout;
      try {
        const chunks = []; let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 8192) { answer(413); req.destroy(); return; }
          chunks.push(chunk);
        }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return answer(400); }
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 ||
            typeof body.token !== 'string' || body.token.length > 4096 || !tokenPattern.test(body.token))
          return answer(400);
        startupTimeout = setTimeout(() => ctrl.abort(), 10000);
        const upstream = await fetch(config.centrifugo + '/connection/uni_http_stream', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: body.token }), redirect: 'error', signal: ctrl.signal,
        });
        if (!upstream.ok) {
          await upstream.body?.cancel().catch(() => {});
          return answer([400, 401, 403, 429, 503].includes(upstream.status) ? upstream.status : 503);
        }
        const type = upstream.headers.get('Content-Type') ?? '';
        if (!type.startsWith('application/json') && !type.startsWith('application/x-ndjson') &&
            !type.startsWith('application/octet-stream')) {
          await upstream.body?.cancel().catch(() => {});
          return answer(502);
        }
        if (!upstream.body) return answer(502);
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no' });
        await pipeline(Readable.fromWeb(upstream.body), res, { signal: ctrl.signal });
      } catch {
        if (!res.headersSent) answer(503);
        else if (!res.destroyed) res.destroy();
      } finally {
        clearTimeout(startupTimeout);
        res.removeListener('close', onClose);
        ctrl.abort();
        streamActive--;
      }
      return;
    }
    if (req.method === 'OPTIONS') {
      const requestMethod = req.headers['access-control-request-method'];
      if (!origin || (requestMethod !== 'POST' && requestMethod !== 'GET')) return answer(403);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, Cache-Control, Pragma');
      res.setHeader('Access-Control-Max-Age', '600');
      res.writeHead(204); res.end(); return;
    }
    return answer(404);
  });
  const listening = new Promise(resolve => server.once('listening', resolve));
  server.listen(config.port);
  await listening;
  // Connect the LISTEN bridge only after the HTTP surface exists.
  db.start();
  console.log(JSON.stringify({ result: 'fly_gateway_ready', port: config.port }));
  let checking = false;
  const audit = setInterval(async () => {
    if (checking) return;
    checking = true;
    try { if (!await gatewayDatabaseRoleAllowed(pool)) throw Error('Privilege change'); }
    catch { console.error('Gateway privilege verification failed'); process.exit(1); }
    finally { checking = false; }
  }, 60000);
  audit.unref();
  const report = setInterval(() => console.log(JSON.stringify({
    result: 'gateway_metrics', ...sessions.stats(), broker: broker.stats(), streamActive,
  })), 60000);
  report.unref();
  const stop = async () => {
    process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
    clearInterval(audit); clearInterval(report);
    sessions.close();
    server.close(); server.closeAllConnections?.();
    await db.close();
    await pool.end();
  };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
}
start().catch(() => { console.error('Fly gateway startup failed'); process.exitCode = 1; });
