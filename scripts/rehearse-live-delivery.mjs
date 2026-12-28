#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import {
  createEnvironmentBinding,
  assertEnvironmentIdentity,
} from './lib/environment-identity.mjs';
import {
  verifiedDatabaseClient,
  assertReviewedCheckout,
} from './lib/security-workflow-evidence.mjs';
import { collectCheckRuns, verifyChecks } from './lib/engineering-artifact-release.mjs';
import { operationalDigest } from './lib/operational-rollout.mjs';
import {
  checkDispatch,
  checkedDeliveryChanges,
  rehearseLiveDelivery,
} from './lib/live-delivery-rehearsal.mjs';

const mode = process.argv[2];
let client;
let stage = 'dispatch';
function requireMain(sha) {
  assertReviewedCheckout(sha);
  const current = execFileSync('git', ['ls-remote', 'origin', 'refs/heads/main'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
    .trim()
    .split(/\s+/)[0];
  if (current !== sha) throw Error('PROTECTED_MAIN_MOVED');
}
try {
  if (process.argv.length !== 3 || !['checks', 'rehearse'].includes(mode))
    throw Error('REHEARSAL_ONLY');
  checkDispatch(process.env);
  const sha = process.env.SAFEBUS_RELEASE_SHA;
  requireMain(sha);
  await checkedDeliveryChanges();
  if (mode === 'checks') {
    stage = 'check-runs';
    const runs = collectCheckRuns((page) =>
      JSON.parse(
        execFileSync(
          'gh',
          [
            'api',
            `repos/Davinder498/SafeBus-GLM/commits/${sha}/check-runs?per_page=100&filter=latest&page=${page}`,
          ],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        ),
      ),
    );
    verifyChecks(runs, sha);
    console.log('Exact current main and required checks confirmed.');
  } else {
    stage = 'project';
    const databaseUrl = process.env.SAFEBUS_DATABASE_URL;
    const binding = createEnvironmentBinding({
      environment: 'production',
      databaseUrl,
      supabaseUrl: process.env.SUPABASE_URL,
    });
    if (binding.projectRefHash !== operationalDigest('ckrkfylsyihwouvesypm'))
      throw Error('WRONG_RELEASE_TARGET');
    client = verifiedDatabaseClient(
      databaseUrl,
      process.env.SAFEBUS_DATABASE_CA_CERT,
      'safebus-live-rehearsal',
    );
    client.on('error', () => {
      process.exitCode = 1;
    });
    await client.connect();
    await assertEnvironmentIdentity(client, binding);
    stage = 'transaction';
    await rehearseLiveDelivery(client);
    console.log(
      JSON.stringify({
        sha,
        runId: process.env.GITHUB_RUN_ID,
        release: 'rehearsal_only',
        restorationVerified: true,
        providerLoginTested: false,
        liveDeliveryEnabled: false,
      }),
    );
  }
} catch (error) {
  // Never relay SQL statements, connection details, claims, or database notices.
  const code = /^LIVE_[A-Z_]+$/.test(error?.message) ? error.message : 'CHECK_BLOCKED';
  const state = /^[A-Z0-9]{5}$/.test(error?.code ?? '') ? error.code : 'NONE';
  console.error('Live rehearsal blocked:', stage, code, state);
  process.exitCode = 1;
} finally {
  if (client)
    await client.end().catch(() => {
      process.exitCode = 1;
    });
}
