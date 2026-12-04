import { capacityQuarantine } from './recovery-capacity-cleanup.mjs';
import { quarantineCapacity } from './recovery-capacity-lifecycle.mjs';

export const RELAY_VIEWERS_PLAN = Object.freeze({
  buses: 10,
  viewersPerBus: 50,
  viewers: 500,
  confirmation: 'RUN_RECOVERY_RELAY_VIEWERS_500',
});

export function relayViewerPlan(buses = 10, viewersPerBus = 50) {
  if (!Number.isSafeInteger(buses) || buses < 1 || buses > 10)
    throw new Error('RELAY_VIEWER_BUSES_INVALID');
  if (!Number.isSafeInteger(viewersPerBus) || viewersPerBus < 1 || viewersPerBus > 50)
    throw new Error('RELAY_VIEWER_COUNT_INVALID');
  return {
    buses,
    viewersPerBus,
    viewers: buses * viewersPerBus,
    confirmation: RELAY_VIEWERS_PLAN.confirmation,
  };
}

export function relayViewerPlacement(index, buses) {
  return { busIndex: index % buses, riderIndex: Math.floor(index / buses) };
}

export function bindRelayAccountToken(index, token, devices, guardians) {
  if (index < devices.length) {
    devices[index].accessToken = token;
  } else if (index < devices.length + guardians.length) {
    guardians[index - devices.length].token = token;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function decodeRelayJwt(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    return {
      header: JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')),
      payload: JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')),
    };
  } catch {
    return null;
  }
}

/** Build the verifier claims from a session returned directly by Auth.
 * Used only for legacy HS256 access tokens, whose /user verification is
 * IP-rate-limited; the token must match an Auth-issued session exactly. */
export function relaySessionClaims(session, issuer) {
  const decoded = decodeRelayJwt(session?.access_token);
  const claims = decoded?.payload;
  if (
    !claims ||
    claims.iss !== issuer ||
    claims.role !== 'authenticated' ||
    !(claims.aud === 'authenticated' ||
      (Array.isArray(claims.aud) && claims.aud.includes('authenticated'))) ||
    typeof claims.sub !== 'string' ||
    !UUID.test(claims.sub) ||
    typeof claims.session_id !== 'string' ||
    !UUID.test(claims.session_id) ||
    !['aal1', 'aal2'].includes(claims.aal) ||
    !Number.isSafeInteger(claims.exp) ||
    claims.exp <= Date.now() / 1000
  )
    return null;
  return {
    sub: claims.sub,
    session_id: claims.session_id,
    role: claims.role,
    aal: claims.aal,
    exp: claims.exp,
  };
}

export function createRelayClaimsVerifier({ remote, trusted, clock = Date.now } = {}) {
  if (typeof remote !== 'function' || !(trusted instanceof Map))
    throw new Error('RELAY_VIEWER_VERIFIER_CONFIGURATION');
  return async (bearer) => {
    const decoded = decodeRelayJwt(bearer);
    if (!decoded) return null;
    const cached = trusted.get(bearer);
    if (decoded.header?.alg?.startsWith('HS')) {
      // Supabase Auth's /user endpoint is limited to 30 requests per 5 minutes
      // per IP. A 500-viewer cohort cannot use it for per-connection checks.
      return cached && cached.exp > clock() / 1000 ? cached : null;
    }
    return remote(bearer);
  };
}

export async function withRecoveryRelayFallbackApi(db, authSettings, read) {
  await capacityQuarantine(db);
  const { rows: hooks } = await db.query(
    `select setting from pg_db_role_setting s join pg_roles r on r.oid=s.setrole
     cross join lateral unnest(s.setconfig) setting
     where r.rolname='authenticator' and setting like 'pgrst.db_pre_request=%'`,
  );
  if (hooks.length !== 1 ||
      hooks[0].setting !== 'pgrst.db_pre_request=safebus_private.enforce_active_api_session') {
    throw Error('RELAY_FALLBACK_API_HOOK_DRIFT');
  }
  if (authSettings.disable_signup !== true || authSettings.external?.email !== true ||
      authSettings.external?.phone === true) {
    throw Error('RELAY_FALLBACK_AUTH_NOT_ISOLATED');
  }
  try {
    await db.query('grant usage on schema public,safebus_private to authenticated');
    return await read();
  } finally {
    await quarantineCapacity(db);
  }
}

const timestamp = (value) => {
  if (value instanceof Date) return value.getTime();
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
};

/** Convert the Recovery current-location row into the shared relay contract. */
export function relaySnapshotFromRow(row, now = Date.now()) {
  if (!row || typeof row !== 'object') return null;
  const topic = row.topic;
  if (typeof topic !== 'string' || !/^safebus:bus:[a-f0-9]{64}$/.test(topic)) return null;
  const recorded = timestamp(row.recorded_at);
  let state = row.location_state;
  if (!['fresh', 'stale', 'missing', 'invalid', 'inactive'].includes(state)) {
    if (row.trip_status == null || !['active', 'paused'].includes(row.trip_status)) state = 'inactive';
    else if (recorded === null) state = 'missing';
    else if (recorded < now - 120_000) state = 'stale';
    else if (recorded > now + 120_000) state = 'invalid';
    else state = 'fresh';
  }
  const fresh = state === 'fresh';
  return {
    topic,
    busNumber: row.bus_number,
    tripStatus: row.trip_status,
    version: Number(row.version),
    sequence: Number(row.sequence),
    recordedAt: recorded === null ? null : new Date(recorded).toISOString(),
    latitude: fresh ? Number(row.latitude) : null,
    longitude: fresh ? Number(row.longitude) : null,
    accuracyM: fresh && row.accuracy_m != null ? Number(row.accuracy_m) : null,
    locationState: state,
  };
}

export function relayFinalMismatches(viewerFinal, expected) {
  const mismatches = [];
  for (const [topic, viewer] of Object.entries(viewerFinal ?? {})) {
    const target = expected?.[topic];
    if (!target) {
      mismatches.push({ topic, reason: 'unexpected_topic' });
      continue;
    }
    if (viewer?.sequence !== target.sequence) mismatches.push({ topic, reason: 'sequence' });
    if (viewer?.latitude !== target.latitude) mismatches.push({ topic, reason: 'latitude' });
    if (viewer?.longitude !== target.longitude) mismatches.push({ topic, reason: 'longitude' });
  }
  for (const topic of Object.keys(expected ?? {}))
    if (!Object.hasOwn(viewerFinal ?? {}, topic)) mismatches.push({ topic, reason: 'missing' });
  return mismatches;
}

export function relayViewerMismatches(viewers, expected) {
  const mismatches = [];
  for (const viewer of viewers ?? []) {
    const target = expected?.[viewer.topic];
    if (!target) {
      mismatches.push({ topic: viewer.topic, reason: 'unexpected_topic' });
      continue;
    }
    const last = viewer.last;
    if (!last) mismatches.push({ topic: viewer.topic, reason: 'missing' });
    else if (last.sequence !== target.sequence) mismatches.push({ topic: viewer.topic, reason: 'sequence' });
    else if (last.latitude !== target.latitude) mismatches.push({ topic: viewer.topic, reason: 'latitude' });
    else if (last.longitude !== target.longitude) mismatches.push({ topic: viewer.topic, reason: 'longitude' });
  }
  for (const topic of Object.keys(expected ?? {}))
    if (!viewers?.some((viewer) => viewer.topic === topic))
      mismatches.push({ topic, reason: 'missing_viewer' });
  return mismatches;
}

export function delayPercentiles(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) return { count: 0, p50: null, p95: null, p99: null, max: null };
  const at = (fraction) => sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
  return {
    count: sorted.length,
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    max: sorted.at(-1),
  };
}
