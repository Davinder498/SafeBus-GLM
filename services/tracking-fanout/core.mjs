// Pure coalescing core for the shared tracking fan-out. No HTTP, no database,
// no coordinates in logs. One shared state read per bus per cadence regardless
// of how many guardians watch that bus.

export const FANOUT_CADENCES_MS = Object.freeze([5000, 10000, 15000]);
export const DEFAULT_COALESCE_MS = 10000;

const integer = (value, name, min, max) => {
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}.`);
  return value;
};

const snapshotKey = (snapshot) =>
  [
    snapshot.version,
    snapshot.recordedAt ?? '',
    snapshot.latitude ?? '',
    snapshot.longitude ?? '',
    snapshot.accuracyM ?? '',
    snapshot.locationState ?? '',
    snapshot.tripStatus ?? '',
  ].join('|');

export function createMetrics() {
  return {
    subscribers: 0,
    buses: 0,
    flushes: 0,
    deliveries: 0,
    skippedStale: 0,
    droppedDeliveries: 0,
    fallbacks: 0,
    revocations: 0,
    authFailures: 0,
    loadErrors: 0,
    coalescedEvents: 0,
    peakSubscribersPerBus: 0,
  };
}

// Spread a synchronized fleet burst over one cadence window instead of firing
// every bus on the same millisecond.
export function topicJitterMs(topic, windowMs) {
  let hash = 2166136261;
  for (let index = 0; index < topic.length; index += 1) {
    hash ^= topic.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % Math.max(1, Math.floor(windowMs / 5));
}

export function createFanoutCore({
  coalesceMs = DEFAULT_COALESCE_MS,
  revalidateMs = 300000,
  maxConsecutiveDrops = 6,
  snapshotCacheMs = 1000,
  now = Date.now,
  load,
  authorize,
  onDeliver,
  onRevoke = () => {},
  onFallback = () => {},
  timers = { setTimeout, clearTimeout },
  metrics = createMetrics(),
} = {}) {
  integer(coalesceMs, 'coalesceMs', 1000, 60000);
  integer(revalidateMs, 'revalidateMs', coalesceMs, 3600000);
  integer(maxConsecutiveDrops, 'maxConsecutiveDrops', 1, 100);
  integer(snapshotCacheMs, 'snapshotCacheMs', 0, 5000);
  if (
    typeof load !== 'function' ||
    typeof authorize !== 'function' ||
    typeof onDeliver !== 'function'
  )
    throw new Error('Invalid fan-out configuration.');

  const buses = new Map();
  const subscribers = new Map();
  const initialSnapshots = new Map();
  let nextId = 1;
  let closed = false;

  const busFor = (topic) => {
    let bus = buses.get(topic);
    if (!bus) {
      bus = {
        topic,
        subscribers: new Set(),
        dirty: false,
        flushing: false,
        timer: null,
        claims: null,
        lastVersion: 0,
        lastSnapshot: null,
        cachedSnapshot: null,
        cachedAt: 0,
        dirtyAt: 0,
      };
      buses.set(topic, bus);
      metrics.buses = buses.size;
    }
    return bus;
  };

  const send = (subscriber, snapshot, kind) => {
    if (subscriber.closed || closed) return;
    if (
      !Number.isSafeInteger(subscriber.claims.exp) ||
      now() >= subscriber.claims.exp * 1000 ||
      now() - subscriber.authorizedAt >= revalidateMs
    ) {
      revoke(subscriber, 'authorization_expired');
      return;
    }
    const delivered = (subscriber.send ?? onDeliver)(subscriber, snapshot, kind);
    if (delivered === false) {
      subscriber.drops += 1;
      metrics.droppedDeliveries += 1;
      if (subscriber.drops >= maxConsecutiveDrops) {
        metrics.fallbacks += 1;
        onFallback(subscriber, 'backpressure');
        subscriber.onClose?.('fallback');
        remove(subscriber.id);
      }
      return;
    }
    subscriber.drops = 0;
    subscriber.lastDeliveredVersion = snapshot.version;
    subscriber.lastDeliveredKey = snapshotKey(snapshot);
    metrics.deliveries += 1;
  };

  const revoke = (subscriber, reason) => {
    if (subscriber.closed) return;
    metrics.revocations += 1;
    onRevoke(subscriber, reason);
    subscriber.onClose?.(reason);
    remove(subscriber.id);
  };

  const remove = (id) => {
    const subscriber = subscribers.get(id);
    if (!subscriber) return;
    subscriber.closed = true;
    subscribers.delete(id);
    metrics.subscribers = subscribers.size;
    const bus = buses.get(subscriber.topic);
    if (!bus) return;
    bus.subscribers.delete(subscriber);
    if (bus.subscribers.size === 0) {
      if (bus.timer !== null) timers.clearTimeout(bus.timer);
      buses.delete(bus.topic);
      metrics.buses = buses.size;
    }
  };

  const revalidate = async (bus) => {
    const current = [...bus.subscribers];
    let authorizedClaims = null;
    for (const subscriber of current) {
      if (subscriber.closed) continue;
      try {
        const checkStartedAt = now();
        const grant = await authorize(subscriber.topic, subscriber.claims);
        if (!grant) {
          metrics.authFailures += 1;
          revoke(subscriber, 'unauthorized');
          continue;
        }
        if (subscriber.closed) continue;
        if (
          !Number.isSafeInteger(subscriber.claims.exp) ||
          now() >= subscriber.claims.exp * 1000 ||
          now() - checkStartedAt >= revalidateMs
        ) {
          revoke(subscriber, 'authorization_expired');
          continue;
        }
        subscriber.authorizedAt = checkStartedAt;
        subscriber.busNumber = grant.busNumber ?? subscriber.busNumber;
        authorizedClaims = subscriber.claims;
      } catch {
        metrics.authFailures += 1;
        revoke(subscriber, 'authorization_unavailable');
      }
    }
    bus.claims = authorizedClaims;
    return authorizedClaims !== null;
  };

  const flush = async (topic) => {
    const bus = buses.get(topic);
    if (!bus || closed) return;
    bus.timer = null;
    if (bus.flushing) {
      bus.dirty = true;
      return;
    }
    if (bus.subscribers.size === 0) {
      buses.delete(topic);
      metrics.buses = buses.size;
      return;
    }
    bus.dirty = false;
    bus.flushing = true;
    metrics.flushes += 1;
    try {
      let claims = bus.claims;
      if (!claims) {
        const first = bus.subscribers.values().next().value;
        claims = first?.claims ?? null;
      }
      let snapshot = claims ? await load(topic, claims) : null;
      if (!snapshot) {
        const stillAuthorized = await revalidate(bus);
        if (!stillAuthorized) return;
        snapshot = bus.claims ? await load(topic, bus.claims) : null;
      }
      if (!snapshot) return;
      bus.lastVersion = snapshot.version;
      bus.lastSnapshot = snapshot;
      const nextKey = snapshotKey(snapshot);
      for (const subscriber of bus.subscribers) {
        if (subscriber.closed) continue;
        if (snapshot.version < subscriber.lastDeliveredVersion) {
          metrics.skippedStale += 1;
          continue;
        }
        if (
          snapshot.version === subscriber.lastDeliveredVersion &&
          nextKey === subscriber.lastDeliveredKey
        ) {
          metrics.skippedStale += 1;
          continue;
        }
        subscriber.dirtyAt = bus.dirtyAt;
        send(subscriber, snapshot, 'update');
      }
    } catch {
      metrics.loadErrors += 1;
      bus.dirty = true;
    } finally {
      bus.flushing = false;
      if (bus.dirty && bus.subscribers.size > 0 && !closed) schedule(topic);
    }
  };

  const schedule = (topic) => {
    const bus = buses.get(topic);
    if (!bus || bus.timer !== null || closed) return;
    const delay =
      Math.max(50, coalesceMs - (now() % coalesceMs)) + topicJitterMs(topic, coalesceMs);
    bus.timer = timers.setTimeout(() => void flush(topic), delay);
    if (typeof bus.timer?.unref === 'function') bus.timer.unref();
  };

  const markDirty = (topic) => {
    if (closed || typeof topic !== 'string' || !topic) return;
    const initial = initialSnapshots.get(topic);
    if (initial) initial.invalidated = true;
    initialSnapshots.delete(topic);
    const bus = buses.get(topic);
    if (!bus || bus.subscribers.size === 0) return;
    metrics.coalescedEvents += 1;
    if (bus.dirty) return;
    bus.dirty = true;
    bus.dirtyAt = now();
    bus.cachedSnapshot = null;
    schedule(topic);
  };

  const addSubscriber = async ({
    topic,
    claims,
    sinceVersion = 0,
    send: sendFn,
    onClose,
    granted = false,
    authorizedAt: priorAuthorizedAt,
  }) => {
    if (closed) return { ok: false, status: 503 };
    if (typeof topic !== 'string' || !topic || !claims) return { ok: false, status: 400 };
    const grantStartedAt = granted ? priorAuthorizedAt : now();
    if (
      !Number.isFinite(grantStartedAt) ||
      grantStartedAt > now() ||
      !Number.isSafeInteger(claims.exp) ||
      now() >= claims.exp * 1000
    )
      return { ok: false, status: 403 };
    const grant = granted ? { ok: true } : await authorize(topic, claims);
    if (!grant) return { ok: false, status: 403 };
    const existing = buses.get(topic);
    const cached =
      existing?.cachedSnapshot &&
      now() - existing.cachedAt < snapshotCacheMs &&
      existing.cachedSnapshot.version >= sinceVersion
        ? existing.cachedSnapshot
        : null;
    let snapshot = cached;
    while (!snapshot && !closed) {
      let pending = initialSnapshots.get(topic);
      if (!pending) {
        pending = {
          promise: Promise.resolve().then(() => load(topic, claims)),
          invalidated: false,
        };
        initialSnapshots.set(topic, pending);
        const current = pending;
        void current.promise.then(
          () => {
            if (initialSnapshots.get(topic) === current) initialSnapshots.delete(topic);
          },
          () => {
            if (initialSnapshots.get(topic) === current) initialSnapshots.delete(topic);
          },
        );
      }
      const result = await pending.promise;
      if (!pending.invalidated) {
        snapshot = result;
        break;
      }
    }
    if (!snapshot || closed || now() >= claims.exp * 1000 || now() - grantStartedAt >= revalidateMs)
      return { ok: false, status: 403 };
    const subscriber = {
      id: nextId++,
      topic,
      claims,
      send: typeof sendFn === 'function' ? sendFn : null,
      onClose: typeof onClose === 'function' ? onClose : null,
      busNumber: grant.busNumber ?? snapshot.busNumber ?? null,
      authorizedAt: grantStartedAt,
      lastDeliveredVersion: Number.isSafeInteger(sinceVersion) ? sinceVersion : 0,
      lastDeliveredKey: null,
      drops: 0,
      closed: false,
    };
    subscribers.set(subscriber.id, subscriber);
    metrics.subscribers = subscribers.size;
    const bus = busFor(topic);
    bus.subscribers.add(subscriber);
    bus.claims = claims;
    bus.cachedSnapshot = snapshot;
    bus.cachedAt = now();
    metrics.peakSubscribersPerBus = Math.max(metrics.peakSubscribersPerBus, bus.subscribers.size);
    // Always send the current state, even when the client's `since` matches,
    // so a reconnect can prove continuity or detect a gap.
    send(subscriber, snapshot, 'snapshot');
    return { ok: true, id: subscriber.id, snapshot };
  };

  const removeSubscriber = (id) => remove(id);
  const subscriberCurrent = (id) => {
    const subscriber = subscribers.get(id);
    return Boolean(
      subscriber &&
      !subscriber.closed &&
      Number.isSafeInteger(subscriber.claims.exp) &&
      now() < subscriber.claims.exp * 1000 &&
      now() - subscriber.authorizedAt < revalidateMs,
    );
  };

  const revalidateTopic = (topic) => {
    const bus = buses.get(topic);
    if (!bus) return Promise.resolve(false);
    return revalidate(bus);
  };

  // Re-read a subscribed bus even when no NOTIFY arrived. Used after the
  // listener reconnects, or when an ingestion commit succeeded but its wake-up
  // was lost. The monotonic version guard prevents an older read from regressing
  // a viewer.
  const reconcileTopic = (topic) => {
    const bus = buses.get(topic);
    if (!bus || bus.subscribers.size === 0) return Promise.resolve(false);
    bus.dirty = false;
    return flush(topic).then(() => true);
  };

  const reconcileAll = () =>
    Promise.all([...buses.keys()].map((topic) => reconcileTopic(topic))).then(
      (results) => results.filter(Boolean).length,
    );

  const sweepExpired = async () => {
    const current = [...subscribers.values()];
    const topics = new Set();

    for (const subscriber of current) {
      if (subscriber.closed) continue;
      if (now() - subscriber.authorizedAt >= revalidateMs) topics.add(subscriber.topic);
    }
    for (const topic of topics) await revalidateTopic(topic);
  };

  const close = () => {
    closed = true;
    for (const bus of buses.values()) {
      if (bus.timer !== null) timers.clearTimeout(bus.timer);
    }
    buses.clear();
    subscribers.clear();
    initialSnapshots.clear();
    metrics.subscribers = 0;
    metrics.buses = 0;
  };

  return {
    addSubscriber,
    removeSubscriber,
    subscriberCurrent,
    markDirty,
    revalidateTopic,
    reconcileTopic,
    reconcileAll,
    sweepExpired,
    close,
    stats: () => ({ ...metrics, subscribers: subscribers.size, buses: buses.size }),
  };
}
