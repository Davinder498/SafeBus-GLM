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
    authSaturated: 0,
    authTimeouts: 0,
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
  reauthorizationConcurrency = 4,
  reauthorizationTimeoutMs = 3000,
  spreadRenewals = false,
  now = Date.now,
  load,
  authorize,
  authorizedViewers,
  readAudience,
  onDeliver,
  onRevoke = () => {},
  onFallback = () => {},
  timers = { setTimeout, clearTimeout },
  metrics = createMetrics(),
} = {}) {
  if (coalesceMs !== 0) integer(coalesceMs, 'coalesceMs', 1000, 60000);
  integer(revalidateMs, 'revalidateMs', Math.max(1000, coalesceMs), 3600000);
  integer(maxConsecutiveDrops, 'maxConsecutiveDrops', 1, 100);
  integer(snapshotCacheMs, 'snapshotCacheMs', 0, 5000);
  integer(reauthorizationConcurrency, 'reauthorizationConcurrency', 1, 64);
  integer(reauthorizationTimeoutMs, 'reauthorizationTimeoutMs', 1, 60000);
  if (
    (readAudience != null &&
      (typeof readAudience !== 'function' || typeof authorizedViewers !== 'function')) ||
    (coalesceMs === 0 && typeof authorizedViewers !== 'function') ||
    typeof load !== 'function' ||
    typeof authorize !== 'function' ||
    typeof onDeliver !== 'function'
  )
    throw new Error('Invalid fan-out configuration.');

  const buses = new Map();
  const subscribers = new Map();
  let accessEpoch = 0;
  const initialSnapshots = new Map();
  let nextId = 1;
  let closed = false;
  let activeRenewals = 0;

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
    subscriber.cancelRenewal?.();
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

  // Each viewer is checked independently. Slots are held until the underlying
  // operation actually settles, even if the response deadline has elapsed.
  // This prevents stalled database calls from multiplying across sweeps.
  const renewSubscriber = (subscriber) => {
    if (subscriber.renewal) return subscriber.renewal;
    if (subscriber.closed || closed) return Promise.resolve(false);
    const started = now();
    const expiresAt = Math.min(
      subscriber.authorizedAt + revalidateMs,
      subscriber.claims.exp * 1000,
    );
    if (!Number.isSafeInteger(subscriber.claims.exp) || started >= expiresAt) {
      revoke(subscriber, 'authorization_expired');
      return Promise.resolve(false);
    }
    if (activeRenewals >= reauthorizationConcurrency) {
      metrics.authSaturated += 1;
      // Preserve the existing grant until its original deadline. A later sweep
      // retries this viewer; send() still fails closed at the deadline.
      return Promise.resolve(false);
    }
    activeRenewals++;
    const operation = Promise.resolve()
      .then(() => authorize(subscriber.topic, subscriber.claims))
      .finally(() => {
        activeRenewals--;
      });
    const promise = new Promise((resolve) => {
      let finished = false;
      const finish = (grant, error) => {
        if (finished) return;
        finished = true;
        timers.clearTimeout(deadline);
        if (subscriber.closed || closed) return resolve(false);
        if (now() >= expiresAt) {
          revoke(subscriber, 'authorization_expired');
          return resolve(false);
        }
        if (error || !grant) {
          metrics.authFailures += 1;
          revoke(subscriber, error ? 'authorization_unavailable' : 'unauthorized');
          return resolve(false);
        }
        subscriber.authorizedAt = started;
        subscriber.busNumber = grant.busNumber ?? subscriber.busNumber;
        resolve(true);
      };
      const deadline = timers.setTimeout(
        () => {
          metrics.authTimeouts += 1;
          finish(null, true);
        },
        Math.min(reauthorizationTimeoutMs, Math.max(1, expiresAt - started)),
      );
      if (typeof deadline?.unref === 'function') deadline.unref();
      subscriber.cancelRenewal = () => finish(null, true);
      operation.then(
        (grant) => finish(grant, false),
        () => finish(null, true),
      );
    });
    subscriber.renewal = promise;
    void promise.then(() => {
      if (subscriber.renewal === promise) {
        subscriber.renewal = null;
        subscriber.cancelRenewal = null;
      }
    });
    return promise;
  };

  const revalidate = async (bus) => {
    const current = [...bus.subscribers];
    let authorizedClaims = null;
    for (const subscriber of current) {
      if (subscriber.closed) continue;
      if (await renewSubscriber(subscriber)) {
        authorizedClaims = subscriber.claims;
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
    let readFailed = false;
    metrics.flushes += 1;
    try {
      let claims = bus.claims;
      if (!claims) {
        const first = bus.subscribers.values().next().value;
        claims = first?.claims ?? null;
      }
      // Freeze the identity/order before the first await. A late joiner is
      // authorized by its own setup and cannot inherit an in-flight result.
      const readEpoch = accessEpoch;
      let viewers = [...bus.subscribers];
      let checkedAt = now();
      const read = async (representative) => {
        if (!representative) return {};
        if (!readAudience) return { snapshot: await load(topic, representative) };
        const first = viewers.slice(0, 512).map((viewer) => viewer.claims);
        return readAudience(topic, first, representative);
      };
      let result = await read(claims);
      let snapshot = result.snapshot;
      if (!snapshot) {
        const stillAuthorized = await revalidate(bus);
        if (!stillAuthorized) {
          // A saturated renewal pool may leave a still-valid viewer in place.
          // Retain one cadence-bounded retry so the last update is not lost.
          if (bus.subscribers.size > 0) {
            bus.dirty = true;
            readFailed = true;
          }
          return;
        }
        viewers = [...bus.subscribers];
        checkedAt = now();
        result = await read(bus.claims);
        snapshot = result.snapshot;
      }
      if (!snapshot) {
        // An authorized viewer with no readable state cannot remain silently
        // connected: release the whole affected bus to its safe fallback.
        for (const subscriber of [...bus.subscribers]) revoke(subscriber, 'tracking_unavailable');
        return;
      }
      if (buses.get(topic) !== bus || closed) return;
      if (bus.lastSnapshot && snapshot.version < bus.lastVersion) return;
      // Shared reads must not use one household's grant for a different
      // household. Recheck the whole viewer set in one server-only read.
      if (authorizedViewers) {
        const allowed = [];
        for (let start = 0; start < viewers.length; start += 512) {
          const group = viewers.slice(start, start + 512);
          const rows =
            start === 0 && readAudience
              ? result.allowed
              : await authorizedViewers(
                  topic,
                  group.map((viewer) => viewer.claims),
                );
          if (
            !Array.isArray(rows) ||
            rows.length !== group.length ||
            rows.some((row) => typeof row !== 'boolean')
          ) {
            for (const viewer of viewers) revoke(viewer, 'authorization_unavailable');
            return;
          }
          allowed.push(...rows);
        }
        if (closed || buses.get(topic) !== bus) return;

        for (const [index, viewer] of viewers.entries()) {
          if (allowed[index] !== true) revoke(viewer, 'unauthorized');
          // A successful per-fix authorization is already a full session and
          // assignment check. Idle streams still use the renewal sweep.
          else if (
            readAudience &&
            accessEpoch === readEpoch &&
            now() - viewer.authorizedAt < revalidateMs
          ) {
            viewer.authorizedAt = Math.max(viewer.authorizedAt, checkedAt);
          }
        }
        if (buses.get(topic) !== bus) return;
      }

      if (accessEpoch !== readEpoch) {
        // Never repopulate a cache invalidated while the database was reading.
        bus.dirty = true;
        return;
      }
      bus.lastVersion = snapshot.version;
      bus.lastSnapshot = snapshot;
      bus.cachedSnapshot = bus.dirty ? null : snapshot;
      bus.cachedAt = now();
      const nextKey = snapshotKey(snapshot);
      for (const subscriber of viewers) {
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
      readFailed = true;
      metrics.loadErrors += 1;
      bus.dirty = true;
    } finally {
      bus.flushing = false;
      if (bus.dirty && bus.subscribers.size > 0 && !closed) {
        // A failing database must not turn immediate mode into a hot retry loop.
        if (readFailed && coalesceMs === 0) {
          bus.timer = timers.setTimeout(() => void flush(topic), 250);
        } else schedule(topic);
      }
    }
  };

  const schedule = (topic) => {
    const bus = buses.get(topic);
    if (!bus || bus.timer !== null || closed || bus.flushing) return;
    // No second GPS clock. Only collapse hints queued in the same turn.
    const delay =
      coalesceMs === 0
        ? 0
        : Math.max(50, coalesceMs - (now() % coalesceMs)) + topicJitterMs(topic, coalesceMs);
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
    const setupAccessEpoch = accessEpoch;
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
    if (authorizedViewers) {
      // Snapshot may be shared with another user and joined after the first
      // permission read; recheck this particular account before first delivery.
      if (!(await authorize(topic, claims))) return { ok: false, status: 403 };
      const newest = buses.get(topic)?.lastSnapshot;
      if (newest && newest.version > snapshot?.version) snapshot = newest;
    }
    if (
      setupAccessEpoch !== accessEpoch ||
      !snapshot ||
      closed ||
      now() >= claims.exp * 1000 ||
      now() - grantStartedAt >= revalidateMs
    )
      return { ok: false, status: 403 };
    const subscriber = {
      id: nextId++,
      topic,
      claims,
      send: typeof sendFn === 'function' ? sendFn : null,
      onClose: typeof onClose === 'function' ? onClose : null,
      busNumber: grant.busNumber ?? snapshot.busNumber ?? null,
      authorizedAt: grantStartedAt,
      renewalOffset: spreadRenewals
        ? topicJitterMs(`${topic}:${claims.sub}:${nextId}`, (revalidateMs * 5) / 4)
        : 0,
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

  // Idle buses may have no more GPS fixes after an assignment is revoked.
  // Invalidate local grants immediately on a committed access-control change.
  const invalidateAccess = ({ clearOnly = false } = {}) => {
    accessEpoch++;
    for (const read of initialSnapshots.values()) read.invalidated = true;
    initialSnapshots.clear();
    for (const bus of buses.values()) {
      bus.cachedSnapshot = null;
      if (!clearOnly)
        for (const viewer of [...bus.subscribers]) revoke(viewer, 'permissions_changed');
    }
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
    if (bus.timer !== null) timers.clearTimeout(bus.timer);
    bus.timer = null;
    bus.dirty = false;
    return flush(topic).then(() => true);
  };

  const reconcileAll = () =>
    Promise.all([...buses.keys()].map((topic) => reconcileTopic(topic))).then(
      (results) => results.filter(Boolean).length,
    );

  let sweepInProgress = null;
  const sweepExpired = () => {
    if (sweepInProgress) return sweepInProgress;
    const due = [...subscribers.values()]
      .filter(
        (subscriber) =>
          !subscriber.closed &&
          now() - subscriber.authorizedAt >=
            revalidateMs / 4 + (spreadRenewals ? subscriber.renewalOffset : revalidateMs / 4),
      )
      .sort(
        (a, b) =>
          Math.min(a.authorizedAt + revalidateMs, a.claims.exp * 1000) -
          Math.min(b.authorizedAt + revalidateMs, b.claims.exp * 1000),
      );
    let next = 0;
    const worker = async () => {
      while (!closed && next < due.length) await renewSubscriber(due[next++]);
    };
    sweepInProgress = Promise.all(
      Array.from({ length: Math.min(reauthorizationConcurrency, due.length) }, worker),
    ).finally(() => {
      sweepInProgress = null;
    });
    return sweepInProgress;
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
    invalidateAccess,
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
