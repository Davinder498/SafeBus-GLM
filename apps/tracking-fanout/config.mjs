import { readFileSync } from 'node:fs';

const projects = new Map([
  ['recovery', 'deladookciebwvqojhkv'],
  ['production', 'ckrkfylsyihwouvesypm'],
]);

const cadences = new Set([5000, 10000, 15000]);

export function renewalSweepIntervalMs(coalesceMs, revalidateMs) {
  return Math.min(coalesceMs || 1000, Math.max(1000, Math.floor(revalidateMs / 4)));
}

function settings(env, reviewed) {
  const target = env.SAFEBUS_FANOUT_TARGET ?? 'recovery';
  let project = projects.get(target);
  if (target === 'hosted-capacity') {
    const capacityTarget =
      reviewed ??
      JSON.parse(
        readFileSync(new URL('../../config/hosted-capacity.json', import.meta.url), 'utf8'),
      );
    const capacityProject = capacityTarget.projectRef;
    if (
      typeof capacityProject === 'string' &&
      /^[a-z0-9]{20}$/.test(capacityProject) &&
      ![...projects.values()].includes(capacityProject)
    )
      project = capacityProject;
  }
  if (!project) throw Error('Invalid tracking target');
  const url = env.SAFEBUS_FANOUT_SUPABASE_URL;
  if (url !== `https://${project}.supabase.co`) throw Error('Invalid fan-out auth configuration');
  const port = Number(env.SAFEBUS_FANOUT_PORT ?? 8081);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid fan-out port');
  const coalesceMs = Number(
    env.SAFEBUS_FANOUT_COALESCE_MS ?? (target === 'production' ? 0 : 10000),
  );
  if (
    target === 'production'
      ? coalesceMs !== 0
      : !cadences.has(coalesceMs) && !(target === 'hosted-capacity' && coalesceMs === 3000)
  )
    throw new Error('Invalid fan-out cadence');
  const revalidateMs = Number(env.SAFEBUS_FANOUT_REVALIDATE_MS ?? 60000);
  if (
    !Number.isInteger(revalidateMs) ||
    revalidateMs < Math.max(coalesceMs, 1000) ||
    revalidateMs > 3600000
  )
    throw new Error('Invalid fan-out revalidation interval');
  const maxConnections = Number(env.SAFEBUS_FANOUT_MAX_CONNECTIONS ?? 20000);
  if (!Number.isInteger(maxConnections) || maxConnections < 1 || maxConnections > 1000000)
    throw new Error('Invalid fan-out connection limit');
  return {
    url,
    project,
    port,
    coalesceMs,
    revalidateMs,
    maxConnections,
    spreadRenewals: target !== 'recovery',
  };
}

// Each process gets its own environment from its service manager. Never use
// a common env file, even when the relay and gateway share a private host.
export function relayConfig(env, reviewed) {
  if (
    Object.keys(env).some((name) =>
      /DATABASE|^PG|SERVICE_ROLE|SUPABASE_SECRET|^CREDENTIALS_DIRECTORY$|FANOUT_DB_/.test(name),
    )
  )
    throw Error('Database settings forbidden in relay');
  return settings(env, reviewed);
}

export function fanoutConfig(env, reviewed) {
  const config = settings(env, reviewed);
  const { project } = config;
  const target = env.SAFEBUS_FANOUT_TARGET;
  const key = env.SAFEBUS_FANOUT_PUBLISHABLE_KEY;
  if (!key?.startsWith('sb_publishable_')) throw Error('Invalid fan-out auth configuration');
  const poolSize = Number(env.SAFEBUS_FANOUT_POOL_SIZE ?? (target === 'production' ? 2 : 8));
  if (!Number.isInteger(poolSize) || poolSize < 1 || poolSize > 16)
    throw new Error('Invalid database pool limit');
  const database = new URL(env.SAFEBUS_FANOUT_DATABASE_URL);
  const role = 'safebus_tracking_fanout';
  const direct = database.hostname === `db.${project}.supabase.co` && database.username === role;
  const pooled =
    database.hostname.endsWith('.pooler.supabase.com') &&
    database.username === `${role}.${project}`;
  if (
    !(direct || pooled) ||
    (direct && database.port && database.port !== '5432') ||
    (pooled && database.port !== '5432') ||
    !['postgresql:', 'postgres:'].includes(database.protocol) ||
    database.search ||
    database.hash ||
    !database.password ||
    !['', '/', '/postgres'].includes(database.pathname)
  ) {
    throw new Error('Invalid fan-out database configuration');
  }
  return {
    ...config,
    key,
    connectionString: database.href,
    poolSize,
  };
}
