import test from 'node:test';
import assert from 'node:assert/strict';
import { SOURCE_REF, HOSTED_REF, TARGET_REF } from '../../scripts/lib/capacity-bootstrap.mjs';
import {
  productionStage,
  estimateProductionCost,
  assertProductionBudget,
  createFixMonitor,
  reconcileGuardianViews,
} from '../../scripts/lib/production-capacity.mjs';
import {
  productionStageResult,
  productionCapacityCli,
} from '../../scripts/production-capacity.mjs';

test('production qualification uses exactly 1,000 and 5,000 buses, both views and revised durations', async () => {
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
    [300, 50000, 100000, 100000, 5000000],
  );
  assert.deepEqual(
    [
      final.seconds,
      final.guardians,
      final.openGuardianViews,
      final.gpsOffered,
      final.fixesPerSurface,
    ],
    [900, 250000, 500000, 1500000, 75000000],
  );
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
    surface: 'map',
    cycles: 3,
  });
  const fix = {
    topic: 'bus',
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
  monitor.receive({ ...fix, sequence: 3, capturedAt: 7000, committedAt: 8000, viewedAt: 10001 });
  const result = monitor.summary({ maxHealthyGapMs: 6000 });
  assert.equal(result.slots, 3);
  assert.equal(result.received, 2);
  assert.equal(result.withinThreeSeconds, 1);
  assert.equal(result.maxCaptureToCommitMs, 1000);
  assert.equal(result.maxCommitToViewMs, 2001);
});

function* views(plan, mutate = (view) => view) {
  for (let bus = 0; bus < plan.buses; bus++) {
    for (let seat = 0; seat < 50; seat++) {
      for (const surface of ['map', 'progress']) {
        yield mutate({
          bus,
          seat,
          profile: `g${bus * 50 + seat}`,
          authority: bus % 2 ? 'a' : 'b',
          surface,
          slots: plan.cycles,
          received: plan.cycles,
          withinThreeSeconds: plan.cycles,
          maxHealthyGapMs: 3000,
          maxCaptureToCommitMs: 200,
          maxCommitToViewMs: 500,
        });
      }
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

test('both per-guardian surfaces are reconciled independently, including worst authority', () => {
  const plan = productionStage(1000);
  const result = reconcileGuardianViews(plan, views(plan));
  assert.equal(result.totals.map.views, 50000);
  assert.equal(result.totals.progress.slots, 5000000);
  assert.equal(result.worstAuthority.map.ratio, 1);
  assert.throws(
    () =>
      reconcileGuardianViews(
        plan,
        views(plan, (view) =>
          view.bus === 0 && view.seat === 0 && view.surface === 'progress'
            ? { ...view, authority: 'wrong' }
            : view,
        ),
      ),
    /MISMATCHED/,
  );
  assert.throws(
    () =>
      reconcileGuardianViews(
        plan,
        views(plan, (view) =>
          view.bus === 0 && view.seat === 0 && view.surface === 'map'
            ? { ...view, maxHealthyGapMs: 10001 }
            : view,
        ),
      ),
    /INVALID/,
  );
});

test('qualification does not confuse map, progress, device rendering or admin evidence', () => {
  const plan = productionStage(1000);
  assert.equal(productionStageResult(plan, evidence(plan, views(plan))).acceptedEvidence, true);
  const noProgress = evidence(
    plan,
    views(plan, (view) =>
      view.surface === 'progress' ? { ...view, withinThreeSeconds: 0 } : view,
    ),
  );
  const failed = productionStageResult(plan, noProgress);
  assert.equal(failed.acceptedEvidence, false);
  assert.ok(failed.errors.includes('progressDelivery'));
  assert.equal(failed.errors.includes('mapDelivery'), false);
  const missing = evidence(plan, views(plan));
  delete missing.androidRender.progress;
  missing.adminViews[0].authorizedSessions = 0;
  missing.lostAcks = 1;
  const blocked = productionStageResult(plan, missing);
  assert.ok(blocked.errors.includes('progressAndroidRender'));
  assert.ok(blocked.errors.includes('adminDelivery'));
  assert.ok(blocked.errors.includes('lostAcks'));
});
