import { estimateScenario } from './capacity-workload.mjs';

// Offline evidence checks, never an authorization to generate hosted traffic.
export function fleetTarget(workload, buses) {
  const scenario = {
    100: 'pilot',
    500: 'regional',
    1000: 'regional',
    5000: 'fleet5000',
    10000: 'peak',
  }[buses];
  if (!Number.isInteger(buses) || !scenario) throw new Error('UNSUPPORTED_FLEET');
  const { population, workItemsPerSecond } = estimateScenario(workload, scenario);
  const { reconnectingBusShare, offlineSeconds, gpsSeconds, recoverySeconds } =
    workload.assumptions;
  const scale = buses / population.buses;
  return {
    buses,
    users: population.concurrentUsers * scale,
    drivers: population.activeDrivers * scale,
    guardians: population.activeGuardians * scale,
    admins: population.admins * scale,
    tenants: population.tenants * scale,
    guardianReadsPerSecond: workItemsPerSecond.guardianRead * scale,
    adminReadsPerSecond: workItemsPerSecond.adminRead * scale,
    gpsPerSecond: workItemsPerSecond.gps * scale,
    loginsPerMinute: population.loginsPerMinute * scale,
    notificationsPerSecond: population.notificationDeliveriesPerSecond * scale,
    backlog: Math.floor(buses * reconnectingBusShare) * Math.floor(offlineSeconds / gpsSeconds),
    recoverySeconds,
  };
}

// Only aggregate, per-stage numbers. Passing is necessary but not sufficient:
// signed source evidence, target isolation and release approvals are separate.
export function assessFleetStage(workload, buses, metrics) {
  const target = fleetTarget(workload, buses);
  const failures = [];
  const count = (name, minimum = 0) => {
    const value = metrics?.[name];
    if (!Number.isSafeInteger(value) || value < minimum) {
      failures.push(name);
      return NaN;
    }
    return value;
  };
  const latency = (name, limit) => {
    const value = metrics?.[name];
    if (!Number.isFinite(value) || value < 0 || value > limit) failures.push(name);
    return value;
  };
  for (const name of ['drivers', 'guardians', 'admins', 'tenants']) count(name, target[name]);
  count('peakLoginsInMinute', target.loginsPerMinute);
  count('peakNotificationDeliveriesPerSecond', target.notificationsPerSecond);
  const seconds = count('steadySeconds', buses >= 5000 ? 28800 : 120);
  count('minimumConcurrentSessions', target.users);
  const { assumptions } = workload;
  const guardianReads = count(
    'guardianReads',
    Math.ceil(
      (seconds * target.guardians * assumptions.guardianRpcsPerRefresh) /
        assumptions.guardianPollSeconds,
    ),
  );
  const adminReads = count(
    'adminReads',
    Math.ceil(
      (seconds * target.admins * assumptions.adminRpcsPerRefresh) / assumptions.adminPollSeconds,
    ),
  );
  const offered = count('offeredFixes', Math.ceil(seconds * target.gpsPerSecond));
  const accepted = count('acceptedUniqueFixes', 1);
  const persisted = count('persistedUniqueFixes');
  if (accepted !== persisted || accepted > offered) failures.push('reconciliation');
  if (count('unsentFixes') !== 0 || metrics?.generatorHealthy !== true) failures.push('generator');
  // The receiver accepts one fix per HTTP request, even if persistence batches it.
  const requests = count('requests', offered + guardianReads + adminReads);
  if (count('responses') !== requests) failures.push('incompleteTraffic');
  const errors = count('unexpectedFailures');
  if (errors >= requests * 0.001 || offered - accepted > errors) failures.push('errorBudget');
  for (const [series, p95, p99] of [
    ['api', 1000, 2000],
    ['positionAge', 20000, 30000],
  ]) {
    const low = latency(series + 'P95Ms', p95);
    const high = latency(series + 'P99Ms', p99);
    if (low > high) failures.push(series + 'Percentiles');
  }
  // Aggregated at the worst observed operation/tenant class per role, not a
  // global percentile which would hide starvation of a smaller school authority.
  for (const role of ['driver', 'guardian', 'admin']) {
    const low = latency(role + 'WorstP95Ms', 1000);
    const high = latency(role + 'WorstP99Ms', 2000);
    if (low > high) failures.push(role + 'Percentiles');
  }
  count('reconnectedFixes', target.backlog);
  latency('backlogDrainMs', target.recoverySeconds * 1000);
  if (metrics?.liveTrafficHealthyDuringRecovery !== true) failures.push('recovery');
  for (const key of [
    'lostAcknowledged',
    'unauthorizedDisclosures',
    'duplicateEffects',
    'regressedPositions',
  ]) {
    if (count(key) !== 0) failures.push(key);
  }
  for (const key of [
    'isolationVerified',
    'denialsVerified',
    'storageStable',
    'queuesRecovered',
    'rollbackVerified',
    'historyIncluded',
    'viewerStreamsReconciled',
    'roleJourneysVerified',
  ]) {
    if (metrics?.[key] !== true) failures.push(key);
  }
  return { buses, thresholdsMet: failures.length === 0, failures };
}
