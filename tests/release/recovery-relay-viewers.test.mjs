import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  RELAY_VIEWERS_PLAN,
  relayViewerPlan,
  relayViewerPlacement,
  bindRelayAccountToken,
  relaySessionClaims,
  createRelayClaimsVerifier,
  relayPreflightIndices,
  signInRelayAccounts,
  loadSupabaseJwks,
  createCachedClaimsVerifier,
  withRecoveryRelayFallbackApi,
  relaySnapshotFromRow,
  relayViewerMismatches,
  retryableViewerStatus,
  viewerRetryDelayMs,
  connectRelayViewer,
  delayPercentiles,
} from '../../scripts/lib/recovery-relay-viewers.mjs';
import {
  capacityAccountCount,
  assertCapacityScope,
} from '../../scripts/lib/recovery-capacity-cleanup.mjs';
import {
  trackingNotifyTriggerSql,
  installRecoveryGpsBatchFunction,
  restoreRecoveryGpsBatchFunction,
} from '../../scripts/lib/recovery-direct-gps-comparison.mjs';

const topic = 'safebus:bus:' + 'a'.repeat(64);
const row = {
  topic,
  bus_number: 'CAP-1',
  trip_status: 'active',
  version: '1800000000000000',
  sequence: '7',
  recorded_at: '2026-11-30T12:00:00.000Z',
  latitude: 52.26,
  longitude: -113.81,
  accuracy_m: 5,
};

test('the bounded relay profile is exactly ten buses and 500 viewers', () => {
  assert.deepEqual(relayViewerPlan(), {
    buses: 10,
    viewersPerBus: 50,
    viewers: 500,
    confirmation: 'RUN_RECOVERY_RELAY_VIEWERS_500',
  });
  assert.equal(RELAY_VIEWERS_PLAN.viewers, 500);
  assert.throws(() => relayViewerPlan(11, 50), /RELAY_VIEWER_BUSES_INVALID/);
  assert.throws(() => relayViewerPlan(10, 51), /RELAY_VIEWER_COUNT_INVALID/);
});

test('viewer reconnects retry only transient statuses with bounded jitter', () => {
  assert.equal(retryableViewerStatus(503), true);
  assert.equal(retryableViewerStatus(429), true);
  assert.equal(retryableViewerStatus(403), false);
  assert.equal(retryableViewerStatus(200), false);
  assert.equal(viewerRetryDelayMs(1, () => 0), 250);
  assert.equal(viewerRetryDelayMs(2, () => 0), 500);
  assert.equal(viewerRetryDelayMs(10, () => 0), 2_000);
  assert.equal(viewerRetryDelayMs(1, () => 0, '5'), 5_000);
  assert.equal(viewerRetryDelayMs(1, () => 0.4, '5'), 5_100);
  assert.equal(viewerRetryDelayMs(1, () => 0, '60'), null);
  assert.equal(viewerRetryDelayMs(1, () => 0, 'bad'), 250);
  assert.equal(viewerRetryDelayMs(1, () => 0, 'Thu, 01 Jan 1970 00:00:05 GMT', 0), 5_000);
  assert.throws(() => viewerRetryDelayMs(0), /RELAY_VIEWER_RETRY_ATTEMPT/);
});

test('viewer connections retry bounded transient failures but never denial or long server hints', async () => {
  const waits = [];
  const retries = [];
  let attempts = 0;
  const options = {
    wait: async (milliseconds) => waits.push(milliseconds),
    random: () => 0,
    onRetry: (retry) => retries.push(retry),
  };
  const result = await connectRelayViewer(async () => {
    attempts++;
    if (attempts === 1) throw Object.assign(Error('network'), { cause: { code: 'ECONNREFUSED' } });
    if (attempts === 2) return new Response('', { status: 503, headers: { 'Retry-After': '5' } });
    return new Response('ready');
  }, options);
  assert.equal(result.status, 200);
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [250, 5000]);
  assert.deepEqual(retries, [{ status: 'network', attempt: 1 }, { status: 503, attempt: 2 }]);
  for (const response of [
    new Response('', { status: 403 }),
    new Response('', { status: 503, headers: { 'Retry-After': '60' } }),
  ]) {
    let count = 0;
    await assert.rejects(connectRelayViewer(async () => { count++; return response; }, options),
      (error) => error.message === 'RELAY_VIEWER_HTTP' && error.status === response.status);
    assert.equal(count, 1);
  }
  let count = 0;
  await assert.rejects(connectRelayViewer(async () => {
    count++;
    throw Object.assign(Error('network'), { cause: { code: 'ECONNRESET' } });
  }, options), /network/);
  assert.equal(count, 3);
  const cancelled = new AbortController();
  cancelled.abort();
  count = 0;
  await assert.rejects(connectRelayViewer(async () => {
    count++;
    throw Object.assign(Error('network'), { cause: { code: 'ECONNRESET' } });
  }, { ...options, signal: cancelled.signal }), /network/);
  assert.equal(count, 1);
});

test('viewer connection deadline bounds stalled headers and retry waits without closing established streams', async (t) => {
  const server = createServer((request, response) => {
    if (request.url === '/stalled') return;
    if (request.url === '/retry') {
      response.writeHead(503, { 'Retry-After': '5' });
      response.end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write('first');
    setTimeout(() => response.end('second'), 200);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const options = {
    timeoutMs: 80,
    wait: (milliseconds, signal) => delay(milliseconds, undefined, { signal }),
  };
  for (const path of ['/stalled', '/retry']) {
    const started = performance.now();
    await assert.rejects(connectRelayViewer(
      (signal) => fetch(url + path, { signal }),
      options,
    ));
    assert.ok(performance.now() - started < 2000);
  }
  const response = await connectRelayViewer(
    (signal) => fetch(url + '/stream', { signal }),
    options,
  );
  assert.equal(await response.text(), 'firstsecond');
});

test('the preflight signs a driver, linked guardian and outsider before the remaining accounts', async () => {
  const plan = relayViewerPlan();
  const accounts = Array.from({ length: 511 }, (_, index) => ({ index }));
  assert.deepEqual(relayPreflightIndices(plan, accounts.length), [0, 10, 510]);
  const calls = [];
  let remainingStarted = false;
  await assert.rejects(
    signInRelayAccounts({
      accounts,
      preflight: [0, 10, 510],
      signIn: async (index) => calls.push(index),
      beforeRemaining: async () => {
        calls.push('probe');
        throw Error('probe failed');
      },
      onRemainingStart: () => {
        remainingStarted = true;
      },
    }),
    /probe failed/,
  );
  assert.deepEqual(calls, [0, 10, 510, 'probe']);
  assert.equal(remainingStarted, false);

  calls.length = 0;
  await signInRelayAccounts({
    accounts,
    preflight: [0, 10, 510],
    signIn: async (index) => calls.push(index),
    beforeRemaining: async () => calls.push('probe'),
    onRemainingStart: () => {
      remainingStarted = true;
      calls.push('remaining');
    },
  });
  assert.deepEqual(calls.slice(0, 5), [0, 10, 510, 'probe', 'remaining']);
  assert.equal(remainingStarted, true);
  assert.deepEqual(
    calls.slice(5),
    accounts.map(({ index }) => index).filter((index) => ![0, 10, 510].includes(index)),
  );
});

test('Recovery JWKS preload and claim caching are bounded', async () => {
  const issuer = 'https://example.supabase.co/auth/v1';
  const keys = [{ kid: 'key-1', kty: 'EC', alg: 'ES256' }];
  const urls = [];
  const loaded = await loadSupabaseJwks({
    issuer,
    fetchImpl: async (url) => {
      urls.push(url);
      return { ok: true, json: async () => ({ keys }) };
    },
  });
  assert.deepEqual(loaded, keys);
  assert.deepEqual(urls, [issuer + '/.well-known/jwks.json']);
  const claims = {
    sub: '00000000-0000-0000-0000-000000000001',
    session_id: '00000000-0000-0000-0000-000000000002',
    role: 'authenticated',
    aal: 'aal1',
    exp: 9999999999,
  };
  let calls = 0;
  const verify = createCachedClaimsVerifier({
    verify: async () => {
      calls++;
      return claims;
    },
  });
  assert.deepEqual(await verify('token'), claims);
  assert.deepEqual(await verify('token'), claims);
  assert.equal(calls, 1);
});

test('the larger synthetic guardian scope is accepted only with its matching account count', () => {
  const scope = {
    run: '123-1',
    buses: 10,
    guardianCount: 500,
    tenantIds: ['a'.repeat(36), 'b'.repeat(36)],
    emails: Array.from({ length: 511 }, (_, i) => `capacity-load-123-1-${i}@example.test`),
  };
  assert.equal(capacityAccountCount(10, 500), 511);
  assert.doesNotThrow(() => assertCapacityScope(scope));
  assert.throws(
    () => assertCapacityScope({ ...scope, emails: scope.emails.slice(0, 510) }),
    /CAPACITY_SCOPE_INVALID/,
  );
});

test('every bus gets 50 distinct rider seats in the hosted relay fixture', () => {
  const plan = relayViewerPlan();
  const ridersByBus = Array.from({ length: plan.buses }, () => []);
  for (let i = 0; i < plan.viewers; i++) {
    const { busIndex, riderIndex } = relayViewerPlacement(i, plan.buses);
    ridersByBus[busIndex].push(riderIndex + 1);
  }
  const expectedSeats = Array.from({ length: plan.viewersPerBus }, (_, i) => i + 1);
  for (const seats of ridersByBus) assert.deepEqual(seats, expectedSeats);
});

test('driver and guardian sessions reach their fixtures and the unlinked account stays outside the viewer list', () => {
  const plan = relayViewerPlan();
  const devices = Array.from({ length: plan.buses }, () => ({ accessToken: undefined }));
  const guardians = Array.from({ length: plan.viewers }, () => ({ token: null }));
  const tokens = Array.from({ length: capacityAccountCount(plan.buses, plan.viewers) }, (_, i) => `test-token-${i}`);
  for (const [index, token] of tokens.entries())
    bindRelayAccountToken(index, token, devices, guardians);
  assert.deepEqual(devices.map(({ accessToken }) => accessToken), tokens.slice(0, plan.buses));
  assert.deepEqual(guardians.map(({ token }) => token), tokens.slice(plan.buses, -1));
});

test('legacy HS256 sessions use Auth-issued claims instead of the rate-limited /user endpoint', async () => {
  const issuer = 'https://example.supabase.co/auth/v1';
  const sessionId = '00000000-0000-0000-0000-000000000001';
  const sub = '00000000-0000-0000-0000-000000000002';
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iss: issuer,
      aud: 'authenticated',
      sub,
      session_id: sessionId,
      role: 'authenticated',
      aal: 'aal1',
      exp: 9999999999,
    }),
  ).toString('base64url');
  const token = `${header}.${payload}.signature`;
  const claims = relaySessionClaims({ access_token: token }, issuer);
  assert.deepEqual(claims, { sub, session_id: sessionId, role: 'authenticated', aal: 'aal1', exp: 9999999999 });
  let remoteCalls = 0;
  const verify = createRelayClaimsVerifier({
    trusted: new Map([[token, claims]]),
    remote: async () => {
      remoteCalls++;
      throw Error('AUTH_UNAVAILABLE');
    },
  });
  assert.deepEqual(await verify(token), claims);
  assert.equal(remoteCalls, 0);
  assert.equal(await verify(`${header}.${payload}.other`), null);
  assert.equal(
    relaySessionClaims({ access_token: token }, 'https://other.supabase.co/auth/v1'),
    null,
  );
});

test('Recovery fallback requires the session hook and quarantines API access after a failed read', async () => {
  let open = false;
  let hook = 'pgrst.db_pre_request=safebus_private.enforce_active_api_session';
  const db = {
    async query(sql) {
      if (sql.includes('has_schema_privilege')) return { rows: open ? [{}] : [] };
      if (sql.includes('pg_db_role_setting')) return { rows: [{ setting: hook }] };
      if (sql.startsWith('grant usage')) open = true;
      if (sql.startsWith('revoke usage')) open = false;
      return { rows: [] };
    },
  };
  const authSettings = { disable_signup: true, external: { email: true, phone: false } };
  assert.equal(await withRecoveryRelayFallbackApi(db, authSettings, async () => {
    assert.equal(open, true);
    return 'matched';
  }), 'matched');
  assert.equal(open, false);
  await assert.rejects(withRecoveryRelayFallbackApi(db, authSettings, async () => {
    assert.equal(open, true);
    throw Error('fixture read failed');
  }), /fixture read failed/);
  assert.equal(open, false);
  await assert.rejects(
    withRecoveryRelayFallbackApi(db, { ...authSettings, disable_signup: false },
      () => assert.fail('unexpected API read')),
    /RELAY_FALLBACK_AUTH_NOT_ISOLATED/,
  );
  hook = 'pgrst.db_pre_request=unexpected';
  await assert.rejects(
    withRecoveryRelayFallbackApi(db, authSettings, () => assert.fail('unexpected API read')),
    /RELAY_FALLBACK_API_HOOK_DRIFT/,
  );
  assert.equal(open, false);
});

test('the relay snapshot preserves fresh coordinates and expires stale samples', () => {
  const fresh = relaySnapshotFromRow(row, Date.parse('2026-11-30T12:00:30.000Z'));
  assert.equal(fresh.locationState, 'fresh');
  assert.equal(fresh.sequence, 7);
  assert.equal(fresh.latitude, 52.26);
  const stale = relaySnapshotFromRow(
    { ...row, recorded_at: '2026-11-30T11:57:00.000Z' },
    Date.parse('2026-11-30T12:00:30.000Z'),
  );
  assert.equal(stale.locationState, 'stale');
  assert.equal(stale.latitude, null);
  assert.equal(stale.longitude, null);
  const missing = relaySnapshotFromRow({ ...row, recorded_at: null });
  assert.equal(missing.locationState, 'missing');
  assert.equal(missing.latitude, null);
});

test('all 500 viewer final positions must match their bus sequence and coordinates', () => {
  const expected = {
    [topic]: { sequence: 3, latitude: 52.26, longitude: -113.81 },
  };
  const viewers = Array.from({ length: 50 }, () => ({
    topic,
    last: { sequence: 3, latitude: 52.26, longitude: -113.81 },
  }));
  assert.deepEqual(relayViewerMismatches(viewers, expected), []);
  viewers[49].last = { sequence: 2, latitude: 52.26, longitude: -113.81 };
  assert.deepEqual(relayViewerMismatches(viewers, expected), [
    { topic, reason: 'sequence' },
  ]);
  viewers[49].last = { sequence: 3, latitude: 52.27, longitude: -113.81 };
  assert.deepEqual(relayViewerMismatches(viewers, expected), [
    { topic, reason: 'latitude' },
  ]);
  viewers[49].last = { sequence: 3, latitude: 52.26, longitude: -113.82 };
  assert.deepEqual(relayViewerMismatches(viewers, expected), [
    { topic, reason: 'longitude' },
  ]);
  assert.deepEqual(delayPercentiles([5, 10, 20, 40]).p99, 40);
});

test('the protected Recovery workflow exposes only the reviewed relay profile', async () => {
  const workflow = await readFile(
    new URL('../../.github/workflows/run-recovery-candidate.yml', import.meta.url),
    'utf8',
  );
  assert.match(workflow, /relay-viewers-500/);
  assert.match(workflow, /workload=relay_viewers/);
  assert.match(workflow, /RUN_RECOVERY_RELAY_VIEWERS_500/);
  assert.match(workflow, /run-recovery-relay-viewers\.mjs/);
  assert.match(workflow, /SAFEBUS_RELAY_VIEWERS_PER_BUS: '50'/);
});


test('the normal relay path uses the database trigger, not a harness notification', async () => {
  const runner = await readFile(
    new URL('../../scripts/run-recovery-relay-viewers.mjs', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(runner, /pg_notify/);
  assert.match(runner, /installRecoveryGpsBatchFunction/);
  assert.match(runner, /installRecoveryTrackingNotifyTrigger/);
  assert.match(runner, /manualNotifications: false/);
  assert.match(runner, /sentPositionsForFleet/);
  assert.match(runner, /finalSentPositionsBeforeRestart/);
  assert.match(runner, /RELAY_VIEWER_PROBE_LINKED/);
  assert.match(runner, /RELAY_VIEWER_PROBE_UNLINKED/);
  assert.match(runner, /relayDiagnostics/);
  assert.match(runner, /loadSupabaseJwks/);
  assert.match(runner, /signInRelayAccounts/);
  assert.match(runner, /relay-preflight-passed/);
  assert.match(runner, /remainingStarted/);
  assert.ok(runner.indexOf('await signInRelayAccounts') < runner.indexOf('await openViewers()'));
  const fanoutIndex = await readFile(
    new URL('../../apps/tracking-fanout/index.mjs', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(fanoutIndex, /loadSupabaseJwks|createCachedClaimsVerifier|trustedRelayClaims/);
  assert.match(fanoutIndex, /createSupabaseClaimsVerifier\(\{\s*auth,\s*issuer:/);
  const migration = await readFile(
    new URL('../../supabase/migrations/pending/20261130120000_tracking_fanout.sql', import.meta.url),
    'utf8',
  );
  const trigger = trackingNotifyTriggerSql(migration);
  assert.match(trigger, /create trigger notify_tracking_fanout_location/);
  assert.match(trigger, /create trigger notify_tracking_fanout_trip/);
  assert.doesNotMatch(trigger, /tracking_fanout_authorize/);
});

test('the batch wrapper is installed and removed with the existing Recovery helper', async () => {
  const calls = [];
  const db = {
    query: async (sql) => {
      calls.push(sql);
      if (sql.includes('to_regprocedure($1) is not null as present')) return { rows: [{ present: false }] };
      if (sql.includes('has_function_privilege')) return { rows: [{ private: true }] };
      return { rows: [] };
    },
  };
  await installRecoveryGpsBatchFunction(db, { readFile: async () => 'create function synthetic()' });
  assert.deepEqual(calls[0], 'select to_regprocedure($1) is not null as present');
  assert.ok(calls.includes('begin'));
  assert.ok(calls.includes('create function synthetic()'));
  assert.ok(calls.includes('commit'));
  const restoreCalls = [];
  const restoreDb = {
    query: async (sql) => {
      restoreCalls.push(sql);
      if (sql.includes('md5(replace(pg_get_functiondef')) return { rows: [{ absent: true, original: 'a567e385b73bf59ef71a9fc8d47597ad' }] };
      return { rows: [] };
    },
  };
  await restoreRecoveryGpsBatchFunction(restoreDb);
  assert.match(restoreCalls[0], /drop function if exists/);
  assert.ok(restoreCalls.some((sql) => sql.includes('md5(replace(pg_get_functiondef')));
});
