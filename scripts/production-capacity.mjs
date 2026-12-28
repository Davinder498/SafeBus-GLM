import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import {
  assertProductionBudget,
  assertProductionPlan,
  CAPPED_ACCOUNTS,
  estimateProductionCost,
  GPS_INTERVAL_MS,
  MAX_HEALTHY_AGE_MS,
  productionStage,
  QUALIFICATION_SURFACES,
  reconcileGuardianViews,
  REQUIRED_WITHIN_INTERVAL,
} from './lib/production-capacity.mjs';

function count(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validDeviceSurface(device) {
  return (
    device &&
    count(device.measuredFixes) &&
    device.measuredFixes > 0 &&
    count(device.withinThreeSeconds) &&
    device.withinThreeSeconds <= device.measuredFixes &&
    device.withinThreeSeconds >= device.measuredFixes * REQUIRED_WITHIN_INTERVAL &&
    count(device.maxHealthyGapMs) &&
    device.maxHealthyGapMs <= MAX_HEALTHY_AGE_MS &&
    count(device.maxCaptureToCommitMs) &&
    count(device.maxCommitToViewMs)
  );
}

export function productionStageResult(plan, report) {
  const expected = assertProductionPlan(plan);
  const capped = expected.minimumSyntheticAccounts === CAPPED_ACCOUNTS;
  const errors = [];
  const check = (valid, name) => {
    if (!valid) errors.push(name);
  };
  if (!report || typeof report !== 'object') throw Error('EVIDENCE_REQUIRED');
  let surfaces;
  try {
    surfaces = reconcileGuardianViews(expected, report.guardianViews);
  } catch {
    surfaces = null;
    errors.push('guardianCoverage');
  }
  for (const surface of QUALIFICATION_SURFACES) {
    const result = surfaces?.totals[surface];
    check(
      Boolean(
        result &&
        result.slots === expected.fixesPerSurface &&
        result.withinThreeSeconds >= expected.fixesPerSurface * REQUIRED_WITHIN_INTERVAL,
      ),
      surface + 'Delivery',
    );
    check(validDeviceSurface(report.androidRender?.[surface]), surface + 'AndroidRender');
  }
  check(report.project === expected.project && report.buses === expected.buses, 'target');
  if (capped) {
    check(
      report.activeAccounts === CAPPED_ACCOUNTS &&
        report.negativeControlDenied === true &&
        report.adminViews?.length === 2 &&
        report.distinctDrivers === expected.drivers,
      'accountCoverage',
    );
  }
  check(count(report.elapsedMs) && report.elapsedMs >= expected.seconds * 1000, 'duration');
  check(
    report.minimumGuardians === expected.guardians &&
      report.minimumOpenGuardianViews === expected.openGuardianViews &&
      report.peakOpenGuardianViews === expected.openGuardianViews &&
      report.activeDrivers === expected.drivers,
    'concurrency',
  );
  check(
    report.gpsOffered === expected.gpsOffered &&
      report.gpsStarted === expected.gpsOffered &&
      report.gpsCompleted === expected.gpsOffered,
    'offeredLoad',
  );
  check(
    count(report.gpsAccepted) &&
      count(report.gpsErrors) &&
      report.gpsAccepted + report.gpsErrors === expected.gpsOffered &&
      report.gpsErrors * 1000 < expected.gpsOffered &&
      report.gpsReconciled === report.gpsAccepted,
    'gpsReconciliation',
  );
  check(
    count(report.gpsP95Ms) &&
      count(report.gpsP99Ms) &&
      report.gpsP95Ms <= 1000 &&
      report.gpsP99Ms <= 2000 &&
      report.gpsP95Ms <= report.gpsP99Ms,
    'gpsLatency',
  );
  check(
    count(report.attempts) &&
      report.attempts >= expected.gpsOffered &&
      count(report.failures) &&
      report.failures >= report.gpsErrors &&
      report.failures * 1000 < report.attempts,
    'unexpectedFailures',
  );
  const admins = report.adminViews;
  const adminAuthorities = new Set();
  let validAdmins = Array.isArray(admins) && admins.length > 0;
  if (validAdmins)
    for (const admin of admins) {
      if (
        typeof admin.authority !== 'string' ||
        !admin.authority ||
        adminAuthorities.has(admin.authority) ||
        !count(admin.authorizedSessions) ||
        admin.authorizedSessions < 1 ||
        (capped && admin.authorizedSessions !== 1) ||
        !validDeviceSurface(admin)
      ) {
        validAdmins = false;
        break;
      }
      adminAuthorities.add(admin.authority);
    }
  check(
    validAdmins &&
      surfaces &&
      surfaces.authorities.every((authority) => adminAuthorities.has(authority)),
    'adminDelivery',
  );
  for (const key of [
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
    check(report[key] === true, key);
  for (const key of [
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
    check(report[key] === 0, key);
  return {
    acceptedEvidence: errors.length === 0,
    errors,
    modeledViews: surfaces,
    physicalAndroid: report.androidRender ?? null,
    adminViews: admins ?? null,
    qualification:
      'Offline assessment of supplied evidence only; independent provenance review required.',
    captureDeadlineMs: GPS_INTERVAL_MS,
  };
}

export async function productionCapacityCli(argv) {
  const capped = argv.at(-1) === '--accounts=' + CAPPED_ACCOUNTS;
  const args = capped ? argv.slice(0, -1) : argv;
  const [mode, rawBuses, inputFile] = args;
  if (inputFile?.startsWith('--accounts=')) throw Error('INVALID_STAGE');
  if (!/^\d+$/.test(rawBuses ?? '') || args.length > 3) throw Error('INVALID_STAGE');
  const plan = productionStage(Number(rawBuses), capped ? CAPPED_ACCOUNTS : undefined);
  if (mode === 'plan' && args.length === 2) return plan;
  if (!['estimate', 'budget', 'assess'].includes(mode) || !inputFile) throw Error('INVALID_ACTION');
  const input = JSON.parse(await readFile(inputFile, 'utf8'));
  if (mode === 'estimate') return estimateProductionCost(plan, input);
  if (mode === 'budget') return assertProductionBudget(plan, input);
  return productionStageResult(plan, input);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await productionCapacityCli(process.argv.slice(2));
    console.log(JSON.stringify(result, null, 2));
    if (result.acceptedEvidence === false) process.exitCode = 1;
  } catch {
    console.error('Production capacity assessment stopped. No traffic was sent.');
    process.exitCode = 2;
  }
}
