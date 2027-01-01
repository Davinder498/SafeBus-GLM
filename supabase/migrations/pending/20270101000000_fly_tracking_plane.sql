-- Prepared forward change for the Fly tracking plane. Install only through the
-- protected operational release. Requires the reviewed live-delivery set
-- (safebus_private.live_trip_key and the current native ingest baseline).
-- It adds: post-commit publish metadata on the private batch ingest, and the
-- dedicated writer role grant for the Fly batch writer. No table access, no
-- new client-facing RPC, no change to the public driver RPC contract.
set local lock_timeout = '2s';
set local statement_timeout = '30s';

do $guard$
declare
  v_ingest text;
begin
  if to_regprocedure('public.ingest_driver_location_event(text,text,uuid,bigint,timestamptz,double precision,double precision,double precision,double precision,double precision,integer,text)') is null
     or to_regprocedure('safebus_private.live_trip_key(uuid)') is null then
    raise exception 'Reviewed tracking baseline missing.' using errcode='55000';
  end if;
  select p.prosrc into v_ingest from pg_catalog.pg_proc p
    where p.oid='public.ingest_driver_location_event(text,text,uuid,bigint,timestamptz,double precision,double precision,double precision,double precision,double precision,integer,text)'::regprocedure;
  if position('safebus_private.hash_driver_device_credential' in v_ingest)=0 then
    raise exception 'Native ingest baseline changed; review the publish lookup.' using errcode='55000';
  end if;
end
$guard$;

create or replace function safebus_private.ingest_verified_driver_location_batch(p_items jsonb)
returns jsonb
language plpgsql security definer set search_path = ''
as $batch$
declare
  item jsonb;
  claims jsonb;
  fix jsonb;
  result jsonb;
  publish jsonb;
  publish_ready boolean;
  items jsonb[];
  results jsonb[] := '{}'::jsonb[];
  old_claims text := pg_catalog.current_setting('request.jwt.claims',true);
  old_claim text := pg_catalog.current_setting('request.jwt.claim',true);
  old_sub text := pg_catalog.current_setting('request.jwt.claim.sub',true);
  old_role text := pg_catalog.current_setting('request.jwt.claim.role',true);
begin
  if pg_catalog.jsonb_typeof(p_items) is distinct from 'array'
     or pg_catalog.jsonb_array_length(p_items) not between 1 and 100
     or pg_catalog.pg_column_size(p_items) > 524288 then
    raise exception 'Invalid GPS batch' using errcode='22023';
  end if;
  if (select count(distinct e->'fix'->>'p_device_credential')
      from pg_catalog.jsonb_array_elements(p_items) e) <> pg_catalog.jsonb_array_length(p_items)
     or (select count(distinct e->>'id') from pg_catalog.jsonb_array_elements(p_items) e)
        <> pg_catalog.jsonb_array_length(p_items) then
    raise exception 'Duplicate or missing batch identity' using errcode='22023';
  end if;
  -- Consistent credential-hash order reduces cross-batch lock inversions.
  select pg_catalog.array_agg(e order by
    pg_catalog.sha256(pg_catalog.convert_to(e->'fix'->>'p_device_credential','UTF8')))
    into items from pg_catalog.jsonb_array_elements(p_items) e;
  -- Post-commit delivery metadata requires the reviewed live-delivery helpers.
  -- A deployment without them (including the embedded test fixture) simply
  -- gets no publish records; the commit contract itself is unchanged.
  publish_ready := pg_catalog.to_regprocedure('safebus_private.live_trip_key(uuid)') is not null
    and pg_catalog.to_regprocedure('safebus_private.hash_bus_tracking_token(text)') is not null
    and pg_catalog.to_regprocedure('safebus_private.hash_driver_device_credential(text)') is not null;
  begin
    foreach item in array items loop
      claims := item->'claims';
      fix := item->'fix';
      if pg_catalog.jsonb_typeof(claims) is distinct from 'object'
         or claims->>'role' is distinct from 'authenticated'
         or coalesce(claims->>'sub','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
         or coalesce(claims->>'session_id','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
         or coalesce(claims->>'aal','') not in ('aal1','aal2')
         or coalesce(claims->>'exp','') !~ '^[0-9]{1,12}$'
         or (claims->>'exp')::bigint <= extract(epoch from pg_catalog.clock_timestamp())
         or pg_catalog.jsonb_typeof(fix) is distinct from 'object' then
        results := pg_catalog.array_append(results,pg_catalog.jsonb_build_object('id',item->>'id','status',401));
        continue;
      end if;
      -- Override BOTH legacy and current GUCs; no identity bleed across items.
      perform pg_catalog.set_config('request.jwt.claims',claims::text,true);
      perform pg_catalog.set_config('request.jwt.claim',claims::text,true);
      perform pg_catalog.set_config('request.jwt.claim.sub',claims->>'sub',true);
      perform pg_catalog.set_config('request.jwt.claim.role','authenticated',true);
      result := public.ingest_driver_location_event(
        fix->>'p_tracking_token',fix->>'p_device_credential',
        (fix->>'p_event_id')::uuid,(fix->>'p_sequence')::bigint,
        (fix->>'p_recorded_at')::timestamptz,
        (fix->>'p_latitude')::double precision,(fix->>'p_longitude')::double precision,
        (fix->>'p_accuracy_m')::double precision,(fix->>'p_heading_deg')::double precision,
        (fix->>'p_speed_mps')::double precision,(fix->>'p_battery_percent')::integer,
        fix->>'p_connectivity');
      if publish_ready and result->>'accepted' = 'true' then
        -- Post-commit delivery metadata for the tracking plane. Same topic,
        -- version and freshness contract as tracking_fanout_snapshot, so the
        -- writer's publication and the gateway's snapshot never disagree.
        select pg_catalog.jsonb_build_object(
          'topic','safebus:bus:'||safebus_private.live_trip_key(dt.id),
          'busNumber',b.bus_number,
          'tripStatus',case when dt.status in ('active','paused') then dt.status::text else 'inactive' end,
          'version',greatest(
            coalesce((extract(epoch from loc.updated_at)*1000000)::bigint,0),
            coalesce((extract(epoch from dt.updated_at)*1000000)::bigint,0),
            coalesce((extract(epoch from loc.recorded_at)*1000)::bigint,1)),
          'locationState',case when dt.status in ('active','paused')
            and loc.recorded_at >= pg_catalog.now()-interval '2 minutes'
            and loc.recorded_at <= pg_catalog.now()+interval '2 minutes' then 'fresh' else 'stale' end)
        into publish
        from public.bus_tracking_sessions s
        join public.driver_tracking_devices d on d.id=s.device_id
        join public.driver_trips dt on dt.id=s.driver_trip_id
        join public.buses b on b.id=dt.bus_id and b.tenant_id=dt.tenant_id
        left join public.driver_trip_current_locations loc on loc.driver_trip_id=dt.id
          and loc.tenant_id=dt.tenant_id and loc.driver_id=dt.driver_id
          and loc.bus_id=dt.bus_id and loc.route_id=dt.route_id
        where s.session_token_hash=safebus_private.hash_bus_tracking_token(fix->>'p_tracking_token')
          and d.credential_hash=safebus_private.hash_driver_device_credential(fix->>'p_device_credential');
        if publish is not null and publish->>'busNumber' is not null then
          result := result||pg_catalog.jsonb_build_object('publish',publish);
        end if;
      end if;
      results := pg_catalog.array_append(results,pg_catalog.jsonb_build_object('id',item->>'id','status',200,'body',result));
    end loop;
  exception when insufficient_privilege then
    -- PostgreSQL reverted all writes and claim changes from this attempt.
    -- Retry singleton batches in the same lock order to isolate the denial.
    -- Any other error must abort the transaction and prevent acknowledgements.
    if pg_catalog.cardinality(items) = 1 then
      return pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('id',item->>'id','status',403));
    end if;
    results := '{}'::jsonb[];
    foreach item in array items loop
      result := safebus_private.ingest_verified_driver_location_batch(pg_catalog.jsonb_build_array(item));
      results := pg_catalog.array_append(results,result->0);
    end loop;
  end;
  perform pg_catalog.set_config('request.jwt.claims',coalesce(old_claims,''),true);
  perform pg_catalog.set_config('request.jwt.claim',coalesce(old_claim,''),true);
  perform pg_catalog.set_config('request.jwt.claim.sub',coalesce(old_sub,''),true);
  perform pg_catalog.set_config('request.jwt.claim.role',coalesce(old_role,''),true);
  return pg_catalog.to_jsonb(results);
end
$batch$;
revoke all on function safebus_private.ingest_verified_driver_location_batch(jsonb)
from public,anon,authenticated,service_role;

-- Dedicated Fly batch writer role. The login, password and DSN are provisioned
-- separately through the protected credential workflow, exactly like the
-- tracking fan-out role. The role executes only the wrapper above.
do $role$
begin
  if not exists (select 1 from pg_catalog.pg_roles where rolname='safebus_gps_receiver') then
    create role safebus_gps_receiver nologin noinherit;
  end if;
end
$role$;
revoke all on schema public from safebus_gps_receiver;
grant usage on schema safebus_private to safebus_gps_receiver;
grant execute on function safebus_private.ingest_verified_driver_location_batch(jsonb)
  to safebus_gps_receiver;
