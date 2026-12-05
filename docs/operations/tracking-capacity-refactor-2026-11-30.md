# Tracking capacity refactor — 10,000 buses / 500,000 guardians

Date: 2026-11-30  
Base: `main` at `3d05b52875f613eb331a353f79ef90b31dbd86c3` (includes PR #533 and `apps/tracking-receiver`)  
Branch: `engineering/tracking-fanout-capacity`  
Status: **local implementation and local measurements complete; PR #534 merged; hosted 10-bus/500-viewer relay run executed and failed on 2026-12-05; hosted 10,000-bus run not executed.** This is not commercial-readiness evidence.

## 0. First checkpoint

- Main SHA: `3d05b52875f613eb331a353f79ef90b31dbd86c3`.
- Confirmed bottlenecks: per-viewer Realtime invalidation plus a 3-second
  live re-query (now 5-second Android collection); no shared live state; two queue inserts and two `last_seen` updates
  per accepted fix; Free-tier 1.6 GB database against a 500 MB limit.
- Reusable work: `apps/tracking-receiver` and `safebus_gps_receiver`; the
  `can_receive_bus_tracking` policy in
  `20261115121343_shared_bus_tracking_feed.sql`; the guardian RPC and
  `pgmq` coalescing producers; the Android encrypted retry queue; the existing
  capacity workload harness.
- Smallest viable test target: 500 buses × 50 viewers (25,000 subscribers) for
  two minutes at a 5-second cadence, with 500 writes/second, before 5,000 and
  10,000.

## 1. Decision in one paragraph

Keep Supabase Auth/Postgres as the control plane and the existing
`apps/tracking-receiver` + least-privilege `safebus_gps_receiver` role for GPS
ingestion. Add one shared, coalesced fan-out service that reads one authorized
bus state per cadence and delivers it to every guardian watching that bus. Do
not send per-guardian fan-out through Supabase Realtime or Edge. The measured
core sustains 500,000 subscribers and 100,000 deliveries/second at a 5-second
cadence on one Node process, while the production-shaped write path sustains
5,000 updates/second with 100% reconciliation. Those are local measurements.

The owner declined a paid Supabase plan. On Free, the storage, egress,
connection and message ceilings block a 10,000-bus live fleet with 10,000+
simultaneous guardians. This branch therefore implements the lightest credible
Free-tier path: a 5-second Android cadence, prepared latest-position-only
storage, one shared hint per bus, and polling fallback. The CAD table is a
reference, not an approval request. The next decision is pilot scope or a
capacity path outside Free.

## 2. Diagnosis from the code

### 2.1 Current paths

| Path                            | Implementation                                                                                                                               | Capacity property                                                                                                                                                                                                                                   |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Android GPS capture and retry   | `apps/mobile/android/.../tracking/LocationUploadPump`, `TrackingQueueRecovery`, `TrackingCadence`, `TrackingUploadRoute`, `UploadHttpPolicy` | Device-paced, encrypted retry queue, bounded deadline, monotonic sequence. Device scheduling and OS doze limit how many fixes a small emulator fleet can emit.                                                                                      |
| Ingestion                       | `apps/tracking-receiver` → `services/tracking-ingestion/direct-batch.mjs` → `public.ingest_driver_location_event(...)`                       | One receiver owns four writer connections. Batches fixes into one transaction. The live function writes one mutable cursor (`safebus_private.driver_tracking_state`) and one current row (`driver_trip_current_locations`); no per-fix GPS history. |
| Durable history / business data | Operational tables plus `pgmq` queues                                                                                                        | The pending `20261109214533_remove_gps_history.sql` caps the legacy history at 100,000 rows and removes it. Queue writes are the remaining write amplification.                                                                                     |
| Trip / ETA workers              | `pgmq` consumers and shared progress functions                                                                                               | ETA and notifications follow shared trip events. They are not in the per-guardian path.                                                                                                                                                             |
| Guardian initial snapshot       | `get_guardian_live_bus_locations` / `get_guardian_bus_service_lines`                                                                         | Scoped RPC, 15-second map poll, 30-second summary poll.                                                                                                                                                                                             |
| Guardian live stream            | Supabase Realtime invalidation + 3-second minimum re-query                                                                                   | Per-viewer re-query and a per-viewer Realtime connection. At 500,000 viewers this is the dominant read and connection cost.                                                                                                                         |
| Fallback                        | Jittered polling after disconnect                                                                                                            | Works, but every viewer polls independently.                                                                                                                                                                                                        |
| Capacity generator              | `scripts/run-recovery-capacity.mjs`, `scripts/lib/capacity-workload.mjs`                                                                     | Drives HTTP/DB work. It does not measure native Android transport or real SSE sockets at fleet scale.                                                                                                                                               |

### 2.2 Historical 5,000-bus Android run

Owner-provided run summary: 5,000 updates planned, 808 sent, 420 accepted,
388 request deadlines, final-position reconciliation failed.

Correct interpretation:

- Sent/planned = **16.2%**. The generator/device scheduling layer, not the
  backend, capped how many fixes reached the network in the run window.
- Accepted/sent = **52.0%**. Of the fixes that did reach the backend, nearly
  half hit request deadlines. This is a backend/transport limit, not a device
  scheduling limit.
- 388/808 = **48.0%** deadline rate. Latency and acceptance must be computed
  against all sent requests, not only the 420 that succeeded. Dividing by 420
  would overstate performance by about 1.9×.
- Final reconciliation failed, so the run cannot support any durability or
  “100% latest position” claim.

### 2.3 Provider quota actually exceeded

**Unknown.** No provider quota or status-log evidence was available in this
session. Read-only checks show the connected organisation is on the Supabase
**Free** tier, the original project is about **1.6 GB**, and the existing
recovery project is about **76 MB**. Supabase advertises a **500 MB** database
limit on Free. That limit is already exceeded by the original project, and the
Free tier also caps Realtime at 200 concurrent connections. Either could explain
part of the 388 deadlines, but neither is proven. Do not attribute the run to a
specific quota without provider evidence.

### 2.4 Bottlenecks confirmed in code

1. **Per-viewer fan-out.** Realtime invalidation plus a 3-second minimum
   re-query means 500,000 viewers create up to 166,000 RPC/s and 500,000
   Realtime connections. This is the largest avoidable cost.
2. **No shared live state.** Each viewer re-reads the same bus row.
3. **Write amplification.** The live GPS function updates two `last_seen`
   columns and inserts two queue messages per accepted fix. The prepared
   pending migrations already coalesce producer messages and add a native
   cursor fast path.
4. **Free-tier database size and compute.** 1.6 GB on a 500 MB Free plan, with
   shared Micro compute, is not a valid 10,000-bus target.
5. **Generator limits are separate.** The 808 sent fixes show the generator,
   not the API, was the first ceiling in the historical run.

## 3. Options considered

| Option                                                         | Control plane                                  | Auth                                                           | Tracking delivery                                               | Verdict                                                                                                                                                 |
| -------------------------------------------------------------- | ---------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. Keep Supabase, add dedicated fan-out                        | Existing Supabase Postgres, Pro + compute      | Existing Supabase Auth, sessions, MFA, RLS                     | Fly.io Toronto SSE fan-out, one shared read per bus per cadence | **Recommended.** Lowest risk, preserves users/sessions/IDs, passes local tests, lowest credible cost at 500–5,000 buses.                                |
| B. New Supabase project for control plane                      | New project                                    | Supabase Auth, but users/sessions do not migrate automatically | Same fan-out                                                    | No cost benefit; adds identity migration, storage and reconciliation risk. Rejected.                                                                    |
| C. Managed Canadian PostgreSQL/PostGIS independent of Supabase | Fly Managed Postgres or AWS RDS `ca-central-1` | Self-hosted GoTrue or external IdP                             | Same fan-out                                                    | Removes Supabase MAU overage at 500k, but adds Auth migration, storage, backup and ops risk. Only worth revisiting if MAU overage exceeds the ops cost. |
| D. Self-managed Canadian PostgreSQL                            | EC2/OVH + Patroni/backups                      | Self-managed                                                   | Same fan-out                                                    | Highest availability burden; about 0.5 FTE. Rejected for this target.                                                                                   |

`pgmq` remains the durable stream. A separate Valkey/Redis is **not justified**
by the measurements: the write path sustained 5,000 updates/second and the
fan-out read path needs 2,000 authorized reads/second at a 5-second cadence,
both within the tested PostgreSQL capacity. Add Valkey only if a future
measured queue-recovery or read-amplification limit requires it.

## 4. Implemented in this branch

### 4.1 Shared fan-out service

- `services/tracking-fanout/core.mjs` — pure coalescing core:
  - one authorized state read per bus per cadence, shared by every viewer;
  - 5/10/15-second cadences with deterministic per-bus jitter;
  - monotonic versioning; an older version is never delivered, and an equal version is delivered only when its position changed;
  - bounded latest-state coalescing under backpressure;
  - reconnect always receives the current snapshot, and the supplied `since` cannot suppress later updates;
  - a listener reconnect reconciles every subscribed bus, so a committed position survives a lost wake-up;
  - periodic authorization revalidation and immediate revocation handling.
- `apps/tracking-fanout/server.mjs` — SSE endpoint `/tracking/live`, bearer
  token in the `Authorization` header (never the URL), `/healthz`, connection
  cap, heartbeat, backpressure fallback.
- `apps/tracking-fanout/db.mjs` — authorized snapshot RPC plus one `LISTEN`
  connection with bounded reconnect.
- `apps/tracking-fanout/database-role.mjs` — startup check that the login role
  can execute only the two reviewed functions and cannot read tables.
- `apps/tracking-fanout/config.mjs`, `index.mjs` — target allowlist, cadence
  allowlist, TLS CA, graceful shutdown.

### 4.2 Prepared migration

`supabase/migrations/pending/20261130120000_tracking_fanout.sql` (prepared, not
installed; requires `20261115121343_shared_bus_tracking_feed.sql` for
`can_receive_bus_tracking`):

- `safebus_private.tracking_fanout_authorize(topic, claims)` reuses the existing
  `can_receive_bus_tracking` guardian/assignment/session/MFA policy.
- `safebus_private.tracking_fanout_snapshot(topic, claims)` returns only bus
  number, trip status, version, recorded time, coordinates, accuracy and
  `locationState`. No student, guardian, driver, route or tenant identifiers.
- `notify_tracking_fanout` triggers send a coordinate-free `pg_notify` on
  current-location and trip changes.
- A `safebus_tracking_fanout` NOLOGIN role with execute on only those two
  functions. The login role is provisioned separately.

### 4.3 Web client

- `apps/web/src/lib/trackingFanout.ts` — fetch-based SSE (header auth),
  reconnect with jitter, `since` version, strict snapshot validation, and a
  merge that updates only the matching bus and preserves student/ETA/stop data.
- `apps/web/src/hooks/useGuardianLiveBusLocations.ts` — when
  `TRACKING_FANOUT_ENABLED` is true, positions come from the stream and the
  authorized RPC refresh drops from 15 s to 60 s. The default is **false**, so
  existing deployments keep their current behavior until the service and
  migration are released.

## 5. Capacity contract

Planning assumptions:

- 10,000 simultaneous active buses, one fix every 5 seconds.
- 2,000 GPS updates/second sustained; 10,000 arrivals in a synchronized burst.
- 50 concurrent viewing guardians per bus = 500,000 connections.
- Raw 5-second fan-out = 100,000 deliveries/second.
- Lower interpretation: 50 total viewers. This is trivially below the tested
  fan-out and does not change the design.
- Baseline duty cycle: 20% of peak concurrent for six hours/day.
- Peak duty cycle: 100% concurrent for two hours/day.

### 5.1 Measured results (local, synthetic data)

| Test                                                        | Result                                                                                                              |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Fan-out, 500 buses × 50 = 25,000 subscribers, 5 s, 12 s     | 50,000 deliveries; 4,152/s; 1,000 shared reads; p99 5.98 s; RSS 72 MB                                               |
| Fan-out, 5,000 buses × 50 = 250,000 subscribers, 5 s, 15 s  | 500,000 deliveries; 32,807/s; 10,000 shared reads; p99 5.99 s; RSS 165 MB                                           |
| Fan-out, 10,000 buses × 50 = 500,000 subscribers, 5 s, 60 s | **6,000,000 deliveries; 99,223/s; 120,000 shared reads; p99 2.51 s; RSS 296 MB; 0 dropped**                         |
| Write path, 2,000/s, 60 s, 10,000 devices                   | **120,470 issued and acknowledged; 0 errors; p99 0.71 ms/fix; 100% reconciled; final positions correct**            |
| Write path, 5,000/s, 30 s, 10,000 devices                   | **150,660 issued and acknowledged; 0 errors; p99 1.01 ms/fix; 100% reconciled**                                     |
| Write path, synchronized 10,000 burst                       | **10,000 in 0.56 s; p99 4.09 ms; 100% acknowledged and reconciled**                                                 |
| Storage after 60,160 updates                                | `current` 10,000 rows ≈ 1.1 MB; `state` ≈ 1.0 MB; each queue ≈ 6.4 MB per 60k updates; queue is consumed by workers |

Gate assessment against these local measurements:

| Gate                                         | Local result                                     | Status                             |
| -------------------------------------------- | ------------------------------------------------ | ---------------------------------- |
| ≥99.9% first-attempt valid GPS               | 100%                                             | Pass (write-path shape, local)     |
| 100% eventual reconciliation in retry window | 100%                                             | Pass (write-path shape, local)     |
| 100% final latest positions correct          | 100%                                             | Pass (write-path shape, local)     |
| GPS ack p99 ≤1 s staggered                   | 0.71 ms                                          | Pass locally; not live-verified    |
| GPS ack p99 ≤3 s synchronized                | 4.09 ms                                          | Pass locally; not live-verified    |
| Guardian end-to-end age p99 ≤20 s            | ≈5 s cadence + 2.5 s delivery                    | Pass in core; not network-verified |
| Reconnect/fallback stabilization             | Not measured at 500k sockets                     | **Gap**                            |
| Queue/history recovery point/time            | Not measured                                     | **Gap**                            |
| District/guardian isolation                  | SQL authorization tests pass; no hosted RLS test | **Partial**                        |

**Highest measured result:** 500,000 in-process subscribers at 99,223
deliveries/second for 60 seconds, plus 5,000 PostgreSQL updates/second and a
10,000-update synchronized burst. These are not hosted 10,000-bus or 500,000-
socket results. The in-process `onDeliver` is cheaper than TLS socket writes, so
the socket path still needs an isolated staging run.

### 5.2 What the numbers do and do not prove

- They prove the coalescing design removes per-viewer database reads and that
  the write path has headroom at the target rate.
- They do not prove 500,000 real TCP/TLS connections, Linux file-descriptor
  limits, load-balancer behavior, or multi-process fan-out.
- The 500,000-subscriber core benchmark does not include the per-connection
  database authorization read; that read is one indexed lookup per connection
  and must be measured in the socket-level staging run.
- They do not prove provider quota, Supabase connection-pool limits, or
  cross-region latency.
- They do not prove queue/history recovery or a rolling restart wave.

### 5.3 Free-tier direction (owner, 2026-11-30)

The owner does not approve a paid Supabase plan. The existing project remains
the only database and must carry the app.

What changed in this branch for the free-tier path:

- Android active-trip cadence is now **5 seconds**, not 3 seconds. At 10,000
  active buses this cuts GPS uploads, RPC calls, queue rows, and current-location
  writes from 3,333/s to 2,000/s, a 40% reduction. It also matches the capacity
  contract.
- The shared bus hint remains one invalidation per bus, not one per guardian.
- The web client keeps the 15-second verified read and 3-second minimum only
  while shared hints arrive; polling remains the fallback.
- `supabase/migrations/pending/20261109214533_remove_gps_history.sql` is the
  reviewed change that stops continuous GPS history growth and keeps only the
  latest live position plus the device cursor. It is **prepared, not installed**.

Hard Free-plan ceilings that code cannot change:

| Limit                           |       Free plan |                        What 10,000 live buses needs |
| ------------------------------- | --------------: | --------------------------------------------------: |
| Database size                   |          500 MB | 10,000 latest rows fit; continuous history does not |
| Egress                          |      5 GB/month |                        Tens of GB/day for live maps |
| Realtime concurrent connections |             200 |                                   10,000+ guardians |
| Realtime messages               | 2,000,000/month |                 Tens of millions/day at fleet scale |
| Compute                         |          Shared |              2,000 GPS writes/s plus guardian reads |

At 2,000 writes/s, the fleet produces 172.8 million accepted fixes per day.
Even with latest-position-only storage, that write rate and the guardian read
rate exceed the shared Free-plan compute and egress budgets. The 1.6 GB current
database also exceeds the 500 MB storage ceiling before any new live traffic.

Honest result: the app can be made much lighter, and a **pilot** of a few hundred
buses with a limited number of concurrent viewers is credible on the existing
project. A 10,000-bus live fleet with 10,000+ simultaneous guardians is **not**
credible on Supabase Free. Reaching that target needs either a large reduction
in live scope or capacity outside the Free plan. No paid capacity was started.

## 6. Cost table (CAD/month, dated 2026-11-30)

This table is a **reference only**. It is not an approval request. The owner has
declined a paid Supabase plan; no line item below is authorised or started.

FX: **1.4247 CAD per USD**, Bank of Canada `FXUSDCAD`, 2026-11-27.
Run `node scripts/tracking-capacity-cost.mjs` to reproduce.

| Line item                                          | 500 buses | 5,000 buses | 10,000 buses |
| -------------------------------------------------- | --------: | ----------: | -----------: |
| Supabase Pro subscription                          |        36 |          36 |           36 |
| Supabase compute (Small / Medium / Large)          |        21 |          85 |          157 |
| Identity MAU overage (100k included, $0.00325/MAU) |         0 |         718 |        1,898 |
| Fan-out machines (Fly `performance-2x`, HA)        |       188 |         376 |          376 |
| Fan-out egress (Fly, $0.02/GB, 500 B/delivery)     |        17 |         239 |          485 |
| Database disk above 8 GB                           |         2 |           2 |            2 |
| Logging (Better Stack Nano, 40 GB)                 |        43 |          43 |           43 |
| Email (SES, 100k/month)                            |        14 |          14 |           14 |
| Push (FCM/APNs)                                    |         0 |           0 |            0 |
| Map tiles (self-hosted CDN + compute budget)       |       103 |         392 |          712 |
| Managed operations (0.05 FTE)                      |       500 |         500 |          500 |
| **Total CAD/month**                                |   **925** |   **2,405** |    **4,224** |

Usage assumptions:

- 25,000 / 250,000 / 500,000 peak concurrent viewers; 20% baseline for six
  hours and 100% peak for two hours per day.
- 720 updates per viewer-hour (5-second cadence), 500 bytes per delivery
  including TLS/TCP/HTTP overhead.
- 0.86 / 8.64 / 17.28 TB egress per month.
- 0.8 / 7.5 / 15.0 million map sessions per month, 1.5 MB per session on a
  self-hosted CDN.
- 510,000 MAU at 10,000 buses (peak viewers + 2% staff).

Excluded or variable:

- Supabase PITR add-on, quoted separately.
- A metered map provider. MapTiler Flex at $2.50/1k sessions would add about
  **CAD 53,000/month** at 15 million sessions. This is the single largest
  variable-cost risk. Retain Leaflet and budget self-hosted tiles/CDN, or
  negotiate a flat-rate tile agreement.
- One-time migration rehearsal, rollback and load-generation capacity.
- Paid overages. Never purchase or enable paid overages without owner approval.

Provider sources:

- Supabase pricing: <https://supabase.com/pricing>
- Fly.io resource pricing: <https://fly.io/docs/about/pricing/>
- Fly.io Managed Postgres: <https://fly.io/docs/mpg/>
- Upstash Redis (not selected): <https://upstash.com/pricing/redis>
- Mapbox (upper-bound map cost): <https://www.mapbox.com/pricing/>
- MapTiler (upper-bound map cost): <https://www.maptiler.com/cloud/pricing/>
- Resend (email alternative): <https://resend.com/pricing>
- Better Stack: <https://betterstack.com/pricing>
- Bank of Canada FX: <https://www.bankofcanada.ca/valet/observations/FXUSDCAD/json>

Uncertainty: ±25% on egress and map sessions because real duty cycles are not
measured; ±40% on identity MAU because concurrent viewers are not the same as
monthly actives; compute sizing is conservative for HA and has not been
hosted-verified.

## 7. Rollout and rollback

Rollout order:

1. Apply the pending migration through the protected release workflow.
2. Provision the `safebus_tracking_fanout` login role and deploy the fan-out
   service in Toronto (`yyz`) behind TLS and the existing origin.
3. Run a synthetic 500-bus stage, then 5,000, then 10,000, with guardian
   concurrency alongside writes.
4. Flip `TRACKING_FANOUT_ENABLED` in a reviewed client release. The RPC remains
   the fallback and the authorization/ETA source.
5. Observe `/healthz`, delivery loss, p99 age and reconnect time before
   widening.

Rollback:

- Set `TRACKING_FANOUT_ENABLED = false` and release the client. The existing
  15-second RPC path is unchanged.
- Stop the fan-out service. Open SSE connections fall back to polling.
- Drop the two triggers, the two functions and the NOLOGIN role. No table or
  data change is required, so rollback does not restore or delete GPS rows.
- The migration adds no columns and no rows. It is reversible without a data
  restore.

Compatibility:

- Web and Android clients keep the same RPC contracts, routes, roles, tenant
  isolation and guardian-to-student links.
- The stream carries only shared bus state; student names, ETA and stop detail
  still come from the authorized RPC.
- The server authorizes each topic once before opening the stream and passes
  that grant to the coalescing core, so a connection does not pay a second
  authorization read.
- Installed clients that do not know the stream continue polling.

## 8. Verification commands

```bash
node --test tests/release/tracking-fanout-core.test.mjs
node --test tests/release/tracking-fanout-http.test.mjs
node --test tests/release/tracking-fanout-postgres.test.mjs
cd apps/web && corepack pnpm exec vitest run src/lib/trackingFanout.test.ts
cd apps/web && corepack pnpm exec vitest run src/hooks/useGuardianLiveBusLocations.test.tsx
node scripts/benchmark-tracking-fanout.mjs --buses=10000 --viewers=50 --cadence=5000 --seconds=60
node scripts/benchmark-tracking-writes.mjs --devices=10000 --updates=2000 --seconds=60 --connections=16 --batch=10
node scripts/benchmark-tracking-writes.mjs --devices=10000 --updates=5000 --seconds=30 --connections=24 --batch=20
node scripts/benchmark-tracking-writes.mjs --devices=10000 --burst=10000 --connections=32 --batch=25
node scripts/tracking-capacity-cost.mjs
```

The write benchmark requires a local PostgreSQL database and role. It creates
and drops only its own `trips`, `devices`, `state`, `current`, `queue1` and
`queue2` tables. Never point it at a hosted project.

## 9. Blockers and exact approvals

1. **Free-plan ceiling (no spend authorised).** The owner declined a paid
   Supabase plan. The project is about 1.6 GB against a 500 MB limit, and the
   Free plan also caps egress at 5 GB/month, Realtime at 200 concurrent
   connections and 2M messages/month. **No paid Supabase upgrade is requested.**
   The business decision is either a Free-tier pilot scope or a capacity path
   outside Supabase. Code cannot remove these ceilings.
2. **Fan-out hosting.** The coalescing service is implemented and tested
   locally. It is not deployed. A paid Fly.io host is not authorised, so the
   existing RPC polling path remains the only hosted path.
3. **Isolated 10,000-bus / 500,000-socket run.** No approved staging capacity is
   available on the Free plan. **No approval is requested for paid load
   generation.** The local run is the highest measured result until an approved
   isolated target exists.
4. **Protected migration release.** The pending migration is prepared, not
   installed. **Approval needed:** schedule the reviewed release and rollback
   rehearsal. Do not apply it directly to production outside the protected
   workflow.
5. **Map tile licensing.** Current code uses Leaflet with public tiles. A
   metered MapTiler/Mapbox plan at 15 million sessions/month is about CAD
   53,000/month. **Decision needed:** self-hosted tiles/CDN or a flat-rate
   agreement. This is a business choice, not an engineering default.
6. **Provider quota evidence.** The exact quota exceeded in the historical
   5,000-bus run is **unknown**. **Action needed:** provide the provider status
   or usage log for that run if the diagnosis must be closed.

## 10. What remains before a commercial-readiness claim

- A hosted 10,000-bus, 500,000-connection, 60-minute run with synchronized and
  staggered GPS, guardian concurrency, uneven distribution, multi-bus accounts,
  one rolling restart/reconnect wave and queue/history recovery.
- Real Android native transport on a representative subset plus
  protocol-equivalent distributed load at fleet scale.
- District/guardian isolation regression on the hosted authorization path.
- Measured fallback stabilization time, recovery point/time and delivery loss.
- Cost evidence from actual provider bills, not list prices.

Until those exist, this branch is **implemented and locally tested**, not
live-verified and not commercially ready.

## 11. First checkpoint — cron history growth and stale relay repair

### 11.1 Production storage diagnosis

The production database is 1.60 GiB; `cron.job_run_details` is 1.54 GiB. The
old GPS history table is absent. This is diagnostic evidence from the owner; the
hosted read-only credential was not available in this workspace.

The cleanup job was changed earlier to a 5,000-row batch with an 8-second
statement timeout. On a 1.54 GiB table with continuous inserts, that batch can
time out; the transaction rolls back and the cursor does not advance, so each
minute retries the same range. The result is zero cleanup progress. The oldest
5,000 production rows sampled were all from
`safebus-push-notification-dispatcher`, but the earlier patch filtered only the
tracking jobs. That job was therefore never eligible for cleanup.

Prepared, independently reviewable fix:
`supabase/migrations/pending/20261130140000_cron_history_bounded_cleanup.sql`.
It uses a 500-row batch, a 2-second schedule, a 2-second statement timeout and a
100 ms lock timeout. It preserves running rows, unrelated jobs, grants and
indexes. It advances over unrelated rows. Retention is split by job:

| Job family                                                  | Retention | Rationale                                                                                                                                                                                   |
| ----------------------------------------------------------- | --------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `safebus-push-notification-dispatcher`                      |    7 days | Oldest sampled rows; 20-second cadence; notification terminal records keep their separate 90-day policy. Seven days covers a delivery incident without retaining months of scheduler noise. |
| Tracking dispatcher, invalidation history and shared shards |  48 hours | Operational restart/ETA diagnosis only; unchanged from the reviewed tracking policy.                                                                                                        |

At 20-second push cadence, 7 days retains about 30,240 push rows. At about 2
tracking rows/second plus 0.05 push rows/second, 48 hours retains about 345,600
tracking rows. The combined
steady state is about 376,000 rows, roughly 37 MB at the measured 97 bytes/row;
this is a sizing estimate, not a production measurement.

Rehearsal (`node scripts/rehearse-cron-history-cleanup.mjs`, PGlite PostgreSQL
18 WASM; relative batch behavior, not hosted latency):

- Synthetic table: 225,002 rows, including 120,000 old push rows, 25,000 recent
  push rows, 60,000 old tracking rows, 10,000 recent tracking rows, one running
  row per job and 10,000 unrelated old rows.
- Removed 180,000 eligible rows in 410 calls: p50 2.36 ms, p95 3.32 ms, max
  32.19 ms per call. Total 17.4 s.
- Kept every recent row, both running rows and every unrelated row.
- A second sweep after inserting 5,000 old and 5,000 recent push rows removed
  exactly the old rows in 142 calls (p95 2.28 ms) and kept the recent rows.
- Measured 9,048 rows/s overall. That is about 4,414× the current 2.05 rows/s
  generation rate and 532× the historical 17 rows/s rate. At 500 rows every 2
  seconds the theoretical ceiling is 21.6 million rows/day.
- The table was 21,938,176 bytes before and after `DELETE`; `VACUUM FULL`
  reduced it to 4,931,584 bytes. The scheduled function stops growth but does
  **not** return disk. Disk reclamation is a separate reviewed `VACUUM FULL` or
  `pg_repack` change.

Required approval: merge the reviewed change, rehearse and install it through
`release-operational-fix.yml` with `milestone=cron_history_storage`, then
separately approve disk reclamation. No production write or vacuum was
performed.

### 11.2 Relay correctness repairs

Local tests now prove:

- a reconnect with a large `since` still receives later updates;
- an equal-version position change is delivered, not discarded as stale;
- `reconcileAll()` reloads a committed position whose wake-up was lost;
- a revoked viewer receives no later update;
- a listener reconnect invokes reconciliation exactly once;
- a database-stale marker cannot be revived by a cached fresh fan-out snapshot,
  including when both carry the same three-minute-old `recordedAt`;
- an older stale marker still clears cached coordinates rather than leaving a
  fresh-looking position on screen.

The snapshot version now uses the database write time (`updated_at` in
microseconds) rather than only `recorded_at` milliseconds. This prevents a
same-millisecond or out-of-order device timestamp from pinning the version.

`scripts/lib/tracking-relay-rehearsal.mjs` reuses the existing LISTEN receiver
(`apps/tracking-fanout/db.mjs`), the coalescing core and the SSE server. Its
bounded local run used 10 synthetic buses and 50 concurrent viewers per bus
(500 streams). In 3.7 s it proved:

- initial snapshots and two coalesced update rounds reached all 500 viewers;
- a committed position whose NOTIFY was withheld was recovered by
  `reconcileTopic`;
- a receiver disconnect and reconnect recovered the latest committed position;
- a revoked bus sent `fallback: unauthorized` and received no later position;
- every non-revoked bus's final viewer sequence, latitude and longitude matched
  its last accepted synthetic commit exactly.

Command: `pnpm capacity:relay`. This is local synthetic evidence, not a Recovery
or production run. The 500-viewer result is 0.1% of the 500,000 target; it does
not prove fleet-scale socket capacity.

### 11.3 Guardian fallback demand during a relay outage

The map fallback interval is 15 seconds while the shared stream is unhealthy.
Derived from that code path, not measured over sockets:

| Viewers | Fallback RPC requests/second | Per minute |
| ------: | ---------------------------: | ---------: |
|  10,000 |                          667 |     40,000 |
| 500,000 |                       33,333 |  2,000,000 |

With the stream healthy, the interval is 60 seconds: 167/s at 10,000 viewers and
8,333/s at 500,000. A relay outage must therefore be short or the fallback must
be capacity-limited; per-viewer polling cannot be the steady-state answer at
fleet scale.

### 11.4 Recovery execution status

The local relay run is not a Recovery run. This workspace has no
`SAFEBUS_CAPACITY_DATABASE_URL`, `SAFEBUS_CAPACITY_AUTH_SECRET` or
`SAFEBUS_CAPACITY_PUBLISHABLE_KEY`, and the GitHub token cannot read or dispatch
Actions (`403 Resource not accessible by personal access token`). The existing
protected Recovery workflows also have no relay profile; `combined-10` exercises
the GPS/RPC path, not the fan-out receiver.

To execute the same 10-bus × 50-viewer relay rehearsal on Recovery, an owner or
authorized reviewer must approve a reviewed change that adds a
`capacity/recovery-relay-*` profile to `run-recovery-candidate.yml`, merge it to
`main`, then dispatch it with the exact candidate SHA and approve the
`recovery-capacity` environment. That is a non-production Recovery action, not a
production deployment. Until it runs, the highest measured relay result remains
500 local synthetic viewers.

### 11.5 Re-run fan-out measurements after the repairs

Local in-process core only, synthetic state, 5-second cadence:

|  Buses | Total viewers | Viewers/bus | Duration | Deliveries | Deliveries/s | p99 age |    RSS |
| -----: | ------------: | ----------: | -------: | ---------: | -----------: | ------: | -----: |
| 10,000 |        10,000 |           1 |     30 s |     60,000 |        1,996 |  4.79 s | 106 MB |
| 10,000 |       500,000 |          50 |     10 s |  1,000,000 |       91,834 |  4.90 s | 385 MB |
|    500 |        10,000 |          20 |     20 s |     40,000 |        1,997 |  4.27 s |  72 MB |
|  5,000 |        10,000 |           2 |     20 s |     40,000 |        1,996 |  4.20 s |  89 MB |

These are not TCP/TLS socket, database-egress or 60-minute results. The 500,000
subscriber run used one Node process and no real guardian sessions. Raw output:
[`evidence/tracking-fanout-local-2026-11-30.json`](evidence/tracking-fanout-local-2026-11-30.json).

### 11.6 Free-tier implication of the 10,000-guardian interpretation

A 10,000-bus, 10,000-guardian fleet is one viewer per bus, not 500,000. It still
needs 2,000 shared bus reads per second at a 5-second cadence. At an assumed
500 bytes per delivery including transport overhead:

|   Buses/viewers | Deliveries/s | Data rate | 24/7 egress/month | At 13.3% duty cycle |
| --------------: | -----------: | --------: | ----------------: | ------------------: |
| 10,000 / 10,000 |        2,000 |  1.0 MB/s |          2,592 GB |             ~345 GB |
|       500 / 500 |          100 |   50 KB/s |            130 GB |              ~17 GB |
|     10,000 / 50 |           10 |    5 KB/s |             13 GB |             ~1.7 GB |

The 13.3% duty cycle is two peak hours at 100% plus six hours at 20%, matching
the cost model. The Free plan includes 5 GB/month. The 50-total-viewer case can
fit egress if map tiles and other traffic stay small; 500 and 10,000 guardians
do not. This is an arithmetic lower bound, not a measured hosted bill. It is
why the code reduction alone cannot make the 10,000-guardian target fit Free.

## 12. Map freshness and bounded Recovery relay verification — 2026-11-30

Checkpoint `main`: `5c7959505d26ea97b3df084db691b0dbe9dc127c`. Branch before
this change: `a1914560ace5299da4deec7dc06a22a52074ee07`.

### 12.1 Map freshness defect

The shared map merged a snapshot marked `fresh` even when the sample itself was
older than the existing two-minute GPS boundary. A cached position three
minutes old could therefore look live when it was only one second newer than
the database's stale marker.

The browser now applies the same boundary as the server:

- `applyBrowserFreshness` in `apps/web/src/lib/trackingFanout.ts` converts a
  `fresh` location older than 120 seconds (or more than 30 seconds in the
  future) to `stale` and removes its coordinates.
- `mergeFanoutSnapshot` refuses to revive cached coordinates from a fresh
  snapshot whose sample is already older than the boundary.
- `useGuardianLiveBusLocations` re-evaluates the boundary every five seconds
  while the map is open, so an idle map expires without a new network event.
- A genuinely fresh update restores the marker normally.

Tests cover the exact one-second-newer stale case, idle expiry while the map is
open, and recovery from a genuinely fresh sample:

```bash
cd apps/web
corepack pnpm exec vitest run src/lib/trackingFanout.test.ts src/hooks/useGuardianLiveBusLocations.test.tsx
```

### 12.2 Bounded Recovery relay profile

`run-recovery-candidate.yml` now exposes `relay-viewers-500`. It is deliberately
bounded to:

- 10 synthetic buses in the Recovery project;
- 50 synthetic guardian accounts per bus, 500 simultaneous authorized SSE
  connections;
- the actual GPS receiver server (`createDirectGpsServer` with the direct batch
  writer) writing to the Recovery database;
- the existing Recovery-only batch wrapper setup and cleanup, now shared through
  `installRecoveryGpsBatchFunction` / `restoreRecoveryGpsBatchFunction`;
- the reviewed commit-time wake-up trigger extracted from the pending
  `20261130120000_tracking_fanout.sql`, installed for the run and removed
  afterwards;
- the actual fan-out server and coalescing core, with a Recovery read adapter;
- initial snapshot, three position rounds, relay interruption with fallback
  polling, relay restart catch-up, and scoped revocation;
- final database and viewer coordinates compared with the exact fix each test
  bus sent, including after restart and after revocation.

The normal GPS path does not call `pg_notify` from the harness. An accepted
update reaches viewers only if the database trigger fires. A missing trigger or
listener therefore fails the delivery wait instead of passing on a harness
notification. The production `tracking_fanout` SQL migration remains uninstalled;
only its reviewed trigger section is installed temporarily and removed before
the schema fingerprint check. This is a relay-path test, not a production
migration test.

Local rehearsal evidence (synthetic, no hosted credentials):

```bash
node --test tests/release/tracking-relay-recovery.test.mjs
# 10 buses, 500 connections, missed-publish reconciliation, restart
# reconciliation, revocation and final positions: pass

node --test tests/release/recovery-relay-viewers.test.mjs
# profile, scope, snapshot freshness, trigger-only notification and
# 500-viewer sent-coordinate comparison: pass
```

### 12.3 Hosted run status

**Not executed in this checkpoint.** Main PR #537 was merged at
`02424cfa066205a5bd95263bade8a202843ccf61`, and the candidate was updated from
that resulting `main`. The protected workflow still must be dispatched from
`main`, and the `recovery-capacity` environment requires a human reviewer. The
exact action is:

1. Confirm `capacity/recovery-tracking-fanout-capacity` resolves to the current
   reviewed candidate head, and pass that same SHA as `candidate_sha`.
2. Dispatch `Test Recovery capacity candidate` from `main` with
   `candidate_branch=capacity/recovery-tracking-fanout-capacity`,
   the exact commit as `candidate_sha`, and `profile=relay-viewers-500`.
3. Approve the `recovery-capacity` environment review.
4. Attach the `recovery-candidate-<run_id>` artifact and its `evidence.json`.
5. Check `evidence.recoverySetup.manualNotifications=false`, the round-two and
   round-three delivery waits, `finalPositionMismatches*` and
   `finalDatabaseMismatches*` before accepting the result.

The available token can merge the reviewed main PR but has not been shown to
have Actions dispatch permission. A maintainer with Actions write permission
must dispatch, or an actor with repository contents write can send a
`repository_dispatch` event of type `recovery-relay-candidate` with the same
`candidate_branch`, `candidate_sha` and `profile` payload. Either route still
requires the `recovery-capacity` environment reviewer.

The highest measured result in this checkpoint is therefore the local
10-bus/500-connection relay rehearsal. It is **not** a hosted 10,000-bus or
500,000-socket result and does not change the cost table or the Free-plan
blockers in sections 5, 6 and 9.

### 12.4 Hosted relay failure and auth-verification fix — 2026-12-04

Failing candidate: `aa8a70824346542ed0480eccca413eeac10b4e94`.
Hosted run: `47435053972`, measurement job `145398393474`, artifact
`recovery-candidate-47435053972`.

Observed: fixtures, cleanup rehearsal, 511 sign-ins, receiver startup and the
initial 10-bus GPS stage passed. At `stage=relay`, the first 500-viewer cohort
attempt threw `RELAY_VIEWER_HTTP`; the old error discarded the response status.
Cleanup restored both temporary database changes. The artifact does not prove
whether the status was 401, 403, 429, 503 or another value.

Locally reproduced hypothesis: token verification is the first operation in the
SSE handler, before authorization. For legacy symmetric Supabase access tokens,
`getClaims` falls back to `GET /auth/v1/user`; Supabase documents 30 requests per
five minutes per IP by default. A 500-viewer cohort cannot verify each connection
that way. The hosted artifact omitted the HTTP response status, so this run does
not confirm 429 or any other status. It is not evidence of a guardian-link
authorization denial or a connection-limit breach.

Fix in this branch:

- Keep the Recovery-only JWKS preload, verified-claim cache and HS256
  Auth-issued-session handling in `scripts/lib/recovery-relay-viewers.mjs`.
- Restore `apps/tracking-fanout/index.mjs` to the pre-task `aa8a708` deployable
  behavior. Production keeps the existing TTL-managed Auth client and its
  signature, tenant, session and link checks.
- Sign in one driver, one correctly linked guardian and the unlinked account
  first, using the same pacing guard. Exercise the driver's initial GPS and the
  real SSE handler. Require linked 200 with a snapshot and unlinked 403 before
  starting any of the remaining sign-ins.
- Only after that preflight passes, sign in the rest of the cohort and open all
  500 viewer sockets. A failed preflight leaves `signInProgress.remainingStarted`
  false and cannot create the 500-viewer auth burst.
- Count sanitized HTTP statuses, verification outcomes, authorization SQLSTATEs
  and connection-limit events. No tokens, identifiers, payloads or provider
  messages are recorded.
- Preserve all 10 buses, 50 viewers per bus, 500 sockets, GPS rounds, fallback,
  restart, revocation, final-position checks and cleanup.

Local reproduction and regression:

```bash
node --test tests/release/tracking-fanout-http.test.mjs
# old server with a simulated 429 verification error: 31/31 returned 503
# fixed trusted HS256 verifier: 31/31 returned 200
# verification and authorization diagnostics: pass

node --test tests/release/recovery-relay-viewers.test.mjs
# failed probe: calls [driver, linked guardian, outsider, probe]; remaining
# sign-ins never start; success starts them only after the probe
node --test tests/release/direct-gps-batch.test.mjs
```

The next hosted run must confirm the probe statuses, `signInProgress`,
`jwksKeys`, `legacySymmetricSessions`, `relayDiagnostics` and the existing
delivery and final-position gates. Local evidence does not prove hosted token
mode, a hosted 429, or hosted 500-socket behavior.

Dispatch attempt on 2026-12-04 for candidate
`e3a2812ee785a1c39a2adce66510968b4bd624ee` returned HTTP 403:
`Resource not accessible by personal access token`. The available token can
push the candidate and update the draft PR but has no Actions dispatch write
permission. A maintainer with Actions write permission must dispatch; the
`recovery-capacity` environment reviewer must then approve. No hosted result is
claimed for this fix.

### 12.5 Hosted relay run 2026-12-05 — authorization database failure

Run `47462370667` executed the reviewed `relay-viewers-500` profile against
candidate `c1e8d350a147f5bcf99ae02aad3f40250771f763` (no code difference from
merged `main`). Artifact: `recovery-candidate-47462370667`.

The preflight passed: 511 synthetic sign-ins, one JWKS key, no legacy symmetric
sessions, a valid session window, linked probe `200` with a snapshot, and the
unlinked probe `403`. The failure was in `openViewers`, not in token
verification or the connection limit:

- `viewerHttpStatuses`: `{ "200": 110, "403": 1 }`.
- `relayDiagnostics`: `{ "200": 111, "403": 4 }`.
- `authorizationErrors`: 3. `authorizationDenied`: 4.
- No SQLSTATE, verification failure, missing bearer, invalid topic, subscriber
  failure or connection-limit count was recorded.
- `Promise.all` aborted the remaining connection attempts after the first
  viewer `403`; only 111 of 500 HTTP results were observed.

The unlinked probe accounts for one of the four denials. Three authorization
calls threw without a SQLSTATE; the server converted those database failures
into `403` and the harness treated the first one as a permanent denial. This is
not evidence that the guardian link was wrong, and it is not a 500-socket
capacity result.

Fix:

- `apps/tracking-fanout/server.mjs` now returns `503` with `Retry-After: 5` when
  authorization fails because the database is unavailable. SQLSTATE `42501`
  remains a `403`; a null authorization result remains a `403`.
- `scripts/run-recovery-relay-viewers.mjs` retries only `429` and `503` viewer
  responses, up to three attempts, with bounded jitter. `403` is still
  authoritative and is not retried.
- Regression coverage: `tests/release/tracking-fanout-http.test.mjs` and
  `tests/release/recovery-relay-viewers.test.mjs`.

The next hosted run must show either 500 `200` viewer streams or a sanitized
503/retry record that explains the remaining failure. A reduced or mocked run
is partial evidence only.

Two validation attempts on 2026-12-05 failed before measurement. Run
`47550858183` used the merged `main` SHA as `candidate_sha`, and the workflow's
`test "$CANDIDATE_SHA" != "$GITHUB_SHA"` guard rejected it. Run `47551258546`
used the empty pin commit `2f437d3`; the candidate checks passed, but the
unauthenticated `GET /repos/.../environments/recovery-capacity` call returned
`403`. The same endpoint returned `200` from the control workstation, so the
failure was the runner's unauthenticated API request, not missing environment
protection. The workflow now requests `actions: read` and sends
`Authorization: Bearer ${{ github.token }}` with bounded retries for that
check.
