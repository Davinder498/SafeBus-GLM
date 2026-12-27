import fs from 'node:fs/promises';
import path from 'node:path';
import { assertReviewedCheckout } from './lib/security-workflow-evidence.mjs';
import {
  assertEnvironmentIdentity,
  registerEnvironmentIdentity,
} from './lib/environment-identity.mjs';
import { sha256 } from './lib/migrations.mjs';
import {
  transferScope,
  bundleName,
  recipientPem,
  unsealSnapshot,
} from './lib/hosted-schema-transfer.mjs';
import {
  hostedTarget,
  inspectPristineTarget,
  pristineState,
  verifyHostedRollback,
} from './lib/hosted-schema-isolation.mjs';
import {
  assertAppCatalog,
  collectBootstrapCatalog,
  assertManagedDefaults,
  RESET_TARGET_DEFAULTS_SQL,
  EXTENSIONS,
  SOURCE_REF,
  HOSTED_REF,
  SOURCE_FINGERPRINT,
} from './lib/capacity-bootstrap.mjs';

let target;
let stage = 'verify-handoff';
try {
  const scope = transferScope({
    ...process.env,
    SAFEBUS_CAPACITY_MODE: process.env.HOSTED_APPROVED_MODE,
  });
  assertReviewedCheckout(scope.revision);
  const mode = process.env.SAFEBUS_CAPACITY_MODE;
  if (mode !== 'rehearse' && !(mode === 'install' && scope.mode === 'install'))
    throw Error('INVALID_OPERATION');
  const handoff = path.join(process.env.RUNNER_TEMP, bundleName);
  if ((await fs.stat(handoff)).size > 76000000) throw Error('OVERSIZE_ARTIFACT');
  const { catalog: sourceCatalog, sql } = unsealSnapshot({
    blob: await fs.readFile(handoff),
    expectedDigest: process.env.HOSTED_SEALED_SHA256,
    privateKey: process.env.SAFEBUS_HOSTED_SCHEMA_UNSEAL_V1,
    recipient: await recipientPem(),
    scope,
  });
  const committed = mode === 'install';
  if (committed) {
    const evidence = JSON.parse(
      await fs.readFile('.safebus-release/capacity-bootstrap/rehearse.json', 'utf8'),
    );
    if (
      evidence.committed !== false ||
      evidence.rollbackVerified !== true ||
      evidence.bundleDigest !== process.env.HOSTED_SEALED_SHA256 ||
      evidence.releaseSha !== scope.revision ||
      evidence.mode !== 'rehearse'
    )
      throw Error('REHEARSAL_EVIDENCE_REQUIRED');
  }
  stage = 'target-connect';
  const destination = hostedTarget(
    process.env.SAFEBUS_HOSTED_DATABASE_URL,
    process.env.SAFEBUS_HOSTED_DATABASE_CA_CERT,
  );
  target = destination.client;
  await target.connect();
  const binding = destination.binding;
  {
    const client = target;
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
  stage = 'target-empty';
  const before = await pristineState(target);
  if (before !== process.env.HOSTED_EMPTY_BASELINE) throw Error('DRIFT_SINCE_APPROVAL');
  await target.query('begin');
  await target.query(
    "set local statement_timeout='120s'; set local lock_timeout='2s'; set local idle_in_transaction_session_timeout='5min';set local search_path='pg_catalog'",
  );
  if (before !== (await inspectPristineTarget(target))) throw Error('CONCURRENT_TARGET_CHANGE');
  await target.query('set local search_path to public, extensions');
  for (const [name, schema, version] of EXTENSIONS) {
    const available = await target.query(
      'select installed from pg_available_extension_versions where name=$1 and version=$2',
      [name, version],
    );
    if (available.rowCount !== 1) throw new Error('Required extension version unavailable.');
    // All identifiers and versions come from the reviewed constant allowlist.
    await target.query(
      `create extension if not exists "${name}" with schema "${schema}" version '${version}'`,
    );
    const actual = await target.query('select extversion from pg_extension where extname=$1', [
      name,
    ]);
    if (actual.rows[0]?.extversion !== version) throw new Error('Extension version mismatch.');
  }
  if (Number((await target.query('select count(*) as count from cron.job')).rows[0].count) !== 0)
    throw new Error('Target has scheduled jobs.');
  assertManagedDefaults(sourceCatalog, await collectBootstrapCatalog(target));
  await target.query(RESET_TARGET_DEFAULTS_SQL);
  stage = 'target-schema';
  await target.query(sql);
  stage = 'catalog-verification';
  const appDigest = assertAppCatalog(sourceCatalog, await collectBootstrapCatalog(target));
  await target.query(
    'revoke usage on schema public, safebus_private from public, anon, authenticated, service_role',
  );
  for (const role of ['anon', 'authenticated', 'service_role']) {
    const access = await target.query(
      "select has_schema_privilege($1,'public','USAGE') or has_schema_privilege($1,'safebus_private','USAGE') as allowed",
      [role],
    );
    if (access.rows[0].allowed) throw new Error('Target schema quarantine failed.');
  }
  assertAppCatalog(sourceCatalog, await collectBootstrapCatalog(target), true);
  await registerEnvironmentIdentity(target, binding, process.env.SAFEBUS_RELEASE_SHA);
  await assertEnvironmentIdentity(target, binding);
  // Keep the API closed even during a separately authorized installation.
  stage = committed ? 'install' : 'verify-rollback';
  if (committed) {
    await target.query('commit');
    await target.query('begin transaction read only');
    assertAppCatalog(sourceCatalog, await collectBootstrapCatalog(target), true);
    await assertEnvironmentIdentity(target, binding);
    await target.query('rollback');
  } else {
    await verifyHostedRollback(target, before);
  }
  await fs.mkdir('.safebus-release/capacity-bootstrap', { recursive: true });
  const evidence = {
    version: 2,
    baselineDigest: before,
    bundleDigest: process.env.HOSTED_SEALED_SHA256,
    rollbackVerified: !committed,
    createdAt: new Date().toISOString(),
    sourceRef: SOURCE_REF,
    targetRef: HOSTED_REF,
    releaseSha: process.env.SAFEBUS_RELEASE_SHA,
    mode: process.env.SAFEBUS_CAPACITY_MODE,
    committed,
    sourceFingerprint: SOURCE_FINGERPRINT,
    appCatalogSha256: appDigest,
    schemaSqlSha256: sha256(sql),
    schemaApiAccess: 'quarantined',
    rowsCopied: 0,
    cronJobsCopied: 0,
    secretsCopied: 0,
    capacityVerified: false,
    applicationReady: false,
    excluded: [
      'provider schemas and policies',
      'Auth/API configuration',
      'global roles/default grants',
      'publications',
      'cron schedules',
      'reference rows',
      'external service configuration',
      'synthetic identities',
    ],
  };
  await fs.writeFile(
    '.safebus-release/capacity-bootstrap/' + process.env.SAFEBUS_CAPACITY_MODE + '.json',
    JSON.stringify(evidence, null, 2) + '\n',
  );
  console.log(
    JSON.stringify({
      stage: 'completed',
      committed,
      capacityVerified: false,
      applicationReady: false,
    }),
  );
} catch (error) {
  // SQLSTATE is safe diagnostic metadata; never emit raw SQL, messages or URLs.
  const code = /^[0-9A-Z]{5}$/.test(error?.code ?? '') ? error.code : 'UNKNOWN';
  const section = [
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
  ].includes(error?.catalogSection)
    ? error.catalogSection
    : 'none';
  console.error(
    'Capacity schema preparation stopped at stage=' +
      stage +
      '; code=' +
      code +
      '; section=' +
      section,
  );
  process.exitCode = 1;
} finally {
  if (target) {
    await target.query('rollback').catch(() => {});
    await target.end().catch(() => {});
  }
}
