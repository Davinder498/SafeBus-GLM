// Production-shaped write benchmark on a local PostgreSQL instance. The
// function reproduces the current live write path (one mutable cursor, one
// current location row, two queue inserts) without the exact Supabase
// authorization and trigger graph. Label results accordingly.
import { performance } from 'node:perf_hooks';
import pg from 'pg';

const args = new Map();
for (let index = 2; index < process.argv.length; index += 1) {
  const [key, value] = process.argv[index].split('=');
  args.set(key.replace(/^--/, ''), value);
}
const devices = Number(args.get('devices') ?? 10000);
const targetPerSecond = Number(args.get('updates') ?? 2000);
const seconds = Number(args.get('seconds') ?? 30);
const connections = Number(args.get('connections') ?? 16);
const batch = Number(args.get('batch') ?? 10);
const burst = Number(args.get('burst') ?? 0);
const dsn = args.get('dsn') ?? 'postgresql://bench:bench@127.0.0.1:5432/safebus_bench';

const setup = `
  drop table if exists queue1, queue2, current, state, devices, trips cascade;
  create table trips(id int primary key, status text not null default 'active');
  create table devices(
    id int primary key,
    trip_id int unique not null references trips(id),
    last_seen timestamptz
  );
  create table state(
    device_id int primary key references devices(id),
    last_sequence bigint not null default 0
  );
  create table current(
    trip_id int primary key references trips(id),
    device_id int not null,
    latitude float8 not null,
    longitude float8 not null,
    recorded_at timestamptz not null
  );
  create table queue1(id bigserial primary key, trip_id int, payload jsonb);
  create table queue2(id bigserial primary key, trip_id int, payload jsonb);
  insert into trips(id) select generate_series(1, ${devices});
  insert into devices(id, trip_id, last_seen)
    select generate_series(1, ${devices}), generate_series(1, ${devices}), now();
  create or replace function bench_ingest(
    p_device int, p_seq bigint, p_lat float8, p_lng float8, p_at timestamptz
  ) returns void language plpgsql as $$
  declare v_trip int;
  begin
    select trip_id into v_trip from devices where id = p_device;
    insert into state(device_id) values (p_device) on conflict do nothing;
    update state set last_sequence = p_seq
      where device_id = p_device and last_sequence < p_seq;
    perform pg_advisory_xact_lock(hashtextextended('trip:' || v_trip, 0));
    insert into current(trip_id, device_id, latitude, longitude, recorded_at)
      values (v_trip, p_device, p_lat, p_lng, p_at)
      on conflict (trip_id) do update
        set latitude = excluded.latitude,
            longitude = excluded.longitude,
            recorded_at = excluded.recorded_at
        where current.recorded_at < excluded.recorded_at;
    update devices set last_seen = now() where id = p_device;
    insert into queue1(trip_id, payload) values (v_trip, jsonb_build_object('t', p_at));
    insert into queue2(trip_id, payload) values (v_trip, jsonb_build_object('t', p_at));
  end $$;
`;

const admin = new pg.Client({ connectionString: dsn });
await admin.connect();
await admin.query(setup);
await admin.end();

const pool = new pg.Pool({ connectionString: dsn, max: connections });
const sequences = new Array(devices + 1).fill(0);
const perDevice = new Map();
let issued = 0;
let acknowledged = 0;
let errors = 0;
const latencies = [];
const deadline = performance.now() + seconds * 1000;

function nextDevice() {
  const device = (issued % devices) + 1;
  issued += 1;
  sequences[device] += 1;
  return device;
}

async function worker() {
  const client = await pool.connect();
  const pending = [];
  try {
    while (burst > 0 ? issued < burst : performance.now() < deadline) {
      for (let index = 0; index < batch; index += 1) {
        const device = nextDevice();
        const sequence = sequences[device];
        pending.push({ device, sequence, at: new Date(Date.now() + sequence * 5) });
      }
      const started = performance.now();
      const values = pending
        .map(
          (item) =>
            `bench_ingest(${item.device}, ${item.sequence}, ${53.5 + item.device * 0.00001}, ${-113.5 - item.sequence * 0.000001}, '${item.at.toISOString()}'::timestamptz)`,
        )
        .join(', ');
      try {
        await client.query(`begin; select ${values}; commit;`);
        acknowledged += pending.length;
        latencies.push((performance.now() - started) / pending.length);
        for (const item of pending) perDevice.set(item.device, item.sequence);
      } catch {
        errors += pending.length;
        try {
          await client.query('rollback');
        } catch {
          // The connection is discarded below.
        }
        break;
      }
      pending.length = 0;
      if (burst > 0) continue;
      const targetPerWorker = targetPerSecond / connections;
      const elapsed = (performance.now() - started) / 1000;
      if (elapsed < batch / targetPerWorker)
        await new Promise((resolve) =>
          setTimeout(resolve, (batch / targetPerWorker - elapsed) * 1000),
        );
    }
  } finally {
    client.release();
  }
}

const started = performance.now();
await Promise.all(Array.from({ length: connections }, worker));
const elapsed = (performance.now() - started) / 1000;
latencies.sort((a, b) => a - b);
const percentile = (p) =>
  latencies.length === 0
    ? null
    : latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))];

const final = await pool.query(`
  select
    (select count(*) from current) as current_rows,
    (select count(*) from state) as state_rows,
    (select count(*) from queue1) as queue1_rows,
    (select count(*) from queue2) as queue2_rows,
    (select count(*) from current c join state s on s.device_id=c.device_id
      where s.last_sequence > 0) as reconciled
`);
await pool.end();

console.log(
  JSON.stringify(
    {
      mode: 'write-path-shape',
      devices,
      targetUpdatesPerSecond: targetPerSecond,
      connections,
      batch,
      seconds: Number(elapsed.toFixed(2)),
      burst: burst || null,
      issued,
      acknowledged,
      errors,
      achievedUpdatesPerSecond: Math.round(acknowledged / elapsed),
      firstAttemptRate: issued === 0 ? null : acknowledged / issued,
      perFixLatencyMs: {
        p50: percentile(0.5),
        p95: percentile(0.95),
        p99: percentile(0.99),
        max: latencies.at(-1) ?? null,
      },
      rows: final.rows[0],
      finalLatestPositionsCorrect:
        Number(final.rows[0].reconciled) === Number(final.rows[0].current_rows) &&
        Number(final.rows[0].current_rows) === devices,
    },
    null,
    2,
  ),
);
