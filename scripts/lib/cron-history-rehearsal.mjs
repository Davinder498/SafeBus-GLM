import { performance } from 'node:perf_hooks';

const JOB_IDS = Object.freeze({
  push: 1,
  history: 2,
  shared: 3,
  unrelated: 99,
});

const OLD_HISTORY_COMMAND = `
  set local statement_timeout = '8s';
  set local lock_timeout = '100ms';
  select safebus_private.prune_tracking_worker_history();
`;

export async function createCronHistoryFixture(
  db,
  {
    pushOld = 120_000,
    pushRecent = 20_000,
    pushRecentHour = 5_000,
    trackingOld = 60_000,
    trackingRecent = 10_000,
    unrelatedOld = 10_000,
  } = {},
) {
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema cron;
    create schema safebus_private;
    create table cron.job(
      jobid bigint primary key, jobname text unique not null, schedule text not null,
      command text not null, username text not null default current_user,
      active boolean not null default true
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
      job_id bigint, schedule text default null, command text default null,
      active boolean default null
    ) returns void language sql as $$
      update cron.job
      set schedule = coalesce($2, cron.job.schedule),
          command = coalesce($3, cron.job.command),
          active = coalesce($4, cron.job.active)
      where jobid = $1
    $$;
  `);
  await db.query(
    `insert into cron.job(jobid,jobname,schedule,command) values
      ($1,'safebus-push-notification-dispatcher','20 seconds','select 1'),
      ($2,'safebus-tracking-invalidation-history','* * * * *',$4),
      ($3,'safebus-shared-tracking-00','1 second','select 1'),
      ($5,'unrelated','* * * * *','select 1')`,
    [JOB_IDS.push, JOB_IDS.history, JOB_IDS.shared, OLD_HISTORY_COMMAND, JOB_IDS.unrelated],
  );
  let next = 1;
  const insert = async (jobid, count, age) => {
    if (count <= 0) return;
    await db.query(
      `insert into cron.job_run_details(runid,jobid,status,end_time)
       select $1 + g - 1, $2, 'succeeded', now() - $3::interval
       from generate_series(1,$4) g`,
      [next, jobid, age, count],
    );
    next += count;
  };
  await insert(JOB_IDS.push, pushOld, '8 days');
  await insert(JOB_IDS.push, pushRecent, '6 days');
  await insert(JOB_IDS.push, pushRecentHour, '1 hour');
  await insert(JOB_IDS.history, trackingOld, '3 days');
  await insert(JOB_IDS.history, trackingRecent, '1 hour');
  await insert(JOB_IDS.unrelated, unrelatedOld, '30 days');
  await db.query(
    `insert into cron.job_run_details(runid,jobid,status,end_time) values
      ($1,$3,'running',null),($2,$4,'running',null)`,
    [next, next + 1, JOB_IDS.push, JOB_IDS.history],
  );
  return { ...JOB_IDS, lastRunId: next + 1 };
}

export async function readCronHistoryCounts(db) {
  const { rows } = await db.query(
    `
    select
      count(*) filter (where d.jobid=$1 and d.end_time < now()-interval '7 days')::int push_old,
      count(*) filter (where d.jobid=$1 and d.end_time >= now()-interval '7 days')::int push_kept,
      count(*) filter (where d.jobid=$1 and d.end_time is null)::int push_running,
      count(*) filter (where d.jobid=$2 and d.end_time < now()-interval '48 hours')::int tracking_old,
      count(*) filter (where d.jobid=$2 and d.end_time >= now()-interval '48 hours')::int tracking_kept,
      count(*) filter (where d.jobid=$2 and d.end_time is null)::int tracking_running,
      count(*) filter (where d.jobid=$3)::int unrelated,
      count(*) filter (where d.jobid=$4)::int shared_tracking,
      count(*)::int total
    from cron.job_run_details d`,
    [JOB_IDS.push, JOB_IDS.history, JOB_IDS.unrelated, JOB_IDS.shared],
  );
  return rows[0];
}

export async function eligibleCronHistoryRows(db) {
  const { rows } = await db.query(
    `
    select count(*)::int n
    from cron.job_run_details d
    where d.end_time is not null
      and (
        (d.jobid=$1 and d.end_time < now()-interval '7 days')
        or (d.jobid in ($2,$3) and d.end_time < now()-interval '48 hours')
      )`,
    [JOB_IDS.push, JOB_IDS.history, JOB_IDS.shared],
  );
  return rows[0].n;
}

export async function pruneCronHistory(db) {
  const started = performance.now();
  const { rows } = await db.query('select safebus_private.prune_tracking_worker_history() n');
  return { deleted: rows[0].n, ms: performance.now() - started };
}

export async function pruneCronHistoryUntilDone(db, { maxCalls = 2000 } = {}) {
  const samples = [];
  let deleted = 0;
  let calls = 0;
  while ((await eligibleCronHistoryRows(db)) > 0) {
    if (calls >= maxCalls) throw new Error('Cron history cleanup did not converge.');
    const result = await pruneCronHistory(db);
    deleted += result.deleted;
    samples.push(result.ms);
    calls += 1;
  }
  samples.sort((a, b) => a - b);
  const percentile = (q) => samples[Math.min(samples.length - 1, Math.floor(samples.length * q))];
  return {
    calls,
    deleted,
    perCallMs: { p50: percentile(0.5), p95: percentile(0.95), max: samples.at(-1) },
  };
}

export async function tableBytes(db) {
  return Number(
    (await db.query("select pg_total_relation_size('cron.job_run_details') n")).rows[0].n,
  );
}
