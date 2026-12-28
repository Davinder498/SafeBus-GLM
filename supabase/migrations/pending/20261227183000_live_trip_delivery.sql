-- Forward-only live delivery. Requires the reviewed shared progress and
-- tracking_fanout functions. Never replay historical migrations on a live DB.
set local lock_timeout = '2s';
set local statement_timeout = '30s';


-- Fixed-format UUIDs and the version suffix are ASCII. Keep point lookups
-- indexed: never scan every historical trip for each GPS update.
create function safebus_private.live_trip_key(p_trip uuid) returns text language sql immutable strict parallel safe
set search_path = '' as $key$ select encode(sha256(convert_to(p_trip::text || ':safebus:bus:v1','UTF8')),'hex') $key$;
revoke all on function safebus_private.live_trip_key(uuid) from public, anon, authenticated, service_role;
create index live_tracking_trip_key on public.driver_trips (safebus_private.live_trip_key(id),tenant_id);

-- Preserve the visibility RPC's authorized rows, including inactive students.
-- Bind only the currently assigned trip, never a client-supplied bus number.
create function public.get_guardian_bus_visibility_v3()
returns table (
  student_id uuid,
  student_name text,
  student_grade text,
  assignment_state text,
  bus_number text,
  license_plate text,
  has_active_trip boolean,
  location_state text,
  latitude double precision,
  longitude double precision,
  location_recorded_at timestamptz,
  location_age_seconds bigint,
  eta_status text,
  eta_label text,
  student_trip_status text,
  pickup_event_time timestamptz,
  dropoff_event_time timestamptz,
  last_event_time timestamptz,
  tracking_topic text
)
language sql stable security definer set search_path = ''
as $visibility$
  select v.*, case when v.has_active_trip then (
    select 'safebus:bus:' || safebus_private.live_trip_key(dt.id)
    from public.student_bus_assignments sba
    join public.bus_route_assignments bra on bra.id=sba.bus_route_assignment_id
      and bra.tenant_id=sba.tenant_id and bra.route_trip_pattern_id=sba.route_trip_pattern_id
    join public.driver_trips dt on dt.bus_id=bra.bus_id and dt.route_id=bra.route_id
      and dt.route_trip_pattern_id=bra.route_trip_pattern_id and dt.tenant_id=bra.tenant_id
    join public.buses b on b.id=dt.bus_id and b.tenant_id=dt.tenant_id
    where sba.student_id=v.student_id and sba.tenant_id=safebus_private.current_tenant_id()
      and b.bus_number=v.bus_number and dt.status in ('active','paused')
      and sba.effective_from <= (now() at time zone 'America/Edmonton')::date
      and (sba.effective_to is null or sba.effective_to >= (now() at time zone 'America/Edmonton')::date)
      and (bra.effective_from is null or bra.effective_from <= (now() at time zone 'America/Edmonton')::date)
      and (bra.effective_to is null or bra.effective_to >= (now() at time zone 'America/Edmonton')::date)
      and sba.status='active' and bra.status='active'
      and safebus_private.can_receive_bus_tracking('safebus:bus:' || safebus_private.live_trip_key(dt.id)) is true
    order by (dt.status='active') desc,dt.started_at desc,dt.id limit 1
  ) end
  from public.get_guardian_bus_visibility_v2() v;
$visibility$;
revoke all on function public.get_guardian_bus_visibility_v3() from public,anon,authenticated,service_role;
grant execute on function public.get_guardian_bus_visibility_v3() to authenticated;

-- Extend the existing authorized fleet result; no widening of role or school access.
create function public.get_admin_live_fleet_tracking()
returns table (
  bus_label text,
  route_name text,
  driver_name text,
  trip_type text,
  status text,
  started_at timestamptz,
  latest_latitude double precision,
  latest_longitude double precision,
  latest_location_at timestamptz,
  speed_mps double precision,
  location_status text,
  issue_label text,
  next_stop_name text,
  eta_status text,
  eta_label text,
  eta_updated_at timestamptz,
  trip_id uuid
)
language sql security definer set search_path=''
as $fleet$
  select f.*,dt.id
  from public.get_admin_live_fleet_monitoring() f
  join public.buses b on b.bus_number=f.bus_label and b.tenant_id=safebus_private.current_tenant_id()
  join public.driver_trips dt on dt.bus_id=b.id and dt.tenant_id=b.tenant_id
    and dt.status::text=f.status and dt.started_at=f.started_at
    and dt.status in ('active','paused')
  where safebus_private.current_user_role()::text in ('tenant_admin','transportation_admin')
    and public.is_current_user_session_active() is true
    and safebus_private.has_verified_mfa() is true;
$fleet$;
revoke all on function public.get_admin_live_fleet_tracking() from public,anon,authenticated,service_role;
grant execute on function public.get_admin_live_fleet_tracking() to authenticated;

-- Refuse to combine live progress with a different route or stop revision.
-- The trip-specific digest binds ordering, geometry and schedules, not family data.
create function safebus_private.live_line_revision(p_trip public.driver_trips)
returns text language sql stable security invoker set search_path=''
as $revision$
  select encode(sha256(convert_to(jsonb_build_array(
    p_trip.id,p_trip.route_id,p_trip.route_trip_pattern_id,rtp.direction,
    (select path::text from public.route_shapes where id=p_trip.route_shape_id
       and tenant_id=p_trip.tenant_id and route_id=p_trip.route_id),
    (select jsonb_agg(jsonb_build_array(rs.id,rs.stop_name,rs.stop_order,
          rs.latitude,rs.longitude,rtss.planned_arrival_time) order by rs.stop_order,rs.id)
      from public.route_stops rs left join public.route_trip_stop_schedules rtss
        on rtss.route_trip_pattern_id=p_trip.route_trip_pattern_id
         and rtss.tenant_id=p_trip.tenant_id and rtss.route_id=p_trip.route_id
         and rtss.route_stop_id=rs.id
      where rs.route_id=p_trip.route_id and rs.tenant_id=p_trip.tenant_id and rs.status='active')
  )::text,'UTF8')),'hex')
  from public.route_trip_patterns rtp where rtp.id=p_trip.route_trip_pattern_id
    and rtp.route_id=p_trip.route_id and rtp.tenant_id=p_trip.tenant_id;
$revision$;
revoke all on function safebus_private.live_line_revision(public.driver_trips) from public,anon,authenticated,service_role;

create function public.get_guardian_live_lines(p_bus_number text)
returns jsonb language sql security definer set search_path=''
as $lines$
  select coalesce(jsonb_agg(line.value || jsonb_build_object(
      'lineRevision',safebus_private.live_line_revision(dt)) order by line.ord),'[]'::jsonb)
    from jsonb_array_elements(public.get_guardian_bus_service_lines(p_bus_number)) with ordinality line(value,ord)
    left join public.driver_trips dt on dt.tenant_id=safebus_private.current_tenant_id()
      and dt.status in ('active','paused')
      and 'safebus:bus:'||safebus_private.live_trip_key(dt.id)=line.value->>'trackingTopic'
      and safebus_private.can_receive_bus_tracking(line.value->>'trackingTopic') is true;
$lines$;
revoke all on function public.get_guardian_live_lines(text) from public,anon,authenticated,service_role;
grant execute on function public.get_guardian_live_lines(text) to authenticated;

-- Only output stop ordinals, service states and ETA numbers. Authorized client
-- metadata supplies display names, route geometry and private student assignments.
create function safebus_private.live_line_metrics(p_trip public.driver_trips, p_loc public.driver_trip_current_locations)
returns jsonb language plpgsql security invoker set search_path=''
as $progress$
declare
  v_tenant_id uuid := p_trip.tenant_id;
  v_service record;
  v_result jsonb;
begin
  select p_trip.route_id as route_id, p_trip.route_trip_pattern_id as route_trip_pattern_id,
    p_trip.route_shape_id as route_shape_id, p_trip.id as driver_trip_id,
    p_trip.driver_id as driver_id, p_trip.bus_id as bus_id, p_trip.status as trip_status,
    pattern.direction, 'fresh'::text as location_state,
    p_loc.latitude as raw_latitude, p_loc.longitude as raw_longitude,
    p_loc.accuracy_m as accuracy_m, p_loc.speed_mps as speed_mps,
    p_loc.recorded_at as raw_recorded_at
    into v_service from public.route_trip_patterns pattern
    where pattern.id=p_trip.route_trip_pattern_id and pattern.tenant_id=v_tenant_id
      and pattern.route_id=p_trip.route_id and pattern.status='active';
  if not found then return null; end if;
  with ordered_stops as (
      select
        rs.id,
        rs.stop_name,
        rs.stop_order,
        rs.latitude::double precision as latitude,
        rs.longitude::double precision as longitude,
        rtss.planned_arrival_time,
        (row_number() over (
          order by
            case when v_service.direction = 'forward' then rs.stop_order end asc,
            case when v_service.direction = 'reverse' then rs.stop_order end desc,
            rs.id
        ) - 1)::integer as display_index,
        count(*) over ()::integer as stop_count
      from public.route_stops rs
      left join public.route_trip_stop_schedules rtss
        on rtss.route_trip_pattern_id = v_service.route_trip_pattern_id
        and rtss.route_stop_id = rs.id
        and rtss.tenant_id = v_tenant_id
        and rtss.route_id = v_service.route_id
      where rs.tenant_id = v_tenant_id
        and rs.route_id = v_service.route_id
        and rs.status = 'active'
    ), shape_context as (
      select route_shape.path
      from public.route_shapes route_shape
      where route_shape.id = v_service.route_shape_id
        and route_shape.tenant_id = v_tenant_id
        and route_shape.route_id = v_service.route_id
      limit 1
    ), shared_progress as materialized (
      select safebus_private.shared_live_bus_progress(
        v_tenant_id, to_jsonb(v_service),
        coalesce((select jsonb_agg(jsonb_build_object(
          'id', os.id, 'stop_name', os.stop_name, 'stop_order', os.stop_order,
          'latitude', os.latitude, 'longitude', os.longitude,
          'planned_arrival_time', os.planned_arrival_time,
          'display_index', os.display_index, 'stop_count', os.stop_count
        ) order by os.display_index) from ordered_stops os), '[]'::jsonb),
        (select sc.path::text from shape_context sc)
      ) as data

  )
  select jsonb_build_object(
    'revision',safebus_private.live_line_revision(p_trip),
    'position', cached.data->'display_position', 'source', cached.data->'progress_source',
    'stops', coalesce((select jsonb_agg(jsonb_build_object(
      'order',os.stop_order,'serviceState',metric.service_state,
      'etaStatus',metric.eta_status,'etaMinMinutes',metric.eta_min_minutes)
      order by os.display_index)
      from ordered_stops os join lateral jsonb_to_recordset(cached.data->'stops') as metric(
        id uuid, service_state text, eta_status text, eta_min_minutes integer
      ) on metric.id=os.id),'[]'::jsonb)
  ) into v_result from shared_progress cached;
  return v_result;
end;
$progress$;
revoke all on function safebus_private.live_line_metrics(public.driver_trips, public.driver_trip_current_locations)
  from public, anon, authenticated, service_role;

-- Only a server-verified, unexpired JWT may reach either path. School-scoped
-- accounts and platform administrators cannot subscribe to authority-wide GPS.
create or replace function safebus_private.live_admin_context(p_topic text, p_claims jsonb)
returns jsonb language plpgsql security definer set search_path = ''
as $scope$
declare
  v_old_claims text := pg_catalog.current_setting('request.jwt.claims', true);
  v_old_claim text := pg_catalog.current_setting('request.jwt.claim', true);
  v_old_sub text := pg_catalog.current_setting('request.jwt.claim.sub', true);
  v_old_role text := pg_catalog.current_setting('request.jwt.claim.role', true);
  v_tenant uuid;
  v_role text;
  v_result jsonb;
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
    v_tenant := safebus_private.current_tenant_id();
    v_role := safebus_private.current_user_role()::text;
    if p_topic='safebus:admin:'||v_tenant::text and auth.uid() is not null and v_tenant is not null and v_role is not null
    and v_role in ('tenant_admin','transportation_admin')
    and coalesce(public.is_current_user_session_active(),false)
    and coalesce(safebus_private.has_verified_mfa(),false) then
      v_result:=jsonb_build_object('allowed',true,'scope',v_tenant,'until',(extract(epoch from (select s.not_after from auth.sessions s
        where s.id=(p_claims->>'session_id')::uuid and s.user_id=(p_claims->>'sub')::uuid))));
    end if;
  exception when others then
    v_result:=null;
  end;
  perform pg_catalog.set_config('request.jwt.claims', coalesce(v_old_claims, '{}'), true);
  perform pg_catalog.set_config('request.jwt.claim', coalesce(v_old_claim, '{}'), true);
  perform pg_catalog.set_config('request.jwt.claim.sub', coalesce(v_old_sub, ''), true);
  perform pg_catalog.set_config('request.jwt.claim.role', coalesce(v_old_role, ''), true);
  return v_result;
end
$scope$;
revoke all on function safebus_private.live_admin_context(text,jsonb) from public,anon,authenticated,service_role;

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
  v_scope uuid;
  v_until timestamptz;
begin
  -- Server-only vector of independently verified viewers. Evaluate the current
  -- session, dates and student links for each, never trusting a neighbor's grant.
  if jsonb_typeof(p_claims->'viewers') = 'array' then
    if jsonb_array_length(p_claims->'viewers') not between 1 and 512
      or exists(select 1 from jsonb_array_elements(p_claims->'viewers') c(value)
                where c.value ? 'viewers') then return null; end if;
    return (select jsonb_build_object('allowed',
      jsonb_agg(safebus_private.tracking_fanout_authorize(p_topic, c.value) is not null order by c.ord))
      from jsonb_array_elements(p_claims->'viewers') with ordinality c(value,ord));
  end if;
  if p_topic like 'safebus:admin:%' then
    return safebus_private.live_admin_context(p_topic,p_claims);
  end if;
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
      select b.bus_number, dt.tenant_id into v_bus_number, v_scope
      from public.driver_trips dt
      join public.buses b on b.id = dt.bus_id and b.tenant_id = dt.tenant_id
      where dt.status in ('active', 'paused')
        and p_topic='safebus:bus:'||safebus_private.live_trip_key(dt.id)
      limit 1;
      -- Shorten an idle subscription at a session or family-link deadline,
      -- and re-evaluate date-based assignments at local midnight.
      select least(((now() at time zone 'America/Edmonton')::date + 1)::timestamp at time zone 'America/Edmonton',
        (select s.not_after from auth.sessions s where s.id=(p_claims->>'session_id')::uuid
          and s.user_id=(p_claims->>'sub')::uuid),
        (select min(sg.access_expires_at) from public.guardians g
          join public.student_guardians sg on sg.guardian_id=g.id and sg.tenant_id=g.tenant_id
          where g.profile_id=auth.uid() and g.tenant_id=v_scope and sg.status='active'
            and sg.access_expires_at>statement_timestamp()))
        into v_until;
    end if;
  exception when others then
    v_bus_number := null;
  end;
  perform pg_catalog.set_config('request.jwt.claims', coalesce(v_old_claims, '{}'), true);
  perform pg_catalog.set_config('request.jwt.claim', coalesce(v_old_claim, '{}'), true);
  perform pg_catalog.set_config('request.jwt.claim.sub', coalesce(v_old_sub, ''), true);
  perform pg_catalog.set_config('request.jwt.claim.role', coalesce(v_old_role, ''), true);
  if v_bus_number is null then return null; end if;
  return pg_catalog.jsonb_build_object('busNumber', v_bus_number,'scope',v_scope,'until',extract(epoch from v_until));
end
$authorize$;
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
  v_admin_scope uuid;
  v_result jsonb;
begin

  if p_topic like 'safebus:admin:%' then
    if p_topic !~ '^safebus:admin:[0-9a-f-]{36}:[0-9a-f]{64}(,[0-9a-f]{64}){0,127}$' then return null; end if;
    v_admin_scope := split_part(p_topic,':',3)::uuid;
    if safebus_private.live_admin_context('safebus:admin:'||v_admin_scope::text,p_claims) is null then
      return null;
    end if;
    select jsonb_build_object('fixes',coalesce(jsonb_agg(jsonb_build_object(
      'tripId',dt.id,'busNumber',b.bus_number,
      'tripStatus',case when dt.status in ('active','paused') then dt.status::text else 'inactive' end,
      'version', greatest((extract(epoch from loc.updated_at)*1000000)::bigint,
                          (extract(epoch from dt.updated_at)*1000000)::bigint,1),
      'recordedAt',loc.recorded_at,'locationState',checked.state,
      'latitude',case when checked.state='fresh' then loc.latitude end,
      'longitude',case when checked.state='fresh' then loc.longitude end,
      'speedMps',case when checked.state='fresh' then loc.speed_mps end,
      'accuracyM',case when checked.state='fresh' then loc.accuracy_m end
    )), '[]'::jsonb))
    into v_result from public.driver_trips dt
    join public.buses b on b.tenant_id=dt.tenant_id and b.id=dt.bus_id
    left join public.driver_trip_current_locations loc on loc.driver_trip_id=dt.id and loc.tenant_id=dt.tenant_id
      and loc.driver_id=dt.driver_id and loc.bus_id=dt.bus_id and loc.route_id=dt.route_id
    cross join lateral (select case
      when dt.status not in ('active','paused') then 'inactive'
      when loc.recorded_at is null then 'missing'
      when loc.latitude is null or loc.longitude is null or loc.latitude not between -90 and 90
        or loc.longitude not between -180 and 180 or loc.recorded_at>now()
        or (loc.accuracy_m is not null and loc.accuracy_m not between 0 and 250) then 'invalid'
      when loc.recorded_at<now()-interval '2 minutes' then 'stale'
      else 'fresh' end as state) checked
    where dt.tenant_id=v_admin_scope
      and (dt.status in ('active','paused') or dt.updated_at >= now()-interval '5 minutes')
      and safebus_private.live_trip_key(dt.id) = any(string_to_array(split_part(p_topic,':',4),','));
    return v_result;
  end if;

  if safebus_private.tracking_fanout_authorize(p_topic, p_claims) is null then
    return null;
  end if;
  select dt.* into v_trip
  from public.driver_trips dt
  where dt.status in ('active', 'paused')
    and p_topic='safebus:bus:'||safebus_private.live_trip_key(dt.id)
  limit 1;
  if not found then return null; end if;
  select b.bus_number into v_bus_number
  from public.buses b
  where b.id = v_trip.bus_id and b.tenant_id = v_trip.tenant_id;
  if v_bus_number is null then return null; end if;
  select c.* into v_location
  from public.driver_trip_current_locations c
  where c.driver_trip_id = v_trip.id and c.tenant_id = v_trip.tenant_id
    and c.bus_id=v_trip.bus_id and c.driver_id=v_trip.driver_id and c.route_id=v_trip.route_id;
  if not found or v_location.recorded_at is null then
    v_state := 'missing';
  elsif v_location.latitude is null or v_location.longitude is null
    or v_location.latitude not between -90 and 90 or v_location.longitude not between -180 and 180
    or v_location.recorded_at > now() or v_location.accuracy_m not between 0 and 250 then
    v_state:='invalid';
  elsif v_location.recorded_at < pg_catalog.now() - interval '2 minutes' then
    v_state := 'stale';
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
    'locationState', v_state,
    'progress', case when v_state='fresh' and v_trip.status='active'
      then safebus_private.live_line_metrics(v_trip,v_location) end
  );
end
$snapshot$;

-- Reuse the existing tracking-only owner and grants. The administrative feed
-- uses a separate namespace; it is never part of a guardian snapshot.
revoke all on function safebus_private.tracking_fanout_authorize(text,jsonb) from public,anon,authenticated,service_role;
revoke all on function safebus_private.tracking_fanout_snapshot(text,jsonb) from public,anon,authenticated,service_role;

-- PostgreSQL delivers NOTIFY only after COMMIT. Send opaque identifiers only.
create or replace function safebus_private.notify_tracking_fanout()
returns trigger
language plpgsql
security definer
set search_path = ''
as $notify$
declare
  v_trip_id uuid;
  v_scope uuid;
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
    v_scope := new.tenant_id;
    perform pg_catalog.pg_notify('safebus_admin_tracking',
      pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to('safebus:admin:'||v_scope::text,'UTF8')),'hex')
      || ':' || safebus_private.live_trip_key(v_trip_id));
  end if;
  return null;
end
$notify$;

-- Wake all service instances after changes which can invalidate cached grants.
-- No identity, student information or position is placed in the message.
-- The hint is only an eviction path, never an authorization decision.
create function safebus_private.live_access_changed()
returns trigger language plpgsql security definer set search_path=''
as $change$
declare
  previous jsonb;
  audience text;
begin
  if tg_op='INSERT' then
    if tg_table_name='user_sessions' and to_jsonb(new)->>'revoked_at' is null then return null; end if;
    if tg_table_name='mfa_factors' and to_jsonb(new)->>'status' is distinct from 'verified' then return null; end if;
    previous:=to_jsonb(new);
  else previous:=to_jsonb(old); end if;
  -- Ignore unrelated profile and fleet metadata writes, including sign-in telemetry.
  if tg_op='UPDATE' and not exists (
    select 1 from jsonb_each(to_jsonb(old)) item
    where item.key = any(array['role','status','tenant_id','school_id','profile_id','guardian_id',
      'access_expires_at','not_after','user_id','effective_from','effective_to','student_id','bus_id','route_id','direction',
      'route_trip_pattern_id','bus_route_assignment_id','revoked_at','deactivated_at'])
      and to_jsonb(new)->item.key is distinct from item.value
  ) then return null; end if;
  -- Never send an identity or an unhashed tenant key in a notification.
  audience:=case tg_table_name
    when 'sessions' then 'profile:'||(previous->>'user_id')
    when 'mfa_factors' then 'profile:'||(previous->>'user_id')
    when 'user_sessions' then 'profile:'||(previous->>'user_id')
    when 'profiles' then 'profile:'||(previous->>'id')
    when 'guardians' then 'profile:'||(previous->>'profile_id')
    when 'tenants' then 'tenant:'||(previous->>'id')
    else 'tenant:'||(previous->>'tenant_id') end;
  perform pg_catalog.pg_notify('safebus_tracking_acl',coalesce(
    encode(sha256(convert_to(audience,'UTF8')),'hex'),'recheck'));
  return null;
end
$change$;
revoke all on function safebus_private.live_access_changed() from public,anon,authenticated,service_role;

do $notify$
declare relation_name text;
begin
  -- GPS writes never execute a fleet-wide authorization-change trigger.
  foreach relation_name in array array[
    'profiles','guardians','students','student_guardians','student_bus_assignments',
    'bus_route_assignments','routes','route_trip_patterns','drivers','buses','tenants','user_sessions'
  ] loop
    if to_regclass('public.'||relation_name) is not null then
      execute format('create trigger live_access_control after %supdate or delete on public.%I
        for each row execute function safebus_private.live_access_changed()', case when relation_name='user_sessions' then 'insert or ' else '' end, relation_name);
    end if;
  end loop;
end
$notify$;

-- Required to revoke already-open, otherwise idle screens on provider changes.
-- Review provider-owned trigger privileges and authentication rollback separately.
-- Do not install only part of this transaction. Token refresh telemetry is excluded.
create trigger live_session_access after delete or update of not_after,user_id on auth.sessions
  for each row execute function safebus_private.live_access_changed();
create trigger live_factor_access after insert or delete or update of status,user_id on auth.mfa_factors
  for each row execute function safebus_private.live_access_changed();
