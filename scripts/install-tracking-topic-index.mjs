#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  assertReviewedCheckout,
  verifiedDatabaseClient,
} from './lib/security-workflow-evidence.mjs';
import {
  createEnvironmentBinding,
  assertEnvironmentIdentity,
} from './lib/environment-identity.mjs';
import { collectCheckRuns, verifyChecks } from './lib/engineering-artifact-release.mjs';
import { changeTopicIndex, checkTopicIndex, topicIndexSql } from './lib/tracking-topic-index.mjs';
import {
  installedChecks,
  signInSurface,
  assertLiveEventHooks,
} from './lib/live-delivery-rehearsal.mjs';

const mode = process.argv[2];
const sha = process.env.SAFEBUS_RELEASE_SHA;
let stage = 'dispatch';
try {
  if (process.argv.length !== 3 || !['checks', 'apply'].includes(mode)) throw Error('MODE');
  const operation = process.env.SAFEBUS_INDEX_OPERATION;
  if (
    !['install', 'restore'].includes(operation) ||
    process.env.GITHUB_WORKFLOW_REF !==
      'Davinder498/SafeBus-GLM/.github/workflows/install-tracking-topic-index.yml@refs/heads/main' ||
    process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
    process.env.GITHUB_REF !== 'refs/heads/main' ||
    process.env.SAFEBUS_DEPLOY_ENV !== 'production' ||
    !/^[0-9a-f]{40}$/.test(sha ?? '') ||
    sha !== process.env.GITHUB_SHA ||
    !/^[1-9][0-9]*$/.test(process.env.GITHUB_RUN_ID ?? '') ||
    process.env.SAFEBUS_INDEX_CONFIRM !==
      (operation === 'restore' ? 'RESTORE_OPEN_TOPIC_INDEX' : 'INSTALL_OPEN_TOPIC_INDEX')
  )
    throw Error('LIVE_CONTEXT');
  assertReviewedCheckout(sha);
  const main = execFileSync('git', ['ls-remote', 'origin', 'refs/heads/main'], { encoding: 'utf8' })
    .trim()
    .split(/\s+/)[0];
  if (main !== sha) throw Error('LIVE_MAIN_MOVED');
  await topicIndexSql();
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
    if (
      binding.projectRefHash !== createHash('sha256').update('ckrkfylsyihwouvesypm').digest('hex')
    )
      throw Error('TOPIC_TARGET');
    for (const step of ['preflight', 'change', 'verify']) {
      stage = step;
      const client = verifiedDatabaseClient(
        process.env.SAFEBUS_DATABASE_URL,
        process.env.SAFEBUS_DATABASE_CA_CERT,
        'safebus-topic-index',
      );
      client.on('error', () => {
        process.exitCode = 1;
      });
      try {
        await client.connect();
        await assertEnvironmentIdentity(client, binding);
        if (step === 'change') {
          await changeTopicIndex(client, operation);
        } else {
          await client.query('begin read only');
          try {
            await client.query("set local lock_timeout='350ms';set local statement_timeout='4s'");
            await installedChecks(client);
            await signInSurface(client);
            await assertLiveEventHooks(client);
            await checkTopicIndex(
              client,
              step === 'verify' ? operation === 'install' : operation === 'restore',
            );
          } finally {
            await client.query('rollback');
          }
        }
      } finally {
        await client.end();
      }
    }
    console.log('Open trip lookup verified on a fresh connection.');
  }
} catch {
  console.error('Open trip index blocked: ' + stage);
  process.exitCode = 1;
}
