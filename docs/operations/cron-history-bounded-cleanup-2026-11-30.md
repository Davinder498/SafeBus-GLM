# Cron history storage checkpoint — 2026-11-30

Status: prepared and locally rehearsed. No production write, schedule change,
deletion or vacuum has been applied.

## Reported production state

- Database size: 1.60 GiB.
- `cron.job_run_details`: 1.54 GiB.
- Raw GPS history table: already absent.
- The oldest 5,000 sampled production rows were all from
  `safebus-push-notification-dispatcher`.
- `cron.job_run_details` is owned by `supabase_admin`; the deployment role has
  DELETE but no CREATE privilege in the `cron` schema. Do not add an index or
  change provider-owned objects.

## Read-only diagnostic

`tests/rls/cron-history-readonly.sql` is the exact read-only query. It reports:

- total, running, recent (48-hour), older and seven-day-old rows;
- rows and age range by job;
- hourly completed-run counts for the last 24 hours;
- the cleanup cursor;
- the current cleanup job command and function definition;
- the plan for a 500-row primary-key batch.

It runs in `begin transaction read only`, uses a 20-second statement timeout and
ends in `rollback`. Hosted execution was not available from this workspace
because no production database credential is present. The reported 1.60 GiB /
1.54 GiB figures are the production evidence available for this checkpoint.

## Jobs that explain the rows

The observed schedule configuration contains:

- `safebus-push-notification-dispatcher`, every 20 seconds.
- `safebus-tracking-invalidation-dispatcher`, every second.
- `safebus-shared-tracking-00`, every second and active.
- `safebus-shared-tracking-01` through `15`, every second and inactive after the
  compact schedule.

Current growth is therefore about **2.05 rows/second = 177,120 rows/day**
including the push dispatcher. During the earlier sixteen-shard period, the
dispatcher plus sixteen shards produced about **17 rows/second = 1,468,800
rows/day**. At roughly 98 bytes/row, 1.54 GiB is consistent with about 16–17
million rows, or roughly 11–12 days at the sixteen-shard rate.

## Why the permitted cleanup times out and why push rows remain

The deployed function materializes **5,000 primary-key rows** and deletes the
eligible subset in one transaction. The job command allows 8 seconds. On a
1.54 GiB table with continuous inserts, a 5,000-row delete can exceed that
window. When it times out, the transaction rolls back and the cursor does not
advance, so the next minute retries the same range. Deletion therefore makes no
progress even though the batch size is bounded.

The earlier patch also filtered only tracking jobs. The push-dispatcher rows,
which dominate the oldest sample, were never eligible for deletion.

## Prepared change

`supabase/migrations/pending/20261130140000_cron_history_bounded_cleanup.sql`:

- keeps the existing `safebus_private.tracking_history_cursor`;
- materializes 500 primary-key rows per call;
- deletes completed push-dispatcher rows older than **7 days**;
- deletes completed tracking rows older than **48 hours** for the two
  invalidation jobs and the sixteen shared-tracking jobs;
- preserves running rows, recent rows, unrelated jobs, ACLs and indexes;
- advances over unrelated rows so one job cannot stall a sweep;
- changes only the cleanup job to a **2-second** schedule with a 2-second
  statement timeout and 100 ms lock timeout;
- does not create or alter an index in `cron`.

Retention rationale:

| Job family                                                  | Retention | Reason                                                                                                                                                                                    |
| ----------------------------------------------------------- | --------: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `safebus-push-notification-dispatcher`                      |    7 days | Oldest sampled rows; 20-second cadence. Notification terminal records keep their separate 90-day policy. Seven days covers a delivery incident without keeping months of scheduler noise. |
| Tracking dispatcher, invalidation history and shared shards |  48 hours | Operational restart/ETA diagnosis only; unchanged from the reviewed tracking policy.                                                                                                      |

At 500 rows every 2 seconds the ceiling is **21.6 million rows/day**, far above
the current 177,120 rows/day. The existing backlog should clear in hours rather
than days. At steady state, 7-day push retention is about 30,240 rows and
48-hour tracking retention is about 345,600 rows: roughly 376,000 rows or 37 MB
at the measured 97 bytes/row.

## Rehearsal

Command:

```bash
node scripts/rehearse-cron-history-cleanup.mjs
node --test tests/release/cron-history-cleanup.test.mjs
```

Measured on PGlite PostgreSQL 18 (WASM), synthetic table of 225,002 rows:

- 120,000 old push rows and 25,000 recent push rows;
- 60,000 old tracking rows and 10,000 recent tracking rows;
- one running row per job and 10,000 unrelated old rows.

| Measurement               |       Result |
| ------------------------- | -----------: |
| Eligible rows removed     |      180,000 |
| Calls to clear            |          410 |
| Total time                |       17.4 s |
| Per-call p50              |      2.36 ms |
| Per-call p95              |      3.32 ms |
| Per-call max              |     32.19 ms |
| Overall deletion rate     | 9,048 rows/s |
| Headroom over 2.05 rows/s | about 4,414× |
| Headroom over 17 rows/s   |   about 532× |

What stayed: every recent push row, every recent tracking row, both running rows
and every unrelated job row. What was removed: only old push rows (over seven
days) and old tracking rows (over 48 hours).

A second sweep inserted 5,000 old and 5,000 recent push rows after the cursor
had reached the end. It removed exactly the 5,000 old rows in 142 calls (p95
2.28 ms) and kept the 5,000 recent rows. This shows the cursor restarts and the
job keeps up with new entries.

These are relative WASM timings, not hosted latency. They show the smaller batch
is cheaper per transaction and the 2-second schedule has large headroom.

Disk measurement:

- before delete: 21,938,176 bytes;
- after deleting all 185,000 eligible rows: 21,938,176 bytes;
- after `VACUUM FULL`: 4,931,584 bytes.

**Deleting rows does not return disk.** The scheduled function stops growth and
frees pages for reuse. Returning the 1.54 GiB to the provider requires a separate
`VACUUM FULL cron.job_run_details` or online `pg_repack`, which needs table-owner
or supported-provider permission and a maintenance window. Do not claim disk
recovery from row deletion alone.

## Exact production change requiring review

1. Merge the reviewed change and run `release-operational-fix.yml` with
   `milestone=cron_history_storage`, first in `rehearse` mode and then through
   the protected install mode.
2. Verify the cleanup job schedule is `2 seconds`, the command hash is
   `acfa0dd28c7ca1c5115ca57e80c8ec53`, and the function body contains `limit 500`
   and the seven-day push branch.
3. Observe several cleanup runs and confirm the cursor advances, old push rows
   disappear, and recent, running and unrelated rows remain.
4. Separately approve and schedule `VACUUM FULL` or `pg_repack` to return disk.
5. Verify `pg_total_relation_size('cron.job_run_details')` and the provider disk
   graph before and after reclamation; retain the before/after evidence.

Rollback: restore the previous function body and the previous
`* * * * *` schedule/command. The manifest's `restoreCommand` hashes to the
installed `b3af6d0df7a9ca40b8bfb025adadb7c8` command. The cursor can remain; it
is private and has no client grants. Reverting does not restore deleted log
rows, so the recovery artifact must be retained.

## Approval boundary

- Applying the deletion function and the 2-second schedule is a production
  data-retention change and needs explicit review.
- `VACUUM FULL` takes an exclusive lock and is a separate production change.
- No production change, deletion, schedule alteration or vacuum was performed
  for this checkpoint.
