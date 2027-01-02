import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { createTrackingGateway } from '../../apps/tracking-fanout/gateway.mjs';
import { createFanoutDb } from '../../apps/tracking-fanout/db.mjs';
import { createHash } from 'node:crypto';
import { liveProgressFixture, migrationPath, id } from './fixtures/shared-live-progress-db.mjs';

const migration = 'supabase/migrations/pending/20261227183000_live_trip_delivery.sql';
const fanout = 'supabase/migrations/pending/20261130120000_tracking_fanout.sql';
const token = (sub = id(100)) => ({
  sub,
  role: 'authenticated',
  exp: Math.floor(Date.now() / 1000) + 600,
  aal: 'aal1',
});
const topic = (trip = 6) =>
  'safebus:bus:' +
  createHash('sha256')
    .update(id(trip) + ':safebus:bus:v1')
    .digest('hex');

async function fixture(t, { rollbackOnly = false } = {}) {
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
  await db.exec(await fs.readFile(fanout, 'utf8'));
  if (rollbackOnly) await db.exec('begin');
  await db.exec('create table if not exists auth.sessions(id uuid,user_id uuid,not_after timestamptz)');
  await db.exec('create table if not exists auth.mfa_factors(user_id uuid,status text)');
  await db.exec(sql);
  if (rollbackOnly) {
    const installed = await db.query(
      "select to_regprocedure('public.get_guardian_live_lines(text)') is not null as installed",
    );
    assert.equal(installed.rows[0].installed, true);
    await db.exec('rollback');
  }
  return db;
}

async function snapshot(db, selectedTopic = topic(), claim = token()) {
  return (
    await db.query('select safebus_private.tracking_fanout_snapshot($1,$2::jsonb) as value', [
      selectedTopic,
      JSON.stringify(claim),
    ])
  ).rows[0].value;
}

test('rolling back the isolated migration leaves prerequisites intact', async (t) => {
  const db = await fixture(t, { rollbackOnly: true });
  const state = await db.query(`select
    to_regprocedure('public.get_guardian_live_lines(text)') is null as live_removed,
    to_regclass('public.live_tracking_trip_key') is null as index_removed,
    to_regprocedure('safebus_private.tracking_fanout_snapshot(text,jsonb)') is not null as fanout_retained`);
  assert.deepEqual(state.rows[0], {
    live_removed: true,
    index_removed: true,
    fanout_retained: true,
  });
});

test('actual forward migration installs after the shared progress and fanout prerequisites', async (t) => {
  const db = await fixture(t);
  // Model the provider JWT context through each already-existing helper. The
  // actual shared authorization routine, migration, joins and row state are
  // exercised; these minimal fixture functions are not production evidence.
  await db.exec(`
    create or replace function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
    create or replace function safebus_private.current_tenant_id() returns uuid language sql stable as $$
      select p.tenant_id from public.profiles p join public.tenants t on t.id=p.tenant_id
      where p.id=auth.uid() and p.status='active' and t.status='active' $$;
    create or replace function safebus_private.current_user_role() returns public.user_role language sql stable as $$
      select p.role::public.user_role from public.profiles p where p.id=auth.uid() and p.status='active' $$;
    insert into public.tenants(id) values ('${id(2_000)}');
    insert into public.profiles(id,tenant_id,role) values
      ('${id(200)}','${id(1)}','tenant_admin'),
      ('${id(210)}','${id(2_000)}','tenant_admin'),
      ('${id(220)}','${id(1)}','school_admin'),
      ('${id(230)}','${id(1)}','transportation_admin');
  `);

  const indexSql = await fs.readFile('supabase/migrations/pending/20261229090000_open_tracking_topic.sql','utf8');
  await db.exec(indexSql);
  // Tiny fixtures favour a sequential scan. Require an actual equality index
  // condition, not just an index scan that filters every active trip.
  await db.exec('set enable_seqscan=off');
  const plan = await db.query(`explain (costs off)
    select dt.id from public.driver_trips dt where dt.status in ('active','paused')
    and $1='safebus:bus:'||safebus_private.live_trip_key(dt.id) limit 1`, [topic()]);
  await db.exec('reset enable_seqscan');
  const steps = plan.rows.map(row=>row['QUERY PLAN']).join('\n');
  assert.match(steps, /live_open_tracking_topic/);
  assert.match(steps, /Index Cond: .*live_trip_key/);
  const result = await snapshot(db);
  assert.equal(result.busNumber, 'TEST-1');
  assert.equal(result.locationState, 'fresh');
  assert.ok(result.progress);
  assert.equal(result.progress.stops.length, 3);
  assert.deepEqual(
    result.progress.stops.map((stop) => stop.order),
    [1, 2, 3],
  );
  assert.equal(JSON.stringify(result).includes('Parent A'), false);
  assert.equal(JSON.stringify(result).includes('Parent B'), false);
  assert.equal(JSON.stringify(result).includes(id(102)), false);
  await db.query("select set_config('request.jwt.claim.sub',$1,false)", [id(100)]);
  const guardianRows = (await db.query('select * from public.get_guardian_bus_visibility_v3()'))
    .rows;
  assert.equal(guardianRows.length, 1);
  assert.equal(guardianRows[0].student_id, id(102));
  assert.equal(guardianRows[0].tracking_topic, topic());
  const readLiveLines = async () =>
    (await db.query("select public.get_guardian_live_lines('TEST-1') as value")).rows[0].value;
  const firstLine = (await readLiveLines())[0];
  assert.match(firstLine.lineRevision, /^[a-f0-9]{64}$/);
  assert.equal(
    firstLine.lineRevision,
    result.progress.revision,
    'both views use the same route revision',
  );
  await db.exec(
    `update public.route_stops set stop_name='Changed synthetic stop' where id='${id(20)}'`,
  );
  const changedLine = (await readLiveLines())[0];
  const changedSnapshot = await snapshot(db);
  assert.notEqual(
    changedLine.lineRevision,
    firstLine.lineRevision,
    'changed stop invalidates old revision',
  );
  assert.equal(changedLine.lineRevision, changedSnapshot.progress.revision);
  await db.exec("update public.route_trip_patterns set direction='reverse'");
  const reverseLine = (await readLiveLines())[0];
  const reverseSnapshot = await snapshot(db);
  assert.notEqual(reverseLine.lineRevision, changedLine.lineRevision, 'direction is revisioned');
  assert.equal(reverseLine.lineRevision, reverseSnapshot.progress.revision);
  assert.deepEqual(
    reverseSnapshot.progress.stops.map((stop) => stop.order),
    [3, 2, 1],
  );
  await db.exec("update public.route_trip_patterns set direction='forward'");
  const privileges = await db.query(`select
    has_function_privilege('authenticated', 'safebus_private.tracking_fanout_snapshot(text,jsonb)', 'execute') as client_snapshot,
    has_function_privilege('authenticated', 'safebus_private.live_line_metrics(public.driver_trips,public.driver_trip_current_locations)', 'execute') as client_progress,
    has_function_privilege('safebus_tracking_fanout', 'safebus_private.tracking_fanout_snapshot(text,jsonb)', 'execute') as server_snapshot`);
  assert.deepEqual(privileges.rows[0], {
    client_snapshot: false,
    client_progress: false,
    server_snapshot: true,
  });
  const authorize = async (selectedTopic, claim) =>
    (
      await db.query('select safebus_private.tracking_fanout_authorize($1,$2::jsonb) as value', [
        selectedTopic,
        JSON.stringify(claim),
      ])
    ).rows[0].value;
  const relay = createFanoutDb({pool: db, connectionString:'fixture'});
  const family = token();
  const combined = await relay.readAudience(topic(), [family,token(id(210)),family,token(id(110))],family);
  assert.deepEqual(combined.allowed,[true,false,true,true]);
  assert.equal(combined.snapshot.topic,topic());
  assert.deepEqual(await relay.readAudience(topic(),[family],token(id(210))),{snapshot:null,allowed:null});
  const gateway = createTrackingGateway({
    db: { ...relay, health: () => ({ listening: true }) },
    verify: async (bearer) =>
      new Map([
        ['family', family],
        ['foreign', token(id(210))],
        ['second', token(id(110))],
      ]).get(bearer),
    maxConnections: 3,
  });
  const [linked, foreign, second] = await Promise.all(
    ['family', 'foreign', 'second'].map((key) => gateway.request(['verify', key])),
  );
  const audienceRead = [
    'snapshot',
    topic(),
    linked.handle,
    [linked.handle, foreign.handle, second.handle],
  ];
  assert.deepEqual((await gateway.request(audienceRead)).allowed, [true, false, true]);
  assert.equal(await gateway.request(['snapshot', topic(), foreign.handle]), null);
  assert.equal(await gateway.request(['authorize', topic(999), linked.handle]), null);
  await db.exec('drop index public.live_open_tracking_topic');
  assert.deepEqual(await snapshot(db),combined.snapshot);
  const invalidations=[];
  await db.listen('safebus_tracking_acl',message=>invalidations.push(message));
  const viewerKey=createHash('sha256').update('profile:'+id(100)).digest('hex');
  await db.exec(`insert into auth.sessions(id,user_id,not_after)
    values('${id(901)}','${id(100)}',now()+interval '2 hours');
    update auth.sessions set not_after=now()+interval '2 minutes' where id='${id(901)}'`);
  const lease=await authorize(topic(),{...token(),session_id:id(901)});
  assert.ok(lease.until*1000<=Date.now()+121000);
  assert.equal(lease.scope,id(1));
  await db.exec(`delete from auth.sessions where id='${id(901)}'`);
  await db.exec(`insert into auth.mfa_factors(user_id,status) values('${id(100)}','unverified')`);
  await db.exec(`update auth.mfa_factors set status='verified' where user_id='${id(100)}'`);
  await db.exec(`delete from auth.mfa_factors where user_id='${id(100)}'`);
  assert.deepEqual(invalidations,[viewerKey,viewerKey,viewerKey,viewerKey]);
  assert.ok(await authorize(topic(), token(id(100))));
  assert.ok(await authorize(topic(), token(id(110))));
  assert.equal(await authorize(topic(), token(id(210))), null, 'foreign authority denied');
  assert.equal(await authorize(topic(999), token()), null, 'unassigned bus denied');
  assert.equal(await authorize(topic(), { ...token(), exp: 1 }), null, 'expired JWT denied');
  assert.equal(
    await authorize(topic(), { viewers: [{ viewers: [] }] }),
    null,
    'nested batches denied',
  );
  assert.equal(
    await authorize(topic(), { viewers: Array(513).fill(token()) }),
    null,
    'unbounded batches denied',
  );
  await db.exec("update driver_trip_current_locations set recorded_at=now()-interval '3 minutes'");
  const stale = await snapshot(db);
  assert.equal(stale.locationState, 'stale');
  assert.equal(stale.latitude, null);
  assert.equal(stale.progress, null);
  await db.exec("update driver_trip_current_locations set recorded_at=now()+interval '1 hour'");
  const future = await snapshot(db);
  assert.equal(future.locationState, 'invalid');
  assert.equal(future.latitude, null);
  assert.equal(future.progress, null);
  await db.exec(
    "update driver_trip_current_locations set recorded_at=now(); update driver_trips set status='paused'",
  );
  const paused = await snapshot(db);
  assert.equal(paused.tripStatus, 'paused');
  assert.equal(paused.progress, null);
  await db.exec("update driver_trips set status='completed'");
  assert.equal(await snapshot(db), null, 'ended trip denied');
  await db.exec("update driver_trips set status='active'");
  await db.exec(
    `update public.student_guardians set status='inactive' where guardian_id='${id(101)}'`,
  );
  const batch = await authorize(topic(), { viewers: [token(id(100)), token(id(110))] });
  assert.deepEqual(batch, { allowed: [false, true] }, 'revocation is checked per viewer');
  assert.equal(await snapshot(db, topic(), token(id(100))), null);
  assert.ok(await snapshot(db, topic(), token(id(110))));

  const admin = 'safebus:admin:' + id(1);
  assert.ok(await authorize(admin, token(id(200))), 'authority admin is authorized');
  await db.query("select set_config('request.jwt.claim.sub',$1,false)", [id(200)]);
  const fleetRows = (await db.query('select * from public.get_admin_live_fleet_tracking()')).rows;
  assert.equal(fleetRows.length, 1);
  assert.equal(fleetRows[0].trip_id, id(6));
  assert.equal(fleetRows[0].bus_label, 'TEST-1');
  assert.ok(await authorize(admin, token(id(230))), 'transportation admin is authorized');
  assert.equal(
    await authorize(admin, token(id(220))),
    null,
    'school-scoped admin cannot access authority stream',
  );
  assert.equal(
    await authorize(admin, token(id(210))),
    null,
    'foreign authority cannot access stream',
  );
  await db.exec("select set_config('test.mfa','incomplete',false)");
  assert.equal(await authorize(admin, token(id(200))), null, 'MFA is required');
  await db.exec("select set_config('test.mfa','complete',false)");
  const opaqueTrip = topic().split(':').at(-1);
  const adminResult = await snapshot(db, admin + ':' + opaqueTrip, token(id(200)));
  assert.equal(adminResult.fixes.length, 1);
  assert.equal(adminResult.fixes[0].tripId, id(6));
  assert.equal(await snapshot(db, admin + ':' + opaqueTrip, token(id(210))), null);
  // Check structural index eligibility for the exact active-or-recent admin
  // lookup, independently of this deliberately tiny fixture's statistics.
  await db.exec('begin; set local enable_seqscan=off');
  try {
    const plan = await db.query(
      `explain (format json) select dt.id from public.driver_trips dt
      where dt.tenant_id=$1::uuid
        and (dt.status in ('active','paused') or dt.updated_at >= now()-interval '5 minutes')
        and safebus_private.live_trip_key(dt.id) = any($2::text[])`,
      [id(1), [opaqueTrip]],
    );
    assert.match(
      JSON.stringify(plan.rows),
      /Index Scan|Bitmap Index Scan/,
      'admin lookup needs an eligible index',
    );
  } finally {
    await db.exec('rollback');
  }
  await db.exec("select set_config('test.session','inactive',false)");
  assert.equal(await authorize(admin, token(id(200))), null, 'revoked session denied');
  assert.equal(await snapshot(db, topic(), token(id(110))), null, 'guardian session denied');
  assert.equal(
    await gateway.request(['authorize', topic(), second.handle]),
    null,
    'an issued handle never freezes session access',
  );
  gateway.close();
});

test('committed fix metadata uses the same private progress as the guardian snapshot', async (t) => {
  const db = await fixture(t);
  // Scope: real batch wrapper, joins and live_line_metrics. The native ingest
  // outcome is controlled here; its independent acceptance/RLS tests remain.
  await db.exec(`
    create table public.driver_tracking_devices(id uuid primary key,tenant_id uuid,driver_id uuid,credential_hash text);
    create table public.bus_tracking_sessions(device_id uuid,tenant_id uuid,driver_id uuid,bus_id uuid,driver_trip_id uuid,session_token_hash text);
    create function safebus_private.hash_bus_tracking_token(text) returns text language sql immutable as $$ select $1 $$;
    create function safebus_private.hash_driver_device_credential(text) returns text language sql immutable as $$ select $1 $$;
    create function public.ingest_driver_location_event(text,text,uuid,bigint,timestamptz,double precision,double precision,double precision,double precision,double precision,integer,text)
      returns jsonb language sql as $$
        select current_setting('test.ingest_result',false)::jsonb
        where safebus_private.hash_driver_device_credential($2) is not null
      $$;
    insert into public.driver_tracking_devices values ('${id(750)}','${id(1)}','${id(2)}','fixture-device');
    insert into public.bus_tracking_sessions values ('${id(750)}','${id(1)}','${id(2)}','${id(3)}','${id(6)}','fixture-token');
  `);
  await db.exec(await fs.readFile('supabase/migrations/pending/20270101000000_fly_tracking_plane.sql', 'utf8'));
  await db.exec(await fs.readFile('supabase/migrations/pending/20270102000000_tracking_plane_committed_progress.sql', 'utf8'));
  const claim = { ...token(id(100)), session_id: id(751) };
  const accepted = { accepted: true, duplicate: false, stopTracking: false };
  const committedAt = async () => (await db.query(
    'select recorded_at::text as stamp from public.driver_trip_current_locations where driver_trip_id=$1', [id(6)],
  )).rows[0].stamp;
  const call = async (outcome, stamp) => {
    await db.query("select set_config('test.ingest_result',$1,false)", [JSON.stringify(outcome)]);
    const result = await db.query('select safebus_private.ingest_verified_driver_location_batch($1::jsonb) as result',
      [JSON.stringify([{ id: 'synthetic-fix', claims: claim, fix: {
        p_tracking_token: 'fixture-token', p_device_credential: 'fixture-device',
        p_event_id: id(752), p_sequence: 12, p_recorded_at: stamp,
        // Deliberately different request position: only committed row may be published.
        p_latitude: 40, p_longitude: -100, p_accuracy_m: 8, p_connectivity: 'wifi',
      } }])]);
    assert.equal(result.rows[0].result[0].status, 200);
    return result.rows[0].result[0].body;
  };
  const stamp = await committedAt();
  const body = await call(accepted, stamp);
  const read = await snapshot(db);
  assert.ok(body.publish);
  assert.equal(body.publish.latitude, read.latitude);
  assert.equal(body.publish.longitude, read.longitude);
  assert.equal(body.publish.locationState, 'fresh');
  assert.equal(body.publish.version, read.version);
  assert.deepEqual(body.publish.progress, read.progress);
  assert.equal(body.publish.progress.stops.length, 3);
  assert.equal(JSON.stringify(body.publish).includes(id(102)), false);
  for (const ignored of [{...accepted, duplicate: true}, {...accepted, stopTracking: true}, {...accepted, accepted: false}]) {
    assert.equal((await call(ignored, stamp)).publish, undefined);
  }
  assert.equal((await call(accepted, '2000-01-01T00:00:00Z')).publish, undefined);
  await db.exec("update public.driver_trip_current_locations set recorded_at=now()+interval '30 seconds'");
  const invalid = (await call(accepted, await committedAt())).publish;
  assert.equal(invalid.locationState, 'invalid');
  assert.equal(invalid.latitude, null);
  assert.equal(invalid.longitude, null);
  assert.equal(invalid.progress, null);
  await db.exec("update public.driver_trip_current_locations set recorded_at=now()-interval '3 minutes'");
  const stale = (await call(accepted, await committedAt())).publish;
  assert.equal(stale.locationState, 'stale');
  assert.equal(stale.progress, null);
  const privileges = await db.query(`select
    has_function_privilege('authenticated','safebus_private.ingest_verified_driver_location_batch(jsonb)','execute') as client,
    has_function_privilege('safebus_gps_receiver','safebus_private.ingest_verified_driver_location_batch(jsonb)','execute') as writer`);
  assert.deepEqual(privileges.rows[0], { client: false, writer: true });
});
