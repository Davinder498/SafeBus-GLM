-- Extend the installed bounded sweep to the active latest-position expiry job.
-- This changes only scheduler metadata retention, never the position table.
set local lock_timeout = '2s';
set local statement_timeout = '10s';

do $guard$
declare
  v_function oid := to_regprocedure('safebus_private.prune_tracking_worker_history()');
begin
  if to_regclass('cron.job_run_details') is null
     or to_regclass('safebus_private.tracking_history_cursor') is null
     or v_function is null
     or md5(replace(pg_get_functiondef(v_function), chr(13), ''))
       <> '1c8b68d575945525472e1f2e1581b8cd'
     or not exists (
       select 1 from pg_proc p where p.oid = v_function
       and pg_get_userbyid(p.proowner) = 'postgres'
       and coalesce(p.proacl, acldefault('f', p.proowner))::text[] = array['postgres=X/postgres']::text[]
     )
     or not exists (
       select 1 from cron.job
       where jobname = 'safebus-tracking-invalidation-history'
         and active and schedule = '2 seconds'
         and md5(replace(command, chr(13), '')) = 'acfa0dd28c7ca1c5115ca57e80c8ec53'
     )
     or not exists (
       select 1 from cron.job
       where jobname = 'safebus-expire-tracking-positions'
         and active and schedule = '* * * * *'
         and md5(replace(command, chr(13), '')) = '5ed244345ac5d75ce173d0d5134f383b'
     ) then
    raise exception 'Cron history retention baseline differs from the reviewed state.'
      using errcode = '55000';
  end if;
end
$guard$;

create or replace function safebus_private.prune_tracking_worker_history()
returns integer
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_deleted integer;
  v_last bigint;
  v_end bigint;
  v_next bigint;
  v_tracking_cutoff timestamptz := pg_catalog.statement_timestamp() - interval '48 hours';
  v_push_cutoff timestamptz := pg_catalog.statement_timestamp() - interval '7 days';
begin
  select last_runid, sweep_end into strict v_last, v_end
  from safebus_private.tracking_history_cursor where singleton for update;
  if v_last >= v_end then
    v_last := 0;
    select coalesce(max(runid), 0) into v_end from cron.job_run_details;
  end if;

  -- Materialize a small primary-key range before filtering job or age. The
  -- cursor advances over unrelated and recent rows too, so one busy or young
  -- run cannot stall the sweep. Keep this batch small enough to finish inside
  -- the job's short statement timeout on the bloated production table.
  with batch as materialized (
    select d.runid, d.jobid, d.end_time
    from cron.job_run_details d
    where d.runid > v_last and d.runid <= v_end
    order by d.runid
    limit 500
  ), removed as (
    delete from cron.job_run_details d
    using batch b
    where d.runid = b.runid
      and d.jobid = b.jobid
      and d.status in ('succeeded', 'failed')
      and d.end_time = b.end_time
      and (
        (
          b.end_time < v_tracking_cutoff
          and b.jobid in (
            select j.jobid
            from cron.job j
            where j.jobname in (
              'safebus-tracking-invalidation-dispatcher',
              'safebus-tracking-invalidation-history',
              'safebus-shared-tracking-00', 'safebus-shared-tracking-01',
              'safebus-shared-tracking-02', 'safebus-shared-tracking-03',
              'safebus-shared-tracking-04', 'safebus-shared-tracking-05',
              'safebus-shared-tracking-06', 'safebus-shared-tracking-07',
              'safebus-shared-tracking-08', 'safebus-shared-tracking-09',
              'safebus-shared-tracking-10', 'safebus-shared-tracking-11',
              'safebus-shared-tracking-12', 'safebus-shared-tracking-13',
              'safebus-shared-tracking-14', 'safebus-shared-tracking-15'
            )
            or (
              j.jobname = 'safebus-expire-tracking-positions'
              and j.active and j.schedule = '* * * * *'
              and md5(replace(j.command, chr(13), '')) =
                '5ed244345ac5d75ce173d0d5134f383b'
            )
          )
        )
        or (
          b.end_time < v_push_cutoff
          and b.jobid in (
            select j.jobid
            from cron.job j
            where j.jobname = 'safebus-push-notification-dispatcher'
          )
        )
      )
    returning d.runid
  )
  select (select count(*)::integer from removed), coalesce(max(b.runid), v_end)
  into v_deleted, v_next
  from batch b;

  update safebus_private.tracking_history_cursor
    set last_runid = v_next, sweep_end = v_end
    where singleton;
  return v_deleted;
end;
$function$;
revoke all on function safebus_private.prune_tracking_worker_history()
  from public, anon, authenticated, service_role;
