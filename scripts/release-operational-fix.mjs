#!/usr/bin/env node
import fs from 'node:fs/promises';
import { Readable } from 'node:stream';
import {
  assertReviewedCheckout,
  verifiedDatabaseClient,
} from './lib/security-workflow-evidence.mjs';
import { createEnvironmentBinding } from './lib/environment-identity.mjs';
import { encryptBackupStream, fileDigest } from './lib/security-backup.mjs';
import {
  verifyTrackingLineage,
  requireTrackingLedger,
  registerTrackingHistoryRelease,
  trackingHistoryRecoverySql,
} from './lib/tracking-release-lineage.mjs';
import {
  verifyRetentionDryRuns,
  verifyCompleteDisposalDryRun,
} from './lib/retention-verification.mjs';
import {
  operationalDigest,
  operationalSnapshot,
  operationalReadOnly,
  operationalRestoreSql,
  operationalDataDigest,
  verifyOperationalSnapshot,
  rehearseOperational,
} from './lib/operational-rollout.mjs';

const mode = process.argv[2];
const milestone = process.env.SAFEBUS_OPERATIONAL_MILESTONE;
const manifests = {
  notification_defaults: 'config/pending/legacy-notification-defaults.json',
  recent_auth: 'config/pending/recent-auth-session.json',
  offline_actions: 'config/pending/offline-trip-actions.json',
  retention: 'config/pending/retention-qualification.json',
  retention_lifecycle: 'config/pending/retention-lifecycle.json',
  complete_disposal: 'config/pending/complete-disposal.json',
  tracking: 'config/pending/tracking-queue-recovery.json',
  tracking_invalidations: 'config/pending/async-tracking-invalidations.json',
  tracking_history: 'config/pending/tracking-history-cleanup.json',
  tracking_history_worker_timeout: 'config/pending/tracking-history-worker-timeout.json',
  cron_history_storage: 'config/pending/cron-history-bounded-cleanup.json',
  cron_history_retention: 'config/pending/cron-history-retention.json',
  database_quota_probe: 'config/pending/database-quota-probe.json',
  tracking_batch: 'config/pending/tracking-batch.json',
  shared_bus_feed: 'config/pending/shared-bus-feed.json',
  independent_shared_tracking: 'config/pending/independent-shared-tracking.json',
  compact_shared_tracking: 'config/pending/compact-shared-tracking.json',
  shared_tracking_producer_coalescing: 'config/pending/shared-tracking-producer-coalescing.json',
  shared_route_geometry: 'config/pending/shared-route-geometry.json',
  shared_live_progress: 'config/pending/shared-live-progress.json',
  calendar: 'config/pending/route-service-calendar.json',
  reporting: 'config/pending/privileged-admin-mfa.json',
  delivery: 'config/pending/unified-notification-delivery.json',
  overview: 'config/pending/admin-active-trip-visibility.json',
  notifications: 'config/pending/admin-trip-updates.json',
  trips: 'config/pending/admin-trip-detail.json',
};
let client;
let stage = 'preflight';
let commitAttempted = false;
try {
  const releaseSha = process.env.SAFEBUS_RELEASE_SHA;
  assertReviewedCheckout(releaseSha);
  if (
    process.env.GITHUB_REF !== 'refs/heads/main' ||
    process.env.SAFEBUS_DEPLOY_ENV !== 'production' ||
    !['prepare', 'install', 'verify'].includes(mode) ||
    !Object.hasOwn(manifests, milestone) ||
    !/^[1-9][0-9]*$/.test(process.env.GITHUB_RUN_ID ?? '')
  )
    throw new Error('OPERATIONAL_PROTECTED_CONTEXT');
  const config = JSON.parse(await fs.readFile(manifests[milestone], 'utf8'));
  const lineage = [
    'tracking_history',
    'tracking_batch',
    'shared_bus_feed',
    'independent_shared_tracking',
    'shared_route_geometry',
    'shared_live_progress',
  ].includes(milestone)
    ? JSON.parse(
        await fs.readFile(
          milestone === 'shared_live_progress'
            ? 'config/observed/shared-live-progress-lineage-20261117.json'
            : milestone === 'shared_route_geometry'
              ? 'config/observed/shared-route-geometry-lineage-20261117.json'
              : milestone === 'independent_shared_tracking'
                ? 'config/observed/independent-shared-tracking-lineage-20261116.json'
                : milestone === 'shared_bus_feed'
                  ? 'config/observed/shared-bus-feed-lineage-20261115.json'
                  : milestone === 'tracking_batch'
                    ? 'config/observed/tracking-batch-lineage-20261115.json'
                    : 'config/observed/tracking-cleanup-lineage-20261113.json',
          'utf8',
        ),
      )
    : null;
  const binding = createEnvironmentBinding({
    environment: 'production',
    databaseUrl: process.env.SAFEBUS_DATABASE_URL,
    supabaseUrl: process.env.SUPABASE_URL,
  });
  if (
    config.projectId !== 'ckrkfylsyihwouvesypm' ||
    binding.projectRefHash !== operationalDigest(config.projectId)
  )
    throw new Error('OPERATIONAL_TARGET_MISMATCH');
  const sql = (await fs.readFile(config.migration, 'utf8')).replaceAll('\r', '');
  if (operationalDigest(sql) !== config.migrationSha256) throw new Error('OPERATIONAL_SQL_DIGEST');
  client = verifiedDatabaseClient(
    process.env.SAFEBUS_DATABASE_URL,
    process.env.SAFEBUS_DATABASE_CA_CERT,
    'safebus-operational-fix',
  );
  await client.connect();
  if (
    !(
      await client.query(
        "select pg_try_advisory_lock(hashtextextended('safebus-schema-deploy',0)) as locked",
      )
    ).rows[0].locked
  )
    throw new Error('OPERATIONAL_DEPLOY_LOCK');
  const directory = `.safebus-release/operational-${milestone}`;
  await fs.mkdir(directory, { recursive: true });
  const write = (name, value) =>
    fs.writeFile(`${directory}/${name}.json`, JSON.stringify(value, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
    });
  const capture = () => operationalReadOnly(client, () => operationalSnapshot(client, config));
  const identity = {
    releaseSha,
    runId: process.env.GITHUB_RUN_ID,
    binding,
    milestone,
    migrationSha256: config.migrationSha256,
    ...(lineage ? { lineageSha256: operationalDigest(JSON.stringify(lineage)) } : {}),
  };
  let rehearsedFingerprint;
  const restore = (snapshot, fingerprint) =>
    lineage
      ? trackingHistoryRecoverySql(operationalRestoreSql(snapshot, config), releaseSha, fingerprint)
      : operationalRestoreSql(snapshot, config);
  const lineageChecks = lineage
    ? {
        before: () => requireTrackingLedger(client, lineage, 'initial'),
        after: async () => {
          rehearsedFingerprint = await verifyTrackingLineage(client, lineage, 'cleanup');
        },
      }
    : {};
  if (mode === 'prepare') {
    stage = 'reconcile';
    const snapshot = await capture();
    let installed = false;
    try {
      verifyOperationalSnapshot(snapshot, config, 'after');
      installed = true;
    } catch {
      /* A pending baseline must match in full below. */
    }
    if (installed) {
      if (lineage)
        await operationalReadOnly(client, () => requireTrackingLedger(client, lineage, 'cleanup'));
      await write('existing', {
        ...identity,
        acceptance: verifyOperationalSnapshot(snapshot, config, 'after'),
        observationOnly: true,
        sqlApplied: false,
        preChangeRecoveryCreated: false,
      });
      await fs.appendFile(process.env.GITHUB_OUTPUT, 'state=installed\n');
    } else {
      verifyOperationalSnapshot(snapshot, config, 'before');
      stage = 'rehearse';
      const acceptance = await rehearseOperational(client, sql, config, lineageChecks);
      if (JSON.stringify(snapshot) !== JSON.stringify(await capture()))
        throw new Error('OPERATIONAL_BASELINE_CHANGED');
      stage = 'recovery';
      const recovery = { snapshot, restoreSql: restore(snapshot, rehearsedFingerprint) };
      const envelope = await encryptBackupStream(
        Readable.from([JSON.stringify(recovery)]),
        `${directory}/recovery.enc`,
        process.env.SAFEBUS_BACKUP_PUBLIC_KEY,
      );
      await write('recovery', {
        ...identity,
        createdAt: new Date().toISOString(),
        snapshotSha256: operationalDigest(JSON.stringify(snapshot)),
        envelope,
        acceptance,
        boundedRecoveryOnly: true,
        notificationSent: false,
        ...(lineage ? { schemaFingerprint: rehearsedFingerprint } : {}),
      });
      await fs.appendFile(process.env.GITHUB_OUTPUT, 'state=pending\n');
    }
  } else if (mode === 'install') {
    if (process.env.SAFEBUS_OPERATIONAL_CONFIRM !== 'INSTALL_OPERATIONAL_FIX')
      throw new Error('OPERATIONAL_CONFIRMATION');
    const evidence = JSON.parse(await fs.readFile(`${directory}/recovery.json`, 'utf8'));
    const age = Date.now() - Date.parse(evidence.createdAt);
    if (
      Object.entries(identity).some(
        ([key, value]) => JSON.stringify(evidence[key]) !== JSON.stringify(value),
      ) ||
      !Number.isFinite(age) ||
      age < 0 ||
      age > 3_600_000 ||
      evidence.envelope.ciphertextSha256 !== (await fileDigest(`${directory}/recovery.enc`))
    )
      throw new Error('OPERATIONAL_RECOVERY_INVALID');
    const snapshot = await capture();
    if (
      evidence.snapshotSha256 !== operationalDigest(JSON.stringify(snapshot)) ||
      evidence.envelope.plaintextSha256 !==
        operationalDigest(
          JSON.stringify({ snapshot, restoreSql: restore(snapshot, evidence.schemaFingerprint) }),
        )
    )
      throw new Error('OPERATIONAL_BASELINE_CHANGED');
    await rehearseOperational(client, sql, config, lineageChecks);
    stage = 'install';
    await client.query('begin isolation level repeatable read');
    try {
      await client.query(
        "set local statement_timeout='5s';set local lock_timeout='1s';set local check_function_bodies=on",
      );
      if (
        evidence.snapshotSha256 !==
        operationalDigest(JSON.stringify(await operationalSnapshot(client, config)))
      )
        throw new Error('OPERATIONAL_BASELINE_CHANGED');
      const data = await operationalDataDigest(client);
      if (lineage) await requireTrackingLedger(client, lineage, 'initial');
      await client.query(sql);
      const acceptance = verifyOperationalSnapshot(
        await operationalSnapshot(client, config),
        config,
        'after',
      );
      if (data !== (await operationalDataDigest(client)))
        throw new Error('OPERATIONAL_RECIPIENT_DATA_CHANGED');
      const schemaFingerprint = lineage
        ? await registerTrackingHistoryRelease(client, lineage, releaseSha)
        : undefined;
      if (lineage && schemaFingerprint !== evidence.schemaFingerprint)
        throw new Error('OPERATIONAL_LINEAGE_REHEARSAL_CHANGED');
      commitAttempted = true;
      await client.query('commit');
      await write('installation', {
        ...identity,
        acceptance,
        installedAt: new Date().toISOString(),
        sqlApplied: true,
        notificationSent: false,
        ...(lineage ? { schemaFingerprint, precedingReleaseSha: lineage.precedingReleaseSha } : {}),
      });
    } catch (error) {
      await client.query('rollback');
      throw error;
    }
  } else {
    stage = 'verify';
    const acceptance = verifyOperationalSnapshot(await capture(), config, 'after');
    if (lineage)
      await operationalReadOnly(client, () => requireTrackingLedger(client, lineage, 'cleanup'));
    if (
      [
        'tracking_invalidations',
        'tracking_history',
        'tracking_batch',
        'shared_bus_feed',
        'independent_shared_tracking',
      ].includes(milestone)
    )
      await client.query(
        await fs.readFile('tests/rls/async-tracking-existing-database-readonly.sql', 'utf8'),
      );
    if (['shared_bus_feed', 'independent_shared_tracking'].includes(milestone))
      await client.query(
        await fs.readFile('tests/rls/shared-bus-feed-existing-database-readonly.sql', 'utf8'),
      );
    if (milestone === 'independent_shared_tracking')
      await client.query(
        await fs.readFile('tests/rls/independent-shared-tracking-readonly.sql', 'utf8'),
      );
    if (milestone === 'shared_tracking_producer_coalescing')
      await client.query(await fs.readFile('tests/rls/shared-tracking-producer-coalescing-readonly.sql', 'utf8'));
    if (milestone === 'shared_route_geometry')
      await client.query(await fs.readFile('tests/rls/shared-route-geometry-readonly.sql', 'utf8'));
    if (milestone === 'shared_live_progress')
      await client.query(await fs.readFile('tests/rls/shared-live-progress-readonly.sql', 'utf8'));
    if (milestone === 'cron_history_storage')
      await client.query(await fs.readFile('tests/rls/cron-history-readonly.sql', 'utf8'));
    if (milestone === 'cron_history_retention')
      await client.query(await fs.readFile('tests/rls/cron-history-retention-readonly.sql', 'utf8'));
    if (milestone === 'database_quota_probe')
      await client.query(await fs.readFile('tests/rls/database-quota-probe-readonly.sql', 'utf8'));
    const retention =
      milestone === 'retention'
        ? await verifyRetentionDryRuns(client, config.functions[0].after.md5)
        : milestone === 'complete_disposal'
          ? await verifyCompleteDisposalDryRun(client)
          : undefined;
    await write('verification', {
      ...identity,
      acceptance,
      verifiedAt: new Date().toISOString(),
      observationOnly: true,
      ...(retention ? { retention } : {}),
    });
  }
  console.log(JSON.stringify({ result: 'verified', mode, milestone }));
} catch (error) {
  const code = /^OPERATIONAL_[A-Z_]+$/.test(error?.message ?? '')
    ? error.message
    : /^[0-9A-Z]{5}$/.test(error?.code ?? '')
      ? error.code
      : 'ERROR';
  console.error(
    JSON.stringify({
      result: 'failed',
      stage,
      code,
      commitOutcomeRequiresInspection: commitAttempted,
    }),
  );
  process.exitCode = 1;
} finally {
  if (client) await client.end();
}
