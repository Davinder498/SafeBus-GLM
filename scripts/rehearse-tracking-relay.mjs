import { runTrackingRelayRehearsal } from './lib/tracking-relay-rehearsal.mjs';

const evidence = await runTrackingRelayRehearsal({
  rampBatch: Number(process.env.RAMP_BATCH ?? 0),
  buses: Number(process.env.BUSES ?? 10),
  viewersPerBus: Number(process.env.VIEWERS_PER_BUS ?? 50),
});
console.log(JSON.stringify({ relayRehearsal: evidence }, null, 2));

// A retry is visible even if all sessions eventually connected. Do not present
// recovery under burst admission as error-free generator qualification.
if (evidence.initialRetries || Object.keys(evidence.failedAttempts).length)
  process.exitCode = 1;
