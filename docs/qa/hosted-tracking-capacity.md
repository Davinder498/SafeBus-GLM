# Hosted tracking: evidence and execution boundaries

## Current production qualification direction

The current run targets **5,000 buses** and **15 minutes**, with a limit of
**99,997 new active accounts** on the existing production project. Count
5,000 drivers, 94,994 guardians, two authority admins and one signed-in
negative control denied access. Never reuse the three existing users. This is
a reduced viewer test, not evidence for 250,000 guardians. Do not run both stages.
The release, isolation, monitoring, recovery and spending controls still apply.
The separate hosted project below is no longer the intended test target.
The historical hosted-only commands, credentials, isolation and cleanup rules
below remain pinned to that separate target and **must not be reused against
production**. No production fixture writer or cleanup authorization is implied.
Production must use a separately reviewed and protected workflow with synthetic
run-owned fixtures, verified isolation, recovery, cost approval and stop controls.

Drivers report every three seconds. The visible guardian screen and authorized
admin views should update on commit without a second timer. Allocate 19 guardians
to each of 4,994 buses and 18 to each of six. Alternate the extra viewer between
map and progress across buses. Pair the switches in opposite directions in five
waves. Keep one screen per phone and one identity across navigation.
Use the same account count in the per-bus schedule and assessment.
Close the previous subscription before opening the new one, retain identity and sequence, and
do not count a reconnect snapshot as a second fix. A missed fix during navigation
still counts against the scheduled screen. Measure reconnect overlap and extra
requests separately from steady viewing.

Run one 15-minute stage at 5,000 buses. Start the measurement clock only when
all drivers and viewers are connected. No smaller fleet run is a prerequisite.

| Buses | Guardians / open screens | Map / progress visible | Guardians switching once | Time | GPS offers | Expected views across both screens |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 5,000 | 94,994 | 47,497 / 47,497 | 18,998 | 15 min | 1,500,000 | 28,498,200 |

Record minimum and peak open guardian views separately from admin and driver
sessions. In the assessment input, use `minimumOpenGuardianViews` and
`peakOpenGuardianViews`. Measure `maxHealthyGapMs` independently throughout the
stage, not just on receipt. Include `missingSequences` as an ordered list of missed
one-based GPS slots, or an empty array when none are missing. Provide one
summary per profile with the scheduled segments (screen, first GPS
sequence and slot count). The balanced workload gives each screen half the
expected views. The old simultaneous dual-screen reports cannot qualify this mix.

Use `node scripts/production-capacity.mjs plan 5000 --accounts=99997`. Append
the same option after the input file for estimate, budget and assessment. The
unflagged 255,003-account model is a separate reference, not the selected run.
For this budget, set `minimumSyntheticAccounts` to 99997, supply verified
organization-wide `existingMonthlyUsers` for the billing cycle, and include
all costs. Three already counted users leave no reserve for another sign-in by a
new identity, including replacement fixtures. Stop if headroom or zero Auth
overage cannot be verified. Include compute, bandwidth, hosts, maps and generators;
an unused Auth allowance is not spending permission. Assessment also requires
`activeAccounts`, `distinctDrivers` and `negativeControlDenied`.
These modes operate offline; they cannot create fixtures or send traffic,
and their output is not proof of provenance or approval. Record capture-to-commit
and commit-to-view measurements separately, including real Android rendering and
authorized administrator views. Require at least 99% of fixes to reach each
guardian surface within three seconds of capture and no healthy viewer more than
ten seconds behind. A 15-minute pass demonstrates only the tested conditions.

## Delivery release and rollback (database installed, relay not live)

On 2026-12-28, [protected release 52219689374](https://github.com/Davinder498/SafeBus-GLM/actions/runs/52219689374)
installed both pinned changes on production. The install and reverse rehearsal,
encrypted recovery upload, commit, installation receipt and fresh-connection
verification passed. Read-only inspection confirmed 16 enabled triggers and
the guardian and admin functions. Do not rerun the install. The source files
remain under pending; this evidence covers only that pair.

The database role `safebus_tracking_fanout` remains `NOLOGIN`. Never supply a login
to the HTTP relay. The owner retained the provider-wide grant on 2026-12-29.
[Gateway isolation](../../apps/tracking-fanout/README.md) supersedes the prior
provider-removal prerequisite only for the private gateway. The direct database
check still rejects this grant. No login or host release is implied.
Enabling login changes the recovery fingerprint; restore
the reviewed role state before database rollback. GET on the live path returned HTML and the Android
preflight returned 200 rather than 204. No fleet stage or real-device
delivery was measured.

One active Android trip requests a fix every three seconds. The existing encrypted
queue uploads valid samples and retries outages. A location commit wakes the relay
without a second timer. The guardian stream carries the marker and common trip
progress for the same committed version; the authorized baseline supplies only
that family's stop labels. Never join mismatched revisions. The administrative
feed is independent, scoped by authority and protected by the existing role,
session and MFA checks. The legacy fallback and control-data verification timers
are not live-delivery evidence. A slower/offline phone is not a passing sample.

1. Review the actual hosted schema, recovery point, locks and trigger ownership.
   Verify shared bus tracking and shared progress, then the pinned
   `20261130120000_tracking_fanout.sql` including both commit triggers, then
   `20261227183000_live_trip_delivery.sql`. Rehearse only the missing
   forward changes in a protected rollback transaction. Check the provider-owned
   session and MFA trigger permissions, sign-in, session refresh, MFA enrollment,
   revocation, expiry, sign-out and rollback before promotion. A failed trigger
   could interrupt authentication. Do not skip these tests or grant additional
   rights to the relay. No database changes are made by the app builds.
   To rehearse only, dispatch `rehearse-live-delivery.yml` on main with the exact
   reviewed main SHA and `REHEARSE_LIVE_DELIVERY_ROLLBACK_ONLY`. The production
   reviewer must check the maintenance window and recovery evidence before
   approval. The job refuses active or paused trips, unexpected database event
   hooks and baseline drift. It rolls back both pending files together and checks
   restoration. It cannot sign in through the provider or install the release.
   Verify a fresh sign-in separately; a session refresh is not a login.

   After the sign-in, recovery and maintenance checks above, use the protected
   `install-live-delivery.yml` on the exact reviewed main SHA, mode `install`,
   confirmation `INSTALL_LIVE_DELIVERY`. Review the two pinned changes together.
   The job rehearses the install and its exact reverse, retains encrypted recovery
   before commit, then checks the installed definitions on a fresh connection.
   This changes session and MFA hooks, not client builds or relay routing.
   Verify provider login and access revocation again before enabling clients.

   For rollback after draining clients and disconnecting the relay, use the same
   protected workflow on reviewed current main with mode `restore`,
   `RESTORE_LIVE_DELIVERY` and the original install run ID as `source_run`.
   The recovery and installation artifacts must both be retained. A failed
   post-install check does not prevent restoration if both artifacts are present
   and the installed definitions still match. If commit status is unknown or
   evidence is missing, inspect the catalog and reconcile before any retry.
   Do not replay either file.

2. Start the isolated gateway with its reviewed gateway-only credential, trusted
   database CA file (`SAFEBUS_FANOUT_DATABASE_CA`), verified issuer, production
   target and no coalescing. Start its credential-free relay under a separate
   OS identity. Route **only** GET and OPTIONS
   `https://safebus.kids/tracking/live` to the private relay before the SPA rewrite.
   Require TLS, preserve Authorization, stream without compression, buffering,
   redirects or caching, and suppress access logs for this path. Never expose
   health endpoints, query strings, bearer tokens or locations. Check CORS from
   Android and web, listener drop, stalled readers and credential rotation.
3. Only after release review, build Android and web with
   `SAFEBUS_LIVE_DELIVERY=reviewed`. Unreviewed builds remain on the old
   secured path. Verify on real phones and the admin dashboard, including
   pause/resume, screen lock, offline replay, role changes and expired sessions.
   Disable the build opt-in and restore the previous clients first on rollback;
   drain streams, stop relays, then restore the reviewed prior function
   definitions and remove only this release's triggers, RPCs, helpers and index
   through the protected database release. Do not replay migrations or reset data.

**Preflight sizing:** 94,994 guardians and two admins require at least five
relays at 20,000 connections per relay, before reconnect and failover reserves.
The listener and two query slots per relay allow up to 15 database connections.
These are sizing assumptions, not measured throughput or a hosting approval.

For comparison only, model 250,000 concurrent guardian streams,
plus administrators and reconnect headroom. At 20,000 streams per relay, the
minimum by viewer count is 13 relays including the two test admins.
With one listener and up to two query connections per relay, that means up to
39 database connections for these relays alone (not 78). If the observed
60-connection limit is unchanged, that leaves 21 for everything else at full
load. These are planning numbers, not measured demand or proof of spare capacity.
Do not dispatch if this exceeds available headroom. Verify topic affinity,
failover, actual pool usage, the cost of per-viewer checks inside the batched
grant RPC, and address the connection budget before opening a stage. Measure
bytes per progress frame and independent Android render times. A local relay
test, passing SQL fixtures or a plan JSON is not fleet evidence.

### 10,000-bus routing and connection envelope (prepared, not deployed)

For 500,000 simultaneous guardian screens, use the reviewed TLS edge with
[the upstream ring](../../apps/tracking-fanout/affinity.conf) at HTTP scope and
[the exact live location](../../apps/tracking-fanout/live-location.conf) in the
public TLS server, ahead of the web origin. Keep the same upstream identities
on every edge. Each loopback port must terminate at the corresponding private
relay through a verified, encrypted tunnel or a local process. Keep listeners
loopback-only. Budget both downstream and upstream file descriptors and
source ports per destination on each edge; distribute sockets across edge hosts
or distinct private source addresses rather than exhausting one ephemeral port range.
Disable URL logging and response buffering at every hop. Do not
route to an empty ring, publish a health route or point the SPA at itself.

Use twelve relay/gateway pairs, ports 8081 through 8092, each with
`SAFEBUS_FANOUT_MAX_CONNECTIONS=55000` and `SAFEBUS_FANOUT_POOL_SIZE=2`.
This is an explicit deployment profile, not a change to the default admission
limit. Allow at most 36 database connections (12 listeners + 24 reads), including
during replacement: drain before replacing, no overlapping full deployments.
The last read-only sample had 14 clients against 60, leaving only 10 slots
after this reservation at that instant. Recheck other service peaks, provider
reserves, client file descriptors and network capacity before activation.
Eleven remaining relays have 605,000 nominal socket slots. Uneven topic
distribution, multi-bus subscriptions, reconnect overlap and slow readers can
still exhaust individual relays. Hash the topics value, not the cursor or viewer;
a multi-bus list shares work with that list, not necessarily each single-bus key.

A local NGINX routing check used 10,000 distinct synthetic topic keys against
loopback responders. With equal weights of 16 the busiest relay received 907
topics normally and at most 1,017 with each of the 12 peers removed in turn.
At 50 viewers per topic this maps to 50,850 assignments in the worst case.
It exercised neither 500,000 sockets nor hosted authorization, GPS or devices.
Require measured admission, latency and memory evidence before using the profile.

At one fix per three seconds, 10,000 watched buses require about 3,333 combined
reads/s under ideal affinity, **not** 3,333 permission decisions/s. At 50 distinct
sessions per bus, SQL still performs about 166,667 individual viewer checks/s,
plus representative authorization and other workloads. With 24 query slots the
mean combined read would have to be below 7.2 ms even without competing work.
Do not treat this ceiling as measured performance. Reject a rollout if queue
refusals, latency, reconnect behaviour, access cuts or resource headroom fail.

The new partial index is independent of the installed pair. Use **Install or
remove open trip lookup index** on the exact reviewed main after maintenance
and recovery review, mode install and confirmation INSTALL_OPEN_TOPIC_INDEX.
The runner refuses open trips, drift and blocking locks, rehearses the inverse
and verifies on a fresh connection. Restore with RESTORE_OPEN_TOPIC_INDEX in
restore mode before reversing the underlying live delivery migration. The
inverse drops only the exact new index; no row data, grants or login changes.
Keep clients on the previous secured path until provider remediation, restricted
login, reviewed private hosting, TLS, real device and authorization checks pass.
Roll back client opt-in first, drain live connections and remove the route
before stopping processes. Never use the old installer to add this index.

## Historical isolated-hosted preparation

## Scope

Hosted capacity is a new isolated Canada Central project. The reviewed public project
reference lives in [the target manifest](../../config/hosted-capacity.json). Never
use a custom URL, the production project or either Recovery reference as a writer.
Neither a schema installation nor this document qualifies a stage. This branch is
preparation, not a live load dispatcher or a release.

### Local tools

- `node scripts/hosted-capacity.mjs plan 500` prints the exact plan. Valid stages
  are 10, 100, 500, 1000 and 5000; only the last three are formal qualification.
- `node scripts/hosted-capacity.mjs estimate 500 quote.json` reads the explicit
  cent-denominated costs and organization usage. Missing values are not free.
- `node scripts/hosted-capacity.mjs budget 500 review.json` checks stage identity,
  previous stage, cost, quotas, expiration and review evidence. This is NOT a
  trusted signature or an authorization to send traffic. A reviewed protected
  environment and independent approval are still required.
- `node scripts/hosted-capacity.mjs assess 500 evidence.json` evaluates supplied
  measurements and individual viewer coverage. An offline pass cannot verify
  their provenance. Do not use this command to produce a release approval.
- `node --test tests/release/hosted-capacity.test.mjs` exercises the gate and
  offline workload contract. No service credentials are required.

## Connection rehearsal

Use the existing loopback fan-out server, synthetic claims and synthetic database.
The traffic is not hosted and sign-ins are not real. The local rehearsal script
counts connection failures even on eventual success. The default unpaced burst
and the separate bounded connection comparison must never be pooled. The latter
is setup only; never throttle the measured workload to hide rejected traffic.
The 10-bus/500-viewer loopback burst completed three rounds, reconciliation and
revocation. Separate instrumentation recorded ECONNREFUSED before eventual
connection; do not infer a reliable concurrency limit. Use `RAMP_BATCH=100`
as a separate generator control, not a replacement for an unpaced cohort.
Windows loopback runs admitted 500 concurrent sessions after retries. Admission
in batches of 100 also reached 5,000 local sessions without reported retries.
These are short transport checks, not proof that a generator can sustain a stage.
Do not attribute a local TCP error to a hosted database or Auth.

## Schema, secrets and isolation

- Only a reviewed current main SHA may use the manual schema preparation action.
  The isolation job uses the **hosted-capacity** environment, new database URL
  secret and CA variable, and checks target identity and emptiness. This is
  separate from the production environment's protected schema-only read.
  Environment secrets do **not** propagate between jobs. Do not copy production
  secrets into the test environment or repoint Recovery credentials.
- The production protected import job needs its own authorized binding for the
  new destination. It must stop if that binding or the latest reviewed source
  fingerprint is unavailable. No migration replay, reset or restore to a
  non-empty target. Inspect the summary and rehearsal rollback separately.
- Leave Data API and signup off. Verify the provider settings, mail, scheduled
  tasks, hooks, external destinations and RLS. Use a test-only delivery sink.
  A clean schema, a project name or passing TLS check does not establish isolation.
- Require signed synthetic run ownership, exact tenant IDs and a negative
  cross-authority control. Close the API first. Refuse foreign data, missing
  ownership or identity mismatch. Do not reuse the old trigger suspension
  authorization. Preserve evidence and leave the target quarantined on any
  failure; never broaden cleanup or reset to unblock a run.
- No privileged token, user email, position, connection string or driver secret
  is test evidence. Do not attach raw account manifests to issues or artifacts.

## Required platform guards

The new project lives in a shared Pro organization. Never supply the production
URL or organization billing access to a load generator. Migration and installation
follow the existing protected review route; bootstrap does not mean the runtime
or harness is installed. The test-only stage credential set must remain quarantined
until approval: no workload can use a Recovery service client, pooler or cleanup.
The schema rehearsal does not grant rider access. After private role tests, allow
only the minimum calls for the approved journey. Authorized per-session traffic is
required for qualification, not trust in a token claimed by a generator.

## Test-only switches

Production defaults stay unchanged. A reviewed hosted build must match the
target in the manifest. Browser fan-out requires the hosted-capacity Vite mode
and a reviewed same-origin proxy origin. No relay origin is approved by default.
Distribute clients by whole bus, report server instance counts and sum database
read attempts across all instances. Separately measure duplicate reads for the
same bus and authorization work. A 3-second fan-out window does not guarantee
3-second map renders. Run the current-polling browser baseline before switching
the relay on. Do not remove RPC fallback or change map permission checks.

The Android cadence is an isolated qualification build, not store signing.
A debug build or synthetic Gradle marker does not establish the real endpoint,
native battery life or background GPS. Record foreground, background, screen
off, lost service, queue replay, expiry, lifecycle and trip-stop device evidence.

## Stage review

Keep the full run clock off until all expected drivers are reporting and all
50 independent authenticated guardians per bus are concurrently watching.
Run 10 and 100 first; obtain independent review before every increase. Keep every
request, scheduler miss, socket refusal and retry in the evidence. Reconcile
acknowledged fixes independently from interleaved per-viewer samples. Report
stream and browser freshness, not just successful HTTP connections.

Disallow progress for lost fixes, privacy failures, wrong target or budget risk.
Isolate revoked sessions immediately, and also reject unlinked and cross-authority
access. On sustained overload stop, diagnose, and rerun the same stage. Retain
current deployment as the rollback path. Require new approval and a fresh quote
after any change to hardware, data flow or stage size.

Do not add Redis speculatively. Compare the identical authenticated workload
only after measured duplicated database reads, distribution or reconnect delay
blocks a stage. PostgreSQL remains authoritative. Exercise restarts, expired
authorization, dropped notices and replay; never infer recovery from Pub/Sub.

## Cost worksheet

A subscription is not a stage budget. Prices and current shared usage must be
rechecked before approval. Protect the main service's allowance; do not estimate
remaining credits by subtracting only this project. The stage account model
includes one negative control. Authentication refresh, ramp, login bursts,
retries, warm-up and partial failed runs must be budgeted.

Use the provider dashboard for shared usage and reserve a separate margin for
the main application. Quote generator nodes and TLS termination, fan-out servers,
network, web map tile sessions, test-only Android distribution, CPU, storage,
Redis if tested, logs and cleanup. Abort on missing telemetry or breached limits;
do not enable automatic upgrades.

The following table records the **superseded** isolated-hosted proposal, not the
current production qualification stages above:

| Buses | Guardians |   Time | Driver GPS offers | Three-second viewer intervals |
| ----: | --------: | -----: | ----------------: | ----------------------------: |
|    10 |       500 |   60 s |               200 |                        10,000 |
|   100 |     5,000 |  180 s |             6,000 |                       300,000 |
|   500 |    25,000 | 15 min |           150,000 |                     7,500,000 |
| 1,000 |    50,000 | 30 min |           600,000 |                    30,000,000 |
| 5,000 |   250,000 |    8 h |        48,000,000 |                 2,400,000,000 |

The last row alone is 48 million readings **at three seconds**, not the
five-second model. Budget for 255,001 distinct synthetic identities, not the
previous aggregate fleet mix. A guardian interval is not necessarily a message
or map tile fetch. Do not label offered work delivered.

References: [Supabase pricing](https://supabase.com/pricing),
[Supabase quotas](https://supabase.com/docs/guides/platform/manage-your-usage),
[Redis message delivery](https://redis.io/docs/latest/develop/pubsub/),
[open arrival rates](https://grafana.com/docs/k6/latest/using-k6/scenarios/concepts/open-vs-closed/).

## Preflight evidence (no hosted stage)

The new project was verified healthy under the same organization and in Canada
Central. On the empty target a bounded catalog check returned zero public tables,
Auth users, storage objects, vault items, delivery hooks and scheduled-job extension.
Owner reports the Dashboard settings complete. Verify the actual state again
before rehearsal. No subject location or paid test workload was sent.

Local synthetic loopback only: 500 simultaneous connection attempts triggered
268 connection refusals followed by successful retries. Marker reconciliation,
listener restoration and revocation completed. The local generator control
used a separate admission ramp of 100 and reported zero retries at both
500 and 5,000 simultaneous streams. Do not pool these results. Check admission
limits on generators and real servers separately under a synchronized burst.
The 250,000-session offline coverage test checks counting and unique seat
assignments; it does not open 250,000 sessions.

The new scope verifier rejects a mismatched environment, run ID, account
metadata, synthetic email list or demo tenant. The legacy destructive cleanup
code remains pinned to Recovery and is NOT authorized on this target.
The new hosted path does not yet create or erase synthetic identities or expose
an executable paid stage. No Redis trial or new owner billing decision is implied.
The identity check does not validate sign-up toggles, delivery controls or provider
entitlements. No database credentials are passed through artifacts.

A signed-in Android qualification build must be tested with genuine trip-start,
Android position and background service permissions. Pressing Stop must end
collection and transmission. Check late callbacks, queued events arriving after
a newer live fix, replacement devices and bus reassignment without retaining
customer payloads. Record GPS receipt, upload, battery and UI render separately.
The signed test APK is not for store distribution. Same-version conflicting
coordinates are rejected; equal-timestamp fixes without a shared sequence are not
yet a validated ordering contract between transports.
