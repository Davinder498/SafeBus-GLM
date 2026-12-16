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
  setupTimeoutMs = 8000,
  health = () => ({}),
  log = () => {},
} = {}) {
  if (!core || typeof authorize !== 'function' || typeof verify !== 'function')
    throw new Error('Invalid fan-out server configuration.');

  const connections = new Set();
  let admittedConnections = 0;
  let setupsInFlight = 0;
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
    diagnostics.authorizationSqlStates[code] = (diagnostics.authorizationSqlStates[code] ?? 0) + 1;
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
    const initialHealth = health();
    if (initialHealth.listening === false) {
      countStatus(503);
      response.writeHead(503, { 'Retry-After': '5' });
      response.end();
      return;
    }
    const listenerEpoch = initialHealth.listenerEpoch;
    const listenerChanged = () => {
      const current = health();
      return current.listening === false || current.listenerEpoch !== listenerEpoch;
    };
    if (admittedConnections >= maxConnections || setupsInFlight >= maxConnections) {
      diagnostics.connectionLimit++;
      countStatus(503);
      response.writeHead(503, { 'Retry-After': '5' });
      response.end();
      return;
    }
    const header = request.headers.authorization;
    const bearer =
      typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!bearer) {
      diagnostics.missingBearer++;
      countStatus(401);
      response.writeHead(401);
      response.end();
      return;
    }
    admittedConnections++;
    setupsInFlight++;
    let requestClosed = false;
    let closeDuringSetup = null;
    let setupTimer = setTimeout(() => {
      requestClosed = true;
      if (closeDuringSetup) closeDuringSetup('subscription_unavailable');
      else if (!response.destroyed && !response.writableEnded) {
        countStatus(503);
        response.writeHead(503, { 'Retry-After': '5' });
        response.end();
      }
    }, setupTimeoutMs);
    if (typeof setupTimer.unref === 'function') setupTimer.unref();
    response.once('close', () => {
      admittedConnections--;
      requestClosed = true;
      if (setupTimer !== null) clearTimeout(setupTimer);
      setupTimer = null;
    });
    try {
      let claims;
      try {
        claims = await verify(bearer);
      } catch (error) {
        if (requestClosed) return;
        diagnostics.verificationUnavailable++;
        countErrorStatus(error?.authStatus);
        countStatus(503);
        response.writeHead(503, { 'Retry-After': '5' });
        response.end();
        return;
      }
      if (requestClosed) return;
      if (!claims || !Number.isSafeInteger(claims.exp) || Date.now() >= claims.exp * 1000) {
        diagnostics.verificationDenied++;
        countStatus(401);
        response.writeHead(401);
        response.end();
        return;
      }
      const topics = [
        ...new Set((url.searchParams.get('topics') ?? '').split(',').map((topic) => topic.trim())),
      ];
      if (topics.length > maxTopics || topics.some((topic) => !TOPIC.test(topic))) {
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
        if (requestClosed) return;
        try {
          const authorizedAt = Date.now();
          if (await authorize(topic, claims)) authorized.push({ topic, authorizedAt });
        } catch (error) {
          diagnostics.authorizationErrors++;
          countSqlState(error?.code);
          authorizationUnavailable = true;
        }
      }
      if (requestClosed) return;
      if (listenerChanged()) {
        countStatus(503);
        response.writeHead(503, { 'Retry-After': '5' });
        response.end();
        return;
      }
      if (authorizationUnavailable) {
        countStatus(503);
        response.writeHead(503, { 'Retry-After': '5' });
        response.end();
        return;
      }
      if (authorized.length !== topics.length) {
        diagnostics.authorizationDenied++;
        countStatus(403);
        response.writeHead(403);
        response.end();
        return;
      }

      const connection = { response, subscribers: new Set(), heartbeat: null, closed: false };
      connections.add(connection);
      const buffered = new Map();
      let established = false;

      const closeConnection = (reason) => {
        if (connection.closed) return;
        connection.closed = true;
        if (setupTimer !== null) clearTimeout(setupTimer);
        if (connection.heartbeat !== null) clearInterval(connection.heartbeat);
        for (const id of connection.subscribers) core.removeSubscriber(id);
        connection.subscribers.clear();
        connections.delete(connection);
        buffered.clear();
        if (!response.headersSent && !response.destroyed && !response.writableEnded) {
          countStatus(503);
          response.writeHead(503, { 'Retry-After': '5' });
          response.end();
        } else end(response, 'fallback', { reason });
      };
      connection.close = closeConnection;
      closeDuringSetup = closeConnection;

      response.once('close', () => {
        if (connection.closed) return;
        connection.closed = true;
        if (setupTimer !== null) clearTimeout(setupTimer);
        if (connection.heartbeat !== null) clearInterval(connection.heartbeat);
        for (const id of connection.subscribers) core.removeSubscriber(id);
        connection.subscribers.clear();
        connections.delete(connection);
        buffered.clear();
      });

      const deliverDirect = send(response);
      const deliver = (subscriber, snapshot, kind) => {
        if (connection.closed) return false;
        if (established) return deliverDirect(subscriber, snapshot, kind);
        buffered.set(subscriber.id, { snapshot, kind });
        return true;
      };
      for (const { topic, authorizedAt } of authorized) {
        if (connection.closed) break;
        try {
          const result = await core.addSubscriber({
            topic,
            claims,
            sinceVersion,
            send: deliver,
            onClose: (reason) => closeConnection(reason),
            granted: true,
            authorizedAt,
          });
          if (result.ok) {
            if (connection.closed) core.removeSubscriber(result.id);
            else connection.subscribers.add(result.id);
          } else {
            diagnostics.subscriberFailures++;
            closeConnection('subscription_unavailable');
            return;
          }
        } catch {
          diagnostics.subscriberFailures++;
          closeConnection('subscription_unavailable');
          return;
        }
      }
      if (connection.closed) return;
      if (!Number.isSafeInteger(claims.exp) || Date.now() >= claims.exp * 1000) {
        closeConnection('authorization_expired');
        return;
      }
      if (listenerChanged()) {
        closeConnection('tracking_unavailable');
        return;
      }
      if (connection.subscribers.size === 0) {
        closeConnection('unauthorized');
        return;
      }
      if ([...connection.subscribers].some((id) => !core.subscriberCurrent(id))) {
        closeConnection('authorization_expired');
        return;
      }
      clearTimeout(setupTimer);
      setupTimer = null;
      try {
        countStatus(200);
        response.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
          'Content-Encoding': 'identity',
        });
        response.write('retry: 5000\n\n');
        established = true;
        for (const { snapshot, kind } of buffered.values()) writeEvent(response, kind, snapshot);
      } catch {
        closeConnection('subscription_unavailable');
        return;
      }
      buffered.clear();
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
    } finally {
      setupsInFlight--;
    }
  });

  server.maxConnections = maxConnections + Math.min(128, maxConnections);

  return {
    server,
    diagnostics: diagnosticsSnapshot,
    listenerDisconnected() {
      for (const connection of [...connections]) connection.close('tracking_unavailable');
    },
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
