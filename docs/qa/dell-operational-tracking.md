# Dell operational live tracking

Owner direction (2026-12-29): deploy the actual SafeBus application using the
existing production Supabase project and Dell Ubuntu/WSL2. No further QA
districts or repeated small-fleet rehearsals. This is an initial operational
deployment, **not** commercial capacity qualification.

## Deployment boundaries

- Supabase remains the database, authentication, current driver GPS acceptance
  and route/stop/tenant source of truth. Driver GPS stays at three seconds.
  This first deployment intentionally does not change the driver ingestion
  endpoint or claim removal of its database write bottleneck.
- Dell runs the private gateway, credential-free relay, isolated Go snapshot
  broker, Valkey and Centrifugo continuously. Authorized single-bus guardian
  streams use the broker; multi-bus and admin streams retain the existing
  authorized SSE path. Existing fallback behavior remains available.
- Initial admission is bounded to 512 connections; the separate 5,000/10,000
  bus capacity targets are not established on Dell. Do not send a fleet
  qualification load to this host/project as part of deployment.
- The gateway alone receives the existing restricted database role login with
  verified TLS; no new grants, service-role key, or DB credential in an app,
  relay, edge, or Docker container. Login lease is at most 30 days, with exact
  retirement, explicit renewal required before expiry. The inherited provider
  grant remains a sensitivity of the gateway. No QA fixture is created.
- The edge is loopback-only (8093), with fixed routes, explicit origins and
  no forwarding of browser cookies, Supabase bearer tokens to Centrifugo, or
  administrative requests. Broker HTTP uses a dedicated internal-only Docker subnet; Valkey and the Go
  socket are private. The edge is restricted to the broker's private IP and
  loopback. No Docker ports are published. Do not expose 8092 or 8093 on a router/firewall.
  Use separate approved HTTPS ingress to the loopback edge at
  `https://tracking.safebus.kids`. Keep Netlify web hosting and mail unchanged.
  A DNS provider or nameserver change requires owner approval. Never serve
  tracking credentials using HTTP or a temporary/unreviewed hostname.
- Dell must remain powered, connected, and awake; WSL must be running after
  Windows logon/reboot. systemd enables the target after readiness; this does
  not itself configure Windows startup, guaranteed uptime or failover.

## Protected rollout

1. Complete the previous QA retirement (verify no active marked district and
   existing restricted role disabled). Merge exact reviewed PR after checks.
2. Download the merged SHA archive; extract in the Ubuntu filesystem under
   `~/.safebus-dell-qa/source/`. Install reviewed dependencies from the
   archive with `pnpm install --frozen-lockfile --prefer-offline`. Run
   `sudo bash apps/tracking-pipeline/dell-operational/host.sh prepare SHA`
   from the archive. This installs and builds the actual service units without
   cloud credentials or starting the live stack. No QA rehearsal is run.
3. Dispatch **Activate or retire Dell live tracking** on current main, with
   exact merged SHA, mode `activate`, confirmation `ACTIVATE_DELL_LIVE`.
   Approve the protected production environment. The workflow retains
   encrypted recovery evidence before the login change and publishes only
   ciphertext to the existing Dell RSA recipient. No fixtures are made.
4. Download `dell-live-credentials-RUN_ID.zip` (not the recovery artifact)
   and extract it to a new private Linux directory. As the normal Ubuntu user,
   run `node scripts/prepare-dell-operational-credentials.mjs ARTIFACT_DIR
   ~/.safebus-dell-qa/dell-private.pem NEW_PRIVATE_DIR`; use absolute paths.
   Then run `sudo bash /opt/safebus-dell-live/apps/tracking-pipeline/dell-operational/host.sh
   activate SHA NEW_PRIVATE_DIR`. Keep recovery separately, no raw credentials
   in chat or on Windows. Record the exact expiry for retirement.
5. After local readiness (only actual service startup), configure approved
   public HTTPS ingress to `http://127.0.0.1:8093`. Do not proxy any other
   service or port. Disable caching and response buffering for tracking.
   Public health at `/tracking/healthz` returns only a readiness boolean.
6. Through the existing protected web artifact release and signed Android
   release, choose `tracking_delivery: reviewed-dell`. The production
   build can opt in only with the exact first-party Supabase and tracking
   hostnames; public edge readiness is required before building. Existing
   builds default to existing delivery. Release the web artifact and Android
   bundle through normal controls. Use real authorized accounts for the
   single final operational acceptance: driver GPS, guardian map and progress
   line, and admin view; no new synthetic fleet or QA district.

## Rollback and maintenance

- Stop routing to Dell via the protected web and signed Android release
  (choose `existing`). When appropriate, stop host with
  `sudo bash /opt/safebus-dell-live/apps/tracking-pipeline/dell-operational/host.sh stop SHA`.
- Dispatch protected live workflow mode `retire`, confirm
  `RETIRE_DELL_LIVE`, enter the exact lease expiry (Unix seconds). Only
  matching role lease can be revoked. This restores the disabled login and
  terminates its sessions; no unrelated database data or grants change.
- For rotation, stop service, retire old lease, activate a new lease, and
  install the new encrypted credentials. Review before expiry; no automatic
  password extension. Re-resolve the approved Supabase DNS endpoints when
  replacing credentials or when provider IPs change.
- Keep source/secret files protected, and do not run the QA stack alongside
  the operational socket directories. For failures inspect only fixed stages
  in the systemd journal; never print secrets or pass passwords as arguments.
