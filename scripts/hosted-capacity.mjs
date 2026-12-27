import { pathToFileURL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { hostedStage, assertStageBudget, estimateHostedCost } from './lib/hosted-capacity.mjs';
import { viewerCoverage, ACCEPTANCE } from './lib/hosted-viewers.mjs';

export function stageResult(plan, report) {
  const errors = [];
  const reviewed = hostedStage(plan.buses);
  if (Object.entries(reviewed).some(([key, value]) => plan[key] !== value))
    throw Error('STAGE_INVALID');
  const check = (ok, name) => {
    if (!ok) errors.push(name);
  };
  const integer = (key) => Number.isSafeInteger(report[key]) && report[key] >= 0;
  const viewer = viewerCoverage(plan.buses, report.views);
  check(Array.isArray(report.views) && report.views.length === plan.guardians, 'allViewers');
  const required = [
    'reviewedTarget',
    'isolated',
    'browserMap',
    'sameBus',
    'replay',
    'authRenewal',
    'sessionExpiry',
    'reconnect',
    'outage',
    'revocation',
    'scopeDenial',
    'isolationRestored',
    'cleanupVerified',
    'driverSessions',
    'reconciled',
    'budgetWithinLimit',
  ];
  for (const key of required) check(report[key] === true, key);
  check(report.project === plan.project && report.buses === plan.buses, 'scope');
  check(
    integer('freshIntervals') &&
      report.freshIntervals >= plan.intervals * ACCEPTANCE.intervalShare &&
      report.freshIntervals <= plan.intervals,
    'freshness',
  );
  check(integer('freshIntervals') && report.freshIntervals === viewer.fresh, 'viewerAccounting');
  check(integer('samples') && report.samples === plan.intervals, 'coverage');
  check(integer('elapsedMs') && report.elapsedMs >= plan.seconds * 1000, 'duration');
  check(integer('minimumGuardians') && report.minimumGuardians === plan.guardians, 'concurrent');
  check(integer('drivers') && report.drivers === plan.drivers, 'drivers');
  check(
    integer('gpsOffered') &&
      report.gpsOffered === plan.gps &&
      report.gpsOffered === report.gpsStarted &&
      report.gpsStarted === report.gpsCompleted,
    'workload',
  );
  check(
    integer('gpsAccepted') &&
      report.gpsAccepted === report.gpsReconciled &&
      report.gpsAccepted <= plan.gps &&
      report.gpsAccepted > 0,
    'locationReconciliation',
  );
  check(
    integer('gpsP95Ms') &&
      integer('gpsP99Ms') &&
      report.gpsP95Ms <= report.gpsP99Ms &&
      report.gpsP95Ms <= ACCEPTANCE.gpsP95 &&
      report.gpsP99Ms <= ACCEPTANCE.gpsP99,
    'gpsLatency',
  );
  check(
    integer('gpsErrors') &&
      report.gpsErrors < plan.gps * 0.001 &&
      report.gpsErrors === plan.gps - report.gpsAccepted,
    'gpsErrors',
  );
  check(
    integer('attempts') &&
      integer('failures') &&
      report.attempts >= plan.gps &&
      report.failures >= report.gpsErrors &&
      report.failures * 1000 < report.attempts,
    'failures',
  );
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
  // This gate is intentionally stricter than a fleet-wide mean.
  check(viewer.worst.ratio >= ACCEPTANCE.intervalShare, 'worstAuthority');
  return {
    acceptedEvidence: errors.length === 0,
    errors,
    worstAuthority: viewer.worst,
    qualification: 'Requires independent review; not a release or spending authorization.',
  };
}

export async function hostedCli(argv) {
  const [mode, stage, path] = argv;
  if (!/^\d+$/.test(stage) || argv.length > 3) throw Error('INVALID_STAGE');
  const plan = hostedStage(Number(stage));
  if (mode === 'plan') return plan;
  const payload = JSON.parse(await readFile(path, 'utf8'));
  if (mode === 'estimate') return estimateHostedCost(plan, payload);
  if (mode === 'budget') return assertStageBudget(plan, payload);
  if (mode === 'assess') return stageResult(plan, payload);
  throw Error('INVALID_ACTION');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await hostedCli(process.argv.slice(2));
    console.log(JSON.stringify(result, null, 2));
    if (result.acceptedEvidence === false) process.exitCode = 1;
  } catch {
    console.error(
      'Hosted assessment stopped. Check the stage, evidence and approvals. No traffic sent.',
    );
    process.exitCode = 2;
  }
}
