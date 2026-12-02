import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const migrationPath = 'supabase/migrations/pending/20261130140000_cron_history_bounded_cleanup.sql';
const sql = await fs.readFile(migrationPath, 'utf8');
const config = JSON.parse(
  await fs.readFile('config/pending/cron-history-bounded-cleanup.json', 'utf8'),
);
const migrationSha = createHash('sha256').update(sql).digest('hex');
const oldCommand = `
  set local statement_timeout = '8s';
  set local lock_timeout = '100ms';
  select safebus_private.prune_tracking_worker_history();
`;
const oldHash = createHash('md5').update(oldCommand.replaceAll('\r', '')).digest('hex');

async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema cron;
    create schema safebus_private;
    create table cron.job(
      jobid bigint primary key,
      jobname text unique not null,
      schedule text not null,
      command text not null,
      username text not null default current_user,
      active boolean not null default true
    );
    create table cron.job_run_details(
      runid bigint primary key,
      jobid bigint not null,
      status text,
      end_time timestamptz
    );
    create index job_run_details_jobid_idx on cron.job_run_details(jobid);
    create table safebus_private.tracking_history_cursor(
      singleton boolean primary key default true check (singleton),
      last_runid bigint not null default 0,
      sweep_end bigint not null default 0
    );
    insert into safebus_private.tracking_history_cursor(singleton) values (true);
    create function cron.alter_job(
      job_id bigint,
      schedule text default null,
      command text default null,
      active boolean default null
    ) returns void language sql as $$
      update cron.job
      set schedule = coalesce($2, cron.job.schedule),
          command = coalesce($3, cron.job.command),
          active = coalesce($4, cron.job.active)
      where jobid = $1
    $$;
  `);
  const names = [
    'safebus-tracking-invalidation-dispatcher',
    'safebus-tracking-invalidation-history',
    ...Array.from({ length: 16 }, (_, i) => `safebus-shared-tracking-${String(i).padStart(2, '0')}`),
  ];
  await db.query(
    `insert into cron.job(jobid,jobname,schedule,command,active)
     select g, ($1::text[])[g], case when g=2 then '* * * * *' else '1 second' end,
       case when g=2 then $2 else 'select 1' end, true
     from generate_series(1,18) g`,
    [names, oldCommand],
  );
  await db.query(
    `insert into cron.job(jobid,jobname,schedule,command,active)
     values (99,'unrelated','* * * * *','select 1',true)`,
  );
  return db;
}

async function count(db, where = 'true') {
  return (await db.query(`select count(*)::int n from cron.job_run_details where ${where}`)).rows[0].n;
}

async function prune(db) {
  return (await db.query('select safebus_private.prune_tracking_worker_history() n')).rows[0].n;
}

test('migration is exact, bounded to 500 rows, and preserves recent, running and unrelated runs', async (t) => {
  assert.equal(migrationSha, config.migrationSha256);
  assert.equal(config.batchRows, 500);
  assert.equal(config.scheduleAfter, '2 seconds');
  const db = await fixture(t);
  assert.equal(oldHash, 'b3af6d0df7a9ca40b8bfb025adadb7c8');
  await db.exec(sql);
  assert.match(
    (await db.query("select prosrc from pg_proc where oid='safebus_private.prune_tracking_worker_history()'::regprocedure")).rows[0].prosrc,
    /limit 500/,
  );
  assert.match(
    (await db.query("select prosrc from pg_proc where oid='safebus_private.prune_tracking_worker_history()'::regprocedure")).rows[0].prosrc,
    /safebus-shared-tracking-15/,
  );
  const job = (
    await db.query(
      "select schedule,command from cron.job where jobname='safebus-tracking-invalidation-history'",
    )
  ).rows[0];
  assert.equal(job.schedule, '2 seconds');
  assert.match(job.command, /statement_timeout = '2s'/);

  await db.exec(`
    insert into cron.job_run_details
    select g, (select jobid from cron.job where jobname='safebus-tracking-invalidation-dispatcher'),
      'succeeded', now()-interval '49 hours'
    from generate_series(1,1200) g;
    insert into cron.job_run_details values
      (2001,(select jobid from cron.job where jobname='safebus-tracking-invalidation-history'),'running',null),
      (2002,(select jobid from cron.job where jobname='safebus-tracking-invalidation-history'),'succeeded',now()),
      (2003,(select jobid from cron.job where jobname='unrelated'),'succeeded',now()-interval '49 hours');
  `);
  assert.deepEqual([await prune(db), await prune(db), await prune(db)], [500, 500, 200]);
  assert.equal(await count(db), 3);
  assert.equal(await count(db, 'end_time is null'), 1);
  assert.equal(await count(db, "jobid=(select jobid from cron.job where jobname='unrelated')"), 1);
});

test('cursor advances through unrelated rows so one job cannot stall cleanup', async (t) => {
  const db = await fixture(t);
  await db.exec(sql);
  await db.exec(`
    insert into cron.job_run_details
    select g, (select jobid from cron.job where jobname='unrelated'),
      'succeeded', now()-interval '49 hours'
    from generate_series(1,600) g;
    insert into cron.job_run_details
    select g, (select jobid from cron.job where jobname='safebus-shared-tracking-07'),
      'succeeded', now()-interval '49 hours'
    from generate_series(601,700) g;
  `);
  assert.equal(await prune(db), 0);
  assert.equal(await prune(db), 100);
  assert.equal(await count(db, 'runid<=600'), 600);
});

test('deleting rows alone does not return disk; vacuum full is the separate reclaim step', async (t) => {
  const db = await fixture(t);
  await db.exec(sql);
  await db.exec(`
    insert into cron.job_run_details
    select g, (select jobid from cron.job where jobname='safebus-shared-tracking-03'),
      'succeeded', now()-interval '49 hours'
    from generate_series(1,30000) g;
  `);
  const before = Number(
    (await db.query("select pg_total_relation_size('cron.job_run_details') n")).rows[0].n,
  );
  for (let i = 0; i < 60; i++) await prune(db);
  const afterDelete = Number(
    (await db.query("select pg_total_relation_size('cron.job_run_details') n")).rows[0].n,
  );
  assert.equal(afterDelete, before, 'DELETE keeps the table file size');
  await db.exec('vacuum full cron.job_run_details');
  const afterVacuum = Number(
    (await db.query("select pg_total_relation_size('cron.job_run_details') n")).rows[0].n,
  );
  assert.ok(afterVacuum < afterDelete, 'VACUUM FULL returns the freed pages');
});
