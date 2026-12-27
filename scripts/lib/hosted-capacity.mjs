import { HOSTED_REF } from './capacity-bootstrap.mjs';
import { supabaseTargetIdentity } from './environment-identity.mjs';

export const CADENCE_MS = 3000;
export const STAGES = Object.freeze([10, 100, 500, 1000, 5000]);
// 10/100 are short safety checks, not qualification runs.
const seconds = [60, 180, 900, 1800, 28800];

export function hostedStage(buses) {
  const index = STAGES.indexOf(buses);
  if (index < 0) throw Error('UNREVIEWED_STAGE');
  const guardians = buses * 50;
  const cycles = seconds[index] / 3;
  return {
    project: HOSTED_REF,
    buses,
    guardians,
    drivers: buses,
    cycles,
    seconds: seconds[index],
    previous: STAGES[index - 1] ?? null,
    gps: buses * cycles,
    intervals: guardians * cycles,
    // One additional unlinked negative-control account. Never use it as a viewer.
    accounts: buses + guardians + 1,
  };
}

export function assignViewer(buses, index) {
  const plan = hostedStage(buses);
  if (!Number.isSafeInteger(index) || index < 0 || index >= plan.guardians)
    throw Error('INVALID_VIEWER_INDEX');
  return { bus: index % buses, seat: Math.floor(index / buses) };
}

export function assertHostedScope(scope) {
  const { accounts } = hostedStage(scope.buses);
  if (
    scope.project !== HOSTED_REF ||
    !/^\d{1,20}-\d{1,6}$/.test(scope.run) ||
    !Array.isArray(scope.emails) ||
    scope.emails.length !== accounts ||
    !Array.isArray(scope.tenantIds) ||
    scope.tenantIds.length !== 2 ||
    new Set(scope.tenantIds).size !== 2 ||
    !scope.tenantIds.every((id) => /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id))
  )
    throw Error('HOSTED_SCOPE');
  for (let i = 0; i < accounts; i++)
    if (scope.emails[i] !== `capacity-load-${scope.run}-${i}@example.test`)
      throw Error('HOSTED_EMAIL');
}

// This is a manifest, not permission to delete a tenant or to suspend triggers.
// The transaction must already be connected to the verified staging database.
export async function verifyHostedOwnership(db, scope) {
  assertHostedScope(scope);
  const { projectRefHash } = supabaseTargetIdentity(`https://${HOSTED_REF}.supabase.co`);
  const check = await db.query(
    `select
    exists(select 1 from safebus_release.environment_identity where singleton
      and environment='staging' and project_ref_hash=$1) as target,
    not exists(select 1 from public.tenants where not(id=any($2::uuid[]))
      or type is distinct from 'demo' or name is distinct from
      'Capacity Load ' || $3 || ' ' || array_position($2::uuid[],id)::text) as tenants,
    not exists(select 1 from public.profiles p left join auth.users u on p.id=u.id
      where u.id is null or p.tenant_id is null or not(p.tenant_id=any($2::uuid[]))) as profiles,
    not exists(select 1 from auth.users where
        raw_app_meta_data->>'safebus_capacity_run' is distinct from $3
        or email is null or not(email=any($4::text[]))) as users`,
    [projectRefHash, scope.tenantIds, scope.run, scope.emails],
  );
  const row = check.rows[0];
  if (!row?.target || !row.tenants || !row.profiles || !row.users) throw Error('HOSTED_OWNERSHIP');
}

// No implicit free quota, free viewer host, or prior-stage approval. Amounts are
// integer cents; charge a full cent on fractional overages.
export function estimateHostedCost(plan, input) {
  if (plan.project !== HOSTED_REF || plan.accounts !== hostedStage(plan.buses).accounts)
    throw Error('UNREVIEWED_PROJECT_OR_ACCOUNTS');
  const amount = (field) => {
    if (!Number.isSafeInteger(input?.[field]) || input[field] < 0) throw Error('MISSING_' + field);
    return input[field];
  };
  const sharedMau = amount('reservedMau') + amount('usedMau');
  const newMau = Math.max(0, sharedMau + plan.accounts - 100000) - Math.max(0, sharedMau - 100000);
  const auth = Math.ceil((newMau * 325) / 1000);
  const remainingGb = Math.max(0, 250 - amount('usedGb') - amount('reservedGb'));
  const egress = Math.max(0, amount('supabaseGb') - remainingGb) * 9;
  const services = [
    'compute',
    'viewerHosts',
    'generators',
    'maps',
    'redis',
    'storage',
    'other',
  ].reduce((sum, key) => sum + amount(key), 0);
  if (
    !Number.isSafeInteger(sharedMau + plan.accounts) ||
    !Number.isSafeInteger(auth + egress + services)
  )
    throw Error('INVALID_QUOTE');
  return { auth, egress, services, total: auth + egress + services };
}

export function assertStageBudget(plan, budget, now = Date.now()) {
  if (
    !budget ||
    !Object.entries(hostedStage(plan.buses)).every(([key, value]) => value === plan[key])
  )
    throw Error('HOSTED_STAGE_INVALID');
  if (!Number.isSafeInteger(now) || now < 0) throw Error('BUDGET_TIMESTAMP');
  const quote = estimateHostedCost(plan, budget);
  if (
    budget.project !== HOSTED_REF ||
    budget.buses !== plan.buses ||
    budget.ownerApproved !== true ||
    budget.reviewedIsolation !== true ||
    !Number.isSafeInteger(budget.limit) ||
    budget.limit <= 0 ||
    !Number.isSafeInteger(budget.expiresAt) ||
    budget.expiresAt <= now ||
    budget.expiresAt < now + plan.seconds * 1000 ||
    !Number.isSafeInteger(budget.spent) ||
    budget.spent < 0 ||
    !Number.isSafeInteger(quote.total) ||
    budget.spent + quote.total > budget.limit ||
    budget.previousReviewed !== plan.previous ||
    budget.quotasVerified !== true ||
    budget.isolationVerified !== true
  )
    throw Error('HOSTED_BUDGET_OR_REVIEW');
  return quote;
}

// Allow fan-out and generators to be sharded by whole buses. Each slot is
// determined by its original wall-clock deadline, never by the previous ACK.
export function gpsSlot(bus, buses, round, simultaneous) {
  return round * CADENCE_MS + (simultaneous ? 0 : Math.floor((bus * CADENCE_MS) / buses));
}

export function nextStage(buses) {
  const plan = hostedStage(buses);
  return STAGES[STAGES.indexOf(plan.buses) + 1] ?? null;
}
