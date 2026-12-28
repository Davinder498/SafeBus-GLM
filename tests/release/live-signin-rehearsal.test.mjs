import { PGlite } from '@electric-sql/pglite';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import assert from 'node:assert/strict';

// Run from the repository root. This is a throwaway, in-memory synthetic
// database, not an Auth service, hosted database, or real sign-in test.
test('live access hooks permit provider session and MFA changes and roll back cleanly in isolation', async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const sql = await readFile(
    'supabase/migrations/pending/20261227183000_live_trip_delivery.sql',
    'utf8',
  );
  const func = sql.match(
    /create function safebus_private\.live_access_changed\(\)[\s\S]*?\$change\$;/,
  )?.[0];
  const triggers = sql.match(
    /create trigger live_session_access[\s\S]*?live_access_changed\(\);\s*create trigger live_factor_access[\s\S]*?live_access_changed\(\);/,
  )?.[0];
  assert.ok(func && triggers, 'exact source trigger definitions');
  await db.exec(`create schema auth; create schema safebus_private;
    create role auth_provider nologin; create role installer nologin;
    create table auth.sessions(id uuid primary key, user_id uuid not null, not_after timestamptz, refreshed_at timestamptz);
    create table auth.mfa_factors(id uuid primary key, user_id uuid not null, status text);
    grant usage on schema auth to auth_provider,installer;
    grant select,insert,update,delete on auth.sessions,auth.mfa_factors to auth_provider;
    grant usage on schema safebus_private to installer;`);
  await db.exec(func);
  // Apply the same client execute restrictions as the pending migration.
  const revoke = sql.match(
    /revoke all on function [a-z_]+\.live_access_changed\(\) from public,anon,authenticated,service_role;/,
  )?.[0];
  assert.ok(revoke);
  await db.exec('create role anon; create role authenticated; create role service_role;' + revoke);
  await assert.rejects(
    db.exec('set role installer; ' + triggers),
    /permission denied|must be owner/i,
    'non-owner install denied without trigger privilege',
  );
  await db.exec('reset role');
  await db.exec('begin; ' + triggers + ' rollback');
  const before = await db.query(
    "select count(*)::int as n from pg_trigger where tgname in ('live_session_access','live_factor_access') and not tgisinternal",
  );
  assert.equal(before.rows[0].n, 0, 'rollback removes both triggers');
  await db.exec(triggers);
  const received = [];
  await db.listen('safebus_tracking_acl', (payload) => received.push(payload));
  assert.equal(
    (
      await db.query(
        "select has_function_privilege('auth_provider','safebus_private.live_access_changed()','EXECUTE') as direct",
      )
    ).rows[0].direct,
    false,
  );
  await db.exec('set role auth_provider');
  const uid = '00000000-0000-4000-8000-000000000001';
  const sid = '00000000-0000-4000-8000-000000000002';
  const fid = '00000000-0000-4000-8000-000000000003';
  await db.query("insert into auth.sessions values ($1,$2,now()+interval '1 hour',now())", [
    sid,
    uid,
  ]);
  assert.equal(received.length, 0, 'session insertion does not fire trigger');
  await db.query("update auth.sessions set refreshed_at=now()+interval '1 minute' where id=$1", [
    sid,
  ]);
  assert.equal(received.length, 0, 'routine refresh telemetry excluded');
  await db.query("update auth.sessions set not_after=now()+interval '30 minutes' where id=$1", [
    sid,
  ]);
  assert.equal(received.length, 1, 'session expiry change invalidates');
  await db.query("insert into auth.mfa_factors values($1,$2,'unverified')", [fid, uid]);
  assert.equal(received.length, 1, 'unverified enrollment does not invalidate');
  await db.query("update auth.mfa_factors set status='verified' where id=$1", [fid]);
  assert.equal(received.length, 2, 'factor verification invalidates');
  await db.query('delete from auth.mfa_factors where id=$1', [fid]);
  assert.equal(received.length, 3, 'factor removal invalidates');
  await db.query('delete from auth.sessions where id=$1', [sid]);
  assert.equal(received.length, 4, 'sign-out session deletion invalidates');
  assert.ok(
    received.every((payload) => /^[a-f0-9]{64}$/.test(payload)),
    'hints are opaque',
  );
  await db.exec('reset role');
});
