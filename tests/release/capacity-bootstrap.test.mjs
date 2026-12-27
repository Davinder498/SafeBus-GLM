import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {
  bootstrapBindings,
  schemaDumpArgs,
  normalizeDump,
  assertEmptyTarget,
  assertAppCatalog,
  SOURCE_REF,
  TARGET_REF,
} from '../../scripts/lib/capacity-bootstrap.mjs';
const url = (ref) => `postgresql://postgres:fixture-only@db.${ref}.supabase.co:5432/postgres`;
test('target credential cannot identify production, an unknown project or a transaction pool', () => {
  assert.equal(bootstrapBindings(url(SOURCE_REF), url(TARGET_REF)).target.environment, 'staging');
  for (const target of [
    url(SOURCE_REF),
    url('abcdefghijklmnopqrst'),
    url(TARGET_REF).replace(':5432', ':6543'),
    url(TARGET_REF) + '?sslmode=disable',
  ])
    assert.throws(() => bootstrapBindings(url(SOURCE_REF), target));
  assert.throws(() => bootstrapBindings(url(TARGET_REF), url(SOURCE_REF)));
});
test('dump uses current consistent snapshot, app schemas only, and cannot copy data/jobs/provider objects', () => {
  const args = schemaDumpArgs('00000003-000000AB-1');
  assert.ok(args.includes('--schema-only'));
  assert.deepEqual(
    args.filter((x) => x.startsWith('--schema=')),
    ['--schema=public', '--schema=safebus_private'],
  );
  assert.ok(args.includes('--no-publications'));
  assert.throws(() => schemaDumpArgs('arbitrary --file=output'));
});
test('normalization removes only native guards, existing public schema and timeout overrides', () => {
  const sql =
    '\\restrict abc123\nCREATE SCHEMA public;\nSET statement_timeout = 0;\nCREATE TABLE public.x(id int);\nCREATE FUNCTION public.x() RETURNS int LANGUAGE sql AS $$select 1$$;\n' +
    '-- fixture\n'.repeat(120) +
    '\\unrestrict abc123\n';
  const result = normalizeDump(sql);
  assert.ok(result.includes('CREATE TABLE public.x'));
  assert.ok(!result.includes('CREATE SCHEMA public;'));
  assert.ok(!result.includes('statement_timeout = 0'));
  assert.ok(!result.includes('\\restrict'));
  assert.throws(() => normalizeDump(sql + '\\! command\n'));
  assert.throws(() => normalizeDump('small'));
});
test('existing data, schema, users or secrets block provisioning instead of being erased', () => {
  const empty = {
    relations: 0,
    routines: 0,
    users: 0,
    objects: 0,
    buckets: 0,
    secrets: 0,
    types: 0,
    reserved_schemas: 0,
    foreign_servers: 0,
    publications: 0,
    hooks: 0,
    delivery_extensions: 0,
    app_extensions: 0,
    job_queues: 0,
  };
  assert.doesNotThrow(() => assertEmptyTarget(empty));
  for (const key of Object.keys(empty))
    assert.throws(() => assertEmptyTarget({ ...empty, [key]: 1 }));
  assert.throws(() => assertEmptyTarget({}));
});
test('catalog verification checks policies and privileges and does not confuse excluded provider schema with app parity', () => {
  const names = [
    'columns',
    'relations',
    'constraints',
    'indexes',
    'policies',
    'routines',
    'routineGrants',
    'relationGrants',
    'columnGrants',
    'triggers',
    'schemas',
    'types',
    'typeGrants',
    'sequences',
    'eventTriggers',
    'defaultGrants',
  ];
  const source = Object.fromEntries(names.map((name) => [name, []]));
  source.policies = [{ schemaname: 'public', policyname: 'tenant', qual: 'tenant_id = tenant()' }];
  source.routineGrants = [
    { schema_name: 'public', grantee: 'authenticated', privilege_type: 'EXECUTE' },
  ];
  assert.match(assertAppCatalog(source, structuredClone(source)), /^[0-9a-f]{64}$/);
  const changed = structuredClone(source);
  changed.policies[0].qual = 'true';
  assert.throws(() => assertAppCatalog(source, changed), /policies/);
  const grant = structuredClone(source);
  grant.routineGrants[0].grantee = 'PUBLIC';
  assert.throws(() => assertAppCatalog(source, grant), /routineGrants/);
  const provider = structuredClone(source);
  provider.policies.push({ schemaname: 'realtime', policyname: 'provider' });
  assert.doesNotThrow(() => assertAppCatalog(source, provider));
});
test('workflow protects credentials and reports bootstrap separately from load qualification', async () => {
  const workflow = (
    await fs.readFile('.github/workflows/prepare-capacity-target.yml', 'utf8')
  ).replaceAll('\r', '');
  assert.match(workflow, /environment: production/);
  assert.match(
    workflow,
    /SAFEBUS_HOSTED_DATABASE_URL: \$\{\{ secrets.SAFEBUS_HOSTED_DATABASE_URL \}\}/,
  );
  assert.match(workflow, /SAFEBUS_CAPACITY_MODE: rehearse/);
  const script = await fs.readFile('scripts/prepare-capacity-target.mjs', 'utf8');
  const exporter = await fs.readFile('scripts/export-hosted-schema.mjs', 'utf8');
  const getJob = (job, after) => {
    const start = workflow.indexOf('\n  ' + job + ':\n');
    const end = after ? workflow.indexOf('\n  ' + after + ':\n', start + 1) : workflow.length;
    assert.ok(start >= 0 && end > start);
    return workflow.slice(start, end);
  };
  const isolation = getJob('isolation', 'export-schema');
  const source = getJob('export-schema', 'prepare');
  const target = getJob('prepare', 'discard-transfer');
  for (const stage of [isolation, target]) {
    assert.match(stage, /environment: hosted-capacity/);
    assert.doesNotMatch(stage, /secrets[.]\w+?(?<!_HOSTED)_DATABASE_URL/);
    assert.match(stage, /secrets[.]\w+_HOSTED_SCHEMA_UNSEAL_V1/);
    assert.match(stage, /secrets[.]\w+_HOSTED_DATABASE_URL/);
  }
  assert.match(source, /environment: production/);
  assert.doesNotMatch(source, /_HOSTED_DATABASE_|_UNSEAL_|_CAPACITY_DATABASE_/);
  assert.match(source, /secrets[.]\w+_DATABASE_URL/);
  assert.match(source, /retention-days: 1/);
  assert.match(source, /path: .*runner.temp.*\/hosted-schema.sealed/);
  assert.match(target, /needs: \[isolation, export-schema\]/);
  assert.match(target, /artifact-ids: .*needs.export-schema.outputs.artifact_id/);
  assert.match(target, /needs.export-schema.outputs.sealed_sha256/);
  assert.match(target, /needs.isolation.outputs.empty_baseline/);
  assert.match(target, /if: inputs.mode == 'install'/);
  assert.match(getJob('discard-transfer'), /always\(\).*artifact_id/);
  assert.match(getJob('discard-transfer'), /gh api -X DELETE/);
  assert.match(exporter, /begin isolation level repeatable read read only/);
  assert.match(exporter, /schemaDumpArgs\(snapshot\)/);
  assert.match(exporter, /calculateSchemaFingerprint\(source\).*SOURCE_FINGERPRINT/);
  assert.doesNotMatch(exporter, /HOSTED_DATABASE_|_UNSEAL_|target.query/);
  assert.doesNotMatch(script, /process.env.\w+(?<!HOSTED)_DATABASE_URL|pg_dump|source.query/);
  assert.match(script, /assertAppCatalog\(sourceCatalog/);
  assert.match(script, /applicationReady: false|applicationReady:false/);
  assert.ok(
    script.indexOf('inspectPristineTarget(target)') >= 0 &&
      script.indexOf('inspectPristineTarget(target)') < script.indexOf('await target.query(sql)'),
  );
  assert.ok(script.indexOf('unsealSnapshot(') < script.indexOf('await target.connect('));
  assert.match(script, /verifyHostedRollback\(target,\s*before\)/);
  assert.match(script, /evidence.rollbackVerified\s*!==\s*true/);
});

test('quarantine permits only the reviewed schema USAGE removals', () => {
  const names = [
    'columns',
    'relations',
    'constraints',
    'indexes',
    'policies',
    'routines',
    'routineGrants',
    'relationGrants',
    'columnGrants',
    'triggers',
    'schemas',
    'types',
    'typeGrants',
    'sequences',
    'eventTriggers',
    'defaultGrants',
  ];
  const source = Object.fromEntries(names.map((name) => [name, []]));
  source.schemas = [{ nspname: 'public', grantee: 'anon', privilege_type: 'USAGE' }];
  const target = structuredClone(source);
  target.schemas = [];
  assert.throws(() => assertAppCatalog(source, target));
  assert.doesNotThrow(() => assertAppCatalog(source, target, true));
  assert.throws(() => assertAppCatalog(source, source, true));
});

test('managed defaults remain verified while only redundant provider grants are omitted', async () => {
  const { assertManagedDefaults, RESET_TARGET_DEFAULTS_SQL } =
    await import('../../scripts/lib/capacity-bootstrap.mjs');
  const sql =
    'CREATE TABLE public.x(id int);\nCREATE FUNCTION public.x() RETURNS text LANGUAGE sql\n    AS $body$\nALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON TABLES TO anon;\n$body$;\n' +
    '-- fixture\n'.repeat(120);
  const grant =
    'ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA public GRANT ALL ON TABLES TO anon;';
  const own =
    'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT ALL ON TABLES TO service_role;';
  const normalized = normalizeDump(sql + grant + '\n' + own);
  assert.equal(normalized.split(grant).length - 1, 1, 'function body must be preserved');
  assert.ok(normalized.includes(own));
  assert.ok(
    normalizeDump(sql + grant.replace('public GRANT', 'safebus_private GRANT')).includes(
      'IN SCHEMA safebus_private GRANT',
    ),
  );
  assert.match(
    RESET_TARGET_DEFAULTS_SQL,
    /REVOKE ALL ON TABLES FROM anon, authenticated, service_role/,
  );
  const keys = [
    'columns',
    'relations',
    'constraints',
    'indexes',
    'policies',
    'routines',
    'routineGrants',
    'relationGrants',
    'columnGrants',
    'triggers',
    'schemas',
    'types',
    'typeGrants',
    'sequences',
    'eventTriggers',
    'defaultGrants',
  ];
  const source = Object.fromEntries(keys.map((key) => [key, []]));
  source.defaultGrants = [
    { owner: 'supabase_admin', schema_name: 'public', grantee: 'anon', privilege_type: 'SELECT' },
  ];
  const target = structuredClone(source);
  assert.doesNotThrow(() => assertManagedDefaults(source, target));
  target.defaultGrants[0].privilege_type = 'INSERT';
  assert.throws(() => assertManagedDefaults(source, target));
  assert.throws(() => assertAppCatalog(source, target), /defaultGrants/);
});

test('real PostgreSQL restore comparison ignores dropped slots and session path, but detects changed columns and permissions', async (t) => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { collectBootstrapCatalog } = await import('../../scripts/lib/capacity-bootstrap.mjs');
  const { collectSchemaCatalog } = await import('../../scripts/lib/schema-fingerprint.mjs');
  const source = new PGlite(),
    target = new PGlite();
  t.after(async () => {
    await source.close();
    await target.close();
  });
  const common = `create role anon; create role authenticated; create role service_role; create role authenticator;
    create schema safebus_private; create schema realtime;
    create type public.fixture_state as enum ('active','ended');`;
  await source.exec(
    common +
      `create table public.fixture_rows(id integer, removed text, state public.fixture_state);
    alter table public.fixture_rows drop column removed;`,
  );
  await target.exec(
    common + `create table public.fixture_rows(id integer, state public.fixture_state);`,
  );
  for (const db of [source, target])
    await db.exec(`
    alter table public.fixture_rows enable row level security;
    create policy scoped_read on public.fixture_rows to authenticated using (id > 0);
    create view public.fixture_view as select id,state from public.fixture_rows;
    create function public.fixture_fn(public.fixture_state) returns public.fixture_state language sql as 'select $1';
    begin;`);
  await source.exec('set local search_path = public, pg_catalog;');
  await target.exec("select set_config('search_path', '', true);");
  const rawSource = (await collectSchemaCatalog(source)).catalog;
  const rawTarget = (await collectSchemaCatalog(target)).catalog;
  assert.throws(
    () => assertAppCatalog(rawSource, rawTarget),
    (error) => error.catalogSection === 'columns',
  );
  const expected = await collectBootstrapCatalog(source);
  assert.doesNotThrow(() => assertAppCatalog(expected, rawTarget));
  const actual = await collectBootstrapCatalog(target);
  assert.doesNotThrow(() => assertAppCatalog(expected, actual));
  assert.equal(
    (await source.query("select current_setting('search_path') as path")).rows[0].path,
    'public, pg_catalog',
  );
  assert.equal(
    (await target.query("select current_setting('search_path') as path")).rows[0].path,
    '',
  );
  await target.exec('grant select on public.fixture_rows to anon;');
  const changedGrant = await collectBootstrapCatalog(target);
  assert.throws(
    () => assertAppCatalog(expected, changedGrant),
    (error) => error.catalogSection === 'relationGrants',
  );
  await target.exec(
    'revoke select on public.fixture_rows from anon; alter table public.fixture_rows alter column id set not null;',
  );
  const changedColumn = await collectBootstrapCatalog(target);
  assert.throws(
    () => assertAppCatalog(expected, changedColumn),
    (error) => error.catalogSection === 'columns',
  );
  await source.exec('rollback;');
  await target.exec('rollback;');
});
