import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, createHash } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import {
  transferScope,
  recipientPem,
  checkRecipient,
  checkSchema,
  sealSnapshot,
  unsealSnapshot,
  bundleName,
} from '../../scripts/lib/hosted-schema-transfer.mjs';
import {
  hostedTarget,
  verifyHostedRollback,
  inspectPristineTarget,
} from '../../scripts/lib/hosted-schema-isolation.mjs';
import {
  SOURCE_REF,
  TARGET_REF,
  HOSTED_REF,
  EMPTY_TARGET_SQL,
  assertEmptyTarget,
  assertSessionEndpoint,
} from '../../scripts/lib/capacity-bootstrap.mjs';

const revision = 'a'.repeat(40);
const repository = 'Davinder498/SafeBus-GLM';
const context = {
  GITHUB_SHA: revision,
  GITHUB_REF: 'refs/heads/main',
  GITHUB_RUN_ID: '346',
  GITHUB_RUN_ATTEMPT: '1',
  GITHUB_REPOSITORY: repository,
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_WORKFLOW_REF:
    repository + '/.github/workflows/prepare-capacity-target.yml@refs/heads/main',
  SAFEBUS_RELEASE_SHA: revision,
  SAFEBUS_CAPACITY_MODE: 'rehearse',
  SAFEBUS_CAPACITY_CONFIRM: 'PREPARE_HOSTED_SCHEMA_ONLY',
};
const schema =
  'CREATE TABLE public.synthetic(id int);\nCREATE FUNCTION public.noop() RETURNS int LANGUAGE sql AS $$select 1$$;\n' +
  '-- synthetic definition\n'.repeat(54);
const hash = (b) => createHash('sha256').update(b).digest('hex');
function fixtureCatalog() {
  const sections = [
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
  return Object.fromEntries(sections.map((k) => [k, []]));
}
test('the reviewed dispatch is bound to an exact current revision, project and attempt', () => {
  const scope = transferScope(context);
  assert.equal(scope.source, SOURCE_REF);
  assert.equal(scope.target, HOSTED_REF);
  for (const diff of [
    { GITHUB_SHA: 'b'.repeat(40) },
    { GITHUB_REF: 'refs/heads/topic' },
    { GITHUB_REPOSITORY: 'b/invalid' },
    { GITHUB_RUN_ATTEMPT: '' },
    { GITHUB_EVENT_NAME: 'push' },
    { SAFEBUS_CAPACITY_MODE: 'reset' },
    { SAFEBUS_CAPACITY_CONFIRM: '' },
  ]) {
    assert.throws(() => transferScope({ ...context, ...diff }));
  }
});

test('protected jobs seal only synthetic definitions, reject tamper, older attempts, wrong keys and changing destination', async (t) => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 3072,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'hosted-catalog-test-'));
  t.after(() => fs.rm(directory, { force: true, recursive: true }));
  const scope = transferScope(context);
  const catalog = fixtureCatalog();
  const pinned = await recipientPem();
  assert.throws(() => checkRecipient(privateKey, pinned));
  assert.throws(() => checkRecipient(publicKey, publicKey));
  const expectedDigest = await sealSnapshot({
    directory,
    recipient: publicKey,
    scope,
    catalog,
    sql: schema,
  });
  assert.deepEqual(await fs.readdir(directory), [bundleName]);
  const blob = await fs.readFile(path.join(directory, bundleName));
  for (const text of [
    'public.synthetic',
    'CREATE TABLE',
    'PRIVATE KEY',
    'postgresql:',
    'synthetic definition',
  ])
    assert.equal(blob.includes(text), false);
  const input = { blob, expectedDigest, privateKey, recipient: publicKey, scope };
  assert.deepEqual(unsealSnapshot(input), { sql: schema, catalog });
  for (const changes of [
    { run: '456' },
    { attempt: '3' },
    { mode: 'install' },
    { revision: 'b'.repeat(40) },
    { source: HOSTED_REF },
    { target: SOURCE_REF },
    { target: TARGET_REF },
    { fingerprint: 'a'.repeat(64) },
  ])
    assert.throws(() => unsealSnapshot({ ...input, scope: { ...scope, ...changes } }));
  assert.throws(() => unsealSnapshot({ ...input, recipient: pinned }));
  assert.throws(() => unsealSnapshot({ ...input, expectedDigest: '0'.repeat(64) }));
  const parsed = JSON.parse(blob.toString());
  parsed.envelope.authTag = Buffer.alloc(16, 4).toString('base64');
  const modified = Buffer.from(JSON.stringify(parsed));
  assert.throws(() => unsealSnapshot({ ...input, blob: modified, expectedDigest: hash(modified) }));
  assert.throws(() => unsealSnapshot({ ...input, blob: Buffer.from('invalid') }));
  assert.throws(() => unsealSnapshot({ ...input, privateKey: undefined }));
});
test('raw data, SQL transaction control, destinations and provider credentials stop export', () => {
  for (const line of [
    'COPY public.x FROM stdin;',
    'INSERT INTO public.t VALUES (1);',
    'COMMIT;',
    '  COMMIT;',
    '  INSERT INTO public.t VALUES (1);',
    'SELECT 1; COMMIT;',
    '/* comment /* nested */ */ END TRANSACTION;',
    'CREATE TABLE public.t(id int); START TRANSACTION;',
    '  COPY public.t FROM STDIN;',
    'DO $$BEGIN COMMIT; END$$;',
    "SELECT pg_catalog.set_config('search_path', '', false), 1;",
    'CREATE TABLE public.t AS SELECT 1;',
    'SET statement_timeout = 0;',
    'CREATE FUNCTION broken() RETURNS void AS $$missing',
    'https://example.test',
    'CREATE EVENT TRIGGER bad ON sql_drop',
    'https://example.test/deliver',
    'postgresql://example.invalid',
    'sb_secret_fixture',
    '\\copy foo from stdin',
  ])
    assert.throws(() => checkSchema(schema + line));
});
test('PostgreSQL dump accepts function-body writes and URL validation patterns, never top-level writes', () => {
  const dump =
    schema +
    `SET client_encoding = 'UTF8';
 SELECT pg_catalog.set_config('search_path', '', false);
 CREATE FUNCTION public.audit() RETURNS trigger LANGUAGE plpgsql AS $body$
 BEGIN
INSERT INTO public.audit_fixture VALUES (NEW.id);
IF NEW.url !~ '^https://[^[:space:]]+$' THEN RAISE EXCEPTION 'bad'; END IF;
RETURN NEW;
END;
$body$;
`;
  assert.doesNotThrow(() => checkSchema(dump));
  assert.throws(() => checkSchema(dump + ' /* end */ COMMIT;'), /UNSAFE_SCHEMA_SCOPE/);
  assert.throws(
    () => checkSchema(dump.replace('^https://[^[:space:]]+$', 'https://delivery.example.test')),
    /REVIEW_DELIVERY/,
  );
});
test('a fresh read after ROLLBACK detects late catalog drift', async () => {
  const commands = [];
  const db = {
    async query(sql) {
      commands.push(sql);
      if (sql === 'rollback') return { command: 'ROLLBACK' };
      if (sql.startsWith('select current_setting')) return { rows: [{ path: 'pg_catalog' }] };
      if (sql === EMPTY_TARGET_SQL) {
        const counts = Object.fromEntries(
          [...sql.matchAll(/ as (\w+)(?=,|$)/gm)].map(([, name]) => [name, 0]),
        );
        return { rows: [{ ...counts, types: 1 }] };
      }
      return { rows: [] };
    },
  };
  await assert.rejects(verifyHostedRollback(db, 'a'.repeat(64)), /not empty/);
  assert.equal(commands[0], 'rollback');
  assert.match(commands[1], /read only/);
  assert.ok(commands.includes(EMPTY_TARGET_SQL));
  assert.equal(commands.at(-1), 'rollback');
});
test('preflight refuses alternate endpoint, session user, wrong project and transaction pool', () => {
  const host = 'db.' + HOSTED_REF + '.supabase.co';
  const fixture = 'postgresql://postgres:fixture-only@' + host + ':5432/postgres';
  for (const input of [
    fixture.replace(host, 'db.' + SOURCE_REF + '.supabase.co'),
    fixture.replace(host, 'db.' + TARGET_REF + '.supabase.co'),
    fixture.replace('postgres:', 'postgres.' + SOURCE_REF + ':'),
    fixture.replace(':5432', ':6543'),
    fixture + '?sslmode=disable',
    fixture + '#user',
    fixture.replace(host, host + '.example.test'),
  ])
    assert.throws(() => assertSessionEndpoint(input, HOSTED_REF));
  assert.doesNotThrow(() => assertSessionEndpoint(fixture, HOSTED_REF));
  assert.doesNotThrow(() =>
    assertSessionEndpoint(
      'postgres://postgres.' +
        HOSTED_REF +
        ':fixture-only@aws-0-ca-central-1.pooler.supabase.com:5432/postgres',
      HOSTED_REF,
    ),
  );
  assert.throws(() => hostedTarget(fixture, 'missing CA'));
});
test('a clean synthetic provider database cannot hide a type, queue, webhook or foreign schema', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`create schema auth; create table auth.users (id int);
    create schema storage; create table storage.objects (id int);create table storage.buckets(id int);
    create schema vault;create table vault.secrets(id int);
    create schema net;create schema cron;create schema supabase_functions;`);
  const inspect = async () => assertEmptyTarget((await db.query(EMPTY_TARGET_SQL)).rows[0]);
  await inspect();
  for (const statement of [
    "create type public.not_empty as enum ('existing')",
    'create schema safebus_release',
    'create table cron.job (id int)',
    'create table net.http_request_queue (id int)',
    'create function supabase_functions.http_request() returns trigger language plpgsql as $$begin return new; end$$; create trigger hook before insert on auth.users for each row execute function supabase_functions.http_request()',
  ]) {
    await db.exec('begin;' + statement);
    await assert.rejects(inspect);
    await db.exec('rollback');
    await inspect();
  }
  await db.exec("begin read only; set local search_path='pg_catalog'");
  await assert.rejects(inspectPristineTarget(db), /UNREVIEWED_DDL_HOOK/);
  await db.exec('rollback');

  // Simulate pg's command tag and a change from another session after rollback.
  await db.exec('begin; create table public.temporary_fixture(id int)');
  let first = true;
  const client = {
    async query(sql) {
      if (first) {
        first = false;
        assert.equal(sql, 'rollback');
        await db.exec(sql);
        await inspect();
        await db.exec("create type public.drift as enum ('unowned')");
        return { command: 'ROLLBACK' };
      }
      if (sql.startsWith('set local ')) return db.exec(sql);
      return db.query(sql);
    },
  };
  await assert.rejects(verifyHostedRollback(client, 'a'.repeat(64)), /not empty/);
});
test('rollback is mandatory and a missing catalog fingerprint cannot pass', async () => {
  for (const command of ['COMMIT', 'ERROR', null]) {
    const db = {
      query: async (sql) => {
        assert.equal(sql, 'rollback');
        return { command };
      },
    };
    await assert.rejects(verifyHostedRollback(db, 'a'.repeat(64)), /ROLLBACK_CATALOG_DRIFT/);
  }
});
