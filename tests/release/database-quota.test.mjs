import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import {
  operationalDigest,
  operationalSnapshot,
  operationalRestoreSql,
  verifyOperationalSnapshot,
} from '../../scripts/lib/operational-rollout.mjs';
import { databaseQuotaSignal } from '../../scripts/lib/production-application-signals.mjs';
import { runScheduledHealth } from '../../apps/web/netlify/functions/production-health-scheduled.mjs';
import { sendMonitorAlerts } from '../../scripts/lib/monitor-alert-email.mjs';

const config = JSON.parse(await fs.readFile('config/pending/database-quota-probe.json', 'utf8'));
const env = {
  SUPABASE_URL: 'https://' + config.projectId + '.supabase.co',
  SUPABASE_SECRET_KEY: 'synthetic-service-credential',
};

test('quota release is invoker-only, reversible and callable only by the server', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec('create role anon; create role authenticated; create role service_role;');
  const sql = (await fs.readFile(config.migration, 'utf8')).replaceAll('\r', '');
  assert.equal(operationalDigest(sql), config.migrationSha256);
  const before = await operationalSnapshot(db, config);
  verifyOperationalSnapshot(before, config, 'before');
  await db.exec('begin;' + sql + 'commit;');
  const after = await operationalSnapshot(db, config);
  verifyOperationalSnapshot(after, config, 'after');
  assert.doesNotMatch(after.functions[0].definition, /security definer/i);
  for (const role of ['anon', 'authenticated']) {
    await db.exec('set role ' + role);
    await assert.rejects(db.query('select public.safebus_database_bytes()'), { code: '42501' });
    await db.exec('reset role');
  }
  await db.exec(await fs.readFile('tests/rls/database-quota-probe-readonly.sql', 'utf8'));
  await db.exec(operationalRestoreSql(before, config));
  assert.deepEqual(await operationalSnapshot(db, config), before);
});

test('exact 70% and 85% quota thresholds, provider restrictions and malformed observations', async () => {
  for (const [data, status, check] of [
    [350_000_000, 200, 'database_quota'],
    [425_000_000, 200, 'database_quota'],
    [1_789_490_867, 200, 'database_quota'],
    [5_599_999_999, 200, 'database_quota'],
    [5_600_000_000, 200, 'database_quota_70'],
    [6_799_999_999, 200, 'database_quota_70'],
    [6_800_000_000, 200, 'database_quota_85'],
    [8_000_000_000, 200, 'database_quota_85'],
    ['secret', 402, 'database_restricted'],
    [null, 200, 'database_quota_unavailable'],
    ['1', 200, 'database_quota_unavailable'],
    [0, 200, 'database_quota_unavailable'],
    [1, 503, 'database_quota_unavailable'],
  ]) {
    const result = await databaseQuotaSignal({
      env,
      fetchImpl: async (url, options) => {
        assert.equal(url, env.SUPABASE_URL + '/rest/v1/rpc/safebus_database_bytes');
        assert.equal(options.method, 'GET');
        assert.equal(options.redirect, 'error');
        assert.equal(options.headers.apikey, env.SUPABASE_SECRET_KEY);
        assert.ok(options.signal);
        return Response.json(data, { status });
      },
    });
    assert.deepEqual(result, { check, result: check === 'database_quota' ? 'pass' : 'fail' });
  }
  let calls = 0;
  const wrong = await databaseQuotaSignal({
    env: { ...env, SUPABASE_URL: 'https://example.supabase.co' },
    fetchImpl: async () => {
      calls++;
    },
  });
  assert.equal(calls, 0);
  assert.equal(wrong.check, 'database_quota_unavailable');
});

test('only published production with explicit activation alerts via the fixed operations channel', async () => {
  const seen = [];
  const logs = [];
  const bodies = [];
  let probes = 0;
  const run = (context, quotaEnabled, quotaSignal) =>
    runScheduledHealth({
      deploy: { context, published: true },
      health: async () => ({ result: 'healthy' }),
      heartbeat: async () => {},
      applicationMode: 'off',
      quotaEnabled,
      quotaSignal: async () => {
        probes++;
        return quotaSignal();
      },
      log: (line) => logs.push(line),
      notify: ({ checks }) =>
        sendMonitorAlerts({
          checks,
          env: {
            SAFEBUS_EMAIL_PROVIDER_API_KEY: 'synthetic',
            SAFEBUS_EMAIL_FROM: 'ops@example.com',
          },
          fetchImpl: async (_, options) => {
            seen.push(JSON.parse(options.body).subject);
            bodies.push(JSON.parse(options.body).text);
            return Response.json({ id: 'accepted' });
          },
        }),
    });
  await run('deploy-preview', true);
  await run('production', false);
  assert.equal(probes, 0);
  await run('production', true, () => ({ check: 'database_quota', result: 'pass' }));
  for (const check of [
    'database_quota_70',
    'database_quota_85',
    'database_restricted',
    'private-detail',
  ]) {
    await assert.rejects(
      run('production', true, () => ({ check, result: 'fail', raw: 'private-detail' })),
      /PRODUCTION_HEALTH_OBSERVATION_FAILED/,
    );
  }
  assert.equal(seen.length, 4);
  assert.match(seen[0], /70%/);
  assert.match(seen[1], /85%/);
  assert.match(seen[2], /restricted/);
  assert.match(seen[3], /unavailable/);
  assert.match(bodies[0], /5\.6 GB.*8 GB Pro/);
  assert.match(bodies[1], /6\.8 GB.*8 GB Pro/);
  assert.doesNotMatch(bodies.join(' '), /Free quota|350 MB|425 MB/);
  assert.doesNotMatch(logs.join(' '), /private-detail|synthetic/);
});
