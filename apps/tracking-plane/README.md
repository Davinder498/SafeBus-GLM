# SafeBus tracking plane on Fly.io

The production real-time plane: write-driven GPS delivery for 5,000–10,000
buses at a 3-second cadence, with the control plane (authorization) fully
decoupled from the data plane (positions). Runs only on managed platforms —
no Dell/self-hosted hardware. Replaces the retired Dell WSL2 deployment; the
read-driven gateway/relay and nginx SSE layer are not part of this plane.

## Architecture

```
drivers ──POST /tracking/v2/location──► receiver (Go, public, no credentials)
                                          │ batches of 100 / 50 ms
                                          ▼
                                       writer (Node, private)
                                          │ one transaction per batch
                                          │ post-commit publish records
                                          ▼
                                       broker (Go, private) ──► Valkey (stage + generation registry)
                                          │ resolve current channel generation
                                          ▼
                                       Centrifugo (private) ──► guardian phones
guardians ──POST /tracking/centrifugo/session──► gateway (Node, public)
             token ≤300 s, generation registered, initial snapshot published
ACL changes ──pg NOTIFY──► gateway ──retire generation + disconnect (fail closed)
```

Invariants preserved from the reviewed Dell design:

- The receiver holds no credentials and rejects credential-looking environment.
- The writer responds success only after the database transaction commits.
- Delivery is best effort: a failed publish is superseded by the next fix.
- A channel is an unguessable generation, never an authorization grant; a
  retired generation receives no further positions even if disconnect fails.
- No live generation registered ⇒ the broker publishes nothing (fail closed).
- Guardians never appear in payloads; topics are opaque `sha256(trip_id)`.
- The gateway role may execute only the two reviewed tracking functions; the
  writer role only the batch wrapper (checked at start and every 60 s).

New invariants for the plane:

- **Write-driven publish**: the writer forwards committed publish metadata
  (from `ingest_verified_driver_location_batch`) to the broker — zero snapshot
  reads on the hot path.
- **Generation registry**: the gateway registers `safebus:plane:gen:<topic>`
  in Valkey (TTL ≤600 s, refreshed by the sweep); the broker resolves it per
  publish. A dead gateway stops all delivery within the TTL.
- **Batched revalidation sweep**: one audience read per subscribed bus per
  `SAFEBUS_GATEWAY_REVALIDATE_MS` (default 60 s) — never per guardian, never
  per fix. Three consecutive failed sweeps retire everything (fail closed).
  The sweep also republishes the authorized snapshot so progress lines refresh.

## Services (all `yyz` — Toronto)

| App | Image | Visibility | Scale (pilot → 5k buses) |
|---|---|---|---|
| `safebus-receiver` | Go `cmd/receiver` | public | 1 → 3 |
| `safebus-writer` | Node | private | 1 → 2 |
| `safebus-broker` | Go `main.go` | private | 1 → 2 |
| `safebus-centrifugo` | Centrifugo v6 | private | 1 → 4+ |
| `safebus-valkey` | Valkey 8.1 | private | 1 → 2 |
| `safebus-gateway` | Node | public | 1 → 2+ |

Build context for every Dockerfile is the **repository root**.

## Owner manual steps (one-time)

1. **Fly account prep** (already opened): set the org spending cap and
   50/80/100% budget alerts; attach a payment method; enable 2FA.
2. Install `flyctl` and authenticate: `fly auth login`.
3. Create the six apps (from the repo root, once the branch is merged):
   `fly launch --no-deploy --name <app> --region yyz --org <org>` per
   `apps/tracking-plane/*/fly.toml`, or `fly apps create <app>` and keep the
   checked-in `fly.toml` as the source of truth.
4. **Database (protected process, before first deploy)**: install
   `supabase/migrations/pending/20270101000000_fly_tracking_plane.sql` through
   the reviewed protected release workflow (rehearse → install → verify).
   It extends the batch wrapper with publish metadata and grants the
   `safebus_gps_receiver` role. Then provision the writer login/DSN and the
   `safebus_tracking_fanout` login/DSN through the existing protected
   credential workflow (same as the Dell provisioning), plus the database CA.
5. **Secrets** (generate with `openssl rand -hex 32`):
   - shared: `SAFEBUS_VALKEY_PASSWORD`, `SAFEBUS_VALKEY_URL`
     (`redis://:<password>@valkey.internal:6379`), `SAFEBUS_CENTRIFUGO_API_KEY`,
     `SAFEBUS_CENTRIFUGO_TOKEN_KEY` (== gateway signing key)
   - `fly secrets set -a safebus-valkey SAFEBUS_VALKEY_PASSWORD=…`
   - `fly secrets set -a safebus-centrifugo SAFEBUS_VALKEY_URL=… SAFEBUS_CENTRIFUGO_API_KEY=… SAFEBUS_CENTRIFUGO_TOKEN_KEY=…`
   - `fly secrets set -a safebus-broker SAFEBUS_VALKEY_URL=… SAFEBUS_CENTRIFUGO_API_KEY=…`
   - `fly secrets set -a safebus-writer SAFEBUS_WRITER_DSN=… SAFEBUS_WRITER_DATABASE_CA_PEM=… SAFEBUS_WRITER_PUBLISHABLE_KEY=…`
   - `fly secrets set -a safebus-gateway SAFEBUS_GATEWAY_DSN=… SAFEBUS_GATEWAY_SIGNING_KEY=… SAFEBUS_GATEWAY_DATABASE_CA_PEM=… SAFEBUS_GATEWAY_PUBLISHABLE_KEY=…`
   - Pilot only: add `SAFEBUS_GATEWAY_INTEGRATION_SCOPE_DIR` and mount the
     protected integration scope for the authorized 1-bus/50-guardian run.
6. **Deploy through the protected workflow, never a personal machine**:
   `Actions → Deploy Fly tracking plane → Run workflow` on the reviewed main
   SHA with `service=all` (deploys valkey → centrifugo → broker → writer →
   receiver → gateway in dependency order, from the repo-root build context).
   One-time GitHub setup for that workflow:
   - create the `fly-production` environment with a required reviewer;
   - add per-app deploy tokens as secrets `FLY_API_TOKEN_{VALKEY,CENTRIFUGO,
     BROKER,WRITER,RECEIVER,GATEWAY}` (`fly tokens create deploy -a <app>`);
   - set the repository variable `FLYCTL_VERSION` (release tag from
     superfly/flyctl, without the leading `v`), optionally `FLYCTL_SHA256`
     (verified when set) and `GO_LINUX_TARBALL_SHA256` (Go CI fallback).
   First deploy only: set machine counts explicitly — `fly scale count 1`
   per app is the pilot baseline; **valkey must stay at exactly 1 machine**
   (no replication configured; more would silently split state).
7. **DNS**: point `tracking.safebus.kids` (CNAME) at `safebus-gateway.fly.dev`.
   Driver uploads already proxy through Netlify (`netlify.toml`) to
   `safebus-receiver.fly.dev` for batch-route builds; the production cutover
   for drivers at scale is a dedicated hostname + the `fly-batch` Android
   route (follow-up change, reviewed separately).
8. **Smoke test** (read-only, no fixtures):
   `curl https://tracking.safebus.kids/tracking/healthz` → `{"listening":true,…}`;
   `curl -X POST https://safebus-receiver.fly.dev/tracking/v2/location` → 401
   (credential-free ingress is up and rejecting).
9. **Live integration**: run the already-authorized synthetic one-bus /
   50-guardian integration under the existing protected procedure using the
   Fly harness: `node apps/tracking-pipeline/fly-integration/host.mjs
   <fixture> https://safebus-gateway.fly.dev https://safebus-receiver.fly.dev`
   (or the `tracking.safebus.kids` origin after DNS). It keeps every security
   assertion of the Dell harness (unlinked denial, revocation, generation
   rotation, old-token replay) and replaces the retired read-driven
   shared-read counters with write-driven delivery assertions.

## Cost guards

- Pilot machines are `shared-1x`; staging apps should set `auto_stop`.
- Centrifugo memory is the first thing to raise for the 100-bus soak.
- The egress bill scales with guardians × cadence (see the target-architecture
  document); budget alerts are mandatory before the soak.

## Verification checklist per deploy

- [ ] `fly status` clean for all six apps; health checks green
- [ ] `fly logs safebus-writer` shows `fly_writer_ready` + periodic metrics
- [ ] `fly logs safebus-gateway` shows `fly_gateway_ready` + listener healthy
- [ ] Receiver rejects anonymous POST with 401 (curl)
- [ ] Gateway healthz `listening:true`, `sessions:0`
- [ ] Negative control: an unlinked guardian session request returns 403
