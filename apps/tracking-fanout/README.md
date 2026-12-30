# Isolated tracking gateway

Run two processes per shard. The HTTP relay (`pnpm start`, relay.mjs) has no
database login. Only the private gateway (`pnpm gateway`, index.mjs) connects
to PostgreSQL. Neither process launches the other. No TCP or direct SQL fallback.

## Boundary

- The gateway verifies the viewer's signed token against the pinned project,
  audience, role, session and assurance level. It keeps only verified claims, not
  the bearer. The relay gets a connection-bound random handle, expiry and the
  account key for eviction. A handle never replaces a session, guardian link,
  authority, administrator scope or MFA decision.
- The link allows session setup/release, authorization and snapshots, including
  checked batches. Only the two tracking RPCs take viewer data, always as bound
  values. The relay cannot supply claims, SQL, RPC names, URLs or LISTEN commands.
  Wakeups are opaque and one-way. Listener loss, a missed heartbeat, corrupt
  frames and overflow close the link. Streams close and handles die with it.
- A compromised relay could still see the bearer tokens and authorized locations
  it handles. Suppress URL, frame, bearer and location logs. Never reuse handles
  on another link or treat a routed topic as proof of access.
- The gateway is a trust boundary. PUBLIC access to the provider's net objects
  still applies to a raw PostgreSQL credential. A read-only session default is
  not an irrevocable database restriction. Separate the credential and OS user,
  require verified database TLS, restrict network access to approved services
  and use only fixed parameterized reads. Never substitute an administrator,
  service-role or Recovery credential. Disable login, terminate only the verified
  gateway sessions and rotate the secret if its containment is lost.

## Protected host setup (not deployment evidence)

Use a reviewed Linux host with systemd, enforced cgroup network filters and
Node 24 at /usr/bin/node. Install the reviewed workspace and frozen dependencies
read-only under /opt/safebus. Install both unit templates root-owned, mode 0644.
For each port P in 8081–8092, create distinct non-root users safebus-gateway-P and
safebus-relay-P. Only these users share safebus-link-P. Never share identities
across shards. The gateway owns the 0750 runtime directory and creates a 0660
group socket. Do not expose the socket at the public edge.

Provision separate root-owned files under /etc/safebus using the
SAFEBUS_FANOUT_ prefix from config.mjs. The unit instance supplies the port.

| File | Contents |
| --- | --- |
| tracking-P.env | Target, project URL, maximum connections, revalidation and approved cadence only. Do not override the port. |
| relay-P.env | GATEWAY_UID matching the gateway numeric UID. No credentials. |
| gateway-P.env | Publishable key, database CA path and pool size only. |
| credentials/P/tracking-dsn | Restricted-role DSN, root-only mode 0600, mounted by LoadCredential only in the gateway. |

Do not set a database URL in either process environment. Use a CA path readable
only by the gateway. Check that the relay cannot read the credential or open a
database connection, including through any local proxy. Restrict gateway egress
to the approved project database and auth endpoints. Do not ship if network
isolation is unavailable. Start safebus-gateway@P before safebus-relay@P.

The gateway sets and verifies read-only mode, catalog search path and the
statement timeout via SQL after each new pool or listener connection, before
checking role privileges and attempting tracking reads or LISTEN. Supavisor can
drop startup options (see upstream issue #1272); the startup packet alone is
not sufficient evidence. The gateway audits permissions every minute. The private exception pins the reviewed owner, extension version,
membership, PUBLIC access, ten signatures, two tables and queue sequence. Other
accessible functions or relations still fail startup. The direct database check
still rejects the shared privileges. No provider grant is added or revoked.

Keep login disabled until protected provisioning, secret rotation, host controls
and recovery are reviewed. Test linked and unlinked households, foreign scope,
administrator MFA, expiry and access cuts. Drop the link and confirm old streams
end before admitting new sessions. Keep the public edge disabled until reviewed
release and live verification. Roll back by disabling stream opt-in, draining and
stopping the relay and gateway, then restoring the reviewed NOLOGIN state before
database recovery. Never restore direct database access to the public relay.


## Isolated Dell snapshot pilot (disabled by default)

The optional private Go/Valkey/Centrifugo snapshot path is described in
[tracking-pipeline/README.md](../tracking-pipeline/README.md). It is restricted
to the reviewed non-production hosted-capacity target and never replaces the
public relay, guardian authorization or database delivery contract. Do not
activate it on production or attach real data.

