# SafeBus Alberta — Decision Log

**Status:** Living document — append-only
**Owner:** Product Owner
**Phase:** 0 — Product and governance baseline
**Last updated:** 2026-08-16

---

## 1. Purpose

Phase 0 requires a **formal decision log**. Every non-trivial product, scope,
architecture, security, or privacy decision is recorded here so that future
milestones (and future reviewers) can see _why_ the system is the way it is.

This log is **append-only**. Entries are never deleted; superseded entries
get a `Superseded by DL-XXX` line and remain for history.

## 2. Entry format

```
### DL-NNN — Title
- Date: YYYY-MM-DD
- Decision: <one-line decision>
- Context: <why now, what problem>
- Options considered: <brief>
- Rationale: <why this option>
- Consequences: <what changes, what to update>
- Owner: <role>
- Status: Proposed | Accepted | Superseded by DL-NNN
```

## 3. Seeded entries (Phase 0)

### DL-001 — SafeBus is a transportation platform, not an SIS

- Date: 2026-08-06
- Decision: SafeBus is a school transportation operations and live bus
  visibility platform. It is not a PowerSchool/SchoolEngage replacement or a
  full school management system.
- Context: Phase 0 product-boundary freeze.
- Options considered: Build a broad school platform vs. stay narrow to
  transportation.
- Rationale: Existing SISs already handle enrollment/grades/attendance;
  SafeBus's value is operational bus visibility under "track the bus, not the
  child."
- Consequences: Defines out-of-scope items in `product-scope.md` §8; blocks
  future feature requests that cross the boundary.
- Owner: Product Owner
- Status: Accepted by Platform Administrator on 2026-08-12 through DL-010

### DL-002 — "Track the bus, not the child" is an enforceable rule

- Date: 2026-08-06
- Decision: The unit of live tracking is the bus attached to an authorized
  active trip. Guardians see the assigned bus, never a child-carried device.
  Live location is collected only during an active trip.
- Context: Phase 0 architectural rule.
- Options considered: Per-child GPS; hybrid model; bus-only model.
- Rationale: Bus-only model minimizes privacy surface and aligns with the
  product promise; per-child tracking is prohibited data.
- Consequences: Drives RLS, retention, and the feature inventory; student
  badges/QR (D1) must be quarantined.
- Owner: Product Owner
- Status: Accepted by Platform Administrator on 2026-08-12 through DL-010

### DL-003 — First customer is a public school authority

- Date: 2026-08-06
- Decision: The first customer profile is an Alberta public school authority.
- Context: Phase 0 first-customer-profile requirement.
- Options considered: Public authority, charter, private, contractor.
- Rationale: Exercises the scale architecture and matches the POPA/ATIA
  analysis best. See `first-customer-profile.md`.
- Consequences: Phase 3 legal-role analysis assumes "contracted operator on
  behalf of a public body"; pilot envelope is 1–3 tenants / 25–100 buses.
- Owner: Product Owner
- Status: Accepted by Platform Administrator on 2026-08-12 through DL-010

### DL-004 — Capacity definitions disambiguated

- Date: 2026-08-06
- Decision: "500,000 users" is split into registered (500k), DAU (150k),
  expected concurrent (30k), emergency peak (100k), and 20,000 simultaneously
  reporting buses.
- Context: Phase 0 capacity-assumptions requirement; risk R-013.
- Options considered: Single headline number vs. decomposed targets.
- Rationale: Conflating registered with concurrent under-designs the
  realtime/ingestion backplane.
- Consequences: Drives Phase 9 ingestion and realtime design; Phase 12
  staging ceilings fixed.
- Owner: Engineering Lead
- Status: Proposed (awaiting engineering sign-off; not part of DL-010 approval)

### DL-005 — Do not rename applied migrations; reconcile via ledger + corrective migration

- Date: 2026-08-06
- Decision: The duplicate migration identifiers (`0042`, `0043`, `0058`) will
  be reconciled by (a) creating an authoritative migration ledger mapping
  filename → applied checksum → intent, and (b) adding a corrective migration
  that asserts final schema state — **not** by renaming migrations already
  recorded in hosted DEV.
- Context: Phase 1 migration-integrity requirement; risk R-001. Supabase keys
  its ledger on filename, so in-place renames desync deployed environments.
- Options considered: Rename duplicates in place; archive + corrective
  migration; full reset.
- Rationale: Honors the plan's explicit "Do not blindly rename migrations
  already recorded in a database" rule and keeps hosted DEV consistent.
- Consequences: A `0065_migration_ledger_reconciliation.sql` (or similar)
  will be produced in Phase 1; losers of collisions move to
  `supabase/legacy/` with pointers.
- Owner: Engineering Lead
- Status: Proposed (governs Phase 1 execution)

### DL-006 — Scope-drift handling per feature

- Date: 2026-08-06
- Decision: Drifted features are handled case-by-case as recorded in
  `feature-inventory.md` §4:
  - D1 Student QR badges → **Keep & Future (quarantine)**
  - D2 Bus QR sessions → **Promote-with-milestone** (bus, not child)
  - D3 Safe ETA → **Keep & Future (quarantine)**
  - D4 Notifications/email → **Promote-with-milestone** only if Phase 15A was
    product-owner approved (verify PR #52 sign-off); otherwise quarantine
  - D5 Student-only CSV import → **Keep & Current**
  - D6 Platform tenant onboarding/privacy boundary → **Keep & Current**
  - D7 PostGIS foundation → **Keep & Future (foundation only)**
- Context: Phase 0 "no future milestones mixed into current work"; risk R-002.
- Options considered: Wholesale removal; wholesale promotion; case-by-case.
- Rationale: Removal loses useful infrastructure; promotion without approval
  violates governance; case-by-case with this log is the compliant path.
- Consequences: Phase 0/1 must physically quarantine D1 and D3 from
  user-facing routes; D2 and D4 require explicit sign-off entries to become
  current.
- Owner: Product Owner
- Status: Superseded by DL-008 and DL-010

### DL-007 — Development workflow confirmed

- Date: 2026-08-06
- Decision: Feature branches only; no direct changes to `main`; one milestone
  at a time; GLM may build; Codex reviews; human approves merge.
- Context: Phase 0 workflow confirmation.
- Options considered: Trunk-based; feature branches with auto-merge; gated
  feature branches with human approval.
- Rationale: Matches `AGENTS.md` and the plan's required validation gates.
- Consequences: Codified in `development-workflow.md`; enforced via protected
  branches in Phase 4.
- Owner: Product Owner
- Status: Proposed (awaiting sign-off)

## 4. Phase 0–3 remediation entries

### DL-008 — Scope-drift repository disposition implemented

- Date: 2026-08-07
- Decision: Quarantine student QR completely in the canonical schema and UI;
  retain previously merged bus QR, Safe ETA foundation, and guardian email MVP
  under their named milestones.
- Context: Phase 0 audit found code and migration state that did not match the
  product boundary.
- Rationale: Student badges conflict with "track the bus, not the child." The
  bus-session, ETA-foundation, and email work have identifiable merged
  milestone PRs and remain within their narrow approved forms.
- Consequences: Archived student-QR migration; `0054` no longer recreates its
  resolver; `0065` drops any applied objects; reachable student-QR UI and the
  unused mobile camera dependency are removed. Provider/traffic ETA, SMS,
  push, and student scanning remain future.
- Owner: Product Owner
- Status: Accepted by Platform Administrator on 2026-08-12 through DL-010

### DL-009 — Retention execution defaults to dry-run

- Date: 2026-08-07
- Decision: Materialize the draft retention schedule in migration `0069` and
  run it daily in count-only mode until counsel approves the periods and
  Operations explicitly enables destructive execution.
- Context: Phase 3 requires deletion/anonymization automation, but engineering
  cannot determine statutory retention periods or approve deletion alone.
- Rationale: Dry-run evidence exposes volume and schema errors without deleting
  data; a server-only explicit flag prevents accidental activation.
- Consequences: Counsel-approved period changes and activation require a
  forward migration; the database approval latch remains false and
  `SAFEBUS_RETENTION_EXECUTE=true` remains unset until the Phase 3 exit gate.
- Owner: Privacy Lead / Counsel
- Status: Proposed (engineering control complete; counsel approval pending)

### DL-010 — Freeze Commercial Release 1 scope

- Date: 2026-08-12
- Decision: Adopt `commercial-release-scope.md` as the binding product boundary
  for SafeBus Alberta Commercial Release 1.
- Context: The commercial-readiness review found that implemented code,
  approved product commitments, and production readiness were described as if
  they were the same thing. CR1 needs one explicit, reviewable boundary before
  technical hardening continues.
- Options considered: Treat all coded features as commercially approved;
  reduce CR1 to a non-tracking administration tool; or commit to the existing
  transportation product while making every production proof an explicit
  launch gate.
- Rationale: The gated transportation scope preserves SafeBus's actual value
  without claiming that unfinished security, mobile, map, legal, operational,
  or capacity work is already complete.
- Consequences: The feature inventory, product scope, customer profile, pilot
  ceiling, UI exposure, marketing claims, and remaining commercial-readiness
  work must conform to the CR1 document. Capabilities excluded from CR1 cannot
  be promoted through code presence alone.
- Owner: Platform Administrator
- Approved by: Platform Administrator
- Status: Accepted on 2026-08-12

### DL-011 — Adopt the hosted database contract

- Date: 2026-08-12
- Decision: Use the existing hosted Supabase project as the authoritative
  database for Commercial Release 1. Generate and commit its public-schema
  TypeScript contract, use that contract in every Supabase client, and reject
  releases when the committed contract is stale.
- Context: The commercial-readiness review found that application clients were
  untyped and the previously planned schema-generation automation had no
  committed generated contract. The Platform Administrator confirmed that the
  existing DEV project will become the production project and that the
  database does not need to be recreated.
- Rationale: One generated contract makes schema mismatches visible during
  development and before release while preserving the existing hosted
  database. Generation and comparison are read-only operations.
- Consequences: Browser, managed Android, shared API, and Netlify Supabase
  clients use `Database`; the committed contract covers the currently visible
  48 tables and 188 functions; authenticated-only RPC signatures are completed
  from canonical migrations; and protected workflows require a server-only
  schema credential. No database reset, migration, or data change is part of
  this decision.
- Owner: Platform Administrator
- Approved by: Platform Administrator
- Status: Accepted on 2026-08-12

### DL-012 — Enforce fail-closed, attested releases

- Date: 2026-08-12
- Decision: SafeBus releases are fail-closed. Every release check must pass for
  the exact reviewed 40-character commit before persistent production schema
  mutation. The resulting two-hour attestation is bound to the commit,
  database target, migrations, generated types, dependency inputs, and built
  application artifact. Every pending migration in a release is applied in one
  transaction. A populated database without an approved SafeBus release ledger
  is never initialized automatically.
- Context: The previous staging and production workflows could change the
  database before generated-type verification and the production build. The
  migration deployer also created release-ledger objects before validating
  drift and applied each migration in a separate transaction.
- Rationale: A release rejection must leave the database unchanged, tested
  evidence must describe exactly what is deployed, and a migration failure
  must not leave a partially applied release.
- Consequences: Protected staging and production releases accept only full Git
  SHAs; complete preflight before schema deployment; reject missing, stale,
  changed, cross-environment, or cross-database evidence; serialize database
  deployment attempts; deploy the already-tested artifact; and retain release
  evidence. The existing populated hosted Supabase database remains untouched
  until the separately approved Point 4 adoption process establishes its
  release ledger.
- Owner: Platform Administrator
- Approved by: Platform Administrator
- Status: Accepted on 2026-08-12

### DL-013 — Adopt the sole hosted database as production

- Date: 2026-08-15
- Decision: The existing BusSafe Supabase project is the sole Supabase database
  and production system of record. Preserve it without resetting it, replaying
  migrations, or rebuilding its public schema. Do not create DEV or staging
  databases. Bind it permanently to the `production` environment identity.
- Context: The Platform Administrator confirmed that no other production
  database exists and explicitly chose a one-database operating model.
- Rationale: This preserves the authoritative database and matches the approved
  operating model. Because production is the only database, destructive testing
  and untested schema changes require stronger fail-closed controls.
- Consequences: A protected one-time adoption workflow performs all checks,
  requires backup and `ca-central-1` confirmation, fingerprints and locks the
  existing schema, and atomically adds only private `safebus_release` identity
  and ledger metadata. It records canonical migrations as an adopted baseline
  and never executes historical migration SQL. Hosted RLS/QA fixture execution
  is disabled because those tools accept only a registered non-production
  target. Production releases may deploy application-only changes; any pending
  database migration blocks release until the Platform Administrator separately
  approves an isolated test database or Supabase branch. The existing `bussafe`
  Netlify site is production. Any unused staging site receives no production
  database credentials. Previously exposed production credentials must be
  rotated at cutover.
- Owner: Platform Administrator
- Approved by: Platform Administrator
- Status: Accepted and revised on 2026-08-15

### DL-014 — Defer the paid Supabase tier during construction

- Date: 2026-08-15
- Decision: Keep the sole `BusSafe` production project on the Supabase Free
  plan while the application is under active construction. Do not create a
  second database and do not upgrade solely to continue development. Before
  adoption, create and verify a manual logical backup and record a non-secret
  evidence reference. Treat the live Free deployment as prelaunch/beta, without
  a commercial uptime or recovery promise.
- Context: The Platform Administrator declined a paid-plan upgrade during the
  build stage and will upgrade only when a paid capability becomes mandatory.
- Rationale: The Free plan supports continued engineering and demonstrations,
  while explicit backup and release gates prevent its limitations from being
  mistaken for completed commercial operations.
- Consequences: Production adoption requires `FREE_PRELAUNCH_ONLY`,
  `BACKUP_VERIFIED`, and a hashed backup-evidence reference. A paid tier or an
  approved equivalent becomes mandatory before the first school's real
  operational use, any paid-customer availability/recovery commitment, or a
  Free-plan capacity/availability limit. The plan decision does not weaken RLS,
  credential, migration, or production-identity controls.
- Owner: Platform Administrator
- Approved by: Platform Administrator
- Status: Accepted on 2026-08-15

### DL-015 — Defer backup and database adoption to final prelaunch

- Date: 2026-08-15
- Decision: Defer the manual logical backup and the protected one-time
  production-adoption workflow until the final prelaunch sequence. Continue
  other commercial-readiness work that does not require production database
  mutation, destructive testing, or a completed adoption ledger. Do not bypass
  any adoption input or launch gate.
- Context: The protected production secrets are configured, but the Platform
  Administrator chose to complete the remaining independent readiness work
  before creating the cutover backup and registering the existing database.
- Rationale: Taking the backup closer to cutover produces fresher recovery
  evidence while allowing application, privacy, mobile, map, operational, and
  product-verification work to continue safely.
- Consequences: Point 4 remains open. The `Adopt existing database as
production` workflow must not run until a current encrypted backup is
  verified and a non-secret evidence reference exists. The existing database
  is still treated as production for credentials, privacy, residency, and
  change control, but its private `safebus_release` identity and ledger remain
  unregistered. Production release remains blocked, no real school operation
  or commercial launch is authorized, and hosted RLS execution remains an
  unresolved Point 5 gate while no approved isolated test database exists.
- Owner: Platform Administrator
- Approved by: Platform Administrator
- Status: Accepted on 2026-08-15

### DL-017 — Use one Android app and personal driver phones

- Date: 2026-08-15
- Decision: Commercial Release 1 uses one SafeBus Android application for
  guardians and drivers. The authenticated account role selects the available
  portal and permissions. Drivers use a compatible personally owned Android
  phone as the active bus GPS. Company-owned or mobile-device-managed Android
  hardware is not a launch dependency. iOS application delivery is deferred to
  a later approved milestone.
- Context: The Platform Administrator chose driver-owned phones to reduce the
  operator's device procurement and management cost and confirmed that drivers
  and guardians should use the same application.
- Rationale: One signed application reduces distribution and maintenance
  overhead while existing role guards and database authorization keep driver
  operations separate from guardian visibility. Personal phones eliminate the
  company handset fleet cost.
- Consequences: Phase 7 must use a BYOD registration contract, a prominent
  active-trip background-location disclosure before Android permission prompts,
  encrypted app storage, visible foreground-service notification, device
  revocation, supported-OS/security requirements, and personal-device road-test
  coverage. SafeBus cannot rely on MDM, remote wipe, or control of unrelated
  personal data. The customer remains responsible for an approved BYOD/workplace
  policy, driver support and reimbursement terms, and legal/privacy review.
  Guardian accounts never receive driver routes or native tracking controls.
  iOS availability must not be advertised for CR1.
- Owner: Platform Administrator
- Approved by: Platform Administrator
- Status: Accepted on 2026-08-15

### DL-016 — Harden the authorization surface and defer destructive proof

- Date: 2026-08-15
- Decision: Separate reviewed application RPCs from database-internal policy,
  trigger, validation, and helper routines; deny anonymous database access;
  derive authenticated table permissions from actual RLS policy commands; and
  make future public objects deny-by-default. Implement the migration, exact
  authorization manifest, read-only audit, release gate, and evidence record
  now, but do not apply the migration to the sole production database.
- Context: The read-only production audit found RLS enabled on every public
  table and no observed anonymous/cross-tenant row leak. It also found 29
  privileged functions reachable by anonymous callers, broad legacy grants,
  11 mutable search paths, and insufficient operational data to prove every
  guardian/driver/student/trip boundary.
- Rationale: Working row locks do not justify retaining unnecessary spare
  keys. Destructive role tests require an isolated target and must never run on
  the only production database.
- Consequences: A pending generated migration blocks schema-changing releases.
  Point 5 remains open until a cost-approved temporary Supabase branch runs all
  hosted RLS suites, the read-only authorization audit, Security Advisor, and
  an independent tenant/privacy-boundary review. The branch is deleted after
  evidence retention. Leaked-password protection is enabled with the paid tier
  at final launch; strong passwords and administrator MFA remain the current
  controls.
- Owner: Platform Administrator
- Approved by: Platform Administrator
- Status: Accepted on 2026-08-15; hosted execution pending

### DL-018 — Select Geoapify for Commercial Release 1 maps

- Date: 2026-08-16
- Decision: Use Geoapify Map Tiles through the existing Leaflet renderer and a
  server-managed provider configuration. Use the commercial-capable free quota
  for construction and controlled evaluation only. Because reliability is
  paramount, a paid plan carrying Geoapify's published availability SLA must
  be active before the first real school operation or paid availability
  commitment.
- Context: Map components existed but had no approved tile provider. The
  Platform Administrator requested a free option first, configured Geoapify,
  and confirmed the deployed map renders.
- Options considered: OpenStreetMap community tiles, OpenFreeMap public tiles,
  MapTiler, Stadia Maps, Geoapify, and self-hosting.
- Rationale: Geoapify permits commercial use within its free quota, works with
  the existing Leaflet XYZ integration, and provides a no-rewrite upgrade to a
  paid SLA. Community OSM can block heavy/commercial use and has no SLA;
  OpenFreeMap currently has no SLA; MapTiler and Stadia free plans do not allow
  production commercial use. Self-hosting adds an operational platform before
  the pilot has measured demand.
- Consequences: The provider key remains outside frontend build variables;
  client configuration is locked to Geoapify; required attribution and
  minimized referrer data are enforced; configuration/tile failure degrades to
  authoritative lists, statuses, and direct coordinates. SafeBus does not
  silently fail over to an unreviewed provider. Paid-plan evidence,
  origin-restriction review, vendor/privacy approval, quota alerts, Android
  acceptance, and a seven-day observation remain Point 8 exit evidence.
- Owner: Platform Administrator
- Approved by: Platform Administrator
- Status: Accepted on 2026-08-16; operating evidence pending

### DL-019 — Student QR pickup/drop-off development milestone

- Status: Accepted for implementation on 2026-10-08, by explicit customer request.
- Promote D1 from quarantine into this named development milestone: admin-only opaque QR passes and explicit Pickup/Drop-off driver scanning on the existing active trip.
- Preserve bus-first privacy and tenant/school/assignment authorization; no student location tracking or new notification channel.
- Deliver a review-ready PR. The customer selected PR-first delivery and did not approve an isolated database, migration application, deployment, or merge.
- Existing production QR objects require a forward authorization repair; do not activate the historical experiment unchanged. Pending SQL validation and missing production release ledger remain blockers.
- Implementation and acceptance: [Student QR pickup/drop-off](../student-qr-pickup-dropoff.md).

### DL-020 — Capacity planning and local workload simulation

- Date: 2026-10-12 (America/Edmonton).
- Decision: Prepare a capacity specification and bounded local workload tooling
  for 10,000 active buses, 1,000,000 registered accounts and 2,000 tenants. The
  customer selected 100,000 concurrent users as the planning peak.
- Context: Customer authorized this preparation after discussing how capacity
  must be measured. The older DL-004 draft used different fleet/account targets.
  Current native GPS cadence is three seconds, not the five seconds in older docs.
- Consequences: Supersedes DL-004's draft workload targets for this specification.
  Roles, traffic mix, retention sensitivity and performance objectives remain
  proposals. Local reports never certify app capacity. Existing pilot/commercial
  authorizations, production release protections and privacy controls remain.
- Scope: Model arithmetic and an owned, rate-bounded loopback HTTP fixture only.
  No hosted stress test, real identities, provider deliveries, paid configuration,
  database migration, runtime scaling change or launch is authorized here.
- Owner: Product Owner / Engineering Lead.
- Status: Customer accepted the planning target and implementation scope;
  infrastructure budget, other assumptions and service objectives pending review.
- Specification: [capacity-assumptions.md](capacity-assumptions.md).
- Tooling: [capacity-workload-harness.md](../qa/capacity-workload-harness.md).

### DL-021 — Android paced upload and retry recovery

- Date: 2026-10-12 (America/Edmonton).
- Decision: Implement randomized per-device pacing and bounded retry scheduling
  for the existing Android encrypted GPS FIFO, including recovery after pause/end
  without another GPS fix. Customer explicitly authorized this next fix.
- Scope: Native upload scheduling, temporary transport/refresh failure handling,
  protected retry deadlines, regression tests and documentation. Preserve the
  three-second collection cadence and existing event/authorization contract.
- Consequences: One worker, one scheduled task, a 500–750 ms healthy gap after
  completion, 0–3 s startup jitter, 10–15 s offline checks and exponential local
  retry capped at 120 s; valid server Retry-After floors can be longer. Authorization
  expiry still stops recovery. This is not server/fleet admission control or proof
  of the five-minute fleet recovery objective.
- Status: Customer authorized implementation and a review-ready PR. Human merge,
  physical-device acceptance, hosted capacity evidence and launch remain pending.
- Evidence and limits: [Android upload recovery](../qa/android-upload-recovery.md).

### DL-022 — Guardian live refresh coordination

- Date: 2026-10-12 (America/Edmonton).
- Decision: Customer authorized the frontend guardian refresh fix after reviewing
  current-position upserts and the live-message/15-second polling paths.
- Scope: One private tracking subscription owner per client/topic, coordinated
  fallback polling, privacy/lifecycle regression tests and browser verification.
  Preserve three-second GPS collection and prompt live/authorization/trip updates.
- Consequences: Consumers share signals only and still fetch their existing
  secured RPCs. No coordinate/authorization cache, SQL change, hosted load,
  infrastructure purchase or production deployment is included. Server broadcast
  work and fleet capacity remain separate milestones.
- Status: Customer authorized implementation and a review-ready PR. Human merge
  and real provider/device/hosted capacity evidence remain pending.
- Behavior and evidence: [Guardian refresh coordination](../qa/guardian-refresh-coordination.md).

### DL-023 — Commercial readiness evidence review

- Date: 2026-10-15 (America/Edmonton).
- Owner decision: Review business logic, UI/UX, security, applicable law/privacy,
  application reliability and the agreed capacity architecture. Implement the
  revised acceptance rules and produce one evidence-based findings report.
- Excluded launch gates: backup/full-restore/disaster-recovery and rollback
  exercises, mandatory supplier-support contact, and unconditional privacy-counsel
  signature. Retain historical evidence and protected production-change controls.
- Legal review: use sourced applicability/compliance evidence; customer agreements,
  processing authority and customer PIA applicability are activation requirements,
  distinct from ownership of SafeBus. Optional advice is not proof of compliance.
- Capacity decision: owner selected **review only for now**. Targets remain 10,000
  active buses, 100,000 concurrent users, one million accounts and 2,000 organizations.
  No measured-capacity claim, hosted load, provisioning, purchase or deployment.
- Consequences: operations/privacy/customer-activation formats advance to 2; all
  actual records remain unapproved/not authorized. Candidate digests are not
  approval. Device reconnects, offline behavior and incident response remain in scope.
- Evidence: [classification](commercial-readiness-requirements.md) and
  [findings](../qa/commercial-readiness-review-2026-10-15.md). Fix findings one
  correction milestone at a time after this review; human PR review remains.

### DL-024 — Prioritize legal/privacy and accessible participant notices

- Date: 2026-10-15
- Decision: Work on legal/privacy before security corrections; expose the privacy
  notice to tenant administrators, guardians and drivers. The business owner is
  the Privacy Lead; business identity and direct contact remain unresolved.
- Context: Following PR #277, the owner requested legal/privacy first, explicitly
  required role access, answered "unresolved" for final business/contact details
  and "me" for the accountable Privacy Lead.
- Consequences: Implement public and in-app notice paths and role explanations;
  retain placeholders in business documents and do not infer publication or full
  privacy approval. Customer authority/PIA requirements remain at onboarding.
  New read-only retention findings are recorded and require a reviewed correction;
  no production deletion or settings changes occur in this notice milestone.
- Evidence: [Legal/privacy implementation record](phase-3/legal-privacy-completion-2026-10-15.md).
- Supersedes: The correction ordering after the 2026-10-15 review; DL-023 scope
  exclusions and protected production/merge controls continue.

## 5. Sign-off entries

When a Phase 0 document is signed off, add an entry here:

```
### DL-0NN — Sign-off: <document>
- Date: YYYY-MM-DD
- Decision: <document name> approved.
- Signatories: <names/roles>
- Status: Accepted
```

### DL-025 — Retire individual-school administrators; district is the sole transportation tenant

- Date: 2026-11-01
- Decision: SafeBus transportation is managed by a school district/school authority tenant. Only `tenant_admin` and `transportation_admin` operate district administration. Individual schools have no SafeBus administrative role or account; optional school records are reference metadata, not permission boundaries.
- Context: The product owner explicitly corrected the unsupported `school_admin` assumption and requested immediate implementation. Prior role inventory and policy design had incorrectly treated individual schools as tenants' independent transportation administrators.
- Options considered: Retain individual school administrators with scoped permissions vs. eliminate this unsupported application role without changing the underlying district transportation model.
- Rationale: All buses, drivers, routes and operations are managed by districts, including routes that serve multiple schools or have no school assignment. Keeping an unused role increases attack surface and creates misleading administrative UI.
- Consequences: Remove the role from supported web logins, route permissions, school admin invitations, and role-change UI. Prepare a protected forward DB correction to suspend any legacy school admin accounts, revoke outstanding school admin invitations, deny new ones (including direct RPC), and return no active role through private authorization. Do not auto-promote legacy accounts, delete historical enum values, or change school associations.
- Owner: Product Owner
- Status: Accepted for development; protected production deployment and role-isolation evidence are separately gated.
- Supersedes: Earlier individual-school administrative permissions in the Phase 0 role matrix; historical migrations remain immutable.

### DL-026 — Authorize autonomous engineering delivery

- Date: 2026-11-24 (America/Edmonton).
- Decision: Codex owns implementation, testing, technical review and the
  merge of owner-authorized engineering pull requests. The owner gives
  required human approval when Codex reports an approval gate. Required
  checks and protected production workflows continue to apply.
- Recovery can run bounded synthetic profiles on exact branch commits
  before merge. Automatic runs require an explicitly authorized GitHub
  identity and an isolated, main-only environment with Recovery credentials
  and an independent human reviewer.
- Account upgrades, new subscriptions and paid overages require a separate
  owner decision. Commercial launch and contractual approvals remain distinct.
- Supersedes: The earlier assignment of routine engineering steps to the
  owner. [Setup](autonomous-engineering.md).

### DL-027 — Proportionate verification and controlled production qualification

- Owner direction, 2026-12-27: select tests by scope and risk. Required checks,
  human approvals and protected releases remain mandatory. Material redesigns
  require approval; minor fixes within approved designs do not require new boards.
- The [current qualification](../qa/hosted-tracking-capacity.md) replaces earlier
  smaller-fleet prerequisites and Recovery-only targeting for this test alone.
  The [architecture target](capacity-assumptions.md) is not a second test mandate.
- [Two-day GPS retention](phase-3/retention-schedule.md) supersedes the earlier
  routine GPS period only. No deployment, spending, deletion or test execution
  is recorded by this decision.
