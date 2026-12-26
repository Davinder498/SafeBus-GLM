import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { createCronHistoryFixture } from '../../scripts/lib/cron-history-rehearsal.mjs';
import {
  operationalRestoreSql,
  operationalSnapshot,
  verifyOperationalSnapshot,
} from '../../scripts/lib/operational-rollout.mjs';

const config = JSON.parse(await fs.readFile('config/pending/cron-history-retention.json', 'utf8'));
const previous = await fs.readFile(
  'supabase/migrations/pending/20261130140000_cron_history_bounded_cleanup.sql',
  'utf8',
);
const migration = await fs.readFile(config.migration, 'utf8');
const expiryCommand = 'SELECT safebus_private.expire_driver_tracking_positions()';

async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await createCronHistoryFixture(db, {
    pushOld: 0,
    pushRecent: 0,
    pushRecentHour: 0,
    trackingOld: 0,
    trackingRecent: 0,
    unrelatedOld: 0,
  });
  await db.exec(previous);
  await db.query(
    "insert into cron.job(jobid,jobname,schedule,command) values (4,'safebus-expire-tracking-positions','* * * * *',$1)",
    [expiryCommand],
  );
  return db;
}

async function rows(db) {
  return (
    await db.query('select runid::int,jobid::int,status from cron.job_run_details order by runid')
  ).rows;
}

test('reviewed baseline and rollback restore definitions, jobs and rows', async (t) => {
  assert.equal(
    createHash('sha256').update(migration.replaceAll('\r', '')).digest('hex'),
    config.migrationSha256,
  );
  assert.equal(config.batchRows, 500);
  assert.deepEqual(config.retentionHours, { tracking: 48, pushDispatcher: 168 });
  const db = await fixture(t);
  await db.exec(`
    insert into cron.job_run_details(runid,jobid,status,end_time)
      values (100,4,'succeeded',now()-interval '49 hours');
  `);
  const before = await operationalSnapshot(db, config);
  verifyOperationalSnapshot(before, config, 'before');
  const beforeRows = await rows(db);

  await db.exec('begin');
  await db.exec(migration);
  verifyOperationalSnapshot(await operationalSnapshot(db, config), config, 'after');
  assert.deepEqual(await rows(db), beforeRows, 'migration itself does not delete rows');
  assert.equal(
    (await db.query('select safebus_private.prune_tracking_worker_history() as deleted')).rows[0]
      .deleted,
    1,
  );
  await db.exec(operationalRestoreSql(before, config));
  verifyOperationalSnapshot(await operationalSnapshot(db, config), config, 'before');
  await db.exec('rollback');

  assert.deepEqual(await operationalSnapshot(db, config), before);
  assert.deepEqual(await rows(db), beforeRows);
});

test('sweeps only completed eligible known jobs, without deleting running, recent or orphan history', async (t) => {
  const db = await fixture(t);
  await db.exec(`
    insert into cron.job_run_details(runid,jobid,status,end_time) values
      (100,4,'succeeded',now()-interval '49 hours'),
      (101,4,'failed',now()-interval '49 hours'),
      (102,4,'succeeded',now()-interval '47 hours'),
      (103,4,'running',now()-interval '49 hours'),
      (104,4,'running',null),
      (105,999,'succeeded',now()-interval '30 days'),
      (106,99,'succeeded',now()-interval '30 days'),
      (107,1,'succeeded',now()-interval '8 days'),
      (108,1,'succeeded',now()-interval '6 days'),
      (109,2,'succeeded',now()-interval '49 hours'),
      (110,2,'failed',now()-interval '47 hours'),
      (111,4,null,now()-interval '49 hours');
  `);
  const before = await rows(db);
  await db.exec(migration);
  const result = (
    await db.query('select safebus_private.prune_tracking_worker_history() as deleted')
  ).rows[0];
  assert.equal(result.deleted, 4);
  const after = await rows(db);
  assert.deepEqual(
    after,
    before.filter((row) => ![100, 101, 107, 109].includes(row.runid)),
  );
  const cursor = (
    await db.query(
      'select last_runid::int,sweep_end::int from safebus_private.tracking_history_cursor',
    )
  ).rows[0];
  assert.deepEqual(cursor, { last_runid: 111, sweep_end: 111 });
});

test('cursor advances past 500 preserved rows and reaches eligible expiry history', async (t) => {
  const db = await fixture(t);
  await db.exec(`
    insert into cron.job_run_details(runid,jobid,status,end_time)
      select 100 + n, 999, 'succeeded', now()-interval '10 days'
      from generate_series(1,600) n;
    insert into cron.job_run_details(runid,jobid,status,end_time)
      values (701,4,'succeeded',now()-interval '49 hours');
  `);
  await db.exec(migration);
  const first = (
    await db.query('select safebus_private.prune_tracking_worker_history() as deleted')
  ).rows[0];
  assert.equal(first.deleted, 0);
  const cursor = (
    await db.query('select last_runid::int as last from safebus_private.tracking_history_cursor')
  ).rows[0];
  assert.equal(cursor.last, 598);
  const second = (
    await db.query('select safebus_private.prune_tracking_worker_history() as deleted')
  ).rows[0];
  assert.equal(second.deleted, 1);
  assert.equal((await rows(db)).filter((row) => row.jobid === 999).length, 600);
});

test('guard rejects drift in installed function, cleanup schedule, or expiry command', async (t) => {
  const db = await fixture(t);
  for (const change of [
    "update cron.job set schedule='1 minute' where jobid=2",
    "update cron.job set command='select 1' where jobid=4",
    "alter function safebus_private.prune_tracking_worker_history() set search_path='public'",
  ]) {
    await db.exec('begin');
    await db.exec(change);
    await assert.rejects(db.exec(migration), /baseline differs from the reviewed state/);
    await db.exec('rollback');
  }
});

test('expiry history is preserved if the expiry job is repurposed after installation', async (t) => {
  const db = await fixture(t);
  await db.exec(migration);
  await db.exec(`
    update cron.job set command = 'select 1' where jobid = 4;
    insert into cron.job_run_details(runid,jobid,status,end_time)
      values (100,4,'succeeded',now()-interval '49 hours');
  `);
  const result = (
    await db.query('select safebus_private.prune_tracking_worker_history() as deleted')
  ).rows[0];
  assert.equal(result.deleted, 0);
  assert.ok((await rows(db)).some((row) => row.runid === 100));
});

test('disposable compaction returns bytes and preserves remaining rows and indexes', async (t) => {
  const db = await fixture(t);
  const baseline = await rows(db);
  await db.exec('begin;' + migration + 'commit;');
  await db.exec(`
    insert into cron.job_run_details(runid,jobid,status,end_time)
    select 100+i,4,'succeeded',now()-interval '4 days' from generate_series(1,10000) i;
    insert into cron.job_run_details(runid,jobid,status,end_time)
    values (10101,4,'succeeded',now()), (10102,4,'running',null),
           (10103,99,'succeeded',now()-interval '30 days');
  `);
  const size = async () =>
    Number(
      (await db.query("select pg_total_relation_size('cron.job_run_details') as bytes")).rows[0]
        .bytes,
    );
  const indexes = async () =>
    (
      await db.query(
        "select indexdef from pg_indexes where schemaname='cron' and tablename='job_run_details' order by indexname",
      )
    ).rows;
  const initial = await size();
  const definitions = await indexes();
  const catalog = await operationalSnapshot(db, config);
  let removed = 0;
  for (let i = 0; i < 21; i++) {
    removed += (await db.query('select safebus_private.prune_tracking_worker_history() as removed'))
      .rows[0].removed;
  }
  assert.equal(removed, 10000);
  const remaining = await rows(db);
  assert.equal(remaining.length, baseline.length + 3);
  assert.deepEqual(remaining.slice(0, baseline.length), baseline);
  const allocated = await size();
  // PGlite fixture only. Production compaction is NOT a release step.
  await db.exec('vacuum full cron.job_run_details');
  const compact = await size();
  assert.ok(compact < allocated && compact < initial);
  assert.deepEqual(await rows(db), remaining);
  assert.deepEqual(await indexes(), definitions);
  assert.deepEqual(await operationalSnapshot(db, config), catalog);
  t.diagnostic(JSON.stringify({ initial, allocated, compact, removed, kept: remaining.length }));
});
