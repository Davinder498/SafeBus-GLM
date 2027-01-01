// Private broker transport for the control plane. The gateway holds no
// Valkey or Centrifugo credential: generation registration, retirement,
// disconnects and snapshot publication all cross this reviewed boundary.
import { request } from 'node:http';

export function createBrokerClient({ base, maxPending = 64, timeoutMs = 1500, send = request } = {}) {
  if (typeof base !== 'string' || !/^http:\/\/[a-z0-9][a-z0-9.-]*\.[a-z0-9-]+:[0-9]{1,5}$/.test(base) ||
      !Number.isInteger(maxPending) || maxPending < 1 || !Number.isInteger(timeoutMs) || timeoutMs < 1)
    throw Error('Invalid broker client configuration');
  let pending = 0;
  const metrics = { calls: 0, rejected: 0, errors: 0 };
  function call(path, data) {
    if (pending >= maxPending) { metrics.rejected++; return Promise.resolve(503); }
    const body = JSON.stringify(data);
    if (Buffer.byteLength(body) > 65536) { metrics.rejected++; return Promise.resolve(400); }
    pending++; metrics.calls++;
    return new Promise(resolve => {
      let req; let finished = false;
      const finish = status => {
        if (finished) return; finished = true; pending--;
        if (status !== 204 && status !== 200) metrics.errors++;
        resolve(status);
      };
      try {
        req = send(base + path, { method: 'POST', agent: false, headers: {
          'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
        } }, res => {
          res.resume();
          res.once('end', () => finish(res.statusCode));
          res.once('error', () => finish(0));
        });
        req.once('error', () => finish(0));
        req.once('close', () => finish(0));
        const timer = setTimeout(() => { req?.destroy(); finish(0); }, timeoutMs);
        timer.unref?.();
        req.end(body);
      } catch { finish(0); }
    });
  }
  return {
    registerGeneration: (topic, channel, seconds) =>
      call('/internal/v1/generation', { topic, channel, seconds }),
    retireGeneration: topic => call('/internal/v1/generation-retire', { topic }),
    disconnect: user => call('/internal/v1/disconnect', { user }),
    publish: snapshot => call('/internal/v1/snapshot', snapshot),
    stats: () => ({ ...metrics, pending }),
  };
}
