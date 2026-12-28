import test from 'node:test';
import assert from 'node:assert/strict';
import { SOURCE_REF, HOSTED_REF, TARGET_REF } from '../../scripts/lib/capacity-bootstrap.mjs';
import {
  productionStage,
  estimateProductionCost,
  assertProductionBudget,
  createFixMonitor,
  guardianSchedule,
  reconcileGuardianViews,
} from '../../scripts/lib/production-capacity.mjs';
import {
  productionStageResult,
  productionCapacityCli,
} from '../../scripts/production-capacity.mjs';

test('production qualification uses exactly 1,000 and 5,000 buses, one visible screen per guardian and revised durations', async () => {
  const first = productionStage(1000);
  const final = productionStage(5000);
  assert.deepEqual(
    [
      first.seconds,
      first.guardians,
      first.openGuardianViews,
      first.gpsOffered,
      first.fixesPerSurface,
    ],
    [300, 50000, 50000, 100000, 2500000],
  );
  assert.deepEqual(
    [
      final.seconds,
      final.guardians,
      final.openGuardianViews,
      final.gpsOffered,
      final.fixesPerSurface,
    ],
    [900, 250000, 250000, 1500000, 37500000],
  );
  assert.deepEqual([first.guardianFixes, final.guardianFixes], [5000000, 75000000]);
  assert.deepEqual([first.switchingGuardians, final.switchingGuardians], [10000, 50000]);
  assert.equal(first.minimumSyntheticAccounts, 51003);
  assert.equal(final.minimumSyntheticAccounts, 255003);
  assert.equal(first.previous, null);
  assert.equal(final.previous, 1000);
  assert.equal(final.project, SOURCE_REF);
  for (const invalid of [10, 100, 500, 10000, '5000'])
    assert.throws(() => productionStage(invalid));
  assert.deepEqual(await productionCapacityCli(['plan', '5000']), final);
  await assert.rejects(productionCapacityCli(['plan', '500']));
});

test('costs require every component and an approved exact stage with verified reserve and isolation', () => {
  const plan = productionStage(5000);
  const quote = {
    authentication: 51000,
    databaseCompute: 1000,
    databaseStorage: 0,
    databaseEgress: 250,
    viewerHosts: 500,
    generators: 1000,
    mapServices: 200,
    redis: 0,
    other: 100,
  };
  assert.equal(estimateProductionCost(plan, quote).totalCents, 54050);
  const budget = {
    ...quote,
    project: SOURCE_REF,
    buses: 5000,
    previousReviewed: 1000,
    ownerApproved: true,
    quotasVerified: true,
    isolationVerified: true,
    limitCents: 60000,
    spentCents: 1000,
    expiresAt: 900001,
  };
  assert.equal(assertProductionBudget(plan, budget, 0).totalCents, 54050);
  for (const invalid of [
    { project: HOSTED_REF },
    { project: TARGET_REF },
    { buses: 1000 },
    { previousReviewed: 500 },
    { ownerApproved: false },
    { quotasVerified: false },
    { isolationVerified: false },
    { expiresAt: 899999 },
    { limitCents: 54000 },
    { authentication: undefined },
    { databaseEgress: -1 },
  ])
    assert.throws(() => assertProductionBudget(plan, { ...budget, ...invalid }, 0));
  assert.throws(() => estimateProductionCost({ ...plan, gpsOffered: 1 }, quote));
});

test('count each expected fix once and distinguish capture, commit, and view timing', () => {
  const monitor = createFixMonitor({
    topic: 'bus',
    bus: 0,
    seat: 1,
    profile: 'g1',
    authority: 'a',
    cycles: 3,
  });
  const fix = {
    topic: 'bus',
    surface: 'map',
    sequence: 1,
    capturedAt: 1000,
    committedAt: 1500,
    viewedAt: 3000,
    latitude: 51,
    longitude: -113,
  };
  monitor.receive(fix);
  assert.throws(() => monitor.receive(fix), /DUPLICATE/);
  assert.throws(() => monitor.receive({ ...fix, topic: 'other', sequence: 2 }), /WRONG_BUS/);
  assert.throws(() => monitor.receive({ ...fix, sequence: 2, committedAt: 500 }), /INVALID_FIX/);
  assert.throws(() => monitor.receive({ ...fix, sequence: 2 }), /WRONG_ACTIVE_VIEW/);
  monitor.receive({
    ...fix,
    surface: 'progress',
    sequence: 3,
    capturedAt: 7000,
    committedAt: 8000,
    viewedAt: 10001,
  });
  const result = monitor.summary({ maxHealthyGapMs: 6000 });
  assert.deepEqual(result.missingSequences, [2]);
  const [map, progress] = result.segments;
  assert.equal(map.slots, 1);
  assert.equal(map.withinThreeSeconds, 1);
  assert.equal(progress.slots, 2);
  assert.equal(progress.received, 1);
  assert.equal(progress.withinThreeSeconds, 0);
  assert.equal(progress.maxCaptureToCommitMs, 1000);
  assert.equal(progress.maxCommitToViewMs, 2001);
});

test('each GPS interval has one visible screen per phone, including opposing switches', () => {
  for (const buses of [1000, 5000]) {
    const plan = productionStage(buses);
    const schedules = Array.from({ length: 50 }, (_, seat) => guardianSchedule(seat, plan.cycles));
    assert.equal(schedules.filter((parts) => parts.length === 2).length, 10);
    for (let sequence = 1; sequence <= plan.cycles; sequence++) {
      const counts = { map: 0, progress: 0 };
      for (const parts of schedules) {
        const visible = parts.filter(
          (part) => sequence >= part.firstSequence && sequence < part.firstSequence + part.slots,
        );
        assert.equal(visible.length, 1);
        counts[visible[0].surface]++;
      }
      assert.equal(counts.map * buses, plan.concurrentPerSurface);
      assert.equal(counts.progress * buses, plan.concurrentPerSurface);
    }
  }
});

function* views(plan, mutate = (report) => report) {
  for (let bus = 0; bus < plan.buses; bus++) {
    for (let seat = 0; seat < 50; seat++) {
      yield mutate({
        bus,
        seat,
        profile: 'g' + (bus * 50 + seat),
        authority: bus % 2 ? 'a' : 'b',
        maxHealthyGapMs: 3000,
        missingSequences: [],
        segments: guardianSchedule(seat, plan.cycles).map((part) => ({
          ...part,
          received: part.slots,
          withinThreeSeconds: part.slots,
          maxCaptureToCommitMs: 200,
          maxCommitToViewMs: 500,
        })),
      });
    }
  }
}

function evidence(plan, reports) {
  const devices = {
    measuredFixes: 100,
    withinThreeSeconds: 100,
    maxHealthyGapMs: 3000,
    maxCaptureToCommitMs: 200,
    maxCommitToViewMs: 500,
  };
  const result = {
    project: SOURCE_REF,
    buses: plan.buses,
    elapsedMs: plan.seconds * 1000,
    minimumGuardians: plan.guardians,
    minimumOpenGuardianViews: plan.openGuardianViews,
    peakOpenGuardianViews: plan.openGuardianViews,
    activeDrivers: plan.drivers,
    gpsOffered: plan.gpsOffered,
    gpsStarted: plan.gpsOffered,
    gpsCompleted: plan.gpsOffered,
    gpsAccepted: plan.gpsOffered,
    gpsReconciled: plan.gpsOffered,
    gpsErrors: 0,
    gpsP95Ms: 100,
    gpsP99Ms: 200,
    attempts: plan.gpsOffered,
    failures: 0,
    guardianViews: reports,
    androidRender: { map: devices, progress: devices },
    adminViews: [
      { authority: 'a', authorizedSessions: 1, ...devices },
      { authority: 'b', authorizedSessions: 1, ...devices },
    ],
  };
  for (const field of [
    'reviewedTarget',
    'isolated',
    'sameBus',
    'authRenewal',
    'sessionExpiry',
    'reconnect',
    'revocation',
    'scopeDenial',
    'driverSessions',
    'reconciled',
    'budgetWithinLimit',
    'generatorSustained',
    'clockSynchronizationVerified',
    'cleanupVerified',
  ])
    result[field] = true;
  for (const field of [
    'lostAcks',
    'wrongBus',
    'unauthorized',
    'regressions',
    'missedSlots',
    'overloadStops',
    'unreconciled',
    'dataLeaks',
    'duplicateEvents',
    'droppedRequests',
  ])
    result[field] = 0;
  return result;
}

test('one identity per seat, without gaps, double counting or switching authorities', () => {
  const plan = productionStage(1000);
  const result = reconcileGuardianViews(plan, views(plan));
  assert.throws(
    () => reconcileGuardianViews(plan, [{ ...views(plan).next().value, maxHealthyGapMs: 0 }]),
    /INVALID/,
  );
  assert.equal(result.activeGuardians, 50000);
  assert.equal(result.switches, 10000);
  assert.equal(result.totals.map.guardians, 30000);
  assert.equal(result.totals.progress.slots, 2500000);
  assert.equal(result.totals.map.slots + result.totals.progress.slots, plan.guardianFixes);
  assert.equal(result.worstAuthority.map.ratio, 1);
  const [first, second] = views(plan);
  assert.throws(
    () => reconcileGuardianViews(plan, [first, { ...second, profile: first.profile }]),
    /MISMATCHED/,
  );
  assert.throws(
    () => reconcileGuardianViews(plan, [first, { ...second, seat: first.seat }]),
    /MISMATCHED/,
  );
  assert.throws(
    () => reconcileGuardianViews(plan, [first, { ...second, authority: 'wrong' }]),
    /MISMATCHED/,
  );
  assert.throws(
    () => reconcileGuardianViews(plan, [{ ...first, maxHealthyGapMs: 10001 }]),
    /INVALID/,
  );
  assert.throws(
    () => reconcileGuardianViews(plan, [{ ...first, segments: first.segments.slice(0, 1) }]),
    /COVERAGE/,
  );
  for (const delta of [-1, 1]) {
    const [start, end] = first.segments;
    const shifted = { ...end, firstSequence: end.firstSequence + delta };
    assert.throws(
      () => reconcileGuardianViews(plan, [{ ...first, segments: [start, shifted] }]),
      /INVALID/,
    );
  }
  assert.throws(
    () => reconcileGuardianViews(plan, [{ ...first, segments: undefined, surface: 'map' }]),
    /COVERAGE/,
  );
  assert.throws(() => reconcileGuardianViews(plan, [first]), /VIEWER_COVERAGE/);
});

test('qualification does not confuse map, progress, device rendering or admin evidence', () => {
  const plan = productionStage(1000);
  assert.equal(productionStageResult(plan, evidence(plan, views(plan))).acceptedEvidence, true);
  const noProgress = evidence(
    plan,
    views(plan, (view) => ({
      ...view,
      segments: view.segments.map((segment) =>
        segment.surface === 'progress' ? { ...segment, withinThreeSeconds: 0 } : segment,
      ),
    })),
  );
  const failed = productionStageResult(plan, noProgress);
  assert.equal(failed.acceptedEvidence, false);
  assert.ok(failed.errors.includes('progressDelivery'));
  assert.equal(failed.errors.includes('mapDelivery'), false);
  for (const peak of [undefined, plan.guardians * 2]) {
    const stale = evidence(plan, views(plan));
    stale.peakOpenGuardianViews = peak;
    assert.ok(productionStageResult(plan, stale).errors.includes('concurrency'));
  }
  const missing = evidence(plan, views(plan));
  delete missing.androidRender.progress;
  missing.adminViews[0].authorizedSessions = 0;
  missing.lostAcks = 1;
  const blocked = productionStageResult(plan, missing);
  assert.ok(blocked.errors.includes('progressAndroidRender'));
  assert.ok(blocked.errors.includes('adminDelivery'));
  assert.ok(blocked.errors.includes('lostAcks'));
});

test('a single blind phone cannot hide behind aggregate delivery rates', () => {
  const plan = productionStage(1000);
  const reports = views(plan, (report) =>
    report.bus === 0 && report.seat === 10
      ? {
          ...report,
          maxHealthyGapMs: 0,
          segments: report.segments.map((segment) => ({
            ...segment,
            received: 0,
            withinThreeSeconds: 0,
          })),
        }
      : report,
  );
  const result = productionStageResult(plan, evidence(plan, reports));
  assert.equal(result.acceptedEvidence, false);
  assert.ok(result.errors.includes('guardianCoverage'));
});

test('healthy gap evidence includes the start, navigation, and final interval', () => {
  const plan = productionStage(1000);
  const [phone] = views(plan);
  const boundary = phone.segments[1].firstSequence;
  const withGaps = (missingSequences, maxHealthyGapMs = 9000) => ({
    ...phone,
    maxHealthyGapMs,
    missingSequences,
    segments: phone.segments.map((segment) => {
      const lost = missingSequences.filter(
        (n) => n >= segment.firstSequence && n < segment.firstSequence + segment.slots,
      ).length;
      return {
        ...segment,
        received: segment.slots - lost,
        withinThreeSeconds: segment.slots - lost,
      };
    }),
  });
  for (const bad of [
    withGaps([1, 2, 3, 4]),
    withGaps([boundary - 1, boundary, boundary + 1]),
    withGaps([98, 99, 100]),
    withGaps([boundary], 0),
    withGaps([1, 1]),
    withGaps([101]),
    { ...withGaps([1]), missingSequences: [] },
  ])
    assert.throws(() => reconcileGuardianViews(plan, [bad]), /INVALID_GAP_EVIDENCE/);
  const valid = withGaps([boundary - 1, boundary]);
  const result = reconcileGuardianViews(
    plan,
    views(plan, (report) => (report.profile === phone.profile ? valid : report)),
  );
  assert.equal(result.totals.map.received, plan.fixesPerSurface - 1);
  assert.equal(result.totals.progress.received, plan.fixesPerSurface - 1);
});
