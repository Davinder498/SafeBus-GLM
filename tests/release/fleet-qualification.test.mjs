import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fleetTarget, assessFleetStage } from '../../scripts/lib/fleet-qualification.mjs';

const workload = JSON.parse(readFileSync('docs/governance/capacity-workload.json', 'utf8'));

test('qualification uses the approved concurrent role mix, not 50,000 extra viewers', () => {
  const target = fleetTarget(workload, 5000);
  assert.deepEqual(target, {
    buses: 5000,
    users: 50000,
    drivers: 5000,
    guardians: 44500,
    admins: 500,
    tenants: 500,
    guardianReadsPerSecond: (44500 * 2) / 15,
    adminReadsPerSecond: (500 * 2) / 15,
    gpsPerSecond: 5000 / 3,
    loginsPerMinute: 5000,
    notificationsPerSecond: 3334,
    backlog: 750000,
    recoverySeconds: 300,
  });
  for (const buses of [100, 500, 1000, 5000, 10000]) {
    const stage = fleetTarget(workload, buses);
    assert.equal(stage.users, buses * 10);
    assert.equal(stage.drivers + stage.guardians + stage.admins, stage.users);
    assert.equal(stage.gpsPerSecond, buses / 3);
    assert.equal(stage.backlog, 150 * buses);
  }
  assert.throws(() => fleetTarget(workload, 5001), /UNSUPPORTED_FLEET/);
});

const synthetic = {
  drivers: 5000,
  guardians: 44500,
  admins: 500,
  tenants: 500,
  minimumConcurrentSessions: 50000,
  guardianReads: 170880000,
  adminReads: 1920000,
  driverWorstP95Ms: 1000,
  driverWorstP99Ms: 2000,
  guardianWorstP95Ms: 1000,
  guardianWorstP99Ms: 2000,
  adminWorstP95Ms: 1000,
  adminWorstP99Ms: 2000,
  steadySeconds: 28800,
  offeredFixes: 48000000,
  acceptedUniqueFixes: 48000000,
  persistedUniqueFixes: 48000000,
  unsentFixes: 0,
  generatorHealthy: true,
  requests: 250000000,
  responses: 250000000,
  unexpectedFailures: 249999,
  apiP95Ms: 1000,
  apiP99Ms: 2000,
  positionAgeP95Ms: 20000,
  positionAgeP99Ms: 30000,
  reconnectedFixes: 750000,
  backlogDrainMs: 300000,
  liveTrafficHealthyDuringRecovery: true,
  lostAcknowledged: 0,
  unauthorizedDisclosures: 0,
  duplicateEffects: 0,
  regressedPositions: 0,
  isolationVerified: true,
  denialsVerified: true,
  storageStable: true,
  queuesRecovered: true,
  rollbackVerified: true,
  historyIncluded: true,
  viewerStreamsReconciled: true,
  roleJourneysVerified: true,
  peakLoginsInMinute: 5000,
  peakNotificationDeliveriesPerSecond: 3334,
};

test('offline gate rejects incomplete reports, loss, saturation, disclosure and unoffered work', () => {
  const qualify = (data) => assessFleetStage(workload, 5000, data);
  assert.equal(qualify(synthetic).thresholdsMet, true);
  assert.equal(
    qualify({ ...synthetic, requests: 187200000, responses: 187200000, unexpectedFailures: 0 })
      .thresholdsMet,
    false,
  );
  assert.equal(assessFleetStage(workload, 10000, synthetic).thresholdsMet, false);
  for (const field of Object.keys(synthetic)) {
    const input = { ...synthetic };
    delete input[field];
    assert.equal(qualify(input).thresholdsMet, false, field);
  }
  for (const invalid of [
    { requests: 28800000, responses: 28800000 },
    { minimumConcurrentSessions: 49999 },
    { guardianReads: 170879999 },
    { adminReads: 1919999 },
    { adminWorstP99Ms: 2001 },
    { driverWorstP95Ms: 1001 },
    { guardianWorstP99Ms: 2001 },
    { drivers: 4999 },
    { guardians: 44499 },
    { tenants: 499 },
    { steadySeconds: 28799 },
    { offeredFixes: 47999999 },
    { acceptedUniqueFixes: 47999999 },
    { unsentFixes: 1 },
    { unexpectedFailures: 250000 },
    { responses: 249999999 },
    { unauthorizedDisclosures: 1 },
    { lostAcknowledged: 1 },
    { duplicateEffects: 1 },
    { apiP99Ms: 2001 },
    { apiP95Ms: 1001 },
    { positionAgeP95Ms: 20001 },
    { positionAgeP99Ms: 30001 },
    { apiP95Ms: NaN },
    { reconnectedFixes: 749999 },
    { backlogDrainMs: 300001 },
    { storageStable: false },
    { viewerStreamsReconciled: false },
    { liveTrafficHealthyDuringRecovery: false },
  ])
    assert.equal(
      qualify({ ...synthetic, ...invalid }).thresholdsMet,
      false,
      JSON.stringify(invalid),
    );
});

test('assessment CLI reads offline aggregates only and never echoes a submitted report', () => {
  const run = (args, input) =>
    spawnSync(process.execPath, ['scripts/assess-fleet-stage.mjs', ...args], {
      input,
      encoding: 'utf8',
    });
  assert.equal(JSON.parse(run(['5000', '--target']).stdout).target.gpsPerSecond, 5000 / 3);
  const safe = JSON.stringify({ ...synthetic, private: 'do-not-echo' });
  const report = run(['5000', '--stdin'], safe);
  assert.equal(report.status, 0);
  assert.equal(JSON.parse(report.stdout).independentReviewRequired, true);
  assert.doesNotMatch(report.stdout + report.stderr, /do-not-echo/);
  assert.equal(run(['5000', '--stdin'], '{}').status, 1);
  assert.equal(run(['5000', '--stdin'], 'not-json').status, 2);
  assert.equal(run(['5000', '--stdin'], ' '.repeat(16385)).status, 2);
  assert.equal(run(['5000', '--target', '--host=example.com']).status, 2);
});
