import { readFile } from 'node:fs/promises';
import { createClient } from '@supabase/supabase-js';
import pg from 'pg';
import { createSupabaseClaimsVerifier } from '../../services/tracking-ingestion/direct-batch.mjs';
import { privatePath, serveGateway } from './private-link.mjs';
import { fanoutConfig } from './config.mjs';
import { gatewayDatabaseRoleAllowed, initializeGatewayConnection, initializeGatewaySession } from './database-role.mjs';
import { createFanoutDb } from './db.mjs';
import { createSnapshotPilot } from './snapshot-pilot.mjs';
import { createCentrifugoSessions, centrifugoEnabled, productionDeliveryEnabled, productionIntegrationEnabled } from './centrifugo-session.mjs';
import { loadIntegrationScope } from '../../services/tracking-integration/scope.mjs';
import { createCentrifugoPublisher } from './centrifugo-publisher.mjs';

let startupStage = 'credentials';
async function start() {
  // Mount only in the gateway unit. Keep the DSN out of both environments
  // and argv, and never forward it through the private protocol.
  const directory = process.env.CREDENTIALS_DIRECTORY;
  if (!directory?.startsWith('/') || process.env.SAFEBUS_FANOUT_DATABASE_URL)
    throw Error('Private service credential required');
  const dsn = (await readFile(directory + '/tracking-dsn', 'utf8')).trim();
  startupStage = 'configuration';
  const config = fanoutConfig({ ...process.env, SAFEBUS_FANOUT_DATABASE_URL: dsn });
  const pilot = createSnapshotPilot(process.env);
  const sessionOnly = productionIntegrationEnabled(process.env);
  startupStage = 'scope';
  const integrationScope = sessionOnly ? await loadIntegrationScope(directory) : undefined;
  const operational = productionDeliveryEnabled(process.env);
  const centEnabled = centrifugoEnabled(process.env);
  let deliveryExpiresAt = integrationScope?.expiresAt;
  if (operational) {
    // The protected release provisions a bounded login lease. Never extend it
    // on restart. Stop existing traffic at the absolute expiry too.
    const raw = (await readFile(directory + '/tracking-expiry', 'utf8')).trim();
    if (!/^\d{10}$/.test(raw)) throw Error('Invalid delivery lease');
    deliveryExpiresAt = Number(raw);
    const remaining = deliveryExpiresAt * 1000 - Date.now();
    if (remaining <= 0 || remaining > 30 * 86400000)
      throw Error('Expired or excessive delivery lease');
  }
  startupStage = 'signing-key';
  const signingKey = centEnabled ? (await readFile(directory+'/centrifugo-signing-key','utf8')).trim() : null;
  startupStage = 'socket-directory';
  const path = await privatePath(config.port, process.getuid?.());
  startupStage = 'database-ca';
  const caPath = process.env.SAFEBUS_FANOUT_DATABASE_CA;
  if (!caPath) throw new Error('Tracking database CA required');
  const ca = await readFile(caPath, 'utf8');
  if (!ca.includes('-----BEGIN CERTIFICATE-----')) throw new Error('Invalid tracking CA');
  const ssl = { ca, rejectUnauthorized: true };
  startupStage = 'database-client';
  const pool = new pg.Pool({
    options: '-c default_transaction_read_only=on -c search_path=pg_catalog',
    async onConnect(client) {
      try {
        if (!(await initializeGatewaySession(client))) throw Error('Unexpected gateway session settings');
      } catch {
        console.error('Gateway read-only session initialization failed');
        throw Error('Unexpected gateway session settings');
      }
      try {
        if (!(await gatewayDatabaseRoleAllowed(client))) throw Error('Unexpected gateway role');
      } catch {
        console.error('Gateway restricted role verification failed after session initialization');
        throw Error('Unexpected gateway role');
      }
    },
    connectionString: config.connectionString,
    ssl,
    max: config.poolSize,
    query_timeout: 2400,
    statement_timeout: 2200,
    connectionTimeoutMillis: 2000,
    application_name: 'safebus-tracking-fanout',
  });
  pool.on('error', () => console.error('Idle fan-out database connection failed'));
  const { auth } = createClient(config.url, config.key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: {
      fetch: (input, init) =>
        fetch(input, {
          ...init,
          signal: AbortSignal.any([AbortSignal.timeout(3000), init?.signal].filter(Boolean)),
        }),
    },
  });
  let gateway;
  let db;
  let sessions;
  try {
    startupStage = 'database-role';
    if (!(await gatewayDatabaseRoleAllowed(pool))) {
      console.error('Fan-out database role failed the startup privilege check');
      throw new Error('Unexpected database role');
    }
    startupStage = 'gateway-configuration';
    const verify = createSupabaseClaimsVerifier({
      auth,
      issuer: `${config.url}/auth/v1`,
    });
    db = createFanoutDb({
      pool,
      connectionString: config.connectionString,
      ssl,
      checkListener: initializeGatewayConnection,
      onTopic: (topic) => { if (!sessionOnly) gateway.notify('topic', topic); sessions?.markDirty(topic); },
      onAdmin: (event) => { if (!sessionOnly) gateway.notify('admin', event); },
      onAccessChanged: (key) => { if (!sessionOnly) gateway.notify('acl', key); sessions?.invalidate(key); },
      onDisconnect: () => { sessions?.disconnected(); gateway.disconnect(); },
    });
    if (centEnabled) {
      const publisher = createCentrifugoPublisher();
      sessions = createCentrifugoSessions({db,verify,signingKey,
        publish:publisher.publish,disconnect:publisher.disconnect,maxConnections:config.maxConnections,integrationScope});
    }
    gateway = serveGateway({
      db,
      verify,
      project: config.project,
      maxConnections: config.maxConnections,
      onAuthorizedSnapshot: pilot?.offer,
      issueCentrifugoSession: sessions?.issue,
      onPeerDisconnect: sessions?.disconnected,
      sessionOnly,
    });
    // New grants, a changed provider baseline or a disabled login must stop
    // existing sessions too. Do not wait for all pool sockets to be recycled.
    startupStage = 'socket-listen';
    await gateway.listen(path);
    let checking = false;
    const audit = setInterval(async () => {
      if (checking) return;
      checking = true;
      try {
        if (!(await gatewayDatabaseRoleAllowed(pool))) throw Error('Privilege change');
      } catch {
        console.error('Tracking gateway privilege verification failed');
        process.exit(1);
      } finally {
        checking = false;
      }
    }, 60000);
    audit.unref();
    startupStage = 'database-listener';
    db.start();
    // Preserve exact cutoff while respecting Node's maximum timeout.
    let expiry;
    function scheduleExpiry() {
      if (!deliveryExpiresAt) return;
      const remaining = deliveryExpiresAt * 1000 - Date.now();
      expiry = setTimeout(() => {
        if (Date.now() >= deliveryExpiresAt * 1000) void stop();
        else scheduleExpiry();
      }, Math.max(0, Math.min(remaining, 86400000)));
      expiry.unref?.();
    }
    scheduleExpiry();
    const stop = async () => {
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
      clearTimeout(expiry);
      clearInterval(audit);
      pilot?.close();
      sessions?.close();
      await gateway.close();
      await db.close();
      await pool.end();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    pilot?.close();
    sessions?.close();
    await gateway?.close();
    await db?.close();
    await pool.end();
    throw error;
  }
}
start().catch(() => {
  console.error('Private tracking gateway startup failed at '+startupStage);
  process.exitCode = 1;
});

