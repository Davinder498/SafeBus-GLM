import { createAdminFeed } from './admin-feed.mjs';
import { createFanoutCore } from '../../services/tracking-fanout/core.mjs';
import { relayConfig, renewalSweepIntervalMs } from './config.mjs';
import { connectGateway, privatePath } from './private-link.mjs';
import { createFanoutServer } from './server.mjs';
import { centrifugoEnabled, productionIntegrationEnabled } from './centrifugo-session.mjs';

async function start() {
  const config = relayConfig(process.env);
  const owner = Number(process.env.SAFEBUS_FANOUT_GATEWAY_UID);
  if (owner === process.getuid?.() || process.getuid?.() === 0)
    throw Error('Relay must run under its own account');
  const path = await privatePath(config.port, owner);
  const gateway = connectGateway({
    path,
    project: config.project,
    onTopic: (topic) => core.markDirty(topic),
    onAdmin: (event) => adminFeed.notify(event),
    onAccessChanged: (key) => fanout.accessChanged(key),
    onDisconnect: () => fanout.listenerDisconnected(),
  });
  const adminFeed = createAdminFeed({ load: gateway.load });
  const core = createFanoutCore({
    coalesceMs: config.coalesceMs,
    revalidateMs: config.revalidateMs,
    spreadRenewals: config.spreadRenewals,
    authorize: gateway.authorize,
    load: gateway.load,
    authorizedViewers: gateway.authorizedViewers,
    readAudience: gateway.readAudience,
    onDeliver: () => true,
  });
  const fanout = createFanoutServer({
    core,
    adminFeed,
    authorize: gateway.authorize,
    verify: gateway.verify,
    releaseSession: gateway.releaseSession,
    maxConnections: config.maxConnections,
    health: gateway.health,
    sessionOnly: productionIntegrationEnabled(process.env),
    issueCentrifugoSession: centrifugoEnabled(process.env) ? gateway.issueCentrifugoSession : undefined,
  });
  await fanout.listen(config.port);
  gateway.start();
  // Renewal begins before the grant deadline, including at the minimum TTL.
  const sweepInterval = renewalSweepIntervalMs(config.coalesceMs, config.revalidateMs);
  const sweep = setInterval(() => void core.sweepExpired(), sweepInterval);
  if (typeof sweep.unref === 'function') sweep.unref();
  const stop = async () => {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    clearInterval(sweep);
    try {
      await fanout.close();
    } finally {
      core.close();
      gateway.close();
    }
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
start().catch(() => {
  console.error('Tracking relay startup failed');
  process.exitCode = 1;
});

