import { createServer } from 'node:http';
import { performance } from 'node:perf_hooks';

const TOPIC = /^safebus:bus:[a-f0-9]{64}$/;

function writeEvent(response, kind, data) {
  const id = Number.isSafeInteger(data?.version) ? `id: ${data.version}\n` : '';
  response.write(`${id}event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`);
}

/** Server-sent events, one coalesced shared state per bus. */
export function createFanoutServer({
  core,
  authorize,
  verify,
  maxTopics = 10,
  heartbeatMs = 15000,
  maxBufferedBytes = 65536,
  maxConnections = 20000,
  health = () => ({}),
  log = () => {},
} = {}) {
  if (!core || typeof authorize !== 'function' || typeof verify !== 'function')
    throw new Error('Invalid fan-out server configuration.');

  const connections = new Set();
  const startedAt = performance.now();
  const diagnostics = {
    statuses: {},
    verificationUnavailable: 0,
    verificationDenied: 0,
    verificationErrorStatuses: {},
    authorizationErrors: 0,
    authorizationDenied: 0,
    authorizationSqlStates: {},
    connectionLimit: 0,
    missingBearer: 0,
    invalidTopic: 0,
    subscriberFailures: 0,
  };
  const countStatus = (status) => {
    const key = String(status);
    diagnostics.statuses[key] = (diagnostics.statuses[key] ?? 0) + 1;
  };
  const countErrorStatus = (status) => {
    if (!Number.isInteger(status) || status < 400 || status > 599) return;
    const key = String(status);
    diagnostics.verificationErrorStatuses[key] =
      (diagnostics.verificationErrorStatuses[key] ?? 0) + 1;
  };
  const countSqlState = (code) => {
    if (typeof code !== 'string' || !/^[0-9A-Z]{5}$/.test(code)) return;
    diagnostics.authorizationSqlStates[code] =
      (diagnostics.authorizationSqlStates[code] ?? 0) + 1;
  };
  const diagnosticsSnapshot = () => structuredClone(diagnostics);

  const send = (response) => (subscriber, snapshot, kind) => {
    if (response.destroyed || response.writableEnded) return false;
    if ((response.socket?.writableLength ?? 0) > maxBufferedBytes) return false;
    try {
      writeEvent(response, kind, snapshot);
      return true;
    } catch {
      return false;
    }
  };

  const end = (response, kind, data) => {
    if (response.destroyed || response.writableEnded) return;
    try {
      writeEvent(response, kind, data);
      response.end();
    } catch {
      response.destroy();
    }
  };

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (request.method === 'GET' && url.pathname === '/healthz') {
      const body = JSON.stringify({
        ok: true,
        uptimeSeconds: Math.round((performance.now() - startedAt) / 1000),
        connections: connections.size,
        ...core.stats(),
        ...health(),
      });
      response.writeHead(200, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
      });
      response.end(body);
      return;
    }
    if (request.method !== 'GET' || url.pathname !== '/tracking/live') {
      countStatus(404);
      response.writeHead(404, { 'Content-Type': 'text/plain' });
      response.end('Not found');
      return;
    }
    if (connections.size >= maxConnections) {
      diagnostics.connectionLimit++;
      countStatus(503);
      response.writeHead(503, { 'Retry-After': '5' });
      response.end();
      return;
    }
    const header = request.headers.authorization;
    const bearer = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!bearer) {
      diagnostics.missingBearer++;
      countStatus(401);
      response.writeHead(401);
      response.end();
      return;
    }
    let claims;
    try {
      claims = await verify(bearer);
    } catch (error) {
      diagnostics.verificationUnavailable++;
      countErrorStatus(error?.authStatus);
      countStatus(503);
      response.writeHead(503, { 'Retry-After': '5' });
      response.end();
      return;
    }
    if (!claims) {
      diagnostics.verificationDenied++;
      countStatus(401);
      response.writeHead(401);
      response.end();
      return;
    }
    const topics = [...new Set((url.searchParams.get('topics') ?? '').split(','))]
      .map((topic) => topic.trim())
      .filter((topic) => TOPIC.test(topic))
      .slice(0, maxTopics);
    if (topics.length === 0) {
      diagnostics.invalidTopic++;
      countStatus(400);
      response.writeHead(400);
      response.end();
      return;
    }
    const since = Number(url.searchParams.get('since') ?? 0);
    const sinceVersion = Number.isSafeInteger(since) && since > 0 ? since : 0;

    // Authorize before opening the stream so an unauthorized request gets 403.
    // A database failure is not a denial: return 503 so clients retry instead
    // of caching a false "forbidden" result for a valid subscription.
    const authorized = [];
    let authorizationUnavailable = false;
    for (const topic of topics) {
      try {
        if (await authorize(topic, claims)) authorized.push(topic);
      } catch (error) {
        diagnostics.authorizationErrors++;
        countSqlState(error?.code);
        if (error?.code !== '42501') authorizationUnavailable = true;
      }
    }
    if (authorized.length === 0) {
      if (authorizationUnavailable) {
        countStatus(503);
        response.writeHead(503, { 'Retry-After': '5' });
        response.end();
        return;
      }
      diagnostics.authorizationDenied++;
      countStatus(403);
      response.writeHead(403);
      response.end();
      return;
    }

    countStatus(200);
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Content-Encoding': 'identity',
    });
    response.write('retry: 5000\n\n');
    const connection = { response, subscribers: new Set(), heartbeat: null, closed: false };
    connections.add(connection);

    const closeConnection = (reason) => {
      if (connection.closed) return;
      connection.closed = true;
      if (connection.heartbeat !== null) clearInterval(connection.heartbeat);
      for (const id of connection.subscribers) core.removeSubscriber(id);
      connection.subscribers.clear();
      connections.delete(connection);
      end(response, 'fallback', { reason });
    };

    request.on('close', () => {
      if (connection.closed) return;
      connection.closed = true;
      if (connection.heartbeat !== null) clearInterval(connection.heartbeat);
      for (const id of connection.subscribers) core.removeSubscriber(id);
      connection.subscribers.clear();
      connections.delete(connection);
    });

    const deliver = send(response);
    for (const topic of authorized) {
      try {
        const result = await core.addSubscriber({
          topic,
          claims,
          sinceVersion,
          send: deliver,
          onClose: (reason) => closeConnection(reason),
          granted: true,
        });
        if (result.ok) connection.subscribers.add(result.id);
        else diagnostics.subscriberFailures++;
      } catch {
        // One failed topic must not close the others.
        diagnostics.subscriberFailures++;
      }
    }
    if (connection.subscribers.size === 0) {
      closeConnection('unauthorized');
      return;
    }
    connection.heartbeat = setInterval(() => {
      if (response.destroyed || response.writableEnded) {
        closeConnection('closed');
        return;
      }
      try {
        response.write(': ping\n\n');
      } catch {
        closeConnection('closed');
      }
    }, heartbeatMs);
    if (typeof connection.heartbeat.unref === 'function') connection.heartbeat.unref();
  });

  server.maxConnections = maxConnections;

  return {
    server,
    diagnostics: diagnosticsSnapshot,
    listen(port, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          resolve(server.address());
        });
      });
    },
    async close() {
      for (const connection of [...connections]) connection.response.destroy();
      connections.clear();
      await new Promise((resolve) => server.close(() => resolve()));
      log('fanout server closed');
    },
  };
}
