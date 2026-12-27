import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createClient } from '@supabase/supabase-js';
import pg from 'pg';
import { createFanoutCore } from '../../services/tracking-fanout/core.mjs';
import { createSupabaseClaimsVerifier } from '../../services/tracking-ingestion/direct-batch.mjs';
import { fanoutConfig, renewalSweepIntervalMs } from './config.mjs';
import { fanoutDatabaseRoleAllowed } from './database-role.mjs';
import { createFanoutDb } from './db.mjs';
import { createFanoutServer } from './server.mjs';

async function start() {
  const config = fanoutConfig(process.env);
  const ca = process.env.SAFEBUS_FANOUT_DATABASE_CA
    ? await readFile(process.env.SAFEBUS_FANOUT_DATABASE_CA, 'utf8')
    : undefined;
  const pool = new pg.Pool({
    connectionString: config.connectionString,
    ssl: ca ? { ca, rejectUnauthorized: true } : undefined,
    max: 8,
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
  try {
    if (!(await fanoutDatabaseRoleAllowed(pool))) {
      console.error('Fan-out database role failed the startup privilege check');
      throw new Error('Unexpected database role');
    }
    const verify = createSupabaseClaimsVerifier({
      auth,
      issuer: `${config.url}/auth/v1`,
    });
    const db = createFanoutDb({
      pool,
      connectionString: config.connectionString,
      ssl: ca ? { ca, rejectUnauthorized: true } : undefined,
      onTopic: (topic) => core.markDirty(topic),
      onReconnect: () => core.reconcileAll(),
      onDisconnect: () => fanout.listenerDisconnected(),
    });
    const core = createFanoutCore({
      coalesceMs: config.coalesceMs,
      revalidateMs: config.revalidateMs,
      spreadRenewals: config.spreadRenewals,
      authorize: db.authorize,
      load: db.load,
      onDeliver: () => true,
    });
    const fanout = createFanoutServer({
      core,
      authorize: db.authorize,
      verify,
      maxConnections: config.maxConnections,
      health: db.health,
    });
    db.start();
    const address = await fanout.listen(config.port);
    // Renewal begins before the grant deadline, including at the minimum TTL.
    const sweepInterval = renewalSweepIntervalMs(config.coalesceMs, config.revalidateMs);
    const sweep = setInterval(() => void core.sweepExpired(), sweepInterval);
    if (typeof sweep.unref === 'function') sweep.unref();
    console.log(`Tracking fan-out listening on ${address.address}:${address.port}`);
    const stop = async () => {
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
      clearInterval(sweep);
      try {
        await fanout.close();
      } finally {
        core.close();
        await db.close();
        await pool.end();
      }
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    await pool.end();
    throw error;
  }
}

start().catch(() => {
  console.error('Tracking fan-out startup failed');
  process.exitCode = 1;
});
