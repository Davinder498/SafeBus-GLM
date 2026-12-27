// Bounded fan-out benchmark. This measures the coalescing core and delivery
// path with synthetic state only. It does not measure database, TLS or network
// cost; those are reported separately by the write-path benchmark.
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { createFanoutCore } from '../services/tracking-fanout/core.mjs';

const args = new Map();
for (let index = 2; index < process.argv.length; index += 1) {
  const [key, value] = process.argv[index].split('=');
  args.set(key.replace(/^--/, ''), value);
}
const buses = Number(args.get('buses') ?? 10000);
const viewers = Number(args.get('viewers') ?? 10000);
const cadenceMs = Number(args.get('cadence') ?? 3000);
const seconds = Number(args.get('seconds') ?? 30);
if (![500, 5000, 10000].includes(buses)) throw new Error('buses must be 500, 5000 or 10000');
if (![50, 500, 10000, 500000].includes(viewers))
  throw new Error('viewers must be 50, 500, 10000 or 500000 total');
if (![3000, 5000, 10000, 15000].includes(cadenceMs))
  throw new Error('cadence must be 3000, 5000, 10000 or 15000');

const topicFor = (index) =>
  `safebus:bus:${createHash('sha256').update(`bus-${index}:safebus:bus:v1`).digest('hex')}`;
const claims = {
  sub: '00000000-0000-0000-0000-000000000001',
  role: 'authenticated',
  exp: 9999999999,
};

let version = 0;
let loads = 0;
const latencies = [];
let deliveries = 0;
const start = performance.now();
const core = createFanoutCore({
  coalesceMs: cadenceMs,
  revalidateMs: 300000,
  authorize: async () => ({ busNumber: '42' }),
  load: async (topic) => {
    loads += 1;
    version += 1;
    return {
      topic,
      busNumber: '42',
      tripStatus: 'active',
      version,
      recordedAt: new Date().toISOString(),
      latitude: 53.5,
      longitude: -113.5,
      accuracyM: 5,
      locationState: 'fresh',
    };
  },
  onDeliver: (subscriber, snapshot, kind) => {
    deliveries += 1;
    if (kind === 'update' && deliveries % 100 === 0)
      latencies.push(Date.now() - subscriber.dirtyAt);
    return true;
  },
});

const topics = Array.from({ length: buses }, (_, index) => topicFor(index));
const viewersByBus = Array.from({ length: buses }, () => 0);
const addStart = performance.now();
for (let index = 0; index < viewers; index += 1) {
  const bus = index % buses;
  viewersByBus[bus] += 1;
  await core.addSubscriber({ topic: topics[bus], claims });
}
const addMs = performance.now() - addStart;
const peak = core.stats().peakSubscribersPerBus;

// Synthetic GPS arrival rate remains three seconds even when the fan-out
// coalescing cadence is configured separately for a comparison.
let offeredGpsEvents = 0;
const gpsTimer = setInterval(() => {
  for (const topic of topics) {
    core.markDirty(topic);
    offeredGpsEvents++;
  }
}, 3000);

await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
clearInterval(gpsTimer);
const stats = core.stats();
const elapsed = (performance.now() - start) / 1000;
latencies.sort((a, b) => a - b);
const percentile = (p) =>
  latencies.length === 0
    ? null
    : latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))];
const memory = process.memoryUsage();
console.log(
  JSON.stringify(
    {
      mode: 'fanout-core',
      buses,
      viewersTotal: viewers,
      viewersPerBus: Number((viewers / buses).toFixed(2)),
      maxViewersPerBus: Math.max(...viewersByBus),
      subscribers: viewers,
      cadenceMs,
      seconds: Math.round(elapsed),
      peakSubscribersPerBus: peak,
      addSubscriberMs: Math.round(addMs),
      plannedGpsEvents: buses * Math.floor(seconds / 3),
      offeredGpsEvents,
      sharedStateLoads: loads,
      deliveries,
      deliveriesPerSecond: Math.round(deliveries / elapsed),
      skippedStale: stats.skippedStale,
      dropped: stats.droppedDeliveries,
      fallbacks: stats.fallbacks,
      deliveryLatencyMs: {
        p50: percentile(0.5),
        p95: percentile(0.95),
        p99: percentile(0.99),
        max: latencies.at(-1) ?? null,
      },
      rssMb: Math.round(memory.rss / 1024 / 1024),
      heapUsedMb: Math.round(memory.heapUsed / 1024 / 1024),
    },
    null,
    2,
  ),
);
core.close();
