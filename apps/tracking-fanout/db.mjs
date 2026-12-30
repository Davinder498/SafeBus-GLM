import pg from 'pg';

/** Authorized reads plus a single coordinate-free LISTEN connection. */
export function createFanoutDb({
  pool,
  connectionString,
  ssl = undefined,
  Client = pg.Client,
  maxPendingReads = 2048,
  onTopic,
  onAdmin,
  onAccessChanged,
  onReconnect,
  checkListener,
  onDisconnect,
  log = () => {},
  timers = { setTimeout, clearTimeout },
} = {}) {
  if (typeof pool?.query !== 'function' || typeof connectionString !== 'string')
    throw new Error('Invalid fan-out database configuration.');
  const queryCounts = { authorizationReads: 0, snapshotReads: 0 };
  if (!Number.isSafeInteger(maxPendingReads) || maxPendingReads < 1)
    throw new Error('Invalid fan-out read bound.');
  // pg.Pool limits sockets, not the number of promises waiting for a slot.
  // Hold admission until settlement, even if a subscription is abandoned.
  let pendingReads = 0;
  let rejectedReads = 0;
  const query = async (sql, params) => {
    if (pendingReads >= maxPendingReads) {
      rejectedReads++;
      throw new Error('Fan-out read limit reached.');
    }
    pendingReads++;
    try {
      return await pool.query(sql, params);
    } finally {
      pendingReads--;
    }
  };
  let listener = null;
  let listening = false;
  let attempts = 0;
  let reconnectTimer = null;
  let lastNotifyAt = 0;
  let connectedOnce = false;
  let closed = false;
  let listenerEpoch = 0;

  const authorize = async (topic, claims) => {
    queryCounts.authorizationReads += 1;
    const { rows } = await query(
      'select safebus_private.tracking_fanout_authorize($1, $2::jsonb) as grant',
      [topic, JSON.stringify(claims)],
    );
    return rows[0]?.grant ?? null;
  };

  // The dependency on fix.state forces the permission check to follow the
  // shared snapshot. Never reuse the representative's grant for the audience.
  const readAudience = async (topic, claims, representative) => {
    queryCounts.authorizationReads += 1;

    const sessions = new Map();
    const indices = claims.map((verified) => {
      const key = JSON.stringify(verified);
      if (!sessions.has(key)) sessions.set(key, { index: sessions.size, verified });
      return sessions.get(key).index;
    });
    const params = [topic, JSON.stringify([...sessions.values()].map((entry) => entry.verified))];
    const check =
      "safebus_private.tracking_fanout_authorize($1, jsonb_build_object('viewers', $2::jsonb))";
    let sql = 'select ' + check + ' as access';
    if (representative) {
      queryCounts.snapshotReads++;
      params.push(JSON.stringify(representative));
      sql = `with fix as materialized (
        select safebus_private.tracking_fanout_snapshot($1, $3::jsonb) as state
      )
      select state, case when state is not null then ${check} end as access from fix`;
    }
    const { rows } = await query(sql, params);
    const grants = rows[0]?.access?.allowed;
    const valid =
      Array.isArray(grants) &&
      grants.length === sessions.size &&
      grants.every((value) => typeof value === 'boolean');
    return {
      snapshot: rows[0]?.state ?? null,
      allowed: valid ? indices.map((index) => grants[index]) : null,
    };
  };

  const authorizedViewers = async (topic, claims) => (await readAudience(topic, claims)).allowed;

  const load = async (topic, claims) => {
    queryCounts.snapshotReads += 1;
    const { rows } = await query(
      'select safebus_private.tracking_fanout_snapshot($1, $2::jsonb) as state',
      [topic, JSON.stringify(claims)],
    );
    return rows[0]?.state ?? null;
  };

  const scheduleReconnect = () => {
    if (closed || reconnectTimer !== null) return;
    attempts += 1;
    const delay = Math.min(30000, 500 * 2 ** Math.min(attempts, 6));
    reconnectTimer = timers.setTimeout(connect, delay + Math.floor(Math.random() * 500));
    if (typeof reconnectTimer?.unref === 'function') reconnectTimer.unref();
  };

  const connect = async () => {
    if (closed) return;
    if (reconnectTimer !== null) {
      timers.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    const client = new Client({
      connectionString,
      ssl,
      options: '-c default_transaction_read_only=on -c search_path=pg_catalog',
      query_timeout: 3000,
      statement_timeout: 2200,
      keepAlive: true,
      keepAliveInitialDelayMillis: 3000,
      connectionTimeoutMillis: 3000,
      application_name: 'safebus-tracking-fanout',
    });
    listener = client;
    client.on('notification', (message) => {
      if (listener !== client || !listening) return;
      lastNotifyAt = Date.now();
      if (message.channel === 'safebus_tracking_acl') onAccessChanged?.(message.payload);
      if (message.channel === 'safebus_tracking' && typeof message.payload === 'string')
        onTopic?.(message.payload);
      if (message.channel === 'safebus_admin_tracking' && typeof message.payload === 'string')
        onAdmin?.(message.payload);
    });
    client.on('error', () => {
      if (listener !== client) return;
      const wasListening = listening;
      listening = false;
      listener = null;
      if (wasListening) {
        listenerEpoch++;
        onDisconnect?.();
      }
      scheduleReconnect();
    });
    client.on('end', () => {
      if (listener !== client) return;
      const wasListening = listening;
      listening = false;
      listener = null;
      if (wasListening) {
        listenerEpoch++;
        onDisconnect?.();
      }
      scheduleReconnect();
    });
    try {
      await client.connect();
      // The production callback initializes session safeguards via SQL and
      // checks the role on every reconnect before subscribing.
      if (checkListener && !(await checkListener(client)))
        throw Error('Unexpected listener privileges');
      await client.query('listen safebus_tracking');
      if (onAdmin) await client.query('listen safebus_admin_tracking');
      if (onAccessChanged) await client.query('listen safebus_tracking_acl');
      if (closed || listener !== client) {
        await client.end();
        return;
      }
      listenerEpoch++;
      listening = true;
      attempts = 0;
      if (connectedOnce)
        Promise.resolve(onReconnect?.()).catch(() => log('fanout reconnect reconciliation failed'));
      connectedOnce = true;
    } catch {
      if (listener === client) {
        listening = false;
        listener = null;
        scheduleReconnect();
      }
      try {
        await client.end();
      } catch {
        // The error handler already scheduled the retry.
      }
    }
  };

  const start = () => {
    closed = false;
    void connect();
  };

  const close = async () => {
    closed = true;
    if (reconnectTimer !== null) timers.clearTimeout(reconnectTimer);
    reconnectTimer = null;
    const client = listener;
    listener = null;
    listening = false;
    if (client) {
      try {
        await client.end();
      } catch {
        // Already closed.
      }
    }
    log('fanout listener closed');
  };

  return {
    readAudience,
    authorizedViewers,
    authorize,
    load,
    start,
    close,
    health: () => ({
      listening,
      ...queryCounts,
      pendingReads,
      rejectedReads,
      listenerEpoch,
      lastNotifyAt: lastNotifyAt === 0 ? null : new Date(lastNotifyAt).toISOString(),
      listenerAttempts: attempts,
    }),
  };
}
