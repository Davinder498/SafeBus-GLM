const projects = new Map([
  ['recovery', 'deladookciebwvqojhkv'],
  ['production', 'ckrkfylsyihwouvesypm'],
]);

const cadences = new Set([5000, 10000, 15000]);

export function renewalSweepIntervalMs(coalesceMs, revalidateMs) {
  return Math.min(coalesceMs, Math.max(1000, Math.floor(revalidateMs / 4)));
}

export function fanoutConfig(env) {
  const project = projects.get(env.SAFEBUS_FANOUT_TARGET ?? 'recovery');
  const url = env.SAFEBUS_FANOUT_SUPABASE_URL;
  const key = env.SAFEBUS_FANOUT_PUBLISHABLE_KEY;
  if (!project || url !== `https://${project}.supabase.co` || !key?.startsWith('sb_publishable_')) {
    throw new Error('Invalid fan-out auth configuration');
  }
  const port = Number(env.SAFEBUS_FANOUT_PORT ?? 8081);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid fan-out port');
  const coalesceMs = Number(env.SAFEBUS_FANOUT_COALESCE_MS ?? 10000);
  if (!cadences.has(coalesceMs)) throw new Error('Invalid fan-out cadence');
  const revalidateMs = Number(env.SAFEBUS_FANOUT_REVALIDATE_MS ?? 60000);
  if (!Number.isInteger(revalidateMs) || revalidateMs < coalesceMs || revalidateMs > 3600000)
    throw new Error('Invalid fan-out revalidation interval');
  const maxConnections = Number(env.SAFEBUS_FANOUT_MAX_CONNECTIONS ?? 20000);
  if (!Number.isInteger(maxConnections) || maxConnections < 1 || maxConnections > 1000000)
    throw new Error('Invalid fan-out connection limit');
  const database = new URL(env.SAFEBUS_FANOUT_DATABASE_URL);
  const role = 'safebus_tracking_fanout';
  const direct =
    database.hostname === `db.${project}.supabase.co` && database.username === role;
  const pooled =
    database.hostname.endsWith('.pooler.supabase.com') &&
    database.username === `${role}.${project}`;
  if (
    !(direct || pooled) ||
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
    url,
    key,
    port,
    connectionString: database.href,
    coalesceMs,
    revalidateMs,
    maxConnections,
  };
}
