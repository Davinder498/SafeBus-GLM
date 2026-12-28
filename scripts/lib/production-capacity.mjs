import { SOURCE_REF } from './capacity-bootstrap.mjs';

// Offline planning and evidence assessment only. This module cannot connect,
// provision fixtures, start a workload, or authorize a production action.
export const GPS_INTERVAL_MS = 3000;
export const MAX_HEALTHY_AGE_MS = 10000;
export const REQUIRED_WITHIN_INTERVAL = 0.99;
export const QUALIFICATION_SURFACES = Object.freeze(['map', 'progress']);

const FLEET = 5000;
const GUARDIANS_PER_BUS = 50;
const SWITCH_WAVES = 5;
export const CAPPED_ACCOUNTS = 99997;
const CONTROL_ACCOUNTS = 3; // Two authority admins and an unlinked negative control.
const FULL_ACCOUNTS = FLEET * (GUARDIANS_PER_BUS + 1) + CONTROL_ACCOUNTS;
const CAPPED_GUARDIANS = CAPPED_ACCOUNTS - FLEET - CONTROL_ACCOUNTS;
const shareOnBus = (total, bus) => Math.floor(total / FLEET) + Number(bus < total % FLEET);
// Switch one fifth of the fleet in opposing pairs, rounding down to a whole pair.
const switchingPairs = (guardians) => Math.floor(guardians / 10);

export function guardiansOnBus(bus, accounts = FULL_ACCOUNTS) {
  if (!Number.isSafeInteger(bus) || bus < 0 || bus >= FLEET) throw Error('INVALID_BUS');
  if (accounts === CAPPED_ACCOUNTS) return shareOnBus(CAPPED_GUARDIANS, bus);
  if (accounts !== FULL_ACCOUNTS) throw Error('UNREVIEWED_STAGE');
  return GUARDIANS_PER_BUS;
}

// Synthetic mix, not measured usage. Pair each switch with the opposite
// direction, keeping the two screens equally loaded at every GPS interval.
export function guardianSchedule(seat, cycles, bus = 0, accounts) {
  const seats = guardiansOnBus(bus, accounts);
  if (
    !Number.isSafeInteger(seat) ||
    seat < 0 ||
    seat >= seats ||
    !Number.isSafeInteger(cycles) ||
    cycles < 2
  )
    throw Error('INVALID_VIEW_SCHEDULE');
  const capped = accounts === CAPPED_ACCOUNTS;
  const perSide = Math.floor(seats / 2);
  // Alternate the unmatched seat across even/odd buses; it never switches.
  const extraMap = seat === 2 * perSide && bus % 2 === 0;
  const first = seat < perSide || extraMap ? 'map' : 'progress';
  const pair = seat % perSide;
  const viewerCount = capped ? CAPPED_GUARDIANS : FLEET * GUARDIANS_PER_BUS;
  const pairs = shareOnBus(switchingPairs(viewerCount), bus);
  if (seat === 2 * perSide || pair >= pairs)
    return [{ surface: first, firstSequence: 1, slots: cycles }];
  const wave = capped ? (bus + pair) % SWITCH_WAVES : pair;
  const before = Math.max(1, Math.floor((cycles * (wave + 1)) / (SWITCH_WAVES + 1)));
  return [
    { surface: first, firstSequence: 1, slots: before },
    {
      surface: first === 'map' ? 'progress' : 'map',
      firstSequence: before + 1,
      slots: cycles - before,
    },
  ];
}

export function productionStage(buses, accounts = FULL_ACCOUNTS) {
  if (buses !== FLEET || ![CAPPED_ACCOUNTS, FULL_ACCOUNTS].includes(accounts))
    throw Error('UNREVIEWED_STAGE');
  const seconds = 900;
  const cycles = (seconds * 1000) / GPS_INTERVAL_MS;
  const guardians = accounts - buses - CONTROL_ACCOUNTS;
  return {
    project: SOURCE_REF,
    buses,
    drivers: buses,
    guardians,
    openGuardianViews: guardians,
    concurrentPerSurface: guardians / 2,
    switchingGuardians: switchingPairs(guardians) * 2,
    minimumSyntheticAccounts: accounts,
    seconds,
    cycles,
    gpsOffered: buses * cycles,
    guardianFixes: guardians * cycles,
    fixesPerSurface: (guardians / 2) * cycles,
    previous: null,
  };
}

export function assertProductionPlan(plan) {
  const expected = productionStage(plan?.buses, plan?.minimumSyntheticAccounts);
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
  // A previously reviewed fleet size alone cannot identify the account mix.
  const { minimumSyntheticAccounts = FULL_ACCOUNTS } = budget;
  if (
    !Number.isSafeInteger(now) ||
    now < 0 ||
    budget.project !== SOURCE_REF ||
    budget.buses !== plan.buses ||
    minimumSyntheticAccounts !== plan.minimumSyntheticAccounts ||
    (plan.minimumSyntheticAccounts === CAPPED_ACCOUNTS &&
      (!validCount(budget.existingMonthlyUsers, 100000 - CAPPED_ACCOUNTS) ||
        budget.authentication !== 0)) ||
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

// Keep one sequence counter for a phone, including across navigation. Attribute
// a missing fix to the screen scheduled at capture, not the one receiving a replay.
export function createFixMonitor({ topic, bus, seat, profile, authority, cycles, accounts }) {
  if (
    typeof topic !== 'string' ||
    !topic ||
    !Number.isInteger(bus) ||
    bus < 0 ||
    typeof profile !== 'string' ||
    !profile ||
    typeof authority !== 'string' ||
    !authority ||
    !Number.isSafeInteger(cycles) ||
    cycles < 2
  )
    throw Error('INVALID_MONITOR');
  const segments = guardianSchedule(seat, cycles, bus, accounts).map((segment) => ({
    ...segment,
    received: 0,
    withinThreeSeconds: 0,
    maxCaptureToCommitMs: 0,
    maxCommitToViewMs: 0,
  }));
  // Rare gaps only: keep their sequence numbers so a screen switch cannot
  // split an outage into two shorter, seemingly healthy periods.
  const missingSequences = [];
  let lastSequence = 0;
  let lastPosition;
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
      const segment = segments.find((part) => sequence < part.firstSequence + part.slots);
      if (fix.surface !== segment.surface) throw Error('WRONG_ACTIVE_VIEW');
      for (let missed = lastSequence + 1; missed < sequence; missed++)
        missingSequences.push(missed);
      lastSequence = sequence;
      lastPosition = { capturedAt, latitude, longitude };
      segment.received++;
      segment.maxCaptureToCommitMs = Math.max(
        segment.maxCaptureToCommitMs,
        committedAt - capturedAt,
      );
      segment.maxCommitToViewMs = Math.max(segment.maxCommitToViewMs, viewedAt - committedAt);
      if (viewedAt - capturedAt <= GPS_INTERVAL_MS) segment.withinThreeSeconds++;
    },
    summary({ maxHealthyGapMs }) {
      if (!Number.isSafeInteger(maxHealthyGapMs) || maxHealthyGapMs < 0)
        throw Error('INVALID_HEALTHY_GAP');
      return {
        bus,
        seat,
        profile,
        authority,
        maxHealthyGapMs,
        missingSequences: [
          ...missingSequences,
          ...Array.from({ length: cycles - lastSequence }, (_, i) => lastSequence + i + 1),
        ],
        segments: segments.map((segment) => ({ ...segment })),
      };
    },
  };
}

// A healthy-age observation must span the entire run, not just successful
// callbacks. Check it against the missing capture slots, including both edges.
function validateGuardianGaps(report, cycles) {
  const missing = report.missingSequences;
  if (!report.maxHealthyGapMs || !Array.isArray(missing) || missing.length >= cycles)
    throw Error('INVALID_GAP_EVIDENCE');
  let previous = 0;
  let consecutive = 0;
  let index = 0;
  for (const segment of report.segments) {
    const end = segment.firstSequence + segment.slots;
    const startIndex = index;
    while (index < missing.length && missing[index] < end) {
      const sequence = missing[index++];
      if (!Number.isSafeInteger(sequence) || sequence <= previous)
        throw Error('INVALID_GAP_EVIDENCE');
      consecutive = sequence === previous + 1 ? consecutive + 1 : 1;
      // For an interior or trailing gap, the preceding good fix was
      // captured one interval before the first missing fix.
      const intervals = consecutive + (sequence > consecutive ? 1 : 0);
      if (intervals * GPS_INTERVAL_MS > report.maxHealthyGapMs) throw Error('INVALID_GAP_EVIDENCE');
      previous = sequence;
    }
    if (index - startIndex !== segment.slots - segment.received)
      throw Error('INVALID_GAP_EVIDENCE');
  }
  if (index !== missing.length) throw Error('INVALID_GAP_EVIDENCE');
}

function validCount(value, maximum) {
  return Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

// One summary per guardian, with one or two non-overlapping screen segments.
// Reconcile all expected slots without storing individual observations.
export function reconcileGuardianViews(plan, reports) {
  const reviewed = assertProductionPlan(plan);
  const profiles = new Set();
  const busAuthorities = new Map();
  const authorities = new Set();
  const authorityResults = new Map();
  const totals = Object.fromEntries(
    QUALIFICATION_SURFACES.map((surface) => [
      surface,
      {
        guardians: 0,
        slots: 0,
        received: 0,
        withinThreeSeconds: 0,
        maxHealthyGapMs: 0,
        maxCaptureToCommitMs: 0,
        maxCommitToViewMs: 0,
      },
    ]),
  );
  const occupiedSeats = new Uint8Array(reviewed.buses * GUARDIANS_PER_BUS);
  let switches = 0;
  for (const report of reports) {
    if (
      !report ||
      !validCount(report.bus, reviewed.buses - 1) ||
      !validCount(report.seat, guardiansOnBus(report.bus, reviewed.minimumSyntheticAccounts) - 1) ||
      typeof report.profile !== 'string' ||
      !report.profile ||
      typeof report.authority !== 'string' ||
      !report.authority ||
      !validCount(report.maxHealthyGapMs, MAX_HEALTHY_AGE_MS)
    )
      throw Error('VIEW_INCOMPLETE_OR_INVALID');
    const seat = report.bus * GUARDIANS_PER_BUS + report.seat;
    if (
      occupiedSeats[seat] ||
      profiles.has(report.profile) ||
      (busAuthorities.has(report.bus) && busAuthorities.get(report.bus) !== report.authority)
    )
      throw Error('DUPLICATE_OR_MISMATCHED_VIEW');
    occupiedSeats[seat] = 1;
    profiles.add(report.profile);
    busAuthorities.set(report.bus, report.authority);
    authorities.add(report.authority);
    const schedule = guardianSchedule(
      report.seat,
      reviewed.cycles,
      report.bus,
      reviewed.minimumSyntheticAccounts,
    );
    if (!Array.isArray(report.segments) || report.segments.length !== schedule.length)
      throw Error('INVALID_SCREEN_COVERAGE');
    for (const [index, expected] of schedule.entries()) {
      const view = report.segments[index];
      if (
        view?.surface !== expected.surface ||
        view.firstSequence !== expected.firstSequence ||
        view.slots !== expected.slots ||
        !validCount(view.received, view.slots) ||
        !validCount(view.withinThreeSeconds, view.received) ||
        !validCount(view.maxCaptureToCommitMs, Number.MAX_SAFE_INTEGER) ||
        !validCount(view.maxCommitToViewMs, Number.MAX_SAFE_INTEGER)
      )
        throw Error('VIEW_INCOMPLETE_OR_INVALID');
      if (index > 0) switches++;
      const total = totals[view.surface];
      total.guardians++;
      total.slots += view.slots;
      total.received += view.received;
      total.withinThreeSeconds += view.withinThreeSeconds;
      total.maxHealthyGapMs = Math.max(total.maxHealthyGapMs, report.maxHealthyGapMs);
      total.maxCaptureToCommitMs = Math.max(total.maxCaptureToCommitMs, view.maxCaptureToCommitMs);
      total.maxCommitToViewMs = Math.max(total.maxCommitToViewMs, view.maxCommitToViewMs);
      const authorityKey = JSON.stringify([report.authority, view.surface]);
      const group = authorityResults.get(authorityKey) ?? {
        authority: report.authority,
        surface: view.surface,
        slots: 0,
        withinThreeSeconds: 0,
      };
      group.slots += view.slots;
      group.withinThreeSeconds += view.withinThreeSeconds;
      authorityResults.set(authorityKey, group);
    }
    validateGuardianGaps(report, reviewed.cycles);
  }
  if (
    profiles.size !== reviewed.guardians ||
    busAuthorities.size !== reviewed.buses ||
    authorities.size < 2 ||
    switches !== reviewed.switchingGuardians ||
    QUALIFICATION_SURFACES.some((surface) => totals[surface].slots !== reviewed.fixesPerSurface)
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
  return {
    activeGuardians: profiles.size,
    switches,
    totals,
    worstAuthority,
    authorities: [...authorities],
  };
}
