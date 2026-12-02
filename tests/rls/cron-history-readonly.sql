-- Read-only production diagnostic for cron.job_run_details growth and cleanup.
-- Run only through the protected read-only path. Every statement is bounded and
-- the transaction ends in ROLLBACK.
begin transaction read only;
set transaction isolation level repeatable read;
set local statement_timeout = '20s';
set local lock_timeout = '2s';

select
  pg_size_pretty(pg_total_relation_size('cron.job_run_details')) as total_size,
  pg_size_pretty(pg_relation_size('cron.job_run_details')) as heap_size,
  count(*) as total_rows,
  count(*) filter (where end_time is null) as running_rows,
  count(*) filter (where end_time >= now() - interval '48 hours') as recent_rows,
  count(*) filter (where end_time < now() - interval '48 hours') as old_rows,
  count(*) filter (where end_time < now() - interval '7 days') as old_7d_rows
from cron.job_run_details;

select
  j.jobid,
  j.jobname,
  j.schedule,
  j.active,
  count(d.runid) as total_rows,
  count(*) filter (where d.end_time is null) as running_rows,
  count(*) filter (where d.end_time >= now() - interval '48 hours') as recent_rows,
  count(*) filter (where d.end_time < now() - interval '48 hours') as old_rows,
  count(*) filter (where d.end_time < now() - interval '7 days') as old_7d_rows,
  min(d.end_time) as oldest_end,
  max(d.end_time) as newest_end
from cron.job j
left join cron.job_run_details d on d.jobid = j.jobid
group by j.jobid, j.jobname, j.schedule, j.active
order by old_rows desc, total_rows desc;

select
  date_trunc('hour', end_time) as hour,
  count(*) as completed_runs,
  count(*) / 3600.0 as rows_per_second
from cron.job_run_details
where end_time >= now() - interval '24 hours'
group by 1
order by 1;

select * from safebus_private.tracking_history_cursor;

select jobid, jobname, schedule, active,
  md5(replace(command, chr(13), '')) as command_md5,
  command
from cron.job
where jobname = 'safebus-tracking-invalidation-history';

select pg_get_functiondef(
  'safebus_private.prune_tracking_worker_history()'::regprocedure
) as cleanup_definition;

explain (format json)
select d.runid, d.jobid, d.end_time
from cron.job_run_details d
where d.runid > 0
order by d.runid
limit 500;

rollback;
