# Hosted tracking: evidence and execution boundaries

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

- Use **Prepare isolated hosted capacity schema** on the reviewed current main
  SHA, with `mode=rehearse` and confirmation `PREPARE_HOSTED_SCHEMA_ONLY`. Only
  attest isolation after checking the new project's provider settings below.
  The independent hosted reviewer must confirm these again before preflight.
  The workflow cannot infer dashboard settings from an empty database.
- The first **hosted-capacity** job checks the pinned project, verified TLS,
  database emptiness, provider hooks and the dedicated test key pair. The
  **production** job only reads the pinned application schema in a consistent
  snapshot. It cannot access the test URL or private key. Do not copy secrets
  between environments, reuse Recovery credentials or change review protections.
- The repository contains only the public recipient. Keep the matching private
  key in the hosted-capacity environment secret `SAFEBUS_HOSTED_SCHEMA_UNSEAL_V1`.
  A key change requires a reviewed replacement public key and corresponding
  hosted-only secret. No key or database URL is an input or artifact.
- The public workflow transfers one encrypted schema artifact. Anyone may
  download its ciphertext while it exists. The cleanup job checks the run,
  attempt and artifact identity before deleting it; if interrupted, check for
  remaining ciphertext (one-day retention). Never attach plaintext SQL or logs
  containing definitions. A retry requires a fresh dispatch, not an old export.
- The second **hosted-capacity** review gates decryption. Reject changes to the
  revision, dispatch, attempt, mode, digest, project, source fingerprint or
  empty baseline. Restore only into the pristine pinned target, compare catalogs,
  quarantine access, roll back and compare a fresh read-only fingerprint.
  Verify the rehearsal evidence says `committed: false` and `rollbackVerified: true`.
  No reset, migration replay, installation or load run is authorized by rehearsal.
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
