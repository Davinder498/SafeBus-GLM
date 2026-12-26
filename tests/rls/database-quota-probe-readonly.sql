begin transaction read only;
set local statement_timeout = '4s';
set local lock_timeout = '1s';
do $verify$
begin
  if exists (
    select 1 from pg_catalog.pg_roles r
    where r.rolname in ('anon', 'authenticated')
      and pg_catalog.has_function_privilege(r.oid, 'public.safebus_database_bytes()', 'execute')
  ) then
    raise exception 'Quota probe disclosed to client roles';
  end if;
end
$verify$;
set local role service_role;
do $verify$
begin
  if coalesce(public.safebus_database_bytes(), 0) <= 0 then
    raise exception 'Quota probe unavailable';
  end if;
end
$verify$;
rollback;
