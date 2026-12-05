// Synthetic rehearsal for cron.job_run_details cleanup. PGlite is PostgreSQL 18
// in WASM, so these timings show relative batch behavior, not hosted latency.
import { performance } from 'node:perf_hooks';
import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs/promises';
import {
  createCronHistoryFixture,
  eligibleCronHistoryRows,
  pruneCronHistoryUntilDone,
  readCronHistoryCounts,
  tableBytes,
} from './lib/cron-history-rehearsal.mjs';

const migration = await fs.readFile(
  'supabase/migrations/pending/20261130140000_cron_history_bounded_cleanup.sql',
  'utf8',
);
const db = new PGlite();
await createCronHistoryFixture(db);
const before = await readCronHistoryCounts(db);
const bytesBefore = await tableBytes(db);
await db.exec(migration);

const firstStarted = performance.now();
const firstPass = await pruneCronHistoryUntilDone(db);
const firstPassMs = performance.now() - firstStarted;
const after = await readCronHistoryCounts(db);
const bytesAfterDelete = await tableBytes(db);

// New rows arrive after the first sweep. The next sweep must clear the old
// push rows, keep the recent rows, and advance the cursor from its saved end.
const next =
  Number(
    (await db.query('select coalesce(max(runid),0)::bigint n from cron.job_run_details')).rows[0].n,
  ) + 1;
await db.query(
  `insert into cron.job_run_details(runid,jobid,status,end_time)
   select $1 + g - 1, (select jobid from cron.job where jobname='safebus-push-notification-dispatcher'),
     'succeeded', now()-interval '8 days'
   from generate_series(1,5000) g`,
  [next],
);
await db.query(
  `insert into cron.job_run_details(runid,jobid,status,end_time)
   select $1 + g - 1, (select jobid from cron.job where jobname='safebus-push-notification-dispatcher'),
     'succeeded', now()-interval '1 hour'
   from generate_series(1,5000) g`,
  [next + 5000],
);
const inserted = {
  oldPush: 5000,
  recentPush: 5000,
  eligibleBeforeSweep: await eligibleCronHistoryRows(db),
};
const keepUpStarted = performance.now();
const keepUp = await pruneCronHistoryUntilDone(db);
const keepUpMs = performance.now() - keepUpStarted;
const afterKeepUp = await readCronHistoryCounts(db);

await db.exec('vacuum full cron.job_run_details');
const bytesAfterVacuum = await tableBytes(db);
const deleted = firstPass.deleted + keepUp.deleted;
const elapsedSeconds = (firstPassMs + keepUpMs) / 1000;
const rowsPerSecond = Math.round(deleted / elapsedSeconds);
console.log(
  JSON.stringify(
    {
      engine: 'PGlite PostgreSQL 18 (WASM)',
      retention: { pushDispatcherHours: 168, trackingHours: 48 },
      counts: { before, after, afterKeepUp, inserted },
      cleanup: {
        firstPass: { ...firstPass, elapsedMs: Math.round(firstPassMs) },
        keepUp: { ...keepUp, elapsedMs: Math.round(keepUpMs) },
        rowsPerSecond,
        productionGenerationRowsPerSecond: { current: 2, historicalSixteenShard: 17 },
        headroom: {
          current: Math.round(rowsPerSecond / 2),
          historicalSixteenShard: Math.round(rowsPerSecond / 17),
        },
      },
      bytes: {
        before: bytesBefore,
        afterDelete: bytesAfterDelete,
        afterVacuum: bytesAfterVacuum,
      },
      note: 'DELETE leaves the table file size unchanged; VACUUM FULL returns pages.',
    },
    null,
    2,
  ),
);
await db.close();
