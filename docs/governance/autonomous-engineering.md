# Autonomous SafeBus engineering

Codex owns the implementation, tests, technical review, merge and verification
for authorized engineering tasks. It works on a feature branch, records
evidence in the PR and uses GitHub's normal merge with the exact reviewed
head SHA. Required checks gate merging. Codex diagnoses failures and reviews
the new commit after fixes. Codex requests human approval when required and
resumes after it is recorded. The request includes the exact change, test
result and approval link. Status reports cover the result, release state and
any remaining owner action.

## Standing account and verification scope (2026-10-28)

Use the existing SafeBus GitHub, Supabase, Netlify and Stripe accounts for
authorized work. Confirm identity, permissions, project, target environment and
recovery requirements. Use only granted access; report actual access problems.
This does not permit spending, releasing without approval or accessing other
projects. The 2026-11-24 [delivery decision](decision-log.md#dl-026--authorize-autonomous-engineering-delivery)
delegates engineering, not human approval.

Define and verify permitted events, channels, data boundaries and failure cases
for each affected platform, school authority or transportation administrator,
driver and guardian. Check any legacy school scope without granting new access.
A public smoke test or mocked inbox does not verify source-event delivery.
For mobile or native changes, run `pnpm --filter @safebus/mobile build` before
`pnpm --filter @safebus/mobile cap:sync`. Repeat after relevant edits. Neither
step proves installation, publication or physical-device behavior.

## One-time GitHub owner settings

| Location | Setting |
|---|---|
| **Settings → Branches → main protection** or the active **Ruleset** | Retain required review, CI, CodeQL and branch protection settings. |
| **Settings → Environments → recovery-capacity** | Create the environment. Under deployment branches and tags select **Selected branches and tags**, add a **Branch** rule for `main` only and turn off administrator bypass where available. Add the project credentials and variables described in [Recovery setup](../qa/recovery-before-merge.md). |
| **Settings → Secrets and variables → Actions → Variables** | Set the repository variable `SAFEBUS_RECOVERY_AUTOMATION_ACTOR_ID` to `219331323` for the verified linked `Davinder498` identity. Update it only if the approved automation identity changes. |
| **Settings → Environments → recovery-capacity → Deployment protection rules** | Configure at least one **Required reviewer** and enable **Prevent self-review**. Use an authorized reviewer identity distinct from the GitHub identity starting the run. |

The linked GitHub identity creates the PR and therefore cannot cast a
GitHub approving review on that PR. When GitHub requires a review, the owner
can use an authorized reviewer identity other than the PR author. Codex
records technical review evidence and checks GitHub's required approvals
before merging.

The branch-triggered test carries no Recovery credentials. The main workflow
checks the source workflow, same repository, authorized actor, exact commit
and untouched workflow files. GitHub pauses the hosted job for a reviewer
before granting access to Recovery credentials. The first hosted verification
uses the 10-bus synthetic profile.

## Production releases and spending

The shared `production` and `android-production` environments currently
have their own reviewers. Codex prepares protected releases and asks for the
required approval when a workflow pauses. After approval it verifies the
deployed artifact and the applicable health checks. Production release and
Android signing status are tracked separately from PR and Recovery status.

Use the existing plans and approved Recovery project. Keep account upgrades,
new services and paid overages behind an explicit owner decision.
