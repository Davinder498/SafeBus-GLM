import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import {
  gatewayDatabaseRoleAllowed,
  initializeGatewayConnection,
  fanoutDatabaseRoleAllowed,
} from '../../apps/tracking-fanout/database-role.mjs';
import { createHash } from 'node:crypto';
import { sharedFeedFixture, sharedMigration } from './fixtures/shared-bus-feed-db.mjs';

const sql = await fs.readFile(
  'supabase/migrations/pending/20261130120000_tracking_fanout.sql',
  'utf8',
);
const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const topic = (trip = 6) =>
  'safebus:bus:' +
  createHash('sha256')
    .update(`${id(trip)}:safebus:bus:v1`)
    .digest('hex');
const claims = (sub = id(100), exp = Math.floor(Date.now() / 1000) + 600) => ({
  sub,
  role: 'authenticated',
  exp,
  aal: 'aal1',
});

async function seed(db) {
  await db.exec(`insert into tenants(id) values('${id(1)}'),('${id(20)}');
    insert into drivers(id,tenant_id) values('${id(2)}','${id(1)}');
    insert into buses(id,tenant_id,bus_number) values('${id(3)}','${id(1)}','42');
    insert into routes(id,tenant_id) values('${id(4)}','${id(1)}');
    insert into route_trip_patterns(id,tenant_id,route_id) values('${id(5)}','${id(1)}','${id(4)}');
    insert into driver_trips(id,tenant_id,driver_id,bus_id,route_id,route_trip_pattern_id,status)
      values('${id(6)}','${id(1)}','${id(2)}','${id(3)}','${id(4)}','${id(5)}','active');
    insert into bus_route_assignments(id,tenant_id,bus_id,route_id,route_trip_pattern_id)
      values('${id(7)}','${id(1)}','${id(3)}','${id(4)}','${id(5)}');
    insert into profiles(id,tenant_id) values('${id(100)}','${id(1)}'),('${id(200)}','${id(20)}');
    insert into guardians(id,tenant_id,profile_id) values('${id(101)}','${id(1)}','${id(100)}'),('${id(201)}','${id(20)}','${id(200)}');
    insert into students(id,tenant_id) values('${id(102)}','${id(1)}');
    insert into student_guardians(id,tenant_id,student_id,guardian_id) values('${id(103)}','${id(1)}','${id(102)}','${id(101)}');
    insert into student_bus_assignments(id,tenant_id,student_id,bus_route_assignment_id,route_trip_pattern_id,effective_from)
      values('${id(104)}','${id(1)}','${id(102)}','${id(7)}','${id(5)}',(now() at time zone 'America/Edmonton')::date);
    insert into driver_trip_current_locations(driver_trip_id,tenant_id,latitude,longitude,accuracy_m,recorded_at)
      values('${id(6)}','${id(1)}',53.5,-113.5,5,now());`);
}

async function setViewer(
  db,
  { uid = id(100), tenant = id(1), role = 'guardian', session = 'active', mfa = 'complete' } = {},
) {
  await db.query(
    "select set_config('test.uid',$1,false),set_config('test.tenant',$2,false),set_config('test.role',$3,false),set_config('test.session',$4,false),set_config('test.mfa',$5,false)",
    [uid, tenant, role, session, mfa],
  );
}

async function install(db) {
  await db.exec(`
    alter table public.buses add column if not exists bus_number text;
    alter table public.driver_trips add column if not exists route_trip_pattern_id uuid;
    alter table public.driver_trips add column if not exists updated_at timestamptz default now();
    alter table public.driver_trip_current_locations
      add column if not exists accuracy_m double precision,
      add column if not exists recorded_at timestamptz default now(),
      add column if not exists updated_at timestamptz default now();`);
  await db.exec(await fs.readFile(sharedMigration, 'utf8'));
  await db.exec(sql);
}

const snapshot = async (db, t = topic(), c = claims()) =>
  (
    await db.query('select safebus_private.tracking_fanout_snapshot($1,$2::jsonb) as state', [
      t,
      JSON.stringify(c),
    ])
  ).rows[0].state;

test('fanout SQL authorizes the linked guardian and returns only shared bus state', async (t) => {
  const db = await sharedFeedFixture(t);
  await install(db);
  await seed(db);
  await setViewer(db);
  const state = await snapshot(db);
  assert.equal(state.busNumber, '42');
  assert.equal(state.tripStatus, 'active');
  assert.equal(state.locationState, 'fresh');
  assert.equal(state.latitude, 53.5);
  assert.equal(state.longitude, -113.5);
  assert.equal(state.version > 0, true);
  assert.equal('studentId' in state, false);
  assert.equal('studentName' in state, false);
  assert.equal('driverId' in state, false);
  assert.equal('tenantId' in state, false);
});

test('cross-tenant, revoked, expired, wrong-role and stale viewers fail closed', async (t) => {
  const db = await sharedFeedFixture(t);
  await install(db);
  await seed(db);

  await setViewer(db, { uid: id(200), tenant: id(20) });
  assert.equal(await snapshot(db), null, 'another tenant');

  await setViewer(db);
  assert.equal(await snapshot(db, topic(), claims(id(100), 1)), null, 'expired token');

  await setViewer(db, { role: 'driver' });
  assert.equal(await snapshot(db), null, 'wrong role');
  await setViewer(db, { session: 'revoked' });
  assert.equal(await snapshot(db), null, 'revoked session');
  await setViewer(db, { mfa: 'required' });
  assert.equal(await snapshot(db), null, 'unfinished MFA');

  await setViewer(db);
  await db.exec(`update student_guardians set status='revoked' where id='${id(103)}'`);
  assert.equal(await snapshot(db), null, 'revoked link');
});

test('stale and missing positions are never presented as fresh', async (t) => {
  const db = await sharedFeedFixture(t);
  await install(db);
  await seed(db);
  await setViewer(db);
  await db.exec(
    `update driver_trip_current_locations set recorded_at=now()-interval '5 minutes' where driver_trip_id='${id(6)}'`,
  );
  const stale = await snapshot(db);
  assert.equal(stale.locationState, 'stale');
  assert.equal(stale.latitude, null);
  assert.equal(stale.longitude, null);
  await db.exec(`delete from driver_trip_current_locations where driver_trip_id='${id(6)}'`);
  const missing = await snapshot(db);
  assert.equal(missing.locationState, 'missing');
  assert.equal(missing.latitude, null);
});

test('the fanout role has only the two reviewed functions and no table access', async (t) => {
  const db = await sharedFeedFixture(t);
  await install(db);
  const row = (
    await db.query(`select
      pg_catalog.has_function_privilege('safebus_tracking_fanout',
        'safebus_private.tracking_fanout_authorize(text,jsonb)','EXECUTE') as authorize,
      pg_catalog.has_function_privilege('safebus_tracking_fanout',
        'safebus_private.tracking_fanout_snapshot(text,jsonb)','EXECUTE') as snapshot,
      pg_catalog.has_table_privilege('safebus_tracking_fanout',
        'public.driver_trip_current_locations','SELECT') as location_select,
      pg_catalog.has_table_privilege('safebus_tracking_fanout',
        'public.guardians','SELECT') as guardian_select,
      pg_catalog.has_schema_privilege('safebus_tracking_fanout','public','USAGE') as public_usage,
      pg_catalog.has_schema_privilege('safebus_tracking_fanout','safebus_private','USAGE') as private_usage,
      (select count(*) from pg_trigger where tgname in
        ('notify_tracking_fanout_location','notify_tracking_fanout_trip')) as triggers`)
  ).rows[0];
  assert.equal(row.authorize, true);
  assert.equal(row.snapshot, true);
  assert.equal(row.location_select, false);
  assert.equal(row.guardian_select, false);
  assert.equal(row.public_usage, true, 'default PUBLIC usage is required for type resolution');
  assert.equal(row.private_usage, true);
  assert.equal(Number(row.triggers), 2);
});

test('a location update wakes the fanout channel after commit', async (t) => {
  const db = await sharedFeedFixture(t);
  await install(db);
  await seed(db);
  await setViewer(db);
  // PGlite has no LISTEN client here; the trigger must still execute without error.
  await db.exec(
    `update driver_trip_current_locations set latitude=53.6, recorded_at=now()+interval '1 second' where driver_trip_id='${id(6)}'`,
  );
  const state = await snapshot(db);
  assert.equal(state.latitude, 53.6);
});

test('the snapshot version advances with the database write even when recordedAt is unchanged', async (t) => {
  const db = await sharedFeedFixture(t);
  await install(db);
  await seed(db);
  await setViewer(db);
  const first = await snapshot(db);
  await db.exec(
    `update driver_trip_current_locations
     set latitude=53.7, recorded_at=now(), updated_at=now()+interval '1 second'
     where driver_trip_id='${id(6)}'`,
  );
  const second = await snapshot(db);
  assert.equal(second.latitude, 53.7);
  assert.ok(second.version > first.version);
  assert.ok(Number.isSafeInteger(second.version));
});

test('the service-supplied JWT claims drive the existing authorization policy', async (t) => {
  const db = await sharedFeedFixture(t);
  await install(db);
  await seed(db);
  await db.exec(`
    create or replace function auth.uid() returns uuid language sql stable as $$
      select (nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub')::uuid
    $$;
    create or replace function safebus_private.current_tenant_id() returns uuid language sql stable as $$
      select p.tenant_id from public.profiles p join public.tenants t on t.id=p.tenant_id
      where p.id=auth.uid() and p.status='active' and t.status='active'
    $$;
    create or replace function safebus_private.current_user_role() returns public.user_role language sql stable as $$
      select p.role::public.user_role from public.profiles p where p.id=auth.uid() and p.status='active'
    $$;
    create or replace function public.is_current_user_session_active() returns boolean language sql stable as $$
      select nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'session_id' is not null
    $$;
    create or replace function safebus_private.has_completed_optional_mfa() returns boolean language sql stable as $$
      select true
    $$;
    update public.profiles set role='guardian' where id='${id(100)}';
  `);
  await db.query(
    "select set_config('test.uid','',false),set_config('test.tenant','',false),set_config('test.role','',false),set_config('test.session','',false),set_config('test.mfa','',false)",
  );
  const jwt = {
    sub: id(100),
    role: 'authenticated',
    exp: Math.floor(Date.now() / 1000) + 600,
    session_id: id(999),
    aal: 'aal2',
  };
  const state = await snapshot(db, topic(), jwt);
  assert.equal(state?.busNumber, '42');
  const wrong = await snapshot(db, topic(), { ...jwt, sub: id(200) });
  assert.equal(wrong, null, 'a different subject is not linked to this bus');
});

for (const unexpected of [false, true]) {
  test(
    'tracking database privileges: ' + (unexpected ? 'lookalike net denied' : 'strict access only'),
    async (t) => {
      const db = await sharedFeedFixture(t);
      await install(db);
      // The small embedded fixture defines test helpers with PUBLIC defaults;
      // reproduce the reviewed baseline before introducing one unrelated grant.
      await db.exec(`
      revoke execute on all functions in schema public,safebus_private from public;
      create schema if not exists extensions;
      create schema net;
      alter role safebus_tracking_fanout login;
      revoke create on schema public from public;
      set search_path=pg_catalog;
    `);
      if (unexpected)
        await db.exec(`
      grant usage on schema net to public;
      create function net.wake() returns boolean language sql as $$ select true $$;
    `);
      await db.exec('set session authorization safebus_tracking_fanout');
      assert.equal(await gatewayDatabaseRoleAllowed(db), false, 'reject writable sessions');
      assert.equal(await initializeGatewayConnection(db), !unexpected);
      assert.equal(await fanoutDatabaseRoleAllowed(db), !unexpected);
      assert.equal(await gatewayDatabaseRoleAllowed(db), !unexpected);
    },
  );
}
