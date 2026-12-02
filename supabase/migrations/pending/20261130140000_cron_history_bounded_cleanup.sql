-- Stop growth of Supabase-owned cron.job_run_details without touching its
-- indexes or other jobs. This is a bounded, restartable deletion pass only;
-- it does not shrink the physical table. Reclaiming disk requires a separately
-- reviewed VACUUM FULL or pg_repack maintenance step.
set local lock_timeout = '2s';
set local statement_timeout = '10s';

do $guard$
declare
  v_command text;
begin
  if to_regclass('cron.job_run_details') is null
     or to_regclass('safebus_private.tracking_history_cursor') is null then
    raise exception 'Cron history cleanup baseline is absent.' using errcode = '55000';
  end if;
  select command into v_command
  from cron.job
  where jobname = 'safebus-tracking-invalidation-history'
    and active
    and schedule = '* * * * *';
  if v_command is null
     or md5(replace(v_command, chr(13), '')) not in
        ('0f85bbf8fef55dfcc525636c5a6634fc', 'b3af6d0df7a9ca40b8bfb025adadb7c8') then
    raise exception 'Cron history cleanup job differs from the reviewed baseline.'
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

do $schedule$
declare
  v_job_id bigint;
begin
  select jobid into strict v_job_id
  from cron.job
  where jobname = 'safebus-tracking-invalidation-history'
    and active
    and schedule = '* * * * *'
    and md5(replace(command, chr(13), '')) in
      ('0f85bbf8fef55dfcc525636c5a6634fc', 'b3af6d0df7a9ca40b8bfb025adadb7c8');

  perform cron.alter_job(
    v_job_id,
    schedule := '2 seconds',
    command := $job$
  set local statement_timeout = '2s';
  set local lock_timeout = '100ms';
  select safebus_private.prune_tracking_worker_history();
$job$
  );
end
$schedule$;
