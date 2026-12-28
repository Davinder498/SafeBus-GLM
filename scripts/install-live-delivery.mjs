#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import fs from 'node:fs/promises';
import {
  assertReviewedCheckout,
  verifiedDatabaseClient,
} from './lib/security-workflow-evidence.mjs';
import {
  createEnvironmentBinding,
  assertEnvironmentIdentity,
} from './lib/environment-identity.mjs';
import { collectCheckRuns, verifyChecks } from './lib/engineering-artifact-release.mjs';
import { encryptBackupStream, fileDigest } from './lib/security-backup.mjs';
import {
  checkedDeliveryChanges,
  installedChecks,
  signInSurface,
} from './lib/live-delivery-rehearsal.mjs';
import {
  restoreSql,
  restoreDigest,
  installedFingerprint,
  rehearseInstallAndRestore,
  installLiveDelivery,
  restoreLiveDelivery,
} from './lib/live-delivery-install.mjs';

const directory = '.safebus-release/live-delivery';
const hash = (value) => createHash('sha256').update(value).digest('hex');
const mode = process.argv[2];
const sha = process.env.SAFEBUS_RELEASE_SHA;
let client;
let stage = 'dispatch';
try {
  if (
    process.argv.length !== 3 ||
    !['checks', 'prepare', 'install', 'verify', 'restore'].includes(mode)
  )
    throw Error('LIVE_MODE');
  const operation = process.env.SAFEBUS_LIVE_OPERATION;
  if (
    !['install', 'restore'].includes(operation) ||
    (mode !== 'checks' &&
      (operation === 'install') !== ['prepare', 'install', 'verify'].includes(mode)) ||
    process.env.GITHUB_WORKFLOW_REF !==
      'Davinder498/SafeBus-GLM/.github/workflows/install-live-delivery.yml@refs/heads/main' ||
    process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
    process.env.GITHUB_REF !== 'refs/heads/main' ||
    process.env.SAFEBUS_DEPLOY_ENV !== 'production' ||
    !/^[0-9a-f]{40}$/.test(sha ?? '') ||
    sha !== process.env.GITHUB_SHA ||
    !/^[1-9][0-9]*$/.test(process.env.GITHUB_RUN_ID ?? '') ||
    process.env.SAFEBUS_LIVE_CONFIRM !==
      (operation === 'restore' ? 'RESTORE_LIVE_DELIVERY' : 'INSTALL_LIVE_DELIVERY')
  )
    throw Error('LIVE_CONTEXT');
  assertReviewedCheckout(sha);
  const main = execFileSync('git', ['ls-remote', 'origin', 'refs/heads/main'], { encoding: 'utf8' })
    .trim()
    .split(/\s+/)[0];
  if (main !== sha) throw Error('LIVE_MAIN_MOVED');
  await checkedDeliveryChanges();
  if (mode === 'checks') {
    const runs = collectCheckRuns((page) =>
      JSON.parse(
        execFileSync(
          'gh',
          [
            'api',
            `repos/Davinder498/SafeBus-GLM/commits/${sha}/check-runs?per_page=100&filter=latest&page=${page}`,
          ],
          { encoding: 'utf8' },
        ),
      ),
    );
    verifyChecks(runs, sha);
  } else {
    stage = 'identity';
    const binding = createEnvironmentBinding({
      environment: 'production',
      databaseUrl: process.env.SAFEBUS_DATABASE_URL,
      supabaseUrl: process.env.SUPABASE_URL,
    });
    if (binding.projectRefHash !== hash('ckrkfylsyihwouvesypm')) throw Error('LIVE_TARGET');
    client = verifiedDatabaseClient(
      process.env.SAFEBUS_DATABASE_URL,
      process.env.SAFEBUS_DATABASE_CA_CERT,
      'safebus-live-install',
    );
    client.on('error', () => {
      process.exitCode = 1;
    });
    await client.connect();
    await assertEnvironmentIdentity(client, binding);
    if (mode === 'prepare') {
      stage = 'rehearsal';
      const fingerprint = await rehearseInstallAndRestore(client);
      const payload = JSON.stringify({
        version: 1,
        sha,
        runId: process.env.GITHUB_RUN_ID,
        binding,
        fingerprint,
        restoreDigest,
        restoreSql,
      });
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      const envelope = await encryptBackupStream(
        Readable.from([payload]),
        directory + '/recovery.enc',
        process.env.SAFEBUS_BACKUP_PUBLIC_KEY,
      );
      const receipt = {
        version: 1,
        sha,
        runId: process.env.GITHUB_RUN_ID,
        binding,
        fingerprint,
        restoreDigest,
        envelope,
        createdAt: new Date().toISOString(),
      };
      await fs.writeFile(directory + '/recovery.json', JSON.stringify(receipt) + '\n', {
        flag: 'wx',
        mode: 0o600,
      });
      console.log('Install and restore rehearsed; encrypted recovery prepared.');
    } else {
      stage = 'recovery';
      const receipt = JSON.parse(await fs.readFile(directory + '/recovery.json', 'utf8'));
      const payload = JSON.stringify({
        version: 1,
        sha: receipt.sha,
        runId: receipt.runId,
        binding: receipt.binding,
        fingerprint: receipt.fingerprint,
        restoreDigest,
        restoreSql,
      });
      if (
        receipt.version !== 1 ||
        receipt.restoreDigest !== restoreDigest ||
        !/^[0-9a-f]{64}$/.test(receipt.fingerprint ?? '') ||
        JSON.stringify(receipt.binding) !== JSON.stringify(binding) ||
        receipt.envelope?.plaintextSha256 !== hash(payload) ||
        receipt.envelope?.ciphertextSha256 !== (await fileDigest(directory + '/recovery.enc'))
      )
        throw Error('LIVE_RECOVERY_INVALID');
      const created = Date.parse(receipt.createdAt);
      if (
        mode !== 'restore' &&
        (receipt.sha !== sha ||
          receipt.runId !== process.env.GITHUB_RUN_ID ||
          !Number.isFinite(created) ||
          Date.now() - created < 0 ||
          Date.now() - created > 3600000)
      )
        throw Error('LIVE_RECOVERY_INVALID');
      if (mode === 'restore') {
        if (
          !/^[1-9][0-9]*$/.test(process.env.SAFEBUS_SOURCE_RUN ?? '') ||
          receipt.runId !== process.env.SAFEBUS_SOURCE_RUN
        )
          throw Error('LIVE_RECOVERY_INVALID');
        const run = JSON.parse(
          execFileSync(
            'gh',
            ['api', `repos/Davinder498/SafeBus-GLM/actions/runs/${receipt.runId}`],
            { encoding: 'utf8' },
          ),
        );
        if (
          run.path !== '.github/workflows/install-live-delivery.yml' ||
          run.event !== 'workflow_dispatch' ||
          run.head_sha !== receipt.sha ||
          run.head_branch !== 'main' ||
          !['success', 'failure', 'cancelled'].includes(run.conclusion)
        )
          throw Error('LIVE_RECOVERY_PROVENANCE');
        const marker = JSON.parse(await fs.readFile(directory + '/installation.json', 'utf8'));
        if (
          marker.version !== 1 ||
          marker.sha !== receipt.sha ||
          marker.runId !== receipt.runId ||
          marker.fingerprint !== receipt.fingerprint ||
          marker.restoreDigest !== receipt.restoreDigest ||
          marker.recoveryReceiptSha256 !== hash(JSON.stringify(receipt)) ||
          marker.ciphertextSha256 !== receipt.envelope.ciphertextSha256
        )
          throw Error('LIVE_INSTALL_EVIDENCE');
        stage = 'restore';
        await restoreLiveDelivery(client, receipt.fingerprint);
        console.log('Restored previous tracking database state.');
      } else if (mode === 'install') {
        stage = 'install';
        await installLiveDelivery(client, receipt.fingerprint);
        await fs.writeFile(
          directory + '/installation.json',
          JSON.stringify({
            version: 1,
            sha,
            runId: process.env.GITHUB_RUN_ID,
            fingerprint: receipt.fingerprint,
            restoreDigest,
            recoveryReceiptSha256: hash(JSON.stringify(receipt)),
            ciphertextSha256: receipt.envelope.ciphertextSha256,
          }) + '\n',
          { flag: 'wx', mode: 0o600 },
        );
        console.log('Atomic database changes installed.');
      } else {
        stage = 'verify';
        await client.query('begin read only');
        try {
          await client.query("set local statement_timeout='4s';set local lock_timeout='350ms'");
          await installedChecks(client);
          await signInSurface(client);
          if ((await installedFingerprint(client)) !== receipt.fingerprint)
            throw Error('LIVE_INSTALL_DRIFT');
        } finally {
          await client.query('rollback');
        }
        console.log('Installed definitions and authentication surface verified.');
      }
    }
  }
} catch (error) {
  const code = /^LIVE_[A-Z_]+$/.test(error?.message ?? '') ? error.message : 'LIVE_CHECK_BLOCKED';
  const state = /^[A-Z0-9]{5}$/.test(error?.code ?? '') ? error.code : 'NONE';
  console.error('Live delivery blocked:', stage, code, state);
  process.exitCode = 1;
} finally {
  if (client)
    await client.end().catch(() => {
      process.exitCode = 1;
    });
}
