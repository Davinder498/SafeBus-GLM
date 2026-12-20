# Cron history cleanup production install checkpoint — 2026-12-20

Status: prepared for independent review. The database has not been changed by
this checkpoint. The exact cleanup code and manifest are already present on
`main` from merged PR #458; the workflow's protected `cron_history_storage`
milestone remains the only approved installation path.

## Live read-only baseline

Target identity was verified as the active production-designated Supabase
project `BusSafe` (`ckrkfylsyihwouvesypm`, Canada Central). On 2026-12-19 UTC,
read-only inspection observed:

- `cron.job_run_details`: 1,647 MB total (1,382 MB heap, 265 MB indexes).
- The current catalog has active one-second tracking dispatcher and shared
  tracking shard 00 jobs, a 20-second push dispatcher, minute-based position
  expiry and history cleanup, and inactive shared shards 01–15.
- The cleanup schedule and command still match the pre-change manifest
  (`* * * * *`, command MD5
  `b3af6d0df7a9ca40b8bfb025adadb7c8`). Its function uses a 5,000-row batch,
  keeps only 48-hour tracking history, and does not prune push-dispatcher runs.
- The latest 200 cleanup executions were successful. A cursor snapshot showed
  `last_runid = 5000` and `sweep_end = 11986647`; success status alone does not
  establish that the cleanup cursor is advancing. Installation verification
  must explicitly check cursor progress and eligible old rows disappearing.
- The full historical count query exceeded its 20-second statement timeout.
  Exact live row totals and a per-job row breakdown are therefore not claimed.

All database observations used a read-only transaction with bounded timeouts.
No history was read out or copied into this artifact.

## Reviewed change and acceptance

Use the exact manifest `config/pending/cron-history-bounded-cleanup.json` and
migration `supabase/migrations/pending/20261130140000_cron_history_bounded_cleanup.sql`.
The manifest pins SHA-256
`4d9fd530f66eb58628778d714dc75aebad0d0eaaaf6c1b06f59bcae1ab38f16e`.

The migration must:

- retain completed push-dispatcher runs for seven days and tracking worker runs
  for 48 hours;
- use a bounded 500-row sweep and a two-second cleanup schedule;
- preserve recent, running, and unrelated job history, plus managed cron table
  indexes and ACLs;
- retain the existing product worker schedules; and
- not attempt physical compaction.

After merge, run `.github/workflows/release-operational-fix.yml` against the
exact current `main` SHA: first `milestone=cron_history_storage`,
`mode=rehearse`, `confirmation=REHEARSE_OPERATIONAL_FIX`; then, only after a
successful rehearsal and required production environment approval, the same
milestone with `mode=install` and `confirmation=INSTALL_OPERATIONAL_FIX`.

The installed verification must confirm the expected function and command
hashes, cursor movement, removal only of retention-eligible rows, and
preservation of recent/running/unrelated rows. Retain the workflow's encrypted
recovery artifact and sanitized verification outcome.

## Separate disk reclamation

This cleanup stops indefinite history growth and makes deleted pages reusable;
it does not return the current table footprint to provider storage. No
`VACUUM FULL`, `pg_repack`, job-history truncation, or other compaction is
included or authorized by this checkpoint. Evaluate that separately after
cleanup progress and disk headroom are measured; table-owner/provider
permissions, temporary disk capacity, locking impact, recovery and a
maintenance window must be established first.

## Rollback

Use only the protected rollback prepared in the manifest: restore the previous
cleanup function and the previous one-minute job command/schedule. Deleted
history rows are not recoverable by this rollback, so preserve the workflow's
recovery artifact before installation.
