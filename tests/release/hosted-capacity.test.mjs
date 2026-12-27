import test from 'node:test';
import assert from 'node:assert/strict';
import {
  hostedBindings,
  HOSTED_REF,
  SOURCE_REF,
  TARGET_REF,
} from '../../scripts/lib/capacity-bootstrap.mjs';
import {
  hostedStage,
  assignViewer,
  gpsSlot,
  assertHostedScope,
  estimateHostedCost,
  assertStageBudget,
} from '../../scripts/lib/hosted-capacity.mjs';
import {
  viewerCoverage,
  createViewerMonitor,
  gpsArrivalSchedule,
  offerGps,
} from '../../scripts/lib/hosted-viewers.mjs';
import { stageResult } from '../../scripts/hosted-capacity.mjs';

test('reviewed hosted target cannot be selected by an operator', () => {
  const db = (ref) => 'postgresql://postgres:fixture-only@db.' + ref + '.supabase.co:5432/postgres';
  assert.ok(hostedBindings(db(SOURCE_REF), db(HOSTED_REF)).target);
  for (const ref of [SOURCE_REF, TARGET_REF, 'invalid', 'abcdefghijklmnopqrst'])
    assert.throws(() => hostedBindings(db(SOURCE_REF), db(ref)));
});

test('fleet mix and exact duration; account-count gate is not the Recovery viewer cap', () => {
  const s = hostedStage(5000);
  assert.equal(s.accounts, 255001);
  assert.equal(s.gps, 48000000);
  assert.equal(s.intervals, 2400000000);
  assert.equal(hostedStage(1000).seconds, 1800);
  assert.equal(hostedStage(500).seconds, 900);
  assert.equal(hostedStage(500).guardians, 25000);
  assert.equal(hostedStage(100).guardians, 5000);
  assert.equal(hostedStage(10).guardians, 500);
  assert.throws(() => hostedStage(10000));
  assert.throws(() => hostedStage('500'));
  assert.throws(() => hostedStage(501));
});

test('exact run-owned manifest only; reject duplicate synthetic users and foreign projects', () => {
  const run = '19-1';
  const s = {
    buses: 10,
    project: HOSTED_REF,
    run,
    tenantIds: ['aaaaaaaa-1111-1111-1111-111111111111', 'bbbbbbbb-2222-2222-2222-222222222222'],
    emails: Array.from({ length: 511 }, (_, i) => `capacity-load-${run}-${i}@example.test`),
  };
  assert.doesNotThrow(() => assertHostedScope(s));
  for (const project of [SOURCE_REF, TARGET_REF])
    assert.throws(() => assertHostedScope({ ...s, project }));
  s.emails[1] = s.emails[0];
  assert.throws(() => assertHostedScope(s));
});

test('positions do not go backwards, cross topics, or outlive a revoked grant', () => {
  const location = { topic: 'A', sequence: 1, recordedAt: 1, latitude: 51, longitude: -113 };
  const guardian = createViewerMonitor({ topic: 'A', initial: location, now: () => 10000 });
  guardian.sample(3001, true);
  assert.throws(() => guardian.receive({ ...location, topic: 'B' }));
  assert.throws(() => guardian.receive({ ...location, sequence: 0 }));
  assert.throws(() => guardian.receive({ ...location, latitude: 52 }));
  guardian.receive({ ...location, sequence: 3, recordedAt: 3001 });
  guardian.sample(6001, true);
  assert.throws(() => guardian.sample(12001, true));
  guardian.revoke();
  assert.throws(() => guardian.receive(location));
});

test('10 buses: 50 unique sessions per bus with authority-level evidence and no aggregate substitution', () => {
  const plan = hostedStage(10);
  const views = Array.from({ length: plan.guardians }, (_, i) => ({
    ...assignViewer(10, i),
    profile: 'v' + i,
    authority: i % 2 ? 'A' : 'B',
    samples: plan.cycles,
    fresh: plan.cycles,
    worstAge: 3000,
  }));
  const coverage = viewerCoverage(10, views);
  assert.equal(coverage.perBus, 50);
  assert.equal(coverage.fresh, plan.intervals);
  assert.throws(() => viewerCoverage(10, views.slice(0, -1)));
  assert.throws(() => viewerCoverage(10, [...views, views[0]]));
  assert.throws(() => viewerCoverage(10, [...views.slice(1), { ...views[0], worstAge: 10001 }]));
  assert.throws(() => viewerCoverage(10, [...views.slice(1), { ...views[0], samples: 0 }]));
  assert.throws(() =>
    viewerCoverage(10, [...views.slice(1), { ...views[0], profile: views[1].profile }]),
  );
  assert.equal(stageResult(plan, { views }).acceptedEvidence, false);
});

test('open-loop clock has no skipped slots for simultaneous and staggered fixes', () => {
  const slots = [...gpsArrivalSchedule({ buses: 10, cycles: 2, start: 0 })];
  assert.equal(slots.length, 20);
  assert.equal(slots.at(-1).due, 5700);
  assert.equal(gpsSlot(0, 100, 1, true), 3000);
  assert.equal(gpsSlot(99, 100, 1, true), 3000);
  assert.equal(gpsSlot(4999, 5000, 9599, false), 28799999);
});

test('organization reserve, unknown costs, per-stage caps and progression fail closed', () => {
  const plan = hostedStage(5000);
  const expenses = {
    reservedMau: 0,
    usedMau: 0,
    usedGb: 0,
    reservedGb: 0,
    supabaseGb: 0,
    compute: 1000,
    viewerHosts: 0,
    generators: 0,
    maps: 0,
    redis: 0,
    storage: 0,
    other: 0,
  };
  const full = estimateHostedCost(plan, expenses);
  assert.equal(full.auth, 50376);
  assert.throws(() => estimateHostedCost(plan, {}));
  assert.throws(() => estimateHostedCost(plan, { ...expenses, compute: -1 }));
  const budget = {
    ...expenses,
    project: HOSTED_REF,
    buses: 5000,
    limit: 60000,
    spent: 0,
    ownerApproved: true,
    reviewedIsolation: true,
    expiresAt: 30000000,
    previousReviewed: 1000,
    quotasVerified: true,
    isolationVerified: true,
  };
  assert.deepEqual(assertStageBudget(plan, budget, 0), full);
  for (const change of [
    { limit: 50000 },
    { previousReviewed: 500 },
    { buses: 500 },
    { project: TARGET_REF },
    { ownerApproved: false },
    { quotasVerified: false },
    { spent: 60000 },
    { expiresAt: 28000000 },
  ]) {
    assert.throws(() => assertStageBudget(plan, { ...budget, ...change }, 0));
  }
  assert.throws(() => assertStageBudget({ ...plan, accounts: 1 }, budget, 0));
});

test('all 250,000 viewer summaries are reconciled without caching 2.4 billion samples', () => {
  const stage = hostedStage(5000);
  function* sessions() {
    for (let bus = 0; bus < stage.buses; bus++) {
      for (let seat = 0; seat < 50; seat++) {
        const identity = bus * 50 + seat;
        yield {
          bus,
          seat,
          profile: String(identity),
          authority: bus % 2 ? 'A' : 'B',
          samples: stage.cycles,
          fresh: stage.cycles,
          worstAge: 3000,
        };
      }
    }
  }
  const all = viewerCoverage(5000, sessions());
  assert.equal(all.guardians, 250000);
  assert.equal(all.fresh, 2400000000);
  assert.equal(all.perBus, 50);
});

test('a saturated generator counts unstarted attempts and rejects the run rather than backfilling', async () => {
  const signal = new AbortController().signal;
  const slots = [...gpsArrivalSchedule({ buses: 10, cycles: 1, start: 0, simultaneous: true })];
  const records = [];
  await assert.rejects(
    offerGps({
      schedule: slots,
      maxInflight: 1,
      signal,
      now: () => 0,
      send: async () => true,
      record: (value) => records.push(value),
    }),
    /GENERATOR/,
  );
  assert.equal(records.length, 10);
  assert.equal(records.filter((value) => value.missed).length, 9);
});
