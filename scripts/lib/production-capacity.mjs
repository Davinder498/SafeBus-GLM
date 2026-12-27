import { SOURCE_REF } from './capacity-bootstrap.mjs';

// Offline planning and evidence assessment only. This module cannot connect,
// provision fixtures, start a workload, or authorize a production action.
export const GPS_INTERVAL_MS = 3000;
export const MAX_HEALTHY_AGE_MS = 10000;
export const REQUIRED_WITHIN_INTERVAL = 0.99;
export const QUALIFICATION_SURFACES = Object.freeze(['map', 'progress']);

export function productionStage(buses) {
  if (![1000, 5000].includes(buses)) throw Error('UNREVIEWED_STAGE');
  const seconds = buses === 1000 ? 300 : 900;
  const cycles = (seconds * 1000) / GPS_INTERVAL_MS;
  const guardians = buses * 50;
  return {
    project: SOURCE_REF,
    buses,
    drivers: buses,
    guardians,
    openGuardianViews: guardians * QUALIFICATION_SURFACES.length,
    // Two synthetic school-authority admins and one unlinked negative control.
    minimumSyntheticAccounts: guardians + buses + 3,
    seconds,
    cycles,
    gpsOffered: buses * cycles,
    fixesPerSurface: guardians * cycles,
    previous: buses === 1000 ? null : 1000,
  };
}

export function assertProductionPlan(plan) {
  const expected = productionStage(plan?.buses);
  if (Object.keys(expected).some((key) => plan[key] !== expected[key]))
    throw Error('PRODUCTION_STAGE_INVALID');
  return expected;
}

const costFields = [
  'authentication',
  'databaseCompute',
  'databaseStorage',
  'databaseEgress',
  'viewerHosts',
  'generators',
  'mapServices',
  'redis',
  'other',
];

export function estimateProductionCost(plan, input) {
  assertProductionPlan(plan);
  if (!input || typeof input !== 'object') throw Error('QUOTE_REQUIRED');
  const components = Object.fromEntries(
    costFields.map((field) => {
      const amount = input[field];
      if (!Number.isSafeInteger(amount) || amount < 0) throw Error('MISSING_COST_' + field);
      return [field, amount];
    }),
  );
  const total = Object.values(components).reduce((sum, amount) => sum + amount, 0);
  if (!Number.isSafeInteger(total)) throw Error('QUOTE_OVERFLOW');
  return { currency: 'USD', cents: components, totalCents: total };
}

// This is a local consistency check, never a signature or spending permission.
export function assertProductionBudget(plan, budget, now = Date.now()) {
  assertProductionPlan(plan);
  const quote = estimateProductionCost(plan, budget);
  if (
    !Number.isSafeInteger(now) ||
    now < 0 ||
    budget.project !== SOURCE_REF ||
    budget.buses !== plan.buses ||
    budget.previousReviewed !== plan.previous ||
    budget.ownerApproved !== true ||
    budget.quotasVerified !== true ||
    budget.isolationVerified !== true ||
    !Number.isSafeInteger(budget.expiresAt) ||
    budget.expiresAt < now + plan.seconds * 1000 ||
    !Number.isSafeInteger(budget.limitCents) ||
    budget.limitCents <= 0 ||
    !Number.isSafeInteger(budget.spentCents) ||
    budget.spentCents < 0 ||
    !Number.isSafeInteger(budget.spentCents + quote.totalCents) ||
    budget.spentCents + quote.totalCents > budget.limitCents
  )
    throw Error('PRODUCTION_BUDGET_OR_REVIEW');
  return quote;
}

// A distinct sequence per bus/fix/surface prevents counting one fresh screen
// state repeatedly as multiple successful deliveries. Counts include all slots,
// including missing driver uploads and unavailable viewers, as the denominator.
export function createFixMonitor({ topic, bus, seat, profile, authority, surface, cycles }) {
  if (
    typeof topic !== 'string' ||
    !topic ||
    !Number.isInteger(bus) ||
    bus < 0 ||
    !Number.isInteger(seat) ||
    seat < 0 ||
    seat >= 50 ||
    typeof profile !== 'string' ||
    !profile ||
    typeof authority !== 'string' ||
    !authority ||
    !QUALIFICATION_SURFACES.includes(surface) ||
    !Number.isSafeInteger(cycles) ||
    cycles < 1
  )
    throw Error('INVALID_MONITOR');
  let lastSequence = 0;
  let withinThreeSeconds = 0;
  let received = 0;
  let lastPosition;
  let maxCaptureToCommitMs = 0;
  let maxCommitToViewMs = 0;
  return {
    receive(fix) {
      if (fix.topic !== topic) throw Error('PRIVACY_WRONG_BUS');
      const { sequence, capturedAt, committedAt, viewedAt, latitude, longitude } = fix;
      if (
        !Number.isSafeInteger(sequence) ||
        sequence < 1 ||
        sequence > cycles ||
        ![capturedAt, committedAt, viewedAt].every(Number.isSafeInteger) ||
        capturedAt < 0 ||
        committedAt < capturedAt ||
        viewedAt < committedAt ||
        !Number.isFinite(latitude) ||
        Math.abs(latitude) > 90 ||
        !Number.isFinite(longitude) ||
        Math.abs(longitude) > 180
      )
        throw Error('INVALID_FIX');
      if (sequence <= lastSequence || (lastPosition && capturedAt < lastPosition.capturedAt))
        throw Error('POSITION_REGRESSION_OR_DUPLICATE');
      lastSequence = sequence;
      lastPosition = { capturedAt, latitude, longitude };
      received++;
      const captureToCommit = committedAt - capturedAt;
      const commitToView = viewedAt - committedAt;
      maxCaptureToCommitMs = Math.max(maxCaptureToCommitMs, captureToCommit);
      maxCommitToViewMs = Math.max(maxCommitToViewMs, commitToView);
      if (viewedAt - capturedAt <= GPS_INTERVAL_MS) withinThreeSeconds++;
    },
    summary({ maxHealthyGapMs }) {
      if (!Number.isSafeInteger(maxHealthyGapMs) || maxHealthyGapMs < 0)
        throw Error('INVALID_HEALTHY_GAP');
      return {
        bus,
        seat,
        profile,
        authority,
        surface,
        slots: cycles,
        received,
        withinThreeSeconds,
        maxHealthyGapMs,
        maxCaptureToCommitMs,
        maxCommitToViewMs,
      };
    },
  };
}

function validCount(value, maximum) {
  return Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

// Iterables allow a caller to reconcile 500,000 summaries without retaining
// 150 million individual screen observations. Shared profiles are permitted
// only once on each of the two required surfaces and must retain their bus.
export function reconcileGuardianViews(plan, reports) {
  const reviewed = assertProductionPlan(plan);
  const profiles = new Map();
  const busAuthorities = new Map();
  const authorities = new Set();
  const authorityResults = new Map();
  const totals = Object.fromEntries(
    QUALIFICATION_SURFACES.map((surface) => [
      surface,
      {
        views: 0,
        slots: 0,
        received: 0,
        withinThreeSeconds: 0,
        maxHealthyGapMs: 0,
        maxCaptureToCommitMs: 0,
        maxCommitToViewMs: 0,
      },
    ]),
  );
  const occupiedSeats = new Uint8Array(reviewed.guardians * QUALIFICATION_SURFACES.length);
  for (const view of reports) {
    const surfaceIndex = QUALIFICATION_SURFACES.indexOf(view?.surface);
    if (
      surfaceIndex < 0 ||
      !Number.isInteger(view.bus) ||
      view.bus < 0 ||
      view.bus >= reviewed.buses ||
      !Number.isInteger(view.seat) ||
      view.seat < 0 ||
      view.seat >= 50 ||
      typeof view.profile !== 'string' ||
      !view.profile ||
      typeof view.authority !== 'string' ||
      !view.authority ||
      view.slots !== reviewed.cycles ||
      !validCount(view.received, view.slots) ||
      !validCount(view.withinThreeSeconds, view.received) ||
      !validCount(view.maxHealthyGapMs, MAX_HEALTHY_AGE_MS) ||
      !Number.isSafeInteger(view.maxCaptureToCommitMs) ||
      view.maxCaptureToCommitMs < 0 ||
      !Number.isSafeInteger(view.maxCommitToViewMs) ||
      view.maxCommitToViewMs < 0
    )
      throw Error('VIEW_INCOMPLETE_OR_INVALID');
    const seat = view.bus * 50 + view.seat;
    const occupied = seat * QUALIFICATION_SURFACES.length + surfaceIndex;
    const identity = profiles.get(view.profile);
    if (
      occupiedSeats[occupied] ||
      (identity && (identity.seat !== seat || identity.authority !== view.authority)) ||
      (busAuthorities.has(view.bus) && busAuthorities.get(view.bus) !== view.authority)
    )
      throw Error('DUPLICATE_OR_MISMATCHED_VIEW');
    occupiedSeats[occupied] = 1;
    profiles.set(view.profile, { seat, authority: view.authority });
    busAuthorities.set(view.bus, view.authority);
    authorities.add(view.authority);
    const total = totals[view.surface];
    total.views++;
    total.slots += view.slots;
    total.received += view.received;
    total.withinThreeSeconds += view.withinThreeSeconds;
    for (const field of ['maxHealthyGapMs', 'maxCaptureToCommitMs', 'maxCommitToViewMs'])
      total[field] = Math.max(total[field], view[field]);
    const authorityKey = JSON.stringify([view.authority, view.surface]);
    const group = authorityResults.get(authorityKey) ?? {
      authority: view.authority,
      surface: view.surface,
      slots: 0,
      withinThreeSeconds: 0,
    };
    group.slots += view.slots;
    group.withinThreeSeconds += view.withinThreeSeconds;
    authorityResults.set(authorityKey, group);
  }
  if (
    profiles.size !== reviewed.guardians ||
    busAuthorities.size !== reviewed.buses ||
    authorities.size < 2 ||
    QUALIFICATION_SURFACES.some((surface) => totals[surface].views !== reviewed.guardians)
  )
    throw Error('VIEWER_COVERAGE');
  const worstAuthority = Object.fromEntries(
    QUALIFICATION_SURFACES.map((surface) => {
      const groups = [...authorityResults.values()].filter((group) => group.surface === surface);
      groups.sort((a, b) => a.withinThreeSeconds / a.slots - b.withinThreeSeconds / b.slots);
      const worst = groups[0];
      return [surface, { ...worst, ratio: worst.withinThreeSeconds / worst.slots }];
    }),
  );
  return { totals, worstAuthority, authorities: [...authorities] };
}
