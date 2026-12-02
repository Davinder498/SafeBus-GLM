-- Prepared forward change for the shared tracking fan-out. Install only through
-- the protected operational release. It adds no raw GPS history, no recipient
-- list and no client table access. One authorized state read serves every
-- guardian watching the same bus.
set local lock_timeout = '2s';
set local statement_timeout = '30s';

-- Dedicated server role. The login role and its password are provisioned
-- separately; this role can execute only the two functions below.
do $role$
begin
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'safebus_tracking_fanout') then
    create role safebus_tracking_fanout nologin noinherit;
  end if;
end
$role$;
-- Resolve a coordinate-free topic to the one active trip it represents.
-- Authorization is the existing guardian/assignment/session/MFA policy.
-- Requires 20261115121343_shared_bus_tracking_feed.sql (can_receive_bus_tracking).
create or replace function safebus_private.tracking_fanout_authorize(
  p_topic text, p_claims jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $authorize$
declare
  v_old_claims text := pg_catalog.current_setting('request.jwt.claims', true);
  v_old_claim text := pg_catalog.current_setting('request.jwt.claim', true);
  v_old_sub text := pg_catalog.current_setting('request.jwt.claim.sub', true);
  v_old_role text := pg_catalog.current_setting('request.jwt.claim.role', true);
  v_bus_number text;
begin
  if p_claims is null or pg_catalog.jsonb_typeof(p_claims) is distinct from 'object'
     or coalesce(p_claims->>'sub', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or coalesce(p_claims->>'role', '') is distinct from 'authenticated'
     or coalesce(p_claims->>'exp', '') !~ '^[0-9]{1,12}$'
     or (p_claims->>'exp')::bigint <= extract(epoch from pg_catalog.clock_timestamp()) then
    return null;
  end if;
  perform pg_catalog.set_config('request.jwt.claims', p_claims::text, true);
  perform pg_catalog.set_config('request.jwt.claim', p_claims::text, true);
  perform pg_catalog.set_config('request.jwt.claim.sub', p_claims->>'sub', true);
  perform pg_catalog.set_config('request.jwt.claim.role', 'authenticated', true);
  begin
    if safebus_private.can_receive_bus_tracking(p_topic) is not true then
      v_bus_number := null;
    else
      select b.bus_number into v_bus_number
      from public.driver_trips dt
      join public.buses b on b.id = dt.bus_id and b.tenant_id = dt.tenant_id
      where dt.status in ('active', 'paused')
        and p_topic = 'safebus:bus:' || pg_catalog.encode(pg_catalog.sha256(
          pg_catalog.convert_to(dt.id::text || ':safebus:bus:v1', 'UTF8')), 'hex')
      limit 1;
    end if;
  exception when others then
    v_bus_number := null;
  end;
  perform pg_catalog.set_config('request.jwt.claims', coalesce(v_old_claims, '{}'), true);
  perform pg_catalog.set_config('request.jwt.claim', coalesce(v_old_claim, '{}'), true);
  perform pg_catalog.set_config('request.jwt.claim.sub', coalesce(v_old_sub, ''), true);
  perform pg_catalog.set_config('request.jwt.claim.role', coalesce(v_old_role, ''), true);
  if v_bus_number is null then return null; end if;
  return pg_catalog.jsonb_build_object('busNumber', v_bus_number);
end
$authorize$;
revoke all on function safebus_private.tracking_fanout_authorize(text, jsonb)
  from public, anon, authenticated, service_role;

-- Authorized shared state. No student names, links, route geometry or history.
-- A stale, future or missing sample never becomes a fresh position.
create or replace function safebus_private.tracking_fanout_snapshot(
  p_topic text, p_claims jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $snapshot$
declare
  v_trip public.driver_trips;
  v_location public.driver_trip_current_locations;
  v_bus_number text;
  v_state text;
begin
  if safebus_private.tracking_fanout_authorize(p_topic, p_claims) is null then
    return null;
  end if;
  select dt.* into v_trip
  from public.driver_trips dt
  where dt.status in ('active', 'paused')
    and p_topic = 'safebus:bus:' || pg_catalog.encode(pg_catalog.sha256(
      pg_catalog.convert_to(dt.id::text || ':safebus:bus:v1', 'UTF8')), 'hex')
  limit 1;
  if not found then return null; end if;
  select b.bus_number into v_bus_number
  from public.buses b
  where b.id = v_trip.bus_id and b.tenant_id = v_trip.tenant_id;
  if v_bus_number is null then return null; end if;
  select c.* into v_location
  from public.driver_trip_current_locations c
  where c.driver_trip_id = v_trip.id and c.tenant_id = v_trip.tenant_id;
  if not found or v_location.recorded_at is null then
    v_state := 'missing';
  elsif v_location.recorded_at < pg_catalog.now() - interval '2 minutes' then
    v_state := 'stale';
  elsif v_location.recorded_at > pg_catalog.now() + interval '2 minutes' then
    v_state := 'invalid';
  else
    v_state := 'fresh';
  end if;
  return pg_catalog.jsonb_build_object(
    'topic', p_topic,
    'busNumber', v_bus_number,
    'tripStatus', v_trip.status,
    'version', greatest(
      coalesce((extract(epoch from v_location.updated_at) * 1000000)::bigint, 0),
      coalesce((extract(epoch from v_trip.updated_at) * 1000000)::bigint, 0),
      coalesce((extract(epoch from v_location.recorded_at) * 1000)::bigint, 0)
    ),
    'recordedAt', v_location.recorded_at,
    'latitude', case when v_state = 'fresh' then v_location.latitude end,
    'longitude', case when v_state = 'fresh' then v_location.longitude end,
    'accuracyM', case when v_state = 'fresh' then v_location.accuracy_m end,
    'locationState', v_state
  );
end
$snapshot$;
revoke all on function safebus_private.tracking_fanout_snapshot(text, jsonb)
  from public, anon, authenticated, service_role;

-- Coordinate-free wake-up only. Delivered after commit, coalesced by the service.
create or replace function safebus_private.notify_tracking_fanout()
returns trigger
language plpgsql
security definer
set search_path = ''
as $notify$
declare
  v_trip_id uuid;
begin
  if tg_table_name = 'driver_trip_current_locations' then
    v_trip_id := new.driver_trip_id;
  else
    v_trip_id := new.id;
  end if;
  if v_trip_id is not null then
    perform pg_catalog.pg_notify('safebus_tracking',
      'safebus:bus:' || pg_catalog.encode(pg_catalog.sha256(
        pg_catalog.convert_to(v_trip_id::text || ':safebus:bus:v1', 'UTF8')), 'hex'));
  end if;
  return null;
end
$notify$;
revoke all on function safebus_private.notify_tracking_fanout()
  from public, anon, authenticated, service_role;

drop trigger if exists notify_tracking_fanout_location on public.driver_trip_current_locations;
create trigger notify_tracking_fanout_location
  after insert or update of latitude, longitude, accuracy_m, recorded_at, updated_at
  on public.driver_trip_current_locations
  for each row execute function safebus_private.notify_tracking_fanout();

drop trigger if exists notify_tracking_fanout_trip on public.driver_trips;
create trigger notify_tracking_fanout_trip
  after update of status, bus_id, route_id, route_trip_pattern_id, updated_at
  on public.driver_trips
  for each row execute function safebus_private.notify_tracking_fanout();

grant usage on schema safebus_private to safebus_tracking_fanout;
grant execute on function safebus_private.tracking_fanout_authorize(text, jsonb)
  to safebus_tracking_fanout;
grant execute on function safebus_private.tracking_fanout_snapshot(text, jsonb)
  to safebus_tracking_fanout;
