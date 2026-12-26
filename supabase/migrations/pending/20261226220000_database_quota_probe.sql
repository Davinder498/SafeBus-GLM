-- Database allocation only. No table reads, caller input, or elevated privileges.
-- The hosted Free quota is billed separately; this is an early warning signal.
create function public.safebus_database_bytes()
returns bigint
language sql
stable
security invoker
set search_path = ''
as $probe$
  select pg_catalog.pg_database_size(pg_catalog.current_database())
$probe$;

revoke all on function public.safebus_database_bytes() from public, anon, authenticated, service_role;
grant execute on function public.safebus_database_bytes() to service_role;
