import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  createCronHistoryFixture,
  eligibleCronHistoryRows,
  pruneCronHistory,
  pruneCronHistoryUntilDone,
  readCronHistoryCounts,
  tableBytes,
} from '../../scripts/lib/cron-history-rehearsal.mjs';

const migrationPath = 'supabase/migrations/pending/20261130140000_cron_history_bounded_cleanup.sql';
const sql = await fs.readFile(migrationPath, 'utf8');
const config = JSON.parse(
  await fs.readFile('config/pending/cron-history-bounded-cleanup.json', 'utf8'),
);
// Git may check out the reviewed migration with CRLF on Windows. The protected
// release hashes normalized SQL, so the test must compare the same bytes.
const migrationSha = createHash('sha256').update(sql.replaceAll('\r', '')).digest('hex');
const oldCommand = `
  set local statement_timeout = '8s';
  set local lock_timeout = '100ms';
  select safebus_private.prune_tracking_worker_history();
`;
const oldHash = createHash('md5').update(oldCommand.replaceAll('\r', '')).digest('hex');

async function fixture(t, options = {}) {
  const db = new PGlite();
  t.after(() => db.close());
  await createCronHistoryFixture(db, {
    pushOld: 1200,
    pushRecent: 300,
    pushRecentHour: 100,
    trackingOld: 600,
    trackingRecent: 100,
    unrelatedOld: 200,
    ...options,
  });
  return db;
}

test('migration is exact, bounded to 500 rows, and preserves recent, running and unrelated runs', async (t) => {
  assert.equal(migrationSha, config.migrationSha256);
  assert.equal(config.batchRows, 500);
  assert.equal(config.scheduleAfter, '2 seconds');
  assert.deepEqual(config.retentionHours, { tracking: 48, pushDispatcher: 168 });
  assert.equal(
    createHash('md5').update(config.jobs[0].restoreCommand.replaceAll('\r', '')).digest('hex'),
    config.jobs[0].before.command_md5,
  );
  assert.match(
    await fs.readFile('.github/workflows/release-operational-fix.yml', 'utf8'),
    /cron_history_storage/,
  );
  assert.match(
    await fs.readFile('scripts/release-operational-fix.mjs', 'utf8'),
    /cron_history_storage/,
  );
  const db = await fixture(t);
  assert.equal(oldHash, 'b3af6d0df7a9ca40b8bfb025adadb7c8');
  await db.exec(sql);
  assert.equal(
    (
      await db.query(
        "select md5(replace(pg_get_functiondef('safebus_private.prune_tracking_worker_history()'::regprocedure),chr(13),'')) md5",
      )
    ).rows[0].md5,
    config.functions[0].after.md5,
  );
  const definition = (
    await db.query(
      "select prosrc from pg_proc where oid='safebus_private.prune_tracking_worker_history()'::regprocedure",
    )
  ).rows[0].prosrc;
  assert.match(definition, /limit 500/);
  assert.match(definition, /safebus-shared-tracking-15/);
  assert.match(definition, /safebus-push-notification-dispatcher/);
  assert.match(definition, /interval '7 days'/);
  const job = (
    await db.query(
      "select schedule,command from cron.job where jobname='safebus-tracking-invalidation-history'",
    )
  ).rows[0];
  assert.equal(job.schedule, '2 seconds');
  assert.match(job.command, /statement_timeout = '2s'/);

  assert.deepEqual(await readCronHistoryCounts(db), {
    push_old: 1200,
    push_kept: 400,
    push_running: 1,
    tracking_old: 600,
    tracking_kept: 100,
    tracking_running: 1,
    unrelated: 200,
    shared_tracking: 0,
    total: 2502,
  });

  const result = await pruneCronHistoryUntilDone(db);
  assert.equal(result.deleted, 1800);
  assert.deepEqual(await readCronHistoryCounts(db), {
    push_old: 0,
    push_kept: 400,
    push_running: 1,
    tracking_old: 0,
    tracking_kept: 100,
    tracking_running: 1,
    unrelated: 200,
    shared_tracking: 0,
    total: 702,
  });
  assert.equal(await eligibleCronHistoryRows(db), 0);
});

test('a later sweep keeps up with new old and recent push rows', async (t) => {
  const db = await fixture(t, {
    pushOld: 500,
    pushRecent: 100,
    pushRecentHour: 0,
    trackingOld: 0,
    trackingRecent: 0,
    unrelatedOld: 0,
  });
  await db.exec(sql);
  assert.equal((await pruneCronHistoryUntilDone(db)).deleted, 500);
  const next =
    Number(
      (await db.query('select coalesce(max(runid),0)::bigint n from cron.job_run_details')).rows[0]
        .n,
    ) + 1;
  await db.query(
    `insert into cron.job_run_details(runid,jobid,status,end_time)
     select $1 + g - 1, (select jobid from cron.job where jobname='safebus-push-notification-dispatcher'),
       'succeeded', now()-interval '8 days'
     from generate_series(1,700) g`,
    [next],
  );
  await db.query(
    `insert into cron.job_run_details(runid,jobid,status,end_time)
     select $1 + g - 1, (select jobid from cron.job where jobname='safebus-push-notification-dispatcher'),
       'succeeded', now()-interval '1 hour'
     from generate_series(1,300) g`,
    [next + 700],
  );
  assert.equal(await eligibleCronHistoryRows(db), 700);
  const result = await pruneCronHistoryUntilDone(db);
  assert.equal(result.deleted, 700);
  const counts = await readCronHistoryCounts(db);
  assert.equal(counts.push_old, 0);
  assert.equal(counts.push_kept, 400);
  assert.equal(counts.push_running, 1);
  assert.equal(await eligibleCronHistoryRows(db), 0);
});

test('cursor advances through unrelated rows so one job cannot stall cleanup', async (t) => {
  const db = await fixture(t, {
    pushOld: 0,
    pushRecent: 0,
    pushRecentHour: 0,
    trackingOld: 0,
    trackingRecent: 0,
    unrelatedOld: 600,
  });
  await db.exec(sql);
  const first = await pruneCronHistory(db);
  assert.equal(first.deleted, 0);
  const counts = await readCronHistoryCounts(db);
  assert.equal(counts.unrelated, 600);
  assert.equal(await eligibleCronHistoryRows(db), 0);
});

test('deleting rows alone does not return disk; vacuum full is the separate reclaim step', async (t) => {
  const db = await fixture(t, {
    pushOld: 0,
    pushRecent: 0,
    pushRecentHour: 0,
    trackingOld: 30000,
    trackingRecent: 0,
    unrelatedOld: 0,
  });
  await db.exec(sql);
  const before = await tableBytes(db);
  await pruneCronHistoryUntilDone(db);
  const afterDelete = await tableBytes(db);
  assert.ok(afterDelete >= before, 'DELETE does not shrink the table file');
  await db.exec('vacuum full cron.job_run_details');
  const afterVacuum = await tableBytes(db);
  assert.ok(afterVacuum < afterDelete, 'VACUUM FULL returns the freed pages');
});
