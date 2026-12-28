# SafeBus Alberta — Development Workflow

**Status:** Confirmed (codifies `AGENTS.md` + Phase 0 requirement)
**Owner:** Engineering Lead
**Phase:** 0 — Product and governance baseline
**Last updated:** 2026-12-27

---

## 1. Purpose

Phase 0 requires the development workflow to be **confirmed**:
- Feature branches only
- No direct changes to `main`
- One milestone at a time
- Codex builds, tests, reviews and merges owner-authorized engineering work
- GitHub enforces required checks and configured review rules
- The owner handles required human approvals, then Codex continues

This document is the canonical statement; it mirrors and is enforced by
`AGENTS.md`. Where any conflict exists, `AGENTS.md` repo rules win on repo
mechanics and this document wins on milestone/phasing governance.

## 2. Branching

- All work happens on **feature branches** named after the milestone or
  phase, e.g. `phase-0-product-and-governance-baseline`,
  `phase-1-database-authorization-repair`.
- **No direct commits to `main`.** This is enforced by protected branches in
  Phase 4 and by reviewer convention immediately.
- Branches are short-lived: one milestone, one branch, one PR.

## 3. One milestone at a time

- Do **not** implement future milestones early. The feature inventory
  ([`feature-inventory.md`](./feature-inventory.md)) is the arbiter.
- Do **not** mix scope. A Phase 1 PR must not also add Phase 5 features.
- If a PR discovers prior scope drift, record it in the decision log and
  either quarantine or formally promote — never silently expand scope.

## 4. Roles in the workflow

| Step | Who | Tooling |
| --- | --- | --- |
| Build | Codex on a feature branch | Local workspace and approved Recovery target when needed |
| Review | Codex reviews the exact pull request head and records validation and risks | Pull request |
| Validate | Codex runs focused tests while iterating and required checks before merging | Local tests and GitHub Actions |
| Approve and merge | Owner handles required human approval. Codex merges the exact reviewed SHA after the required checks and approvals pass | Protected main branch |
| Release | Codex prepares and verifies releases within the authorized milestone | Protected release workflow and environment settings |

See [GitHub setup for autonomous engineering](autonomous-engineering.md) for
the repository and Recovery settings. Business approvals, privacy/legal
sign-off and commercial launch decisions remain the owner's responsibility.

## 5. Validation by risk (DL-027)

Define affected roles and failure cases before implementation. Choose local
checks for the changed behavior, such as `pnpm typecheck`, `pnpm lint`,
`pnpm build` and `pnpm test`. Expand coverage for shared components, data,
security and live operations. For documentation, check the diff, references and
consistency with approved decisions. All mandatory GitHub checks still apply.
See [mobile validation](autonomous-engineering.md#standing-account-and-verification-scope-2026-10-28).

`pnpm test:rls` checks structure, not SQL behavior. Never point the guarded
development runner or seed scripts at production. Recovery is not general DEV.

## 6. Database changes

Follow [production controls](../qa/existing-project-security-rehearsal.md#standing-database-controls-and-limited-approvals).
Never rename applied migrations (DL-005). Use approved protected validation
and release procedures for the exact target. The [controlled capacity test](../qa/hosted-tracking-capacity.md)
does not authorize ordinary QA writes or unrelated database changes.

## 7. Frontend environment rules

- Frontend may only use `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY`.
- Never expose service-role or secret keys in frontend code, `.env`, docs,
  logs, or screenshots.

## 8. Privacy rules (enforced, not aspirational)

- No Alberta Student Number / `asn` / `alberta_student_number`.
- No student home address. No student health data.
- No custody narratives.
- Guardians only see their linked students.
- Drivers only see their own/assigned data.
- Do not bypass RLS. Do not add public policies. Do not add service-role
  frontend logic.

## 9. Scope control (enforced)

Do not add these unless a milestone explicitly asks (see `feature-inventory.md`):
live GPS beyond active trips, maps API selection for production, QR codes as a
boarding system, student badges, pickup/drop-off scan events, notifications
beyond approved MVP, SMS, trips beyond the approved model, CSV import beyond
student-only, PowerSchool/SchoolEngage/SIS integration, production deployment.

## 10. Definition of done for a milestone

A milestone is done when **all** of the following are true:

1. Code is on a feature branch and a PR is open.
2. Relevant validation and required checks pass.
3. Database changes satisfy the controls in section 6.
4. The relevant phase exit-gate items are satisfied and recorded.
5. Codex reviews the final commit, checks pass and required human approvals
   are recorded.
6. Codex merges and verifies the result on the protected main branch.
7. `docs/MILESTONE_STATUS.md` is updated.

## 11. Changes to this document

Workflow changes require a `decision-log.md` entry.
