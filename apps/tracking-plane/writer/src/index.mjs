// Fly tracking-plane batch writer. Verifies every bearer and fix, commits
// through the reviewed batch RPC, and forwards post-commit publish metadata
// to the private snapshot broker. Delivery is best effort: a failed forward
// never fails the driver acknowledgement, and the next fix supersedes it.
import { readFile } from 'node:fs/promises';
import { createClient } from '@supabase/supabase-js';
import pg from 'pg';
import { createPrivateGpsWriter } from '../../../tracking-receiver/private-writer.mjs';
import { receiverDatabaseRoleAllowed } from '../../../tracking-receiver/database-role.mjs';
import { createSupabaseClaimsVerifier, createDirectBatchWriter } from '../../../services/tracking-ingestion/direct-batch.mjs';
import { createPublishQueue, snapshotFromFix } from './publish.mjs';

const productionProject = 'ckrkfylsyihwouvesypm';

function writerConfig(env) {
  const forbidden = Object.keys(env).filter(name => /DATABASE_URL|^PG|SERVICE_ROLE|SUPABASE_SECRET/.test(name));
  if (forbidden.length || !env.CREDENTIALS_DIRECTORY?.startsWith('/'))
    throw Error('Private writer credential required');
  const url = env.SAFEBUS_WRITER_SUPABASE_URL;
  if (url !== `https://${productionProject}.supabase.co`)
    throw Error('Writer targets the production project only');
  const key = env.SAFEBUS_WRITER_PUBLISHABLE_KEY;
  if (!key?.startsWith('sb_publishable_')) throw Error('Invalid writer auth configuration');
  const port = Number(env.SAFEBUS_WRITER_PORT ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid writer port');
  const broker = env.SAFEBUS_WRITER_BROKER ?? 'http://broker.internal:8080';
  if (!/^http:\/\/[a-z0-9][a-z0-9.-]*\.[a-z0-9-]+:[0-9]{1,5}$/.test(broker))
    throw Error('Invalid broker address');
  return { url, key, port, broker };
}

function validateDsn(raw) {
  const database = new URL(raw);
  const role = 'safebus_gps_receiver';
  const direct = database.hostname === `db.${productionProject}.supabase.co` && database.username === role;
  const pooled = database.hostname.endsWith('.pooler.supabase.com') &&
    database.username === `${role}.${productionProject}`;
  if (!(direct || pooled) || (direct && database.port && database.port !== '5432') ||
      (pooled && database.port !== '5432') || !['postgresql:', 'postgres:'].includes(database.protocol) ||
      database.search || database.hash || !database.password || !['', '/', '/postgres'].includes(database.pathname))
    throw Error('Invalid writer database configuration');
  return database.href;
}


async function start() {
  const config = writerConfig(process.env);
  const directory = process.env.CREDENTIALS_DIRECTORY;
  const dsn = validateDsn((await readFile(directory + '/tracking-dsn', 'utf8')).trim());
  const ca = await readFile(directory + '/database-ca.pem', 'utf8');
  if (!ca.includes('-----BEGIN CERTIFICATE-----')) throw Error('Invalid tracking CA');
  const pool = new pg.Pool({
    connectionString: dsn, ssl: { ca, rejectUnauthorized: true },
    max: 4, connectionTimeoutMillis: 2000, application_name: 'safebus-plane-writer',
    onConnect: async client => {
      if (!await receiverDatabaseRoleAllowed(client)) throw Error('Unexpected writer role');
    },
  });
  pool.on('error', () => console.error('Idle writer database connection failed'));
  const { auth } = createClient(config.url, config.key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: (input, init) => fetch(input, { ...init, redirect: 'error',
      signal: AbortSignal.any([AbortSignal.timeout(3000), init?.signal].filter(Boolean)) }) },
  });
  if (!await receiverDatabaseRoleAllowed(pool))
    throw Error('Writer database role failed the startup privilege check');
  const queue = createPublishQueue({ broker: config.broker });
  const commit = createDirectBatchWriter({ pool, observe: (stage, ms, count) => {
    if (stage === 'sql_round_trip' && ms > 400) console.log(JSON.stringify({ result: 'writer_slow_commit', ms, count }));
  } });
  const receiver = createPrivateGpsWriter({
    verify: createSupabaseClaimsVerifier({ auth, issuer: config.url + '/auth/v1' }),
    write: async items => {
      const committed = await commit(items);
      if (committed instanceof Map) {
        for (const item of items) {
          const outcome = committed.get(item.id);
          if (outcome?.status === 200 && outcome.body?.publish)
            queue.offer(item.fix, outcome.body.publish);
        }
      }
      return committed;
    },
  });
  const listening = new Promise(resolve => receiver.server.once('listening', resolve));
  receiver.server.listen(config.port);
  await listening;
  console.log(JSON.stringify({ result: 'fly_writer_ready', port: config.port }));
  let checking = false;
  const audit = setInterval(async () => {
    if (checking) return;
    checking = true;
    try { if (!await receiverDatabaseRoleAllowed(pool)) throw Error('Unexpected writer role'); }
    catch { console.error('Writer privilege check failed'); process.exit(1); }
    finally { checking = false; }
  }, 60000);
  audit.unref();
  const report = setInterval(() => console.log(JSON.stringify({ result: 'writer_metrics', ...queue.metrics() })), 60000);
  report.unref();
  const stop = async () => {
    process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
    clearInterval(audit); clearInterval(report);
    try { await receiver.close(); } finally { await pool.end(); }
  };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
}
start().catch(() => { console.error('Fly writer startup failed'); process.exitCode = 1; });
