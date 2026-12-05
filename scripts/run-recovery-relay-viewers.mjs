import fs from 'node:fs/promises';
import { randomUUID, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import {
  verifiedDatabaseClient,
  assertRecoveryCapacityCheckout,
} from './lib/security-workflow-evidence.mjs';
import { createEnvironmentBinding, assertEnvironmentIdentity } from './lib/environment-identity.mjs';
import { RECOVERY_AUTH_URL, assertRecoveryAuthKeys } from './lib/recovery-auth.mjs';
import {
  capacityAccountCount,
  capacityQuarantine,
  cleanupCapacity,
  assertCapacityScope,
} from './lib/recovery-capacity-cleanup.mjs';
import {
  seedCapacityTenant,
  seedCapacityBus,
  seedCapacityGuardian,
  seedCapacityNativeDevice,
} from './lib/recovery-capacity-fixtures.mjs';
import { quarantineCapacity, disconnectCapacityClients, capacityFetch } from './lib/recovery-capacity-lifecycle.mjs';
import { checkedCapacityAuth, createCapacityLogin, summarizeCapacitySessionWindow } from './lib/recovery-capacity-auth.mjs';
import { calculateSchemaFingerprint } from './lib/schema-fingerprint.mjs';
import {
  createDirectBatchWriter,
  createDirectGpsBatcher,
  createDirectGpsServer,
  createSupabaseClaimsVerifier,
} from '../services/tracking-ingestion/direct-batch.mjs';
import {
  installRecoveryGpsBatchFunction,
  restoreRecoveryGpsBatchFunction,
  installRecoveryTrackingNotifyTrigger,
  restoreRecoveryTrackingNotifyTrigger,
} from './lib/recovery-direct-gps-comparison.mjs';
import { createFanoutCore } from '../services/tracking-fanout/core.mjs';
import { createFanoutServer } from '../apps/tracking-fanout/server.mjs';
import {
  RELAY_VIEWERS_PLAN,
  relayViewerPlan,
  relayViewerPlacement,
  bindRelayAccountToken,
  relaySessionClaims,
  createRelayClaimsVerifier,
  decodeRelayJwt,
  relayPreflightIndices,
  signInRelayAccounts,
  loadSupabaseJwks,
  createCachedClaimsVerifier,
  withRecoveryRelayFallbackApi,
  relaySnapshotFromRow,
  relayViewerMismatches,
  retryableViewerStatus,
  viewerRetryDelayMs,
  delayPercentiles,
} from './lib/recovery-relay-viewers.mjs';

const { createClient } = createRequire(new URL('../apps/web/package.json', import.meta.url))(
  '@supabase/supabase-js',
);
const pg = createRequire(new URL('../apps/tracking-receiver/package.json', import.meta.url))('pg');

const plan = relayViewerPlan(
  Number(process.env.SAFEBUS_RELAY_BUSES ?? RELAY_VIEWERS_PLAN.buses),
  Number(process.env.SAFEBUS_RELAY_VIEWERS_PER_BUS ?? RELAY_VIEWERS_PLAN.viewersPerBus),
);
if (plan.viewers !== RELAY_VIEWERS_PLAN.viewers)
  throw Error('RELAY_VIEWER_PROFILE_INVALID');
const run = `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`;
const scope = {
  run,
  buses: plan.buses,
  guardianCount: plan.viewers,
  tenantIds: [randomUUID(), randomUUID()],
  emails: Array.from(
    { length: capacityAccountCount(plan.buses, plan.viewers) },
    (_, i) => `capacity-load-${run}-${i}@example.test`,
  ),
};
const evidence = {
  releaseSha: process.env.SAFEBUS_RELEASE_SHA,
  ...(process.env.SAFEBUS_RECOVERY_CANDIDATE === 'true'
    ? { preMergeCandidate: true, dispatcherSha: process.env.GITHUB_SHA }
    : {}),
  runId: run,
  target: 'deladookciebwvqojhkv',
  workload: 'relay_viewers',
  requestedBuses: plan.buses,
  requestedViewers: plan.viewers,
  viewersPerBus: plan.viewersPerBus,
  startedAt: new Date().toISOString(),
  stages: [],
  peakViewers: 0,
  capacityQualified: false,
  limitations: [
    'Synthetic Recovery data only; no production or customer records.',
    'The Recovery relay harness uses the actual fan-out server/core with a Recovery read adapter. The production tracking_fanout SQL migration is not installed on Recovery.',
    'Ten buses and 500 authorized SSE connections are a bounded relay test, not a 10,000-bus fleet qualification.',
    'Auth sessions and 500 synthetic guardian accounts are created only in the isolated Recovery project.',
  ],
};
const stop = new AbortController();
let deadlineReached = false;
const deadline = setTimeout(
  () => {
    deadlineReached = true;
    stop.abort();
  },
  40 * 60 * 1000,
);
let db;
let pool;
let receiver;
let receiverPool;
let gpsBatcher;
let relay;
let admin;
let connected = false;
let armed = false;
let batchFunctionInstalled = false;
let notifyTriggerInstalled = false;
let stage = 'preflight';
const sentPositions = new Map();
const accounts = [];
const fleet = [];
const devices = [];
const guardians = [];
let viewers = [];
let controllers = [];
let schemaFingerprint = null;
let relayVerify = null;
const trustedRelayClaims = new Map();

const safeFetch = (input, init) =>
  capacityFetch(input, init, { origin: RECOVERY_AUTH_URL });
const options = {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  global: { fetch: safeFetch },
};
const safeCode = (error) =>
  /^[A-Z][A-Z0-9_]{3,65}$/.test(error?.message ?? '')
    ? error.message
    : /^[A-Z0-9]{5}$/.test(error?.code ?? '')
      ? error.code
      : 'UNCLASSIFIED_FAILURE';
const phase = (name) => {
  (evidence.setupMilestones ??= {})[name] = new Date().toISOString();
  console.log(`Recovery relay setup complete: ${name}.`);
};
const assertRunning = () => {
  if (stop.signal.aborted) throw Error('CAPACITY_STOP_REQUESTED');
};
async function waitFor(predicate, timeoutMs, label) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    assertRunning();
    if (await predicate()) return;
    await delay(50, undefined, { signal: stop.signal });
  }
  throw Error(`RELAY_VIEWER_TIMEOUT_${label.toUpperCase().replaceAll(' ', '_')}`);
}
async function connect(name) {
  const client = verifiedDatabaseClient(
    process.env.SAFEBUS_CAPACITY_DATABASE_URL,
    process.env.SAFEBUS_CAPACITY_DATABASE_CA_CERT,
    name,
  );
  await client.connect();
  await client.query("set statement_timeout='8s';set lock_timeout='1s'");
  return client;
}
function poolConfig() {
  const url = new URL(process.env.SAFEBUS_CAPACITY_DATABASE_URL);
  for (const name of ['sslmode', 'sslcert', 'sslkey', 'sslrootcert']) url.searchParams.delete(name);
  return {
    connectionString: url.toString(),
    ssl: { ca: process.env.SAFEBUS_CAPACITY_DATABASE_CA_CERT, rejectUnauthorized: true },
    max: 8,
    connectionTimeoutMillis: 10_000,
    application_name: 'safebus-recovery-relay-viewers',
  };
}
async function withClaims(claims, work) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(
      `select set_config('request.jwt.claims',$1,true),
        set_config('request.jwt.claim',$1,true),
        set_config('request.jwt.claim.sub',$2,true),
        set_config('request.jwt.claim.role','authenticated',true)`,
      [JSON.stringify(claims), claims.sub],
    );
    const result = await work(client);
    await client.query('rollback');
    return result;
  } catch (error) {
    await client.query('rollback').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function relayAuthorize(topic, claims) {
  return withClaims(claims, async (client) => {
    const { rows } = await client.query(
      `select safebus_private.can_receive_bus_tracking($1) as grant,
        (select b.bus_number from public.driver_trips dt
          join public.buses b on b.id=dt.bus_id and b.tenant_id=dt.tenant_id
          where dt.status in ('active','paused')
            and $1='safebus:bus:'||pg_catalog.encode(pg_catalog.sha256(
              pg_catalog.convert_to(dt.id::text||':safebus:bus:v1','UTF8')),'hex')
          limit 1) as bus_number`,
      [topic],
    );
    return rows[0]?.grant && rows[0]?.bus_number
      ? { busNumber: rows[0].bus_number }
      : null;
  });
}

async function relayLoad(topic, claims) {
  return withClaims(claims, async (client) => {
    const { rows } = await client.query(
      `select dt.id, b.bus_number, dt.status as trip_status,
        c.recorded_at, c.latitude, c.longitude, c.accuracy_m,
        coalesce(s.last_sequence,0)::text as sequence,
        greatest(
          coalesce((extract(epoch from c.updated_at)*1000000)::bigint,0),
          coalesce((extract(epoch from dt.updated_at)*1000000)::bigint,0),
          coalesce((extract(epoch from c.recorded_at)*1000)::bigint,0)
        )::text as version,
        case
          when c.recorded_at is null then 'missing'
          when c.recorded_at < now()-interval '2 minutes' then 'stale'
          when c.recorded_at > now()+interval '2 minutes' then 'invalid'
          else 'fresh'
        end as location_state
       from public.driver_trips dt
       join public.buses b on b.id=dt.bus_id and b.tenant_id=dt.tenant_id
       left join public.driver_trip_current_locations c
         on c.driver_trip_id=dt.id and c.tenant_id=dt.tenant_id
       left join lateral (
         select last_sequence from safebus_private.driver_tracking_state
         where last_trip_id=dt.id order by last_sequence desc limit 1
       ) s on true
       where dt.status in ('active','paused')
         and $1='safebus:bus:'||pg_catalog.encode(pg_catalog.sha256(
           pg_catalog.convert_to(dt.id::text||':safebus:bus:v1','UTF8')),'hex')
       limit 1`,
      [topic],
    );
    const row = rows[0];
    if (!row) return null;
    return relaySnapshotFromRow({ ...row, topic });
  });
}

async function startRelay() {
  const current = {
    core: null,
    server: null,
    listener: null,
    sweep: null,
    port: null,
  };
  current.core = createFanoutCore({
    coalesceMs: 5_000,
    revalidateMs: 5_000,
    snapshotCacheMs: 0,
    authorize: relayAuthorize,
    load: relayLoad,
    onDeliver: () => true,
  });
  current.server = createFanoutServer({
    core: current.core,
    authorize: relayAuthorize,
    verify: relayVerify,
    heartbeatMs: 30_000,
    maxConnections: plan.viewers + 50,
  });
  const database = poolConfig();
  current.listener = new pg.Client({
    connectionString: database.connectionString,
    ssl: database.ssl,
    connectionTimeoutMillis: database.connectionTimeoutMillis,
    application_name: 'safebus-recovery-relay-listener',
  });
  await current.listener.connect();
  await current.listener.query('listen safebus_tracking');
  current.listener.on('notification', (message) => {
    if (message.channel === 'safebus_tracking' && typeof message.payload === 'string')
      current.core.markDirty(message.payload);
  });
  current.sweep = setInterval(() => void current.core.sweepExpired(), 5_000);
  if (typeof current.sweep.unref === 'function') current.sweep.unref();
  const address = await current.server.listen(0);
  current.port = address.port;
  return current;
}

async function stopRelay(current) {
  for (const controller of controllers) controller.abort();
  controllers = [];
  viewers = [];
  if (!current) return;
  if (current.sweep) clearInterval(current.sweep);
  await current.server.close().catch(() => {});
  current.core.close();
  await current.listener.end().catch(() => {});
}

async function connectViewerResponse(entry, signal) {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(
      `http://127.0.0.1:${relay.port}/tracking/live?topics=${encodeURIComponent(entry.topic)}&since=0`,
      {
        headers: { Authorization: `Bearer ${entry.token}`, Accept: 'text/event-stream' },
        signal,
      },
    );
    const status = response.status;
    (evidence.viewerHttpStatuses ??= {})[status] = (evidence.viewerHttpStatuses[status] ?? 0) + 1;
    if (!response.ok || !response.body) {
      if (retryableViewerStatus(status) && attempt < 3 && !stop.signal.aborted) {
        await response.body?.cancel().catch(() => {});
        (evidence.viewerRetries ??= []).push({ status, attempt });
        await delay(viewerRetryDelayMs(attempt), undefined, { signal: stop.signal });
        continue;
      }
      const error = Error('RELAY_VIEWER_HTTP');
      error.status = status;
      throw error;
    }
    return response;
  }
}

async function connectViewer(entry) {
  const controller = new AbortController();
  controllers.push(controller);
  const response = await connectViewerResponse(entry, controller.signal);
  entry.connected = true;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done || controller.signal.aborted) return;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const raw = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf('\n\n');
          let event = 'message';
          const data = [];
          for (const line of raw.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
          }
          if (!data.length) continue;
          if (event === 'snapshot' || event === 'update') {
            try {
              const snapshot = JSON.parse(data.join('\n'));
              entry.events.push({ ...snapshot, receivedAt: performance.now() });
              entry.last = snapshot;
            } catch {
              // Malformed frames are rejected by the browser parser too.
            }
          } else if (event === 'fallback' || event === 'revoked') {
            let reason = event;
            try {
              reason = JSON.parse(data.join('\n')).reason ?? reason;
            } catch {
              // Keep the event name.
            }
            entry.fallbacks.push(reason);
          }
        }
      }
    } catch {
      // Abort or server restart; the test reconnects deliberately.
    } finally {
      entry.connected = false;
      await reader.cancel().catch(() => {});
    }
  })();
}

async function probeViewer(entry) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetch(
      `http://127.0.0.1:${relay.port}/tracking/live?topics=${encodeURIComponent(entry.topic)}&since=0`,
      {
        headers: { Authorization: `Bearer ${entry.token}`, Accept: 'text/event-stream' },
        signal: controller.signal,
      },
    );
    const result = { status: response.status, event: null };
    if (response.ok && response.body) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundary = buffer.indexOf('\n\n');
          while (boundary !== -1) {
            const raw = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            boundary = buffer.indexOf('\n\n');
            const event = raw
              .split('\n')
              .find((line) => line.startsWith('event:'))
              ?.slice(6)
              .trim();
            const data = raw
              .split('\n')
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).replace(/^ /, ''))
              .join('\n');
            if ((event === 'snapshot' || event === 'update') && data) {
              try {
                result.event = { event, data: JSON.parse(data) };
                return result;
              } catch {
                // Malformed frames are not a successful probe.
              }
            }
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    }
    return result;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function openViewers() {
  viewers = guardians.map((guardian) => ({
    ...guardian,
    events: [],
    fallbacks: [],
    connected: false,
    last: null,
  }));
  await Promise.all(viewers.map((viewer) => connectViewer(viewer)));
  await waitFor(
    () => viewers.every((viewer) => viewer.connected && viewer.events.length > 0),
    30_000,
    'initial viewer snapshots',
  );
  evidence.peakViewers = Math.max(evidence.peakViewers, viewers.filter((viewer) => viewer.connected).length);
  if (evidence.peakViewers !== plan.viewers) throw Error('RELAY_VIEWER_COUNT');
}

async function sendFix(busIndex, sequence) {
  const device = devices[busIndex];
  const latitude = 52.26 + busIndex / 10_000 + sequence / 1_000_000;
  const recordedAt = new Date().toISOString();
  const response = await fetch(`http://127.0.0.1:${receiver.address().port}/tracking/v2/location`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      authorization: `Bearer ${device.accessToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      p_tracking_token: device.trackingToken,
      p_device_credential: device.deviceCredential,
      p_event_id: randomUUID(),
      p_sequence: sequence,
      p_recorded_at: recordedAt,
      p_latitude: latitude,
      p_longitude: -113.81,
      p_accuracy_m: 5,
      p_heading_deg: null,
      p_speed_mps: 5,
      p_battery_percent: 80,
      p_connectivity: 'cellular',
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = await response.json();
  if (response.status !== 200 || body?.accepted !== true)
    throw Error('RELAY_GPS_NOT_ACCEPTED');
  const acceptedAt = performance.now();
  const sent = { sequence, latitude, longitude: -113.81, recordedAt };
  sentPositions.set(busIndex, sent);
  return { ...sent, acceptedAt };
}

async function currentPosition(busIndex) {
  const { rows } = await db.query(
    `select c.latitude, c.longitude, c.recorded_at,
      s.last_sequence::text as sequence
     from public.driver_trip_current_locations c
     left join safebus_private.driver_tracking_state s on s.last_trip_id=c.driver_trip_id
     where c.driver_trip_id=$1
     order by s.last_sequence desc nulls last limit 1`,
    [fleet[busIndex].trip],
  );
  const row = rows[0];
  if (!row) throw Error('RELAY_POSITION_MISSING');
  return {
    sequence: Number(row.sequence),
    latitude: Number(row.latitude),
    longitude: Number(row.longitude),
    recordedAt: new Date(row.recorded_at).toISOString(),
  };
}

function sentPositionsForFleet() {
  const positions = {};
  for (let index = 0; index < plan.buses; index++)
    positions[fleet[index].topic] = sentPositions.get(index);
  return positions;
}

async function databasePositions() {
  const positions = {};
  for (let index = 0; index < plan.buses; index++)
    positions[fleet[index].topic] = await currentPosition(index);
  return positions;
}

function databaseMismatches(actual, expected) {
  const mismatches = [];
  for (const [topic, target] of Object.entries(expected)) {
    const observed = actual?.[topic];
    if (!observed) mismatches.push({ topic, reason: 'missing' });
    else if (observed.sequence !== target.sequence) mismatches.push({ topic, reason: 'sequence' });
    else if (observed.latitude !== target.latitude) mismatches.push({ topic, reason: 'latitude' });
    else if (observed.longitude !== target.longitude) mismatches.push({ topic, reason: 'longitude' });
  }
  return mismatches;
}

async function readFallback(viewer, signal) {
  const result = await viewer.client.rpc('get_guardian_bus_visibility_v2').abortSignal(signal);
  if (signal.aborted) throw Error('RELAY_FALLBACK_DEADLINE');
  if (result.error) throw Error('RELAY_FALLBACK_REJECTED');
  const row = Array.isArray(result.data)
    ? result.data.find((value) => value.bus_number === viewer.busNumber)
    : null;
  return row ?? null;
}

try {
  assertCapacityScope(scope);
  assertRecoveryCapacityCheckout(process.env.SAFEBUS_RELEASE_SHA);
  if (
    process.env.GITHUB_REF !== 'refs/heads/main' ||
    process.env.SAFEBUS_CAPACITY_CONFIRM !== RELAY_VIEWERS_PLAN.confirmation
  )
    throw Error('RELAY_VIEWER_WORKFLOW_REQUIRED');
  assertRecoveryAuthKeys(
    process.env.SAFEBUS_CAPACITY_AUTH_SECRET,
    process.env.SAFEBUS_CAPACITY_PUBLISHABLE_KEY,
  );
  const url = new URL(process.env.SAFEBUS_CAPACITY_DATABASE_URL);
  if (url.pathname !== '/postgres' || (url.port || '5432') !== '5432' || url.search || !url.password)
    throw Error('RELAY_VIEWER_DATABASE_REQUIRED');
  const binding = createEnvironmentBinding({
    environment: 'staging',
    databaseUrl: url.toString(),
    supabaseUrl: RECOVERY_AUTH_URL,
  });
  db = await connect('safebus-relay-viewers-control');
  connected = true;
  await assertEnvironmentIdentity(db, binding);
  if (
    !(await db.query("select pg_try_advisory_lock(hashtextextended('safebus-schema-deploy',0)) locked"))
      .rows[0].locked
  )
    throw Error('RELAY_VIEWER_DEPLOYMENT_BUSY');
  await capacityQuarantine(db);
  for (const table of [
    'auth.users',
    'auth.sessions',
    'cron.job',
    'vault.secrets',
    'storage.objects',
    'public.tenants',
  ])
    if ((await db.query(`select 1 from ${table} limit 1`)).rowCount)
      throw Error('RELAY_VIEWER_NONEMPTY_BASELINE');
  stage = 'relay-schema';
  const schema = await db.query(`select
    to_regprocedure('safebus_private.can_receive_bus_tracking(text)') is not null as can_receive,
    to_regprocedure('safebus_private.ingest_verified_driver_location_batch(jsonb)') is null as receiver_batch_absent,
    to_regclass('safebus_private.driver_tracking_state') is not null as tracking_state,
    to_regprocedure('public.get_guardian_bus_visibility_v2()') is not null as fallback_rpc`);
  const required = schema.rows[0];
  if (!required?.can_receive || !required?.receiver_batch_absent || !required?.tracking_state || !required?.fallback_rpc)
    throw Error('RELAY_VIEWER_SCHEMA_REQUIRED');
  schemaFingerprint = await calculateSchemaFingerprint(db);
  evidence.schemaFingerprint = schemaFingerprint;
  pool = new pg.Pool(poolConfig());
  pool.on('error', () => {});
  admin = createClient(RECOVERY_AUTH_URL, process.env.SAFEBUS_CAPACITY_AUTH_SECRET, options);
  checkedCapacityAuth(await admin.auth.admin.listUsers({ page: 1, perPage: 1 }));
  armed = true;
  for (let i = 0; i < 2; i++)
    await db.query("insert into public.tenants(id,name,type) values($1,$2,'demo')", [
      scope.tenantIds[i],
      `Capacity Load ${run} ${i + 1}`,
    ]);
  stage = 'accounts';
  for (let i = 0; i < scope.emails.length; i++) {
    assertRunning();
    const email = scope.emails[i];
    const password = `Ca9!${randomBytes(32).toString('base64url')}`;
    const user = checkedCapacityAuth(
      await admin.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        app_metadata: { safebus_capacity_run: run },
      }),
    ).user;
    if (!user?.id) throw Error('RELAY_VIEWER_AUTH_FAILED');
    const role = i < plan.buses ? 'driver' : 'guardian';
    const tenantIndex = i < plan.buses
    ? Number(i === plan.buses - 1)
    : Number((i - plan.buses) % plan.buses === plan.buses - 1);
    const tenant = scope.tenantIds[tenantIndex];
    await db.query(
      "insert into public.profiles(id,tenant_id,full_name,first_name,last_name,email,role,status) values($1,$2,'Capacity Synthetic','Capacity','Synthetic',$3,$4,'active')",
      [user.id, tenant, email, role],
    );
    accounts.push({
      id: user.id,
      email,
      password,
      tenant,
      client: createClient(RECOVERY_AUTH_URL, process.env.SAFEBUS_CAPACITY_PUBLISHABLE_KEY, {
        ...options,
        global: { fetch: safeFetch },
      }),
    });
  }
  for (let i = 0; i < 2; i++)
    await seedCapacityTenant(db, scope, i, accounts[i].id);
  stage = 'fixtures';
  for (let i = 0; i < plan.buses; i++) {
    fleet.push(await seedCapacityBus(db, accounts[i].tenant, accounts[i].id, i));
    devices.push(await seedCapacityNativeDevice(db, fleet[i], accounts[i]));
  }
  for (let i = 0; i < plan.viewers; i++) {
    const { busIndex, riderIndex } = relayViewerPlacement(i, plan.buses);
    const account = accounts[plan.buses + i];
    const fixture = await seedCapacityGuardian(
      db,
      fleet[busIndex],
      account,
      riderIndex,
    );
    guardians.push({
      ...fixture,
      busIndex,
      busNumber: fleet[busIndex].busNumber,
      topic: fleet[busIndex].topic,
      client: account.client,
      token: null,
    });
  }
  const outsider = accounts.at(-1);
  await db.query(
    "insert into public.guardians(tenant_id,profile_id,full_name,first_name,last_name,email) values($1,$2,'Capacity Unlinked','Capacity','Unlinked',$3)",
    [outsider.tenant, outsider.id, outsider.email],
  );
  stage = 'cleanup-rehearsal';
  await cleanupCapacity(db, scope, true);
  phase('fixtures-and-cleanup-rehearsal');
  stage = 'recovery-setup';
  await capacityQuarantine(db);
  await installRecoveryGpsBatchFunction(db);
  batchFunctionInstalled = true;
  await installRecoveryTrackingNotifyTrigger(db);
  notifyTriggerInstalled = true;
  evidence.recoverySetup = {
    gpsBatchFunction: 'installed',
    notificationTrigger: 'installed',
    manualNotifications: false,
  };
  phase('gps-batch-and-notification-trigger-installed');
  stage = 'sign-in';
  const login = createCapacityLogin({
    signal: stop.signal,
    minimumIntervalMs: 2_100,
    onRetry: ({ backoffMs }) => {
      evidence.authSetup ??= { rateLimitRetries: 0, retryWaitMs: 0 };
      evidence.authSetup.rateLimitRetries++;
      evidence.authSetup.retryWaitMs += backoffMs;
    },
  });
  const preflight = relayPreflightIndices(plan, accounts.length);
  const signInProgress = { preflight, signedIn: [], remainingStarted: false };
  evidence.signInProgress = signInProgress;
  const signInAccount = async (index) => {
    assertRunning();
    const account = accounts[index];
    const session = await login(() =>
      account.client.auth.signInWithPassword({ email: account.email, password: account.password }),
    );
    if (session.user?.id !== account.id || !session.session?.access_token)
      throw Error('RELAY_VIEWER_LOGIN_MISMATCH');
    account.token = session.session.access_token;
    account.expiresAt = session.session.expires_at * 1000;
    bindRelayAccountToken(index, account.token, devices, guardians);
    const claims = relaySessionClaims(session.session, RECOVERY_AUTH_URL + '/auth/v1');
    if (!claims) throw Error('RELAY_VIEWER_LOGIN_CLAIMS');
    trustedRelayClaims.set(account.token, claims);
    signInProgress.signedIn.push(index);
  };

  await signInRelayAccounts({
    accounts,
    preflight,
    signIn: signInAccount,
    onRemainingStart: () => {
      signInProgress.remainingStarted = true;
    },
    beforeRemaining: async () => {
      stage = 'relay-auth';
      const issuer = RECOVERY_AUTH_URL + '/auth/v1';
      const keys = await loadSupabaseJwks({ issuer }).catch(() => []);
      evidence.authSetup = { ...(evidence.authSetup ?? {}), jwksKeys: keys.length };
      relayVerify = createCachedClaimsVerifier({
        verify: createRelayClaimsVerifier({
          remote: createSupabaseClaimsVerifier({ auth: admin.auth, issuer, keys }),
          trusted: trustedRelayClaims,
        }),
      });

      stage = 'receiver';
      receiverPool = new pg.Pool({
        ...poolConfig(),
        max: 4,
        application_name: 'safebus-recovery-gps-receiver',
      });
      receiverPool.on('error', () => {});
      gpsBatcher = createDirectGpsBatcher({
        verify: relayVerify,
        write: createDirectBatchWriter({ pool: receiverPool }),
        batchSize: 50,
        maxWaitMs: 50,
        maxInFlight: 4,
        maxPending: 500,
      });
      receiver = createDirectGpsServer({ batcher: gpsBatcher });
      await new Promise((resolve, reject) => {
        receiver.once('error', reject);
        receiver.listen(0, '127.0.0.1', resolve);
      });
      phase('gps-receiver-listening');

      stage = 'initial-gps';
      await sendFix(0, 1);
      stage = 'relay';
      relay = await startRelay();
      stage = 'relay-probe';
      const linkedProbe = await probeViewer(guardians[0]);
      const unlinkedProbe = await probeViewer({ topic: guardians[0].topic, token: outsider.token });
      const linkedSnapshot = Number.isSafeInteger(linkedProbe.event?.data?.sequence) &&
        linkedProbe.event.data.sequence >= 1;
      evidence.relayProbe = {
        linkedStatus: linkedProbe.status,
        linkedSnapshot,
        unlinkedStatus: unlinkedProbe.status,
        diagnostics: relay.server.diagnostics(),
      };
      if (linkedProbe.status !== 200 || !linkedSnapshot) {
        const error = Error('RELAY_VIEWER_PROBE_LINKED');
        error.status = linkedProbe.status;
        throw error;
      }
      if (unlinkedProbe.status !== 403) {
        const error = Error('RELAY_VIEWER_PROBE_UNLINKED');
        error.status = unlinkedProbe.status;
        throw error;
      }
      phase('relay-preflight-passed');
    },
  });

  stage = 'sign-in';
  const window = summarizeCapacitySessionWindow(accounts, 20 * 60 * 1000);
  evidence.authSetup = {
    ...(evidence.authSetup ?? {}),
    sessionWindow: window,
    legacySymmetricSessions: [...trustedRelayClaims.keys()].some(
      (token) => decodeRelayJwt(token)?.header?.alg?.startsWith('HS'),
    ),
  };
  if (!window.passed) throw Error('RELAY_VIEWER_AUTH_SESSION_WINDOW');
  phase('synthetic-accounts-signed-in');

  stage = 'initial-gps';
  await Promise.all(
    Array.from({ length: plan.buses - 1 }, (_, index) => sendFix(index + 1, 1)),
  );
  stage = 'relay';
  await openViewers();
  await waitFor(
    () => viewers.every((viewer) => viewer.last?.sequence >= 1),
    10_000,
    'initial relay snapshots',
  );
  phase('relay-and-viewers-connected');

  stage = 'gps-round-2';
  const round2 = await Promise.all(
    Array.from({ length: plan.buses }, (_, index) => sendFix(index, 2)),
  );
  await waitFor(
    () => viewers.every((viewer) => viewer.last?.sequence >= 2),
    10_000,
    'round two delivery',
  );
  const delays = [];
  for (const viewer of viewers) {
    const event = viewer.events.find((value) => value.sequence === 2);
    if (event) delays.push(event.receivedAt - round2[viewer.busIndex].acceptedAt);
  }
  evidence.mapUpdateDelayMs = delayPercentiles(delays);
  if (evidence.mapUpdateDelayMs.count !== plan.viewers)
    throw Error('RELAY_VIEWER_DELIVERY_LOSS');

  stage = 'gps-round-3';
  await Promise.all(Array.from({ length: plan.buses }, (_, index) => sendFix(index, 3)));
  await waitFor(
    () => viewers.every((viewer) => viewer.last?.sequence >= 3),
    10_000,
    'round three delivery',
  );
  const expectedBeforeRestart = sentPositionsForFleet();
  const databaseBeforeRestart = await databasePositions();
  evidence.finalSentPositionsBeforeRestart = expectedBeforeRestart;
  evidence.finalDatabasePositionsBeforeRestart = databaseBeforeRestart;
  evidence.finalDatabaseMismatchesBeforeRestart = databaseMismatches(
    databaseBeforeRestart,
    expectedBeforeRestart,
  );
  evidence.finalPositionMismatchesBeforeRestart = relayViewerMismatches(
    viewers,
    expectedBeforeRestart,
  );
  if (evidence.finalDatabaseMismatchesBeforeRestart.length ||
      evidence.finalPositionMismatchesBeforeRestart.length)
    throw Error('RELAY_FINAL_POSITION_MISMATCH');

  stage = 'relay-interruption';
  await stopRelay(relay);
  relay = null;
  const interrupted = await sendFix(0, 4);
  const fallbackStarted = performance.now();
  const settingsResponse = await safeFetch(`${RECOVERY_AUTH_URL}/auth/v1/settings`, {
    headers: { apikey: process.env.SAFEBUS_CAPACITY_PUBLISHABLE_KEY },
  });
  if (!settingsResponse.ok) throw Error('RELAY_FALLBACK_AUTH_SETTINGS_FAILED');
  const settings = await settingsResponse.json();
  let fallback = null;
  let fallbackPolls = 0;
  let fallbackObservedAt;
  await withRecoveryRelayFallbackApi(db, settings, async () => {
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(20_000)]);
    for (let i = 0; i < 40; i++) {
      assertRunning();
      fallbackPolls++;
      fallback = await readFallback(guardians[0], signal);
      if (fallback && Date.parse(fallback.location_recorded_at) >= Date.parse(interrupted.recordedAt))
        break;
      await delay(250, undefined, { signal });
    }
    fallbackObservedAt = performance.now();
  });
  evidence.fallback = {
    polls: fallbackPolls,
    delayMs: fallbackObservedAt - fallbackStarted,
    matched: Boolean(
      fallback &&
        Date.parse(fallback.location_recorded_at) >= Date.parse(interrupted.recordedAt) &&
        fallback.location_state === 'fresh',
    ),
  };
  if (!evidence.fallback.matched) throw Error('RELAY_FALLBACK_LOST');
  relay = await startRelay();
  stage = 'relay-restart';
  await openViewers();
  await waitFor(
    () => viewers.every((viewer) => viewer.last?.sequence >= (viewer.busIndex === 0 ? 4 : 3)),
    20_000,
    'restart catch-up',
  );
  evidence.restartCatchUpMs = performance.now() - fallbackStarted;
  const expectedAfterRestart = sentPositionsForFleet();
  const databaseAfterRestart = await databasePositions();
  evidence.finalSentPositionsAfterRestart = expectedAfterRestart;
  evidence.finalDatabasePositionsAfterRestart = databaseAfterRestart;
  evidence.finalDatabaseMismatchesAfterRestart = databaseMismatches(
    databaseAfterRestart,
    expectedAfterRestart,
  );
  evidence.finalPositionMismatchesAfterRestart = relayViewerMismatches(
    viewers,
    expectedAfterRestart,
  );
  if (evidence.finalDatabaseMismatchesAfterRestart.length ||
      evidence.finalPositionMismatchesAfterRestart.length)
    throw Error('RELAY_RESTART_POSITION_MISMATCH');

  stage = 'revocation';
  const revoked = viewers.find((viewer) => viewer.busIndex === plan.buses - 1);
  await db.query(
    "update public.student_guardians set status='revoked' where guardian_id=$1 and student_id=$2",
    [revoked.guardian, revoked.student],
  );
  await delay(6_000, undefined, { signal: stop.signal });
  await sendFix(plan.buses - 1, 5);
  await waitFor(
    () =>
      viewers
        .filter((viewer) => viewer.busIndex === plan.buses - 1 && viewer !== revoked)
        .every((viewer) => viewer.last?.sequence >= 5),
    10_000,
    'revocation peers delivery',
  );
  await delay(1_000, undefined, { signal: stop.signal });
  evidence.revokedViewer = {
    stopped: revoked.fallbacks.includes('unauthorized'),
    laterSequence: revoked.last?.sequence ?? null,
  };
  if (!evidence.revokedViewer.stopped || (revoked.last?.sequence ?? 0) >= 5)
    throw Error('RELAY_REVOCATION_FAILED');
  const expectedFinal = sentPositionsForFleet();
  const databaseFinal = await databasePositions();
  evidence.finalSentPositions = expectedFinal;
  evidence.finalDatabasePositions = databaseFinal;
  evidence.finalDatabaseMismatches = databaseMismatches(databaseFinal, expectedFinal);
  evidence.finalPositionMismatches = relayViewerMismatches(
    viewers.filter((viewer) => viewer !== revoked),
    expectedFinal,
  );
  if (evidence.finalDatabaseMismatches.length || evidence.finalPositionMismatches.length)
    throw Error('RELAY_FINAL_REVOCATION_POSITION_MISMATCH');
  evidence.peakViewers = Math.max(evidence.peakViewers, viewers.filter((viewer) => viewer.connected).length);
  evidence.relayDiagnostics = relay.server.diagnostics();
  evidence.completed = true;
  phase('relay-viewers-complete');
} catch (error) {
  evidence.failedStage = stage;
  evidence.failureCode = deadlineReached ? 'RELAY_VIEWER_DEADLINE' : safeCode(error);
  if (Number.isInteger(error.status)) evidence.failureStatus = error.status;
  if (relay?.server) evidence.relayDiagnostics = relay.server.diagnostics();
  if (/^[a-z_][a-z0-9_]{0,79}$/.test(error.constraint ?? ''))
    evidence.failedConstraint = error.constraint;
  process.exitCode = 1;
  console.error(`Recovery relay viewers stopped at stage=${stage}; code=${evidence.failureCode}; provider details omitted.`);
} finally {
  stop.abort();
  clearTimeout(deadline);
  await stopRelay(relay);
  if (gpsBatcher) gpsBatcher.close();
  if (receiver) await new Promise((resolve) => receiver.close(() => resolve())).catch(() => {});
  if (receiverPool) await receiverPool.end().catch(() => {});
  if (pool) await pool.end().catch(() => {});
  await disconnectCapacityClients(accounts);
  if (connected && (notifyTriggerInstalled || batchFunctionInstalled)) {
    try {
      await capacityQuarantine(db);
      if (notifyTriggerInstalled) {
        await restoreRecoveryTrackingNotifyTrigger(db);
        notifyTriggerInstalled = false;
        evidence.notificationTriggerRestored = true;
      }
      if (batchFunctionInstalled) {
        await restoreRecoveryGpsBatchFunction(db);
        batchFunctionInstalled = false;
        evidence.gpsBatchFunctionRestored = true;
      }
    } catch (error) {
      evidence.recoveryRestoreFailure = safeCode(error);
      process.exitCode = 1;
      console.error(`Recovery relay restore stopped; code=${safeCode(error)}; inspect before rerun.`);
    }
  }
  if (connected && armed) {
    try {
      await quarantineCapacity(db);
      await cleanupCapacity(db, scope);
      const owned = (
        await db.query(
          "select id from auth.users where raw_app_meta_data->>'safebus_capacity_run'=$1 and email=any($2::text[])",
          [run, scope.emails],
        )
      ).rows;
      for (const account of owned) checkedCapacityAuth(await admin.auth.admin.deleteUser(account.id));
      if ((await db.query('select 1 from auth.users limit 1')).rowCount ||
          (await db.query('select 1 from auth.sessions limit 1')).rowCount)
        throw Error('RELAY_VIEWER_AUTH_CLEANUP');
      await capacityQuarantine(db);
      if ((await calculateSchemaFingerprint(db)) !== schemaFingerprint)
        throw Error('RELAY_VIEWER_SCHEMA_CHANGED');
      evidence.cleanupVerified = true;
    } catch (error) {
      evidence.cleanupFailure = safeCode(error);
      process.exitCode = 1;
      console.error(`Recovery relay cleanup stopped; code=${safeCode(error)}; inspect before rerun.`);
    }
  }
  if (db) await db.end().catch(() => {});
  evidence.finishedAt = new Date().toISOString();
  await fs.mkdir('.safebus-release/recovery-capacity', { recursive: true });
  // CodeQL false positive: evidence contains bounded synthetic counters and
  // statuses; provider payloads, tokens and personal data are never copied.
  await fs.writeFile(
    '.safebus-release/recovery-capacity/evidence.json',
    // codeql[js/http-to-file-access]
    JSON.stringify(evidence, null, 2),
  );
}
