import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import {
  checkDispatch,
  checkedDeliveryChanges,
  rehearseLiveDelivery,
} from '../../scripts/lib/live-delivery-rehearsal.mjs';
const sha = 'a'.repeat(40);
const env = {
  GITHUB_ACTIONS: 'true',
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  GITHUB_REF: 'refs/heads/main',
  GITHUB_SHA: sha,
  SAFEBUS_RELEASE_SHA: sha,
  SAFEBUS_DEPLOY_ENV: 'production',
  SAFEBUS_LIVE_CONFIRM: 'REHEARSE_LIVE_DELIVERY_ROLLBACK_ONLY',
};

test('only the exact release SHA in a confirmed manual main run is eligible', () => {
  checkDispatch(env);
  for (const change of [
    { GITHUB_ACTIONS: 'false' },
    { GITHUB_EVENT_NAME: 'pull_request_target' },
    { GITHUB_REF: 'refs/heads/preview' },
    { SAFEBUS_DEPLOY_ENV: 'staging' },
    { SAFEBUS_RELEASE_SHA: 'b'.repeat(40) },
    { SAFEBUS_RELEASE_SHA: 'main' },
    { SAFEBUS_LIVE_CONFIRM: 'INSTALL_OPERATIONAL_FIX' },
    { SAFEBUS_LIVE_CONFIRM: '' },
  ])
    assert.throws(() => checkDispatch({ ...env, ...change }), /LIVE_REHEARSAL_CONTEXT/);
  for (const mode of ['rehearse', 'install', 'rollback']) {
    const run = spawnSync(process.execPath, ['scripts/rehearse-live-delivery.mjs', mode], {
      env: {
        ...env,
        GITHUB_ACTIONS: 'false',
        SAFEBUS_DATABASE_URL: 'synthetic-credential-must-not-be-printed',
      },
      encoding: 'utf8',
    });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /blocked: dispatch/);
    assert.doesNotMatch(run.stderr, /synthetic-credential|select |postgresql:/i);
  }
});

test('protected job is bound to reviewed main, uses existing environment, no install action', async () => {
  const workflow = await readFile('.github/workflows/rehearse-live-delivery.yml', 'utf8');
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /inputs\.confirmation == 'REHEARSE_LIVE_DELIVERY_ROLLBACK_ONLY'/);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /environment: production/);
  assert.match(workflow, /group: production-release/);
  assert.match(workflow, /cancel-in-progress: false/);
  assert.match(workflow, /needs: validate/);
  assert.match(workflow, /uses: \.\/\.github\/workflows\/validate-security-install\.yml/);
  assert.equal(workflow.match(/secrets\./g).length, 1);
  assert.ok(workflow.indexOf('secrets.') > workflow.indexOf('rehearse-live-delivery.mjs checks'));
  assert.doesNotMatch(
    workflow,
    /pull_request_target|workflow_run:|write-all|pnpm migrations:deploy|migrate deploy|signing_key|service_role/i,
  );
  const runner = await readFile('scripts/rehearse-live-delivery.mjs', 'utf8');
  assert.match(runner, /verifyChecks\(runs, sha\)/);
  assert.match(runner, /assertReviewedCheckout\(sha\)/);
  assert.match(runner, /await assertEnvironmentIdentity\(client, binding\)/);
  assert.match(runner, /if \(current !== sha\)/);
  assert.ok(
    runner.indexOf('await assertEnvironmentIdentity') <
      runner.indexOf('await rehearseLiveDelivery(client)'),
  );
});

test('only the two pinned changes are eligible and the rehearsal cannot finish its transaction', async () => {
  const sql = await checkedDeliveryChanges();
  assert.equal(sql.length, 2);
  assert.match(sql[0], /create role [a-z_]+ nologin noinherit/);
  assert.match(sql[1], /create trigger live_session_access/);
  for (const statement of sql) {
    assert.match(statement, /set local lock_timeout = '350ms'/);
    assert.match(statement, /set local statement_timeout = '4s'/);
    assert.doesNotMatch(
      statement,
      /^\s*(?:commit|rollback|start transaction|end transaction|prepare transaction|set role|reset role)\b/im,
    );
    assert.doesNotMatch(
      statement,
      /^\s*(?:insert into|update|delete from|truncate|drop table|alter role)\s+auth\./im,
    );
  }
});

// Fault injection tests transaction handling, not the provider. SQL itself
// is also exercised by the isolated live-trip-delivery database tests.
function driver(failAt) {
  const calls = [];
  let restored = false;
  return {
    calls,
    async query(sql) {
      calls.push(sql);
      if (failAt === calls.length) throw Error('synthetic failure');
      if (sql === 'rollback') {
        restored = true;
        return { command: 'ROLLBACK' };
      }
      if (restored && sql.startsWith('begin')) assert.match(sql, /read only/);
      return { rows: [{ ok: true }] };
    },
  };
}

test('check all gates, abort writes even on success and verify restoration separately', async () => {
  const client = driver();
  await rehearseLiveDelivery(client);
  const list = client.calls;
  assert.equal(list.filter((s) => s === 'rollback').length, 2);
  assert.equal(list.filter((s) => s.includes('as $authorize$')).length, 2);
  assert.ok(
    list.indexOf('rollback') <
      list.findIndex((sql) => sql.startsWith('begin') && sql.includes('read only')),
  );
  assert.equal(list.filter((s) => s.includes('pg_event_trigger')).length, 2);
  assert.equal(list[0], 'begin isolation level read committed');
  const lock = list.indexOf('lock table public.driver_trips in share row exclusive mode nowait');
  const trips = list.findIndex((sql) => sql.includes("status in ('active','paused')"));
  const ddl = list.findIndex((sql) => sql.includes('create role'));
  assert.ok(lock > 0 && lock < trips && trips < ddl && ddl < list.indexOf('rollback'));
  assert.ok(list.some((s) => s.includes('transaction_timeout')));
  assert.ok(list.some((s) => s.includes('pg_try_advisory_xact_lock')));
  assert.ok(list.some((s) => s.includes('set local role authenticated')));
  assert.ok(list.some((s) => s.includes('is_current_user_session_active() is not true')));
  assert.equal(list.filter((s) => s.includes('pg_get_functiondef(p.oid)')).length, 3);
  assert.equal(list.at(-1), 'rollback');
  assert.ok(!list.some((sql) => /^commit\b/i.test(sql)));
  for (const [i, sql] of list.entries()) {
    if (sql === 'rollback' || sql.startsWith('begin')) continue;
    const broken = driver(i + 1);
    await assert.rejects(rehearseLiveDelivery(broken), /synthetic failure/);
    assert.equal(broken.calls.at(-1), 'rollback');
    assert.equal(broken.calls.filter((s) => s.includes('create role')).length <= 1, true);
  }
});

test('unconfirmed rollback or existing objects cannot produce passing evidence', async () => {
  const stalled = driver();
  const send = stalled.query.bind(stalled);
  stalled.query = (sql) => (sql === 'rollback' ? { command: 'UNKNOWN' } : send(sql));
  await assert.rejects(rehearseLiveDelivery(stalled), /ROLLBACK/);
  const drift = driver();
  const baseline = drift.query.bind(drift);
  drift.query = (sql) =>
    sql.includes('to_regprocedure') ? { rows: [{ ok: false }] } : baseline(sql);
  await assert.rejects(rehearseLiveDelivery(drift), /LIVE_NOT_CLEAN/);
  assert.equal(drift.calls.at(-1), 'rollback');
  assert.equal(
    drift.calls.some((sql) => sql.includes('create role')),
    false,
  );
});
