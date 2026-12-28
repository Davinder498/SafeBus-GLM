// The protected runner can rehearse this exact pair and nothing else. Never
// import the installation runner: this gate has no persist or restore mode.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const migrations = [
  [
    'supabase/migrations/pending/20261130120000_tracking_fanout.sql',
    'e746816b85998c0cf1285c65fa6f6ff84caafc89d95953ff97b256329e7d37a0',
  ],
  [
    'supabase/migrations/pending/20261227183000_live_trip_delivery.sql',
    'bd7e3d1e0c981781ceb8f870a256875aacea8147b0a8891419844f2e0d67099d',
  ],
];

// Only metadata, never a function body or account/session row in release output.
// Match the existing operational RPC fingerprint (pg_get_functiondef without CR).
const baseline = [
  { key: 'public.get_admin_live_fleet_monitoring()', digest: '95d9c5777a0a27e3f167109e14c8f9b4' },
  {
    key: 'public.get_guardian_bus_service_lines(text)',
    digest: 'c5eb732f01cd6aad69a581046643a138',
  },
  { key: 'public.get_guardian_bus_visibility_v2()', digest: '5f8e9ee83ac577d186f15181a14e9565' },
  { key: 'public.is_current_user_session_active()', digest: '25e1e83b5d4dd9fa4b56a0ce37a53386' },
  {
    key: 'public.register_current_user_session(text,text)',
    digest: '332d5317729e923bc6ae757ec73a5cb3',
  },
  { key: 'safebus_private.has_verified_mfa()', digest: 'ce806af4a38645412cb02ed01ea100c1' },
  {
    key: 'safebus_private.can_receive_bus_tracking(text)',
    digest: 'c57d1dbf4db244776385e9589bed6ace',
  },
  {
    key: 'safebus_private.invalidate_live_bus_progress()',
    digest: 'ad362b172af6b26d728349c1248490b6',
  },
  {
    key: 'safebus_private.shared_live_bus_progress(uuid,jsonb,jsonb,text)',
    digest: '2c553bc8ccd824de92a91000e60153d6',
  },
];
const controlTables = [
  'public.profiles',
  'public.guardians',
  'public.students',
  'public.student_guardians',
  'public.student_bus_assignments',
  'public.bus_route_assignments',
  'public.routes',
  'public.route_trip_patterns',
  'public.drivers',
  'public.buses',
  'public.tenants',
  'public.user_sessions',
];
const role = 'safebus_tracking_fanout';
const privateSchema = 'safebus_private';
const authHooks = ['live_session_access', 'live_factor_access'];
const appFunctions = [
  'public.get_guardian_bus_visibility_v3()',
  'public.get_guardian_live_lines(text)',
  'public.get_admin_live_fleet_tracking()',
];
const privateFunctions = [
  'tracking_fanout_authorize(text,jsonb)',
  'tracking_fanout_snapshot(text,jsonb)',
  'notify_tracking_fanout()',
  'live_access_changed()',
  'live_trip_key(uuid)',
  'live_line_revision(public.driver_trips)',
  'live_line_metrics(public.driver_trips,public.driver_trip_current_locations)',
  'live_admin_context(text,jsonb)',
].map((signature) => privateSchema + '.' + signature);
export const releaseObjects = [...appFunctions, ...privateFunctions];

export async function checkedDeliveryChanges() {
  return Promise.all(
    migrations.map(async ([path, digest]) => {
      const source = (await readFile(path, 'utf8')).replaceAll('\r\n', '\n');
      if (createHash('sha256').update(source).digest('hex') !== digest)
        throw Error('LIVE_SQL_DRIFT');
      // Bound the index build and Auth locks more tightly than an installation.
      return source
        .replace("set local lock_timeout = '2s';", "set local lock_timeout = '350ms';")
        .replace("set local statement_timeout = '30s';", "set local statement_timeout = '4s';");
    }),
  );
}

export function checkDispatch(env) {
  const sha = env.SAFEBUS_RELEASE_SHA;
  if (
    env.GITHUB_ACTIONS !== 'true' ||
    env.GITHUB_EVENT_NAME !== 'workflow_dispatch' ||
    env.GITHUB_REF !== 'refs/heads/main' ||
    env.SAFEBUS_DEPLOY_ENV !== 'production' ||
    !/^[0-9a-f]{40}$/.test(sha ?? '') ||
    sha !== env.GITHUB_SHA ||
    env.SAFEBUS_LIVE_CONFIRM !== 'REHEARSE_LIVE_DELIVERY_ROLLBACK_ONLY'
  )
    throw Error('LIVE_REHEARSAL_CONTEXT');
}

async function requireRow(client, sql, params = [], code = 'LIVE_SCHEMA') {
  const { rows } = await client.query(sql, params);
  if (rows?.length !== 1 || rows[0].ok !== true) throw Error(code);
}

export async function assertLiveEventHooks(client) {
  await requireRow(
    client,
    `select not exists(select from pg_catalog.pg_event_trigger e
        where e.evtenabled in ('O','A')
          and (e.evttags is null or not e.evttags <@ array['CREATE EXTENSION','DROP EXTENSION']::text[])
          and (e.evtevent, md5(replace(pg_catalog.pg_get_functiondef(e.evtfoid),chr(13),''))) not in
            (('ddl_command_end','0228b22d6479aa0fefe45c038281b44b'),
             ('sql_drop','7ac8242dc3a475f0285826854387f418'))) as ok`,
    [],
    'LIVE_EVENT_HOOKS',
  );
}

export async function originalState(client) {
  await requireRow(
    client,
    `
    select not exists(select 1 from unnest($1::text[]) item where to_regprocedure(item) is not null)
      and not exists(select 1 from unnest($4::text[]) rel where to_regclass(rel) is null)
      and to_regprocedure('public.is_current_user_session_active()') is not null
      -- The only reviewed non-extension event hooks read the catalog and
      -- queue a transactional PostgREST schema notification. Refuse new hooks.
      and not exists(select from pg_catalog.pg_event_trigger e
        where e.evtenabled in ('O','A')
          and (e.evttags is null or not e.evttags <@ array['CREATE EXTENSION','DROP EXTENSION']::text[])
          and (e.evtevent, md5(replace(pg_catalog.pg_get_functiondef(e.evtfoid),chr(13),''))) not in
            (('ddl_command_end','0228b22d6479aa0fefe45c038281b44b'),
             ('sql_drop','7ac8242dc3a475f0285826854387f418')))
      and not exists(select 1 from pg_catalog.pg_roles where rolname=$2)
      and to_regclass('public.live_tracking_trip_key') is null
      and not exists(select 1 from pg_catalog.pg_trigger
        where not tgisinternal and tgname=any($3::text[])) as ok`,
    [
      releaseObjects,
      role,
      [
        ...authHooks,
        'live_access_control',
        'notify_tracking_fanout_location',
        'notify_tracking_fanout_trip',
      ],
      controlTables,
    ],
    'LIVE_NOT_CLEAN',
  );
}

export async function signInSurface(client) {
  await requireRow(
    client,
    `
    select not exists (
      select from jsonb_to_recordset($1::jsonb) expected(key text,digest text)
       left join pg_catalog.pg_proc p on p.oid=to_regprocedure(expected.key)
       where md5(replace(pg_catalog.pg_get_functiondef(p.oid),chr(13),'')) is distinct from expected.digest
    ) and has_function_privilege('authenticated','public.register_current_user_session(text,text)','execute')
      and not has_function_privilege('anon','public.register_current_user_session(text,text)','execute')
      and has_function_privilege('authenticated','public.is_current_user_session_active()','execute')
      and has_table_privilege(current_user,'auth.sessions','trigger')
      and has_table_privilege(current_user,'auth.mfa_factors','trigger')
      and exists(select 1 from pg_roles where rolname='supabase_auth_admin')
    as ok`,
    [JSON.stringify(baseline)],
    'LIVE_BASELINE',
  );
}

export async function installedChecks(client) {
  await requireRow(
    client,
    `select
    (select count(*)=2 from pg_catalog.pg_trigger
      where not tgisinternal and tgenabled='O' and tgfoid='safebus_private.live_access_changed()'::regprocedure
      and ((tgname='live_session_access' and tgrelid='auth.sessions'::regclass)
        or (tgname='live_factor_access' and tgrelid='auth.mfa_factors'::regclass)))
    and (select count(*)=12 from pg_catalog.pg_trigger
      where not tgisinternal and tgenabled='O' and tgname='live_access_control' and tgrelid::regclass::oid in (select to_regclass(rel) from unnest($5::text[]) rel)
       and tgfoid='safebus_private.live_access_changed()'::regprocedure and tgrelid in
        (select oid from pg_class where relnamespace='public'::regnamespace))
    and (select count(*)=2 from pg_catalog.pg_trigger where not tgisinternal and tgenabled='O'
      and tgfoid='safebus_private.notify_tracking_fanout()'::regprocedure
      and tgname in ('notify_tracking_fanout_location','notify_tracking_fanout_trip'))
    and exists(select 1 from pg_catalog.pg_index where indexrelid='public.live_tracking_trip_key'::regclass and indisvalid)
    and exists(select 1 from pg_catalog.pg_roles where rolname=$1 and not
      (rolcanlogin or rolsuper or rolcreaterole or rolbypassrls or rolcreatedb or rolreplication or rolinherit))
    and not exists (select from unnest($2::text[]) sig
      where to_regprocedure(sig) is null or has_function_privilege('anon',sig,'execute')
        or has_function_privilege('authenticated',sig,'execute') is distinct from (sig=any($3::text[]))
        or has_function_privilege($1::name,sig,'execute') is distinct from (sig=any($4::text[])))
    and safebus_private.tracking_fanout_authorize('invalid','{}'::jsonb) is null
    and safebus_private.tracking_fanout_snapshot('invalid','{}'::jsonb) is null as ok`,
    [role, releaseObjects, appFunctions, privateFunctions.slice(0, 2), controlTables],
    'LIVE_HOOKS_OR_GRANTS',
  );

  // Empty claims only: no provider writes, impersonation or managed test identities.
  await client.query('set local role authenticated');
  await requireRow(
    client,
    `select auth.uid() is null
    and public.is_current_user_session_active() is not true
    and not exists(select 1 from public.get_guardian_bus_visibility_v3())
    and not exists(select 1 from public.get_admin_live_fleet_tracking()) as ok`,
    [],
    'LIVE_NO_IDENTITY',
  );
  await client.query('reset role');
}

// A connection failure must close the socket. PostgreSQL also aborts on
// transaction_timeout if the runner disappears while holding an Auth lock.
export async function rehearseLiveDelivery(client) {
  const changes = await checkedDeliveryChanges();
  await client.query('begin isolation level read committed');
  try {
    await client.query(
      "set local lock_timeout='350ms'; set local statement_timeout='4s'; set local idle_in_transaction_session_timeout='4s'; set local transaction_timeout='12s'; set local check_function_bodies=on",
    );
    await requireRow(
      client,
      `select pg_try_advisory_xact_lock(hashtextextended('safebus-schema-deploy',0)) as ok`,
      [],
      'LIVE_RELEASE_BUSY',
    );
    await originalState(client);
    await signInSurface(client);
    // Public location and Auth locks must be short, even if an index build stalls.
    // Refuse concurrent trip writes, then take a fresh snapshot under the lock.
    // Hold it through rollback so a trip cannot start between this check and DDL.
    await client.query('lock table public.driver_trips in share row exclusive mode nowait');
    await requireRow(
      client,
      "select not exists(select from public.driver_trips where status in ('active','paused')) as ok",
      [],
      'LIVE_ACTIVE_TRIPS',
    );
    for (const sql of changes) await client.query(sql);
    await installedChecks(client);
    await signInSurface(client);
  } finally {
    const result = await client.query('rollback');
    if (result.command !== 'ROLLBACK') throw Error('LIVE_ROLLBACK_UNCONFIRMED');
  }
  await client.query('begin isolation level repeatable read read only');
  try {
    await client.query("set local statement_timeout='3s';set local lock_timeout='350ms'");
    await originalState(client);
    await signInSurface(client);
  } finally {
    await client.query('rollback');
  }
}
