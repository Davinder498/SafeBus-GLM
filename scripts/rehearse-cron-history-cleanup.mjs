// Synthetic rehearsal for cron.job_run_details cleanup. PGlite is PostgreSQL 18
// in WASM, so these timings show relative batch behavior, not hosted latency.
import { performance } from 'node:perf_hooks';
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs/promises';

const rows = Number(process.env.ROWS ?? 200_000);
if (!Number.isInteger(rows) || rows < 10_000 || rows > 1_000_000)
  throw new Error('ROWS must be 10000..1000000');
const migration = await fs.readFile(
  'supabase/migrations/pending/20261130140000_cron_history_bounded_cleanup.sql',
  'utf8',
);
const db = new PGlite();
await db.exec(`
  create role anon;
  create role authenticated;
  create role service_role;
  create schema cron;
  create schema safebus_private;
  create table cron.job(
    jobid bigint primary key, jobname text unique, schedule text, command text,
    username text default current_user, active boolean default true
  );
  create table cron.job_run_details(
    runid bigint primary key, jobid bigint not null, status text, end_time timestamptz
  );
  create index job_run_details_jobid_idx on cron.job_run_details(jobid);
  create table safebus_private.tracking_history_cursor(
    singleton boolean primary key default true check (singleton),
    last_runid bigint not null default 0,
    sweep_end bigint not null default 0
  );
  insert into safebus_private.tracking_history_cursor(singleton) values (true);
  create function cron.alter_job(
    job_id bigint, schedule text default null, command text default null, active boolean default null
  ) returns void language sql as $$
    update cron.job set schedule=coalesce($2,cron.job.schedule),
      command=coalesce($3,cron.job.command), active=coalesce($4,cron.job.active)
    where jobid=$1
  $$;
  insert into cron.job(jobid,jobname,schedule,command) values
    (1,'safebus-tracking-invalidation-dispatcher','1 second','select 1'),
    (2,'safebus-tracking-invalidation-history','* * * * *',$$
  set local statement_timeout = '8s';
  set local lock_timeout = '100ms';
  select safebus_private.prune_tracking_worker_history();
$$),
    (3,'safebus-shared-tracking-00','1 second','select 1');
  insert into cron.job_run_details
  select g, case when g % 3 = 0 then 3 else 1 end,
    'succeeded', now()-interval '49 hours'
  from generate_series(1,${rows}) g;
`);

const size = async () =>
  Number((await db.query("select pg_total_relation_size('cron.job_run_details') n")).rows[0].n);
const count = async () =>
  Number((await db.query('select count(*)::int n from cron.job_run_details')).rows[0].n);
const time = async (label, fn) => {
  const samples = [];
  const start = performance.now();
  let calls = 0;
  while ((await count()) > 0) {
    const began = performance.now();
    await fn();
    samples.push(performance.now() - began);
    calls++;
    if (calls > 2000) throw new Error('cleanup did not converge');
  }
  samples.sort((a, b) => a - b);
  const p = (q) => samples[Math.min(samples.length - 1, Math.floor(samples.length * q))];
  return {
    label,
    rows: rows,
    calls,
    totalMs: Math.round(performance.now() - start),
    perCallMs: { p50: p(0.5), p95: p(0.95), max: samples.at(-1) },
  };
};

const before = await size();
await db.exec(`
  create or replace function safebus_private.prune_tracking_worker_history()
  returns integer language plpgsql security definer set search_path = ''
  as $function$
  declare
    v_deleted integer; v_last bigint; v_end bigint; v_next bigint;
    v_cutoff timestamptz := pg_catalog.statement_timestamp() - interval '48 hours';
  begin
    select last_runid, sweep_end into strict v_last, v_end
    from safebus_private.tracking_history_cursor where singleton for update;
    if v_last >= v_end then
      v_last := 0;
      select coalesce(max(runid), 0) into v_end from cron.job_run_details;
    end if;
    with batch as materialized (
      select d.runid, d.jobid, d.end_time from cron.job_run_details d
      where d.runid > v_last and d.runid <= v_end
      order by d.runid limit 5000
    ), removed as (
      delete from cron.job_run_details d using batch b
      where d.runid = b.runid and d.jobid = b.jobid
        and d.end_time < v_cutoff and b.end_time < v_cutoff
        and b.jobid in (select jobid from cron.job where jobname in
          ('safebus-tracking-invalidation-dispatcher','safebus-tracking-invalidation-history',
           'safebus-shared-tracking-00'))
      returning d.runid
    )
    select (select count(*)::integer from removed), coalesce(max(runid), v_end)
    into v_deleted, v_next from batch;
    update safebus_private.tracking_history_cursor
      set last_runid = v_next, sweep_end = v_end where singleton;
    return v_deleted;
  end;
  $function$;
`);
const old = await time('old-5000-row-batch', async () => {
  await db.query('select safebus_private.prune_tracking_worker_history()');
});
const afterDelete = await size();
await db.exec('truncate cron.job_run_details');
await db.exec('vacuum full cron.job_run_details');
const empty = await size();
await db.query(
  `insert into cron.job_run_details
   select g, case when g % 3 = 0 then 3 else 1 end, 'succeeded', now()-interval '49 hours'
   from generate_series(1,$1) g`,
  [rows],
);
await db.exec(
  "update safebus_private.tracking_history_cursor set last_runid=0,sweep_end=0 where singleton",
);
await db.exec(migration);
const newRun = await time('new-500-row-batch', async () => {
  await db.query('select safebus_private.prune_tracking_worker_history()');
});
const afterNewDelete = await size();
await db.exec('vacuum full cron.job_run_details');
const afterVacuum = await size();
console.log(
  JSON.stringify(
    {
      engine: 'PGlite PostgreSQL 18 (WASM)',
      rows,
      bytes: { before, afterDelete, empty, afterNewDelete, afterVacuum },
      old,
      new: newRun,
      note: 'DELETE leaves the table file size unchanged; VACUUM FULL returns pages.',
    },
    null,
    2,
  ),
);
await db.close();
