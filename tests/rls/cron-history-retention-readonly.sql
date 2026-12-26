-- Aggregate-only, bounded. Sample heap pages rather than counting the full relation.
-- Results are diagnostics, not proof of disk headroom or authority to rewrite.
begin transaction read only;
set local statement_timeout = '5s';
set local lock_timeout = '1s';

select pg_database_size(current_database()) as database_bytes,
  pg_total_relation_size('cron.job_run_details') as cron_total_bytes,
  pg_relation_size('cron.job_run_details') as cron_heap_bytes,
  pg_indexes_size('cron.job_run_details') as cron_index_bytes;

select jobid, jobname, schedule, active,
  md5(replace(command, chr(13), '')) as command_md5
from cron.job
where jobname in (
  'safebus-tracking-invalidation-history',
  'safebus-expire-tracking-positions',
  'safebus-push-notification-dispatcher'
)
order by jobname;

select md5(replace(pg_get_functiondef(p.oid), chr(13), '')) as function_md5,
  pg_get_userbyid(p.proowner) as owner,
  coalesce(p.proacl, acldefault('f', p.proowner))::text[] as acl
from pg_proc p
where p.oid = to_regprocedure('safebus_private.prune_tracking_worker_history()');

select last_runid, sweep_end from safebus_private.tracking_history_cursor
where singleton;

explain (format json)
select d.runid from cron.job_run_details d
where d.runid > 0 order by d.runid limit 500;
select pg_get_userbyid(relowner) as relation_owner,
       has_table_privilege(current_user, oid, 'MAINTAIN') as maintenance_privilege,
       reltuples::bigint as estimated_rows
from pg_catalog.pg_class where oid = 'cron.job_run_details'::regclass;

-- No messages, commands, credentials or application rows. Oldest observed is
-- a sample, not an assertion that no earlier history exists.
select case when j.jobname in (
         'safebus-tracking-invalidation-history',
         'safebus-expire-tracking-positions',
         'safebus-push-notification-dispatcher'
       ) then j.jobname else 'other' end as job_group,
       count(*) as sample_rows,
       count(*) filter (where d.end_time is null) as unfinished,
       count(*) filter (where d.end_time < now() - interval '48 hours') as over_48h,
       count(*) filter (where d.end_time < now() - interval '7 days') as over_7d,
       min(date_trunc('day', d.end_time)) as oldest_observed_day
from cron.job_run_details d tablesample system (0.5)
left join cron.job j using (jobid)
group by 1 order by 1;
rollback;
