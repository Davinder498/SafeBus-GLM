import { createEnvironmentBinding } from './environment-identity.mjs';
import { verifiedDatabaseClient } from './security-workflow-evidence.mjs';
import { calculateSchemaFingerprint } from './schema-fingerprint.mjs';
import { sha256 } from './migrations.mjs';
import {
  assertSessionEndpoint,
  HOSTED_REF,
  EMPTY_TARGET_SQL,
  assertEmptyTarget,
} from './capacity-bootstrap.mjs';

// Only this project's six reviewed provider DDL hooks. Pin handlers, owners,
// tags, enabling mode and definitions, not just names. Never log definitions.
const REVIEWED_PROVIDER_HOOKS = '4f1c10a9fea907e861aeb4f81d1cbf7495c0903735e3293338e0250863a6e178';
const PROVIDER_HOOK_SQL = `select e.evtname as trigger_name,e.evtevent as event,e.evtenabled as status,e.evttags as tags,pg_get_userbyid(e.evtowner) as event_owner,n.nspname as handler_schema,p.proname as handler,pg_get_userbyid(p.proowner) as handler_owner, encode(sha256(convert_to(pg_get_functiondef(p.oid),'UTF8')),'hex') as handler_digest from pg_catalog.pg_event_trigger e join pg_catalog.pg_proc p on p.oid=e.evtfoid join pg_catalog.pg_namespace n on n.oid=p.pronamespace order by e.evtname`;

export function hostedTarget(url, ca) {
  assertSessionEndpoint(url, HOSTED_REF);
  const binding = createEnvironmentBinding({
    environment: 'staging',
    databaseUrl: url,
    supabaseUrl: 'https://' + HOSTED_REF + '.supabase.co',
  });
  const client = verifiedDatabaseClient(url, ca, 'hosted-schema-preflight');
  return { client, binding };
}

export async function inspectPristineTarget(db) {
  if (
    (await db.query("select current_setting('search_path') as path")).rows[0]?.path !== 'pg_catalog'
  )
    throw Error('UNSAFE_CATALOG_CONTEXT');
  assertEmptyTarget((await db.query(EMPTY_TARGET_SQL)).rows[0]);
  const hooks = (await db.query(PROVIDER_HOOK_SQL)).rows;
  if (sha256(JSON.stringify(hooks)) !== REVIEWED_PROVIDER_HOOKS) throw Error('UNREVIEWED_DDL_HOOK');
  const publications = await db.query('select 1 from pg_publication where puballtables limit 1');
  if (publications.rowCount !== 0) throw Error('UNREVIEWED_PUBLICATION');
  const extensions = await db.query(`select extname,extversion,n.nspname from pg_extension e
    join pg_namespace n on n.oid=e.extnamespace order by extname`);
  const schema = await calculateSchemaFingerprint(db);
  return sha256(JSON.stringify({ schema, extensions: extensions.rows, hooks }));
}

export async function pristineState(db) {
  await db.query('begin transaction isolation level repeatable read read only');
  try {
    await db.query(
      "set local statement_timeout='15s'; set local lock_timeout='2s'; set local search_path='pg_catalog'",
    );
    return await inspectPristineTarget(db);
  } finally {
    await db.query('rollback');
  }
}

// Never treat a failed ROLLBACK as successful just because the fixture counts
// were zero. Compare normalized catalog, grants, extensions, publications and
// provider hooks in a new transaction against the pre-approval fingerprint.
export async function verifyHostedRollback(db, before) {
  const response = await db.query('rollback');
  if (
    response.command !== 'ROLLBACK' ||
    !/^[a-f0-9]{64}$/.test(before) ||
    (await pristineState(db)) !== before
  )
    throw Error('ROLLBACK_CATALOG_DRIFT');
}
