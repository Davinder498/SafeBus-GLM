import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  verifiedDatabaseClient,
  assertReviewedCheckout,
} from './lib/security-workflow-evidence.mjs';
import { pgBackupEnvironment } from './lib/security-backup.mjs';
import { calculateSchemaFingerprint } from './lib/schema-fingerprint.mjs';
import {
  createEnvironmentBinding,
  assertEnvironmentIdentity,
} from './lib/environment-identity.mjs';
import { transferScope, sealSnapshot, recipientPem } from './lib/hosted-schema-transfer.mjs';
import {
  assertSessionEndpoint,
  schemaDumpArgs,
  normalizeDump,
  collectBootstrapCatalog,
  SOURCE_REF,
  SOURCE_FINGERPRINT,
} from './lib/capacity-bootstrap.mjs';

let source,
  directory,
  stage = 'preflight';
let sourceConnected = false;
try {
  assertReviewedCheckout(process.env.SAFEBUS_RELEASE_SHA);
  const scope = transferScope(process.env);
  assertSessionEndpoint(process.env.SAFEBUS_DATABASE_URL, SOURCE_REF);
  const binding = createEnvironmentBinding({
    environment: 'production',
    databaseUrl: process.env.SAFEBUS_DATABASE_URL,
    supabaseUrl: 'https://' + SOURCE_REF + '.supabase.co',
  });
  if (!/\b17\./.test(execFileSync('pg_dump', ['--version'], { encoding: 'utf8' })))
    throw new Error('PostgreSQL 17 client required.');
  source = verifiedDatabaseClient(
    process.env.SAFEBUS_DATABASE_URL,
    process.env.SAFEBUS_DATABASE_CA_CERT,
    'safebus-capacity-schema-source',
  );
  await source.connect();
  sourceConnected = true;
  {
    const client = source;
    if (
      !(
        await client.query(
          "select pg_try_advisory_lock(hashtextextended('safebus-schema-deploy',0)) as locked",
        )
      ).rows[0].locked
    )
      throw new Error('Another schema operation is running.');
    if (
      Math.floor(
        Number((await client.query('show server_version_num')).rows[0].server_version_num) / 10000,
      ) !== 17
    )
      throw new Error('PostgreSQL 17 server required.');
  }
  stage = 'source-snapshot';
  await source.query('begin isolation level repeatable read read only');
  await source.query(
    "set local statement_timeout='30s'; set local lock_timeout='2s'; set local idle_in_transaction_session_timeout='12min'",
  );
  await assertEnvironmentIdentity(source, binding);
  if ((await calculateSchemaFingerprint(source)) !== SOURCE_FINGERPRINT)
    throw new Error('Production schema changed; review a new baseline.');
  const sourceCatalog = await collectBootstrapCatalog(source);
  const snapshot = (await source.query('select pg_export_snapshot() as id')).rows[0].id;
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'safebus-capacity-'));
  await fs.chmod(directory, 0o700);
  const caPath = path.join(directory, 'source-ca.pem');
  await fs.writeFile(caPath, process.env.SAFEBUS_DATABASE_CA_CERT, { mode: 0o600 });
  stage = 'schema-export';
  const sql = normalizeDump(
    execFileSync('pg_dump', schemaDumpArgs(snapshot), {
      env: pgBackupEnvironment(process.env.SAFEBUS_DATABASE_URL, caPath),
      encoding: 'utf8',
      maxBuffer: 20_000_000,
      timeout: 120000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  );
  await source.query('rollback');
  await source.end();
  sourceConnected = false;
  stage = 'seal-export';
  const recipient = await recipientPem();
  const hash = await sealSnapshot({
    directory: process.env.RUNNER_TEMP,
    scope,
    recipient,
    sql,
    catalog: sourceCatalog,
  });
  await fs.appendFile(process.env.GITHUB_OUTPUT, 'sealed_sha256=' + hash + '\n');
  console.log('Verified the read-only schema snapshot and sealed its application definitions.');
} catch {
  console.error(
    'Read-only hosted schema export stopped at stage=' +
      stage +
      '. No application data or SQL logged.',
  );
  process.exitCode = 1;
} finally {
  if (sourceConnected) {
    await source.query('rollback').catch(() => {});
    await source.end().catch(() => {});
  }
  if (directory) await fs.rm(directory, { recursive: true, force: true });
}
