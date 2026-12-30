# Dell — controlled existing-project integration

Owner direction (2026-12-29): use the existing BusSafe Supabase Cloud project,
not another cloud project or locally hosted Supabase. The completed Dell
synthetic rehearsal is evidence of component interoperability; do not repeat
it simply to reconfirm the same result. Functional integration with the real
database and authentication is distinct from fleet qualification.

## Current facts and limits

The validated project is `ckrkfylsyihwouvesypm`. Read-only preflight found
existing test records (six Auth users, three tenants, four buses, two students,
32 trips); preserve them all. The existing authenticated
`public.ingest_driver_location_event` RPC and private tracking authorization
and snapshot functions are deployed. The dedicated GPS receiver role and
private SQL batch RPC are not. The existing read-only fan-out role is NOLOGIN.
The existing approved provider grant exception applies only to the private
read gateway, not to a write credential.

The new opt-in writer calls the authenticated production RPC over HTTPS with
the independently verified fixture driver's bearer and a publishable key.
It does not require a database write credential or service-role key. Its
private socket does not accept an identity supplied by the driver. This is
one HTTP RPC per fix, not the direct SQL microbatch optimization; it proves
functional integration only. Existing direct writer and production clients
are unchanged. The normal Centrifugo pilot remains restricted to the reviewed
hosted-capacity project.

## Protected activation and retirement

Follow [protected production procedures](existing-project-security-rehearsal.md)
and [capacity controls](hosted-tracking-capacity.md). The owner approved one
marked QA district and subsequently approved retaining it in a **disabled**
state, instead of immediately deleting records protected by existing retention
triggers. The protected workflow `release-dell-integration.yml` now prepares
one driver, 50 linked guardians and one signed-in unlinked guardian, a dedicated
demo district, school, bus, route and trip. It uses the Auth Admin API only in
the reviewed protected GitHub job. No administrator identity from another
tenant is used, no real emails, students, push devices or Stripe requests are
created. The internally marked synthetic agreement and one-bus trial projection
are test gate state only, not executed legal receipts or actual billing.

Prerequisites:

1. Review and merge the exact code head after required checks pass.
2. Prepare the Dell host runtime and private signing/encryption key **before**
   activation; the credential expires 45 minutes after fixture provisioning.
   Download the exact merged commit archive (GitHub Code → download ZIP at the
   selected commit), unpack it under your Ubuntu home, **not** /mnt, and run
   `pnpm install --frozen-lockfile` as your ordinary Ubuntu user from the
   clean release archive. Run
   `sudo bash apps/tracking-pipeline/dell-integration/host.sh prepare <exact-main-sha>`.
   This installs dedicated non-login OS identities, copies the clean source
   to a root-owned release directory, verifies positive and negative local
   systemd network controls, tests the private credential loader in the real
   gateway account and starts the actual scoped writer with an expiring dummy
   manifest and no allowed IP networking, validates Centrifugo configuration, prebuilds the
   pinned images and checks the internal Docker bridge; it stops its own
   containers afterwards. Do not activate if this fails. Existing containers
   and volumes are not touched. The first installation may take several
   minutes and needs disk space for the copied dependencies. A failed prepared
   directory is left for inspection, not overwritten or reused.
3. In the repository's protected `production` environment, configure the
   environment variable `SAFEBUS_DELL_INTEGRATION_PUBLIC_KEY` with a 3072-bit
   or larger RSA public PEM generated on Dell. Keep the corresponding private
   PEM on Dell's Linux filesystem, mode 0600; never upload it or use it as a
   GitHub secret. Configure the production-environment secret
   `SAFEBUS_DELL_INTEGRATION_SERVICE_ROLE_KEY` from the existing project's
   server-only Auth-admin credential. Never paste it into chat. Reuse the
   existing verified DB DSN, CA, publishable key and backup public key.
4. Generate one UUID on Dell. Dispatch **Activate or retire Dell QA
   integration** from main with mode `activate`, exact main commit SHA,
   `run_uuid` equal to that UUID, and `ACTIVATE_DELL_QA` confirmation.
   Complete the protected environment reviewer approval. The workflow
   verifies reviewed code and target identity, checks scope and gateway login
   are unused, uploads encrypted scoped recovery evidence before writes,
   creates marker-owned accounts, then commits the bounded domain fixture
   in one transaction only after its protection checks pass. The recovery
   record establishes the run's prior absence and disabled gateway baseline;
   it is not a full database backup. The workflow enables only the existing
   gateway role, with a four-connection limit, SCRAM verifier, 45-minute
   password expiry and real privilege/TLS probe. It adds no grants. An
   activation failure attempts scoped retirement.
5. Download the **encrypted** `dell-qa-credentials-<workflow-run-id>`
   artifact onto Dell. The protected workflow never prints a password, JWT,
   service role credential or DSN. On Dell, run
   `node scripts/prepare-dell-credentials.mjs /absolute/artifact/path /absolute/private-key.pem /absolute/new/private-directory`
   on the checked-out reviewed code; it verifies/decrypts the envelope, splits
   private files, and removes the combined plaintext payload. Do not copy
   these files to Windows mounts or the relay. Start the host services only
   after their deployment isolation is verified. Run
   `sudo bash /opt/safebus-dell-qa-<exact-main-sha>/apps/tracking-pipeline/dell-integration/host.sh run <exact-main-sha> /absolute/new/private-directory`.
   The runner requires the SHA stamped by the encrypted activation artifact
   to match the prepared code. The OS service manager loads the separate
   credentials, with a loopback-only relay and cloud endpoint IP allowlists
   for gateway and writer. It starts a separate internal Docker network
   without published ports and invokes the bounded real-client runner using
   only the fixture account credentials. The local QA services shut down
   automatically (even on failure); protected cloud retirement is a separate
   mandatory step. The artifact contains no
   service-role key, and its one-day GitHub retention does not extend the
   45-minute login expiry.

The preparation helper produces `production-integration-scope.json`,
`release-sha`, `tracking-dsn`, `database-ca.pem`, `publishable-key` and
`client-fixture.json` as separate owner-only read-only files. Provision each
service with only its intended files via Linux credentials; the gateway alone
gets the DB login. The client fixture contains only synthetic account
credentials and issued trip/device tokens; it is not the public frontend.

The protected fixture release constructs the following exact JSON fields (no values in Git):

- `runId`, `tenantId`, `driverId`: UUIDs (driver is the Auth/profile UUID).
- `guardianIds`: 1–50 distinct linked guardian Auth/profile UUIDs.
- `topic`: the exact `safebus:bus:` topic plus 64 lowercase hex characters.
- `trackingTokenSha256`, `deviceCredentialSha256`: SHA-256 hex digests
  of the exact issued credentials.
- `expiresAt`: integer Unix epoch seconds, no more than 60 minutes ahead.

Install the release-owned, read-only, non-shared
`production-integration-scope.json` in each service's private
`CREDENTIALS_DIRECTORY`. Do not configure from an unverified manifest.
On Dell/WSL, systemd can present root-owned credentials as mode 0440 because
the ACL mask appears in the group bits. The loader accepts that form only
inside a protected systemd service credential directory; ordinary source
credentials stay mode 0400. The prepare step exercises actual unit startup
with dummy credentials; failures stop preparation. Fixed startup-stage
labels in the journal help diagnose failures without exposing exceptions,
DSNs or keys.
Require separate OS users, protected socket directories, no public listeners
or external reverse-proxy route, TLS to Supabase and existing resource bounds.
The previous Docker overlays are strictly internal; adapt the reviewed Linux
service deployment for this integration, not a public Compose port mapping.

The first protected activation was retired successfully after both service
processes rejected systemd’s root-owned 0440 scope credential. No QA account
signed in; all 52 accounts and the gateway login were disabled. The failure
was in host startup, not measured tracking capacity. Do not reuse retired
credentials or create another retained fixture without owner authorization.

The second Dell attempt passed local startup and credential checks but stopped
at the database-role stage. Supavisor logged a session-pool connection for the
restricted role. Upstream issue #1272 documents loss of read-only startup
options; the protected SQL-based probe used a different initialization path.
Both runtime connection paths now use the same explicit, verified SQL session
initialization as the protected probe. No provider grant or persistent role
setting is changed.

Before another fixture activation, dispatch the protected workflow in
`probe` mode with `PROBE_DELL_QA`, the current reviewed SHA and an already
retired QA UUID. This executes the shared session initializer and LISTEN
statements against the actual reviewed database endpoint from GitHub, using
only the existing protected release connection. It requires the gateway login
already be disabled and no active Dell QA districts; it creates no database
records, account, role, grant or credential artifact. It proves SQL session
initialization and LISTEN, not the restricted gateway identity or Dell
connectivity. The latter still require the separately authorized integration.

## Explicit opt-in settings

- Writer entrypoint: `node apps/tracking-receiver/production-integration.mjs`.
  Set `SAFEBUS_RECEIVER_API_INTEGRATION=1`,
  `SAFEBUS_RECEIVER_TARGET=production`,
  `SAFEBUS_RECEIVER_SUPABASE_URL=https://ckrkfylsyihwouvesypm.supabase.co`,
  and the publishable key in `SAFEBUS_RECEIVER_PUBLISHABLE_KEY`. No DB
  settings, service-role key or existing private SQL writer setting.
  The service verifies the JWT, exact driver and credential hashes, sequence
  1–20, timestamp freshness and expiry. It permits one in-flight batch,
  at most 100 API calls per process lifetime and at most one call per second.
  Do not restart to reset the call budget. Driver keeps 3-second cadence.
- Private gateway and loopback relay: use the existing production target,
  and `SAFEBUS_FANOUT_CENTRIFUGO_PILOT=production-integration` on both.
  Only the gateway gets the protected scope file, signing key, read-only
  DB credential and CA. Gateway verifies exact topic, guardian profile,
  tenant grant, membership, session and expiry. Both reject normal SSE and
  the gateway rejects non-session private requests. Session grants cannot
  outlive the manifest. Use isolated Centrifugo and Valkey with separate
  integration keys and no public proxy.
- The committed customer web/Android build remains unchanged. Use the
  existing actual client transport module in a private Node rehearsal with
  real Auth credentials, not a public release toggle. A future reviewed app
  build/HTTPS deployment must verify normal device/browser operation.

## Acceptance and stop

Run one controlled end-to-end sequence (one initial fix, three measured fixes at three-second
cadence, one revocation-boundary fix, one final fix) and verify each RPC commit and stored final coordinates against the
authorized guardian client, including progress/ETA where the fixture geometry
supports it. Verify one measured shared snapshot read per update after admissions and delivery of each publication,
all 50 guardians, unrelated denied, unlink/revoke closes generation, old
token cannot receive new data, and gateway loss stops delivery. Stop
immediately for unexpected tenant, notifications, auth or DB errors, or
resource exhaustion. Hold no real or production credentials in logs.
Record only aggregate test evidence, not fixture passwords/JWTs.

Stop integration services, close private sockets, and dispatch the same
protected workflow with mode `retire`, the exact same run UUID, current main
SHA and `RETIRE_DELL_QA`. Retire the fixture's gateway login, terminate only
its gateway connections, revoke device/tracking/QR credentials, end the trip,
mark links and bus inactive, disable the synthetic profiles and district and
ban the exact marker-owned Auth accounts. Retain these marked synthetic
records under the owner's approved retention process; do not delete guarded
records or disable triggers. If a workflow is cancelled or retirement fails,
run the protected retire operation immediately for that UUID; do not assume
password expiry alone retires a district. Verify no active fixture access,
no actual notification delivery, and no changes to pre-existing tenant data. Do not reset the database, change provider grants, enable billing,
or activate public tracking. Report actual commit/transport evidence separately
from future 5,000-bus qualification.
