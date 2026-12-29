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

## Before running

Follow [protected production procedures](existing-project-security-rehearsal.md)
and [capacity controls](hosted-tracking-capacity.md). The owner approved
the project and a one-bus integration; the following release work is still
required and is not performed by this branch:

1. Review and merge the exact code head after required checks pass. Create
   and review a protected production fixture/cleanup release; do not use the
   recovery-only fixture writer or delete all test rows. Take verified
   encrypted recovery evidence using the approved production release process.
2. Through the protected release, create one uniquely identified synthetic
   district, school, bus, route, trip, driver, and up to 50 explicitly linked
   guardian Auth accounts. Create a separate negative-control account and
   exact ownership manifest for every created object. Use unique random IDs,
   no real children, no real emails, no notifications, no Stripe operations.
   No new real customer traffic. Establish and review the FK-safe cleanup
   for the manifest before committing any fixtures; don't disable triggers.
3. Provision a short-lived private read gateway login using the standing
   role/grant checks and approved credential delivery, not the relay or a
   service role. Verify actual TLS, role, privileges and read-only behavior;
   retain the explicit provider grant exception without expanding it. Keep
   the credential out of chat, the repo, stdout, common environment files,
   Docker's ingress/broker containers and public relay. Revoke on cleanup.
4. Obtain fixture driver's token/device credential through the existing
   authorized trip flow, and derive the exact opaque topic from authorized
   application data. Create the same protected manifest for the writer and
   gateway, valid for at most one hour; neither receives the actual tracking
   token, passwords or device credential in this manifest.

The operator must supply the following exact JSON fields, derived from the
protected fixture release (no values in Git):

- `runId`, `tenantId`, `driverId`: UUIDs (driver is the Auth/profile UUID).
- `guardianIds`: 1–50 distinct linked guardian Auth/profile UUIDs.
- `topic`: the exact `safebus:bus:` topic plus 64 lowercase hex characters.
- `trackingTokenSha256`, `deviceCredentialSha256`: SHA-256 hex digests
  of the exact issued credentials.
- `expiresAt`: integer Unix epoch seconds, no more than 60 minutes ahead.

Install the release-owned, read-only, non-shared
`production-integration-scope.json` in each service's private
`CREDENTIALS_DIRECTORY`. Do not configure from an unverified manifest.
Require separate OS users, protected socket directories, no public listeners
or external reverse-proxy route, TLS to Supabase and existing resource bounds.
The previous Docker overlays are strictly internal; adapt the reviewed Linux
service deployment for this integration, not a public Compose port mapping.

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

Run one controlled end-to-end sequence (four fresh fixes at three-second
cadence) and verify each RPC commit and stored final coordinates against the
authorized guardian client, including progress/ETA where the fixture geometry
supports it. Verify one shared read/publication per update after admissions,
all 50 guardians, unrelated denied, unlink/revoke closes generation, old
token cannot receive new data, and gateway loss stops delivery. Stop
immediately for unexpected tenant, notifications, auth or DB errors, or
resource exhaustion. Hold no real or production credentials in logs.
Record only aggregate test evidence, not fixture passwords/JWTs.

Stop integration services, close private sockets, disable/rotate the
short-lived login, end the synthetic trip, and remove only the exact created
manifest objects using reviewed cleanup. Verify every prior record remained
unchanged and there are no test sessions, credentials or routes left for
this run. Do not reset the database, change provider grants, enable billing,
or activate public tracking. Report actual commit/transport evidence separately
from future 5,000-bus qualification.
