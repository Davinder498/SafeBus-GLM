import { createHash } from 'node:crypto';
import {
  checkedDeliveryChanges,
  originalState,
  signInSurface,
  installedChecks,
  releaseObjects,
  assertLiveEventHooks,
} from './live-delivery-rehearsal.mjs';

// This explicitly reverses only objects introduced by the two pinned changes.
// A dependency that cannot be removed without CASCADE aborts recovery.
export const restoreSql = `
drop trigger live_session_access on auth.sessions;
drop trigger live_factor_access on auth.mfa_factors;
do $restore$
declare relation_name text;
begin
  foreach relation_name in array array[
    'profiles','guardians','students','student_guardians','student_bus_assignments',
    'bus_route_assignments','routes','route_trip_patterns','drivers','buses','tenants','user_sessions'
  ] loop
    execute format('drop trigger live_access_control on public.%I', relation_name);
  end loop;
end
$restore$;
drop trigger notify_tracking_fanout_location on public.driver_trip_current_locations;
drop trigger notify_tracking_fanout_trip on public.driver_trips;
drop function public.get_guardian_live_lines(text);
drop function public.get_guardian_bus_visibility_v3();
drop function public.get_admin_live_fleet_tracking();
drop function safebus_private.tracking_fanout_snapshot(text,jsonb);
drop function safebus_private.tracking_fanout_authorize(text,jsonb);
drop function safebus_private.live_admin_context(text,jsonb);
drop function safebus_private.live_line_metrics(public.driver_trips,public.driver_trip_current_locations);
drop function safebus_private.live_line_revision(public.driver_trips);
drop function safebus_private.notify_tracking_fanout();
drop function safebus_private.live_access_changed();
drop index public.live_tracking_trip_key;
drop function safebus_private.live_trip_key(uuid);
revoke usage on schema safebus_private from safebus_tracking_fanout;
drop role safebus_tracking_fanout;
`;

export const restoreDigest = createHash('sha256').update(restoreSql).digest('hex');

// Fingerprint exact installed bodies, owners, ACLs, triggers, role and index.
// Never print this result: function definitions are recovery material.
export async function installedFingerprint(client) {
  const functions = await client.query(
    `select sig, pg_get_functiondef(to_regprocedure(sig)) as definition,
       pg_get_userbyid(p.proowner) as owner, p.proacl::text as acl
     from unnest($1::text[]) sig
     join pg_catalog.pg_proc p on p.oid=to_regprocedure(sig)
     order by sig`,
    [releaseObjects],
  );
  if (functions.rows.length !== releaseObjects.length) throw Error('LIVE_FINGERPRINT_MISSING');
  const triggers = await client.query(
    `select tgrelid::regclass::text as relation, tgname, tgenabled,
       pg_get_triggerdef(oid) as definition
     from pg_catalog.pg_trigger where not tgisinternal
       and tgname in ('live_session_access','live_factor_access','live_access_control',
                      'notify_tracking_fanout_location','notify_tracking_fanout_trip')
     order by relation,tgname`,
  );
  if (triggers.rows.length !== 16) throw Error('LIVE_FINGERPRINT_MISSING');
  const role = await client.query(
    `select r.rolname,r.rolsuper,r.rolinherit,r.rolcreaterole,r.rolcreatedb,
       r.rolcanlogin,r.rolreplication,r.rolbypassrls,r.rolconnlimit,r.rolvaliduntil,
       (select coalesce(jsonb_agg(m.roleid::regrole::text order by m.roleid::regrole::text),'[]')
        from pg_auth_members m where m.member=r.oid) as memberships,
       (select nspacl::text from pg_namespace where nspname='safebus_private') as schema_acl,
       (select pg_get_indexdef('public.live_tracking_trip_key'::regclass)) as index_definition
     from pg_roles r where r.rolname='safebus_tracking_fanout'`,
  );
  if (role.rows.length !== 1) throw Error('LIVE_FINGERPRINT_MISSING');
  return createHash('sha256')
    .update(JSON.stringify({ functions: functions.rows, triggers: triggers.rows, role: role.rows }))
    .digest('hex');
}

async function start(client) {
  await client.query('begin isolation level read committed');
  await client.query(
    "set local lock_timeout='350ms'; set local statement_timeout='4s'; set local idle_in_transaction_session_timeout='4s'; set local transaction_timeout='12s'; set local check_function_bodies=on",
  );
  const lock = await client.query(
    "select pg_try_advisory_xact_lock(hashtextextended('safebus-schema-deploy',0)) as ok",
  );
  if (lock.rows?.[0]?.ok !== true) throw Error('LIVE_RELEASE_BUSY');
  await client.query('lock table public.driver_trips in share row exclusive mode nowait');
  const trips = await client.query(
    "select not exists(select from public.driver_trips where status in ('active','paused')) as ok",
  );
  if (trips.rows?.[0]?.ok !== true) throw Error('LIVE_ACTIVE_TRIPS');
}

export async function rehearseInstallAndRestore(client) {
  const changes = await checkedDeliveryChanges();
  let fingerprint;
  try {
    await start(client);
    await originalState(client);
    await signInSurface(client);
    for (const sql of changes) await client.query(sql);
    await installedChecks(client);
    await signInSurface(client);
    fingerprint = await installedFingerprint(client);
    await assertLiveEventHooks(client);
    await client.query(restoreSql);
    await originalState(client);
    await signInSurface(client);
  } finally {
    const result = await client.query('rollback');
    if (result.command !== 'ROLLBACK') throw Error('LIVE_ROLLBACK_UNCONFIRMED');
  }
  return fingerprint;
}

export async function installLiveDelivery(client, fingerprint) {
  const changes = await checkedDeliveryChanges();
  let commitAttempted = false;
  try {
    await start(client);
    await originalState(client);
    await signInSurface(client);
    for (const sql of changes) await client.query(sql);
    await installedChecks(client);
    await signInSurface(client);
    if ((await installedFingerprint(client)) !== fingerprint) throw Error('LIVE_INSTALL_DRIFT');
    // Exercise exact restore against the just-installed state before committing.
    await client.query('savepoint live_restore_test');
    await assertLiveEventHooks(client);
    await client.query(restoreSql);
    await originalState(client);
    await signInSurface(client);
    await client.query('rollback to savepoint live_restore_test');
    await installedChecks(client);
    if ((await installedFingerprint(client)) !== fingerprint) throw Error('LIVE_INSTALL_DRIFT');
    commitAttempted = true;
    const result = await client.query('commit');
    if (result.command !== 'COMMIT') throw Error('LIVE_COMMIT_UNCONFIRMED');
  } catch (error) {
    if (commitAttempted) throw Error('LIVE_COMMIT_OUTCOME_UNKNOWN');
    await client.query('rollback');
    throw error;
  }
}

export async function restoreLiveDelivery(client, fingerprint) {
  let commitAttempted = false;
  try {
    await start(client);
    await assertLiveEventHooks(client);
    await installedChecks(client);
    await signInSurface(client);
    if ((await installedFingerprint(client)) !== fingerprint) throw Error('LIVE_RESTORE_DRIFT');
    await client.query(restoreSql);
    await originalState(client);
    await signInSurface(client);
    commitAttempted = true;
    const result = await client.query('commit');
    if (result.command !== 'COMMIT') throw Error('LIVE_COMMIT_UNCONFIRMED');
  } catch (error) {
    if (commitAttempted) throw Error('LIVE_COMMIT_OUTCOME_UNKNOWN');
    await client.query('rollback');
    throw error;
  }
}
