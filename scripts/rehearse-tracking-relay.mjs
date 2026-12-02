import { runTrackingRelayRehearsal } from './lib/tracking-relay-rehearsal.mjs';

const evidence = await runTrackingRelayRehearsal({
  buses: Number(process.env.BUSES ?? 10),
  viewersPerBus: Number(process.env.VIEWERS_PER_BUS ?? 50),
});
console.log(JSON.stringify({ relayRehearsal: evidence }, null, 2));
