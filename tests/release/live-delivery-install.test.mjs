import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { changeTopicIndex, checkTopicIndex } from '../../scripts/lib/tracking-topic-index.mjs';
import { spawnSync } from 'node:child_process';
import { liveProgressFixture, migrationPath, id } from './fixtures/shared-live-progress-db.mjs';
import {
  rehearseInstallAndRestore,
  installLiveDelivery,
  restoreLiveDelivery,
} from '../../scripts/lib/live-delivery-install.mjs';

const migration = 'supabase/migrations/pending/20261227183000_live_trip_delivery.sql';
async function fixture(t) {
  const db = await liveProgressFixture(t);
  await db.exec(await fs.readFile(migrationPath, 'utf8'));
  await db.exec(`
    alter table public.driver_trips add column updated_at timestamptz default now();
    alter table public.driver_trip_current_locations add column updated_at timestamptz default now();
    create function safebus_private.has_verified_mfa() returns boolean language sql stable as $$
      select current_setting('test.mfa',true) = 'complete' $$;
  `);
  // The existing isolated fixture models guardian-line data but not these two
  // unrelated older RPC contracts. Synthetic stubs supply their independently
  // sourced signatures and one fixture row; they do not verify the old RPCs.
  // New authorization, joins, progress and visibility functions are real.
  const sql = await fs.readFile(migration, 'utf8');
  for (const [source, oldName] of [
    [
      'supabase/migrations/0087_phase8_guardian_experience_notifications.sql',
      'get_guardian_bus_visibility_v2',
    ],
    [
      'supabase/migrations/0045_route_trip_pattern_foundation.sql',
      'get_admin_live_fleet_monitoring',
    ],
  ]) {
    const baseline = await fs.readFile(source, 'utf8');
    const match = baseline.match(
      new RegExp(
        'create or replace function public\\.' +
          oldName +
          '\\(\\)\\s*(returns table \\([\\s\\S]*?\\))\\s*language',
        'i',
      ),
    );
    assert.ok(match, 'the checked-in baseline result signature is present');
    const body = oldName.includes('guardian')
      ? `select '${id(102)}'::uuid,'Synthetic'::text,null::text,'assigned'::text,'TEST-1'::text,
          null::text,true,'fresh'::text,53.505::double precision,-113.5::double precision,
          now(),0::bigint,null::text,null::text,'not_picked_up'::text,null::timestamptz,
          null::timestamptz,null::timestamptz where auth.uid()='${id(100)}'::uuid`
      : `select b.bus_number::text,'Synthetic route'::text,'Synthetic driver'::text,'Morning'::text,
          dt.status::text,dt.started_at,loc.latitude,loc.longitude,loc.recorded_at,loc.speed_mps,
          'live'::text,'OK'::text,null::text,null::text,null::text,null::timestamptz
          from public.driver_trips dt join public.buses b on b.id=dt.bus_id
          left join public.driver_trip_current_locations loc on loc.driver_trip_id=dt.id
          where dt.tenant_id=safebus_private.current_tenant_id() and dt.status='active'`;
    await db.exec(`create function public.${oldName}() ${match[1]} language sql as $$ ${body} $$;`);
  }
  await db.exec(
    `create table if not exists auth.sessions(id uuid,user_id uuid,not_after timestamptz); create table if not exists auth.mfa_factors(user_id uuid,status text); create table if not exists public.user_sessions(id uuid); create table if not exists public.tenants(id uuid); grant usage on schema auth to authenticated; update driver_trips set status='completed'; set test.uid=''; set test.session='expired';`,
  );
  return db;
}

test('full install and reverse execute in PostgreSQL fixture', async (t) => {
  const db = await fixture(t);
  const client = {
    query: async (sql, params = []) => {
      if (
        sql.includes('pg_event_trigger') ||
        (sql.includes('jsonb_to_recordset') && params.length === 1)
      )
        return { rows: [{ ok: true }] };
      if (!params.length && sql.includes(';')) return (await db.exec(sql)).at(-1);
      const r = await db.query(sql, params);
      return ['rollback', 'commit'].includes(sql) ? { command: sql.toUpperCase() } : r;
    },
  };
  const fingerprint = await rehearseInstallAndRestore(client);
  await assert.rejects(installLiveDelivery(client, '0'.repeat(64)), /LIVE_INSTALL_DRIFT/);
  await installLiveDelivery(client, fingerprint);
  await assert.rejects(restoreLiveDelivery(client, '0'.repeat(64)), /LIVE_RESTORE_DRIFT/);
  await db.exec("update public.driver_trips set status='paused'");
  await assert.rejects(changeTopicIndex(client,'install'),/TOPIC_INDEX_ACTIVE_TRIPS/);
  await db.exec("update public.driver_trips set status='completed'");
  await changeTopicIndex(client,'install');
  await checkTopicIndex(client,true);
  await assert.rejects(changeTopicIndex(client,'install'),/TOPIC_INDEX_DRIFT/);
  await changeTopicIndex(client,'restore');
  await checkTopicIndex(client,false);
  await db.exec('create index live_open_tracking_topic on public.driver_trips(id)');
  await assert.rejects(changeTopicIndex(client,'restore'),/TOPIC_INDEX_DRIFT/);
  await db.exec('drop index public.live_open_tracking_topic');
  const original = await db.query(
    "select pg_get_functiondef('safebus_private.live_line_revision(public.driver_trips)'::regprocedure) as definition",
  );
  const definition = original.rows[0].definition;
  const altered = definition.replace('select ', 'select /* changed */ ');
  assert.notEqual(altered, definition);
  await db.exec(altered);
  await assert.rejects(restoreLiveDelivery(client, fingerprint), /LIVE_RESTORE_DRIFT/);
  await db.exec(definition);
  await restoreLiveDelivery(client, fingerprint);
  const after = await db.query(`select
    to_regprocedure('public.get_guardian_live_lines(text)') is null as removed,
    not exists(select from pg_roles where rolname='safebus_tracking_fanout') as role_removed,
    to_regclass('public.live_tracking_trip_key') is null as index_removed,
    not exists(select from pg_trigger where tgname in ('live_session_access','live_factor_access')) as auth_hooks_removed`);
  assert.deepEqual(after.rows[0], {
    removed: true,
    role_removed: true,
    index_removed: true,
    auth_hooks_removed: true,
  });
});

test('installer refuses execution outside protected workflow and never prints secrets', () => {
  for (const mode of ['checks', 'prepare', 'install', 'verify', 'restore']) {
    const result = spawnSync(process.execPath, ['scripts/install-live-delivery.mjs', mode], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_ACTIONS: 'false',
        SAFEBUS_DATABASE_URL: 'synthetic-database-secret',
      },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Live delivery blocked: dispatch/);
    assert.doesNotMatch(result.stderr, /synthetic-database-secret/);
  }
});

test('protected restore retrieves both recovery and commit evidence after failed verification', async () => {
  const workflow = await fs.readFile('.github/workflows/install-live-delivery.yml', 'utf8');
  const install = workflow.indexOf('install-live-delivery.mjs install');
  const verify = workflow.indexOf('install-live-delivery.mjs verify');
  assert.match(workflow, /environment: production/);
  assert.match(workflow, /group: production-release/);
  assert.ok(workflow.indexOf('live-delivery-recovery-') < install);
  assert.ok(install < workflow.indexOf('live-delivery-installation-'));
  assert.ok(workflow.indexOf('live-delivery-installation-') < verify);
  for (const kind of ['recovery', 'installation']) {
    assert.ok(
      workflow.includes(
        'gh run download "$SAFEBUS_SOURCE_RUN" --name "live-delivery-' +
          kind +
          '-$SAFEBUS_SOURCE_RUN"',
      ),
    );
  }
});
