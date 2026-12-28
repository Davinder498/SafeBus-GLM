import { createHash } from 'node:crypto';

// A separate, MFA-authorized administrative stream. A wake-up contains only
// opaque routing keys, never positions. SQL rechecks the viewer on every read.
export function createAdminFeed({ load, maxPending = 5000 }) {
  const scopes = new Map();
  const subscribe = ({ topic, claims, send, onClose }) => {
    const key = createHash('sha256').update(topic).digest('hex');
    const listeners = scopes.get(key) ?? new Set();
    scopes.set(key, listeners);
    let closed = false;
    let draining = false;
    const pending = new Set();
    const deadline = () => Date.now() >= claims.exp * 1000;
    const close = () => {
      if (closed) return;
      closed = true;
      pending.clear();
      listeners.delete(wake);
      if (!listeners.size) scopes.delete(key);
      clearTimeout(expiry);
    };
    function stop(reason) {
      close();
      onClose(reason);
    }
    const drain = async () => {
      draining = true;
      try {
        while (!closed && pending.size) {
          if (deadline()) return stop('authorization_expired');
          // Keep the newest committed state per affected trip under backpressure.
          const ids = [...pending].slice(0, 128);
          for (const id of ids) pending.delete(id);
          const patch = await load(topic + ':' + ids.join(','), claims);
          if (closed) return;
          if (!patch || deadline()) return stop('unauthorized');
          if (!Array.isArray(patch.fixes)) return stop('tracking_unavailable');
          for (const fix of patch.fixes) {
            if (closed || deadline()) return stop('authorization_expired');
            if (!send(null, { ...fix, topic }, 'update')) return stop('backpressure');
          }
        }
      } catch {
        if (!closed) stop('tracking_unavailable');
      } finally {
        draining = false;
      }
    };
    function wake(id) {
      if (closed) return;
      if (pending.size >= maxPending && !pending.has(id)) return stop('backpressure');
      pending.add(id);
      if (!draining) void drain();
    }
    listeners.add(wake);
    const expiry = setTimeout(
      () => stop('authorization_expired'),
      Math.min(2_147_000_000, Math.max(0, claims.exp * 1000 - Date.now())),
    );
    expiry.unref?.();
    return close;
  };

  const notify = (event) => {
    const parts = /^([0-9a-f]{64}):([0-9a-f]{64})$/.exec(event);
    if (!parts) return;
    for (const wake of scopes.get(parts[1]) ?? []) wake(parts[2]);
  };
  return { subscribe, notify };
}
