import { createConnection, createServer } from 'node:net';
import { chmod, lstat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createTrackingGateway } from './gateway.mjs';

// No TCP fallback. Only these two OS identities may open the per-shard socket.
// systemd owns the service lifecycle and removes the runtime directory on exit.
export async function privatePath(port, owner) {
  if (process.platform !== 'linux' || !Number.isSafeInteger(owner) || owner <= 0)
    throw Error('Private gateway requires an isolated Linux user');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid shard');
  const path = '/run/safebus-tracking-' + port + '/gateway.sock';
  const dir = await lstat(dirname(path));
  if (!dir.isDirectory() || dir.uid !== owner || (dir.mode & 0o777) !== 0o750)
    throw Error('Unsafe gateway directory');
  return path;
}

const maxPending = 2048;
function protocol(socket, receive) {
  // Hard bounds for partial frames, queued notifications and hung peers.
  socket.setTimeout(12000, () => socket.destroy());
  socket.on('error', () => socket.destroy());
  socket.setEncoding('utf8');
  let partial = '';
  socket.on('data', (chunk) => {
    const frames = (partial + chunk).split('\n');
    partial = frames.pop();
    if (partial.length > 65536) return socket.destroy();
    for (const frame of frames) {
      if (frame.length > 65536) return socket.destroy();
      try {
        receive(JSON.parse(frame));
      } catch {
        socket.destroy();
        return;
      }
    }
  });
  return (message) => {
    if (socket.destroyed) return;
    const encoded = JSON.stringify(message);
    if (encoded.length > 65536 || socket.writableLength > 4 * 1024 * 1024) {
      socket.destroy();
      return;
    }
    socket.write(encoded + '\n');
  };
}

export function serveGateway({ db, verify, maxConnections, project, onAuthorizedSnapshot, issueCentrifugoSession, onPeerDisconnect, sessionOnly = false }) {
  let peer = null;
  let send;
  const server = createServer((socket) => {
    if (peer || !db.health().listening) return socket.destroy();
    peer = socket;
    const gateway = createTrackingGateway({ db, verify, maxConnections, onAuthorizedSnapshot, issueCentrifugoSession, sessionOnly });
    let pending = 0;
    const write = protocol(socket, (frame) => {
      if (!Array.isArray(frame) || frame.length !== 2) return socket.destroy();
      const [id, request] = frame;
      if (!Number.isSafeInteger(id) || id < 1 || ++pending > maxPending) return socket.destroy();
      gateway
        .request(request)
        .then(
          (value) => write([id, true, value]),
          () => write([id, false, null]),
        )
        .finally(() => {
          pending--;
        });
    });
    send = write;
    const pulse = () => {
      if (!db.health().listening) return socket.destroy();
      write(['ready', project, db.health()]);
    };
    const heartbeat = setInterval(pulse, 3000);
    socket.on('close', () => {
      clearInterval(heartbeat);
      gateway.close();
      onPeerDisconnect?.();
      if (peer === socket) {
        peer = null;
        send = null;
      }
    });
    pulse();
  });
  server.maxConnections = 1;
  server.on('error', () => peer?.destroy());
  return {
    notify: (kind, payload) => send?.([kind, payload]),
    disconnect: () => peer?.destroy(),
    async listen(path) {
      // Create the socket without group/world access; open group access only
      // after bind. Do not unlink an unverified path on startup.
      const originalMask = process.umask(0o077);
      try {
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(path, resolve);
        });
        if (process.platform !== 'win32') await chmod(path, 0o660);
      } finally {
        process.umask(originalMask);
      }
    },
    close() {
      peer?.destroy();
      if (!server.listening) return Promise.resolve();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

export function connectGateway({ path, project, onTopic, onAdmin, onAccessChanged, onDisconnect }) {
  let socket = null;
  let send;
  let epoch = 0;
  let counters = {};
  let listening = false;
  let closed = false;
  let retry = null;
  let nextId = 0;
  let heartbeat;
  const pending = new Map();
  const connect = () => {
    if (closed) return;
    const current = createConnection({ path });
    socket = current;
    send = protocol(current, ([kind, ok, value]) => {
      if (current !== socket || current.destroyed) return;
      if (kind === 'ready') {
        if (ok !== project || value?.listening !== true) return current.destroy();
        counters = value;
        clearTimeout(heartbeat);
        heartbeat = setTimeout(() => current.destroy(), 9500);
        if (!listening) epoch++;
        listening = true;
        return;
      }
      if (!listening) return current.destroy();
      if (kind === 'topic') return onTopic(ok);
      if (kind === 'admin') return onAdmin(ok);
      if (kind === 'acl') return onAccessChanged(ok);
      const entry = pending.get(kind);
      if (!entry) return;
      pending.delete(kind);
      clearTimeout(entry.timer);
      if (ok === true) entry.resolve(value);
      else entry.reject(Error('Tracking request unavailable'));
    });
    current.on('close', () => {
      clearTimeout(heartbeat);
      listening = false;
      epoch++;
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(Error('Gateway disconnected'));
      }
      pending.clear();
      onDisconnect();
      if (!closed) retry = setTimeout(connect, 1000);
    });
  };
  const request = (message) =>
    new Promise((resolve, reject) => {
      if (!listening || socket.destroyed || pending.size >= maxPending)
        return reject(Error('Tracking gateway unavailable'));
      const active = socket;
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Error('Tracking gateway timeout'));
        if (message[0] === 'verify') active.destroy();
      }, 4000);
      pending.set(id, { resolve, reject, timer });
      send([id, message]);
    });
  const handles = (viewers) => viewers.map((viewer) => viewer.handle);
  return {
    start() {
      if (!socket && !closed) connect();
    },
    close() {
      closed = true;
      clearTimeout(retry);
      socket?.destroy();
    },
    health: () => ({
      ...counters,
      listening,
      listenerEpoch: epoch,
      pendingGatewayRequests: pending.size,
    }),
    verify: (bearer) => request(['verify', bearer]),
    issueCentrifugoSession: (bearer, topics) => request(['centrifugo-session', bearer, topics]),
    releaseSession: (session) => {
      if (session?.handle && listening) {
        const active = socket;
        void request(['release', session.handle]).catch(() => active.destroy());
      }
    },
    authorize: (topic, viewer) => request(['authorize', topic, viewer.handle]),
    load: (topic, viewer) => request(['snapshot', topic, viewer.handle]),
    readAudience: (topic, viewers, representative) =>
      request(['snapshot', topic, representative.handle, handles(viewers)]),
    authorizedViewers: (topic, viewers) => request(['snapshot', topic, null, handles(viewers)]),
  };
}

