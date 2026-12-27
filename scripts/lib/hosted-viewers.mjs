import { CADENCE_MS, hostedStage, gpsSlot } from './hosted-capacity.mjs';
import { setTimeout as sleep } from 'node:timers/promises';

export const ACCEPTANCE = Object.freeze({
  age: 6000,
  maxAge: 10000,
  intervalShare: 0.99,
  gpsP95: 1000,
  gpsP99: 2000,
});

export function assertLocation(previous, sample, topic, now) {
  if (!sample || sample.topic !== topic) throw Error('PRIVACY_WRONG_BUS');
  if (
    sample.sequence < 0 ||
    !Number.isSafeInteger(sample.sequence) ||
    !Number.isFinite(sample.recordedAt) ||
    sample.recordedAt > now ||
    sample.recordedAt < 0 ||
    !Number.isFinite(now) ||
    !Number.isFinite(sample.latitude) ||
    Math.abs(sample.latitude) > 90 ||
    !Number.isFinite(sample.longitude) ||
    Math.abs(sample.longitude) > 180
  )
    throw Error('INVALID_LOCATION');
  if (
    previous &&
    (previous.sequence > sample.sequence ||
      previous.recordedAt > sample.recordedAt ||
      (previous.sequence === sample.sequence &&
        (previous.latitude !== sample.latitude || previous.longitude !== sample.longitude)))
  )
    throw Error('POSITION_REGRESSION');
}

// One state per session. Do not store a copy of every delivered frame.
export function createViewerMonitor({
  bus,
  seat,
  topic,
  profile,
  authority,
  initial,
  now = Date.now,
}) {
  let latest;
  let previousAt;
  let samples = 0;
  let fresh = 0;
  let worstAge = 0;
  let accepting = true;
  let firstAt = null;
  function receive(sample) {
    if (!accepting) throw Error('DISCLOSURE_AFTER_REVOCATION');
    const at = now();
    assertLocation(latest, sample, topic, at);
    latest = { ...sample };
    firstAt ??= at;
  }
  if (initial) receive(initial);
  return {
    receive,
    revoke() {
      accepting = false;
    },
    sample(when, connected) {
      if (
        !latest ||
        !accepting ||
        !Number.isSafeInteger(when) ||
        (previousAt != null && when - previousAt !== CADENCE_MS)
      )
        throw Error('MISSING_INTERVAL');
      previousAt = when;
      const age = when - latest.recordedAt;
      if (!Number.isFinite(age)) throw Error('INVALID_VIEWER_AGE');
      if (age < 0) throw Error('GENERATOR_CLOCK_SKEW');
      samples++;
      if (connected && age <= ACCEPTANCE.age) fresh++;
      worstAge = Math.max(worstAge, age);
      if (age > ACCEPTANCE.maxAge) throw Error('VIEWER_STARVED');
    },
    summarize() {
      return {
        bus,
        seat,
        profile,
        authority,
        samples,
        fresh,
        worstAge,
        firstAt,
        last: latest?.sequence,
      };
    },
  };
}

export function gpsArrivalSchedule({ buses, cycles, start, simultaneous = false }) {
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(buses) ||
    buses < 1 ||
    !Number.isSafeInteger(cycles) ||
    cycles < 1
  )
    throw Error('INVALID_SCHEDULE');
  return (function* () {
    for (let round = 0; round < cycles; round++)
      for (let bus = 0; bus < buses; bus++)
        yield { bus, sequence: round + 1, due: start + gpsSlot(bus, buses, round, simultaneous) };
  })();
}

// Open-loop: a slow request must never move the next slot. One bounded
// outstanding request per driver; missed slots count as offered, never success.
export async function offerGps({
  schedule,
  send,
  record,
  signal,
  maxInflight,
  now = Date.now,
  wait = sleep,
}) {
  if (!Number.isSafeInteger(maxInflight) || maxInflight < 1) throw Error('GENERATOR_LIMIT');
  const pending = new Set();
  const drivers = new Set();
  let missed = 0;
  let failure;
  try {
    for (const fix of schedule) {
      signal.throwIfAborted();
      if (failure) throw failure;
      const remaining = fix.due - now();
      if (remaining > 0) await wait(remaining, undefined, { signal });
      signal.throwIfAborted();
      if (failure) throw failure;
      if (now() - fix.due >= CADENCE_MS || drivers.has(fix.bus) || pending.size >= maxInflight) {
        missed++;
        record({ ...fix, missed: true });
        continue;
      }
      drivers.add(fix.bus);
      const sent = now();
      const task = Promise.resolve()
        .then(() => send(fix, signal))
        .then((response) => record({ ...fix, response, latencyMs: now() - sent }))
        .catch((error) => {
          failure ??= error;
        })
        .finally(() => {
          drivers.delete(fix.bus);
          pending.delete(task);
        });
      pending.add(task);
    }
  } finally {
    await Promise.allSettled(pending);
  }
  if (failure) throw failure;
  if (missed) throw Error('GENERATOR_DROPPED_SLOTS');
}

export function viewerCoverage(buses, reports) {
  const plan = hostedStage(buses);
  let totalFresh = 0;
  const seats = new Uint8Array(plan.guardians);
  const identities = new Set();
  const busCounts = new Map();
  const schools = new Map();
  const fleet = new Map();
  for (const view of reports) {
    const { bus, seat, samples, fresh, worstAge, profile, authority } = view;
    if (
      !Number.isInteger(bus) ||
      bus < 0 ||
      bus >= buses ||
      !Number.isInteger(seat) ||
      seat < 0 ||
      seat >= 50 ||
      typeof profile !== 'string' ||
      !profile ||
      identities.has(profile) ||
      typeof authority !== 'string' ||
      !authority ||
      (fleet.has(bus) && fleet.get(bus) !== authority) ||
      seats[bus * 50 + seat] ||
      samples !== plan.cycles ||
      !Number.isSafeInteger(fresh) ||
      fresh < 0 ||
      fresh > samples ||
      !Number.isFinite(worstAge) ||
      worstAge < 0 ||
      worstAge > ACCEPTANCE.maxAge
    )
      throw Error('VIEWER_INCOMPLETE_OR_DUPLICATE');
    identities.add(profile);
    totalFresh += fresh;
    seats[bus * 50 + seat] = 1;
    fleet.set(bus, authority);
    const stats = schools.get(authority) ?? { viewers: 0, samples: 0, fresh: 0 };
    stats.viewers++;
    stats.samples += samples;
    stats.fresh += fresh;
    schools.set(authority, stats);
    busCounts.set(bus, (busCounts.get(bus) ?? 0) + 1);
  }
  if (identities.size !== plan.guardians || busCounts.size !== buses || schools.size < 2)
    throw Error('VIEWER_COVERAGE');
  const worst = [...schools]
    .map(([authority, s]) => ({
      authority,
      ...s,
      ratio: s.fresh / s.samples,
    }))
    .sort((a, b) => a.ratio - b.ratio)[0];
  return { fresh: totalFresh, worst, guardians: identities.size, perBus: 50 };
}
