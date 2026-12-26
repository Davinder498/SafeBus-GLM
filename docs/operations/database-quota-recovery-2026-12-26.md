# BusSafe quota incident — December 26, 2026

**Quota block lifted; maintenance still pending.** Keep existing identity, accounts, billing and data.
No charge, external delivery, destructive work or unconditional failover. No GPS history rollout here.

## Hosted observations (read-only)

- Canada Central, Free. Both production-bound app settings probes returned HTTP 402
  `exceed_db_size_quota`. The backup's private-schema isolation probe also returned
  402 rather than its mandatory 406. Do not substitute a simulated response or
  skip the check. A healthy management status or working SQL session isn't app availability.
- At 21:54 UTC, database 1,789,490,867 bytes; scheduler history including indexes
  1,727,569,920 bytes (96.5%). Physical heap 1,382 MiB and indexes 266 MiB.
  Cleanup is advancing, and successive samples showed a cursor wrap.
  A bounded 0.5% page sample found 342 of 358 position-expiry rows older than 48 h
  (earliest observed November 10). These are approximate diagnostics; a full
  count timed out. The expiry job runs every minute and was missing from cleanup.
- Current database and scheduler footprints are not the organization's billed
  usage average or disk free space. The relation is provider-owned. The current
  role reported maintenance privilege; this does **not** confirm rewrite support.
- After the Pro upgrade, web and Android settings returned HTTP 200 and the
  private-schema preflight returned the expected 406. The public heartbeat
  passed. This does not verify a signed-in journey, physical reclamation or a
  completed backup. Do not rewrite scheduler history just to meet a Free limit.

## Recovery sequence

1. Compare organization Usage, all restrictions, billing period and physical free
   disk in the Supabase dashboard. If access is restricted, use the dashboard's
   support path to request a no-cost maintenance window, temporary restoration
   of the backup preflight and re-evaluation of usage after compaction. Do not
   disable spending controls, start a new organization to evade the quota,
   or create a paid resource. [Provider quota behavior](https://supabase.com/docs/guides/platform/database-size).
2. Verify the public app configuration and private schema denial. Run the
   protected encrypted platform backup on exact reviewed main, confirm artifact
   hashes, key custody and a successful authorized restore rehearsal. Confirm
   scheduler coverage separately; a schema backup is not deleted log recovery.
   If the API preflight is still blocked, require Supabase-assisted verified recovery
   before any persistent work. Do not bypass the check.
3. Through the reviewed operational workflow, rehearse then install
   `cron_history_retention` on that main SHA only after approved recovery.
   Inspect drift, encrypted recovery and read-only outcome. Wait two complete
   cursor sweeps and compare logs, running jobs, latest positions and push
   progress. Preserve diagnostic evidence outside the database without row
   content. On drift or unexpected deletion stop; use the reviewed encrypted
   function rollback. Restoring the function does not resurrect expired logs.
4. Collect before/after measurements with `tests/rls/cron-history-retention-readonly.sql`
   under the protected read-only path. Retention allows page reuse, not physical
   recovery. The only compaction rehearsal here uses a disposable embedded fixture:
   10,000 old synthetic completions removed, five retained, table and indexes
   1,064,960 bytes after deletion and 49,152 after rewrite. Not a hosted estimate.
5. **Separate maintenance decision**: obtain Supabase confirmation of table
   ownership, usable temporary disk including index rebuild/WAL, recovery and
   a lock window. Require reviewed approval, a tested restore, working job
   monitoring and confirmed absence of conflicting locks. Use provider-assisted
   compaction of the scheduler log relation alone. Do not truncate, delete by
   guessed IDs, or run a blanket rewrite. Abort on disk/lock uncertainty or
   worker disruption. [PostgreSQL 17 space recovery](https://www.postgresql.org/docs/17/routine-vacuuming.html).
6. Recheck allocated bytes, dashboard usage, API 402 clearance, auth settings,
   database, viewer authorization, current positions and push queue progress.
   Compare service evidence with the dashboard for seven consecutive days.
   Continue checking if the billing-period average remains high. [Other quota restrictions](https://supabase.com/kb/troubleshooting/organization-remains-restricted-with-http-402-after-billing-cycle-reset-8fd0c1).
7. Rehearse and install `database_quota_probe` separately. Verify denied client
   roles, server-only scalar response, and rollback. After protected web release
   enable `SAFEBUS_DATABASE_QUOTA_MONITOR_ENABLED=true` in production Netlify
   Functions only. Verify the scheduled production health logs show the named
   quota signal and existing approved alert channel is available. A 402 signals
   a restriction, not necessarily size. Use 5.6 GB and 6.8 GB (70% and 85% of
   the [included Pro disk budget](https://supabase.com/docs/guides/platform/database-size)).
   The probe measures one database, excluding WAL and other disk consumers.
   Monitor total usage in Supabase separately; review these thresholds if the
   subscription changes. If rolling back, deactivate the
   quota flag before restoring its function. No provider test messages.

## Fallback and relaunch

Only if no-cost repair is blocked: verify eligibility and a non-restricted,
owner-approved Canadian target before provisioning. Never overwrite the source
or convert Recovery to production. Inventory Auth identities/MFA, tenant and
school counts, storage object checksums, functions and versions, RPC grants,
RLS, publications, schedules, dispatch endpoints and signing configuration.
Reconcile the observed schema, never replay pending files; exclude scheduler
history. Verify the original encrypted export, storage and ID mappings.
Recreate credentials per project; no secrets in clients. Rebind the approved
project checks for web, Android (including native upload), tracking receiver,
relay, CI, edge secrets, provider callbacks and redirects. Rehearse on an
isolated reviewed target. Quiesce writes and workers, reconcile the final delta
and prevent dual dispatch before switching. Require a tested reverse delta
if the replacement accepts writes. Do not connect older apps to both databases.

Verify school authority admin provisioning and billing, school-scoped and
transportation admin limits, guardian links, driver assignments, platform admin
exclusion from location, MFA, consent, revocations, reconnects and provider
failure behavior using approved synthetic accounts and delivery sinks. Deny
unauthorized scopes server-side. Do not declare restored from public pages alone.

## Capacity evidence

Restore access to Recovery and verify isolation, API keys and synthetic cleanup
before the independently approved 10-bus/500-viewer repeat. The last hosted
rerun stopped at Recovery credential verification. Never remove that gate.
The Windows loopback socket failure and premature client retries are local
evidence only; hosted authorization exceptions remain unassigned.

Use `pnpm capacity:assess 5000 --target` for the planning mix;
`pnpm capacity:assess 5000 --stdin` consumes one aggregate JSON report on stdin.
Field names and boundaries are exercised in `tests/release/fleet-qualification.test.mjs`.
Exit 0 means submitted thresholds met, 1 means insufficient, 2 invalid input.
This never generates remote work or authenticates measurements. Use one offered fix per GPS HTTP request; batching is internal to the database writer. Require eight hours at 50,000
simultaneous sessions (5,000 drivers, 44,500 guardians, 500 administrators), not
just 50,000 accounts. Reconcile every accepted update and all viewer deliveries,
measure per-role and worst-tenant latency, and drain the 450,000-fix outage wave
within five minutes alongside live traffic.

No ramp above existing authorized limits. Only after independent review of each
previous run, fixtures, providers, isolation, quotas, operating cost and a
separate budget decision, progress through 100, 500, 1,000 and 5,000 buses.
At 5,000 capture CPU, I/O, WAL, egress, history growth, connections, rejected
requests, tenant skew, recovery, rollback and monthly cost. The production
dataset is never a load target. An eight-hour 10,000-bus run with 100,000 users
requires its own evidence. No launch decision is automated.
