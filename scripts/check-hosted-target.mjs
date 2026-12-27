import { HOSTED_REF, EMPTY_TARGET_SQL, assertEmptyTarget } from './lib/capacity-bootstrap.mjs';
import { createEnvironmentBinding } from './lib/environment-identity.mjs';
import { verifiedDatabaseClient } from './lib/security-workflow-evidence.mjs';

const dbUrl = process.env.SAFEBUS_HOSTED_DATABASE_URL;
let db;
try {
  const parsed = new URL(dbUrl);
  if (
    !parsed.password ||
    parsed.pathname !== '/postgres' ||
    parsed.search ||
    parsed.hash ||
    (parsed.port || '5432') !== '5432'
  )
    throw Error('HOSTED_DATABASE_CONFIGURATION');
  createEnvironmentBinding({
    environment: 'staging',
    databaseUrl: dbUrl,
    supabaseUrl: `https://${HOSTED_REF}.supabase.co`,
  });
  db = verifiedDatabaseClient(
    dbUrl,
    process.env.SAFEBUS_HOSTED_DATABASE_CA_CERT,
    'hosted-schema-preflight',
  );
  await db.connect();
  await db.query('begin transaction read only');
  await db.query("set local statement_timeout='10s'; set local lock_timeout='2s'");
  assertEmptyTarget((await db.query(EMPTY_TARGET_SQL)).rows[0]);
  const unexpected = await db.query(`select 1 from pg_trigger t
    join pg_proc p on p.oid=t.tgfoid
    join pg_namespace n on n.oid=p.pronamespace
    where not t.tgisinternal and n.nspname in ('supabase_functions','net')
    limit 1`);
  if (unexpected.rowCount !== 0) throw Error('HOSTED_EXTERNAL_HOOK');
  await db.query('rollback');
  console.log('Hosted target preflight: identity, verified TLS and empty-target checks passed.');
} catch {
  console.error(
    'Hosted target preflight failed. Check the reviewed project, direct/session URL, CA and empty target.',
  );
  process.exitCode = 1;
} finally {
  await db?.end().catch(() => {});
}
