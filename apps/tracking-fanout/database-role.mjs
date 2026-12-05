// The fan-out login may execute only the two reviewed functions. It must not
// read tables, other functions, schemas or roles directly.
export async function fanoutDatabaseRoleAllowed(connection) {
  const { rows } = await connection.query(`
    with fanout as (
      select oid from pg_catalog.pg_roles
      where rolname = 'safebus_tracking_fanout'
        and rolname = current_user and rolname = session_user
        and rolcanlogin
        and not (rolsuper or rolinherit or rolcreaterole or rolcreatedb or rolreplication or rolbypassrls)
    ), allowed_functions as (
      select pg_catalog.to_regprocedure(
        'safebus_private.tracking_fanout_authorize(text, jsonb)') as authorize_oid,
        pg_catalog.to_regprocedure(
        'safebus_private.tracking_fanout_snapshot(text, jsonb)') as snapshot_oid
    ), user_schema as (
      select oid from pg_catalog.pg_namespace n
      where n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
    ), accessible_schema as (
      select s.oid from user_schema s, fanout r
      where pg_catalog.has_schema_privilege(r.oid, s.oid, 'USAGE')
    )
    select exists (
      select 1 from fanout r, allowed_functions f
      join pg_catalog.pg_proc a on a.oid = f.authorize_oid
      join pg_catalog.pg_proc s on s.oid = f.snapshot_oid
      where a.prosecdef and s.prosecdef
        and a.proowner <> r.oid and s.proowner <> r.oid
        and pg_catalog.has_schema_privilege(r.oid, a.pronamespace, 'USAGE')
        and pg_catalog.has_schema_privilege(r.oid, s.pronamespace, 'USAGE')
        and pg_catalog.has_function_privilege(r.oid, a.oid, 'EXECUTE')
        and pg_catalog.has_function_privilege(r.oid, s.oid, 'EXECUTE')
        and not pg_catalog.has_database_privilege(r.oid, current_database(), 'CREATE')
        and not exists (select 1 from pg_catalog.pg_auth_members m where m.member = r.oid)
        and not exists (
          select 1 from pg_catalog.aclexplode(coalesce(a.proacl, pg_catalog.acldefault('f', a.proowner))) x
          where x.privilege_type = 'EXECUTE'
            and (x.grantee not in (r.oid, a.proowner) or (x.grantee = r.oid and x.is_grantable))
        )
        and not exists (
          select 1 from pg_catalog.aclexplode(coalesce(s.proacl, pg_catalog.acldefault('f', s.proowner))) x
          where x.privilege_type = 'EXECUTE'
            and (x.grantee not in (r.oid, s.proowner) or (x.grantee = r.oid and x.is_grantable))
        )
        and not exists (
          select 1 from user_schema sch
          where pg_catalog.has_schema_privilege(r.oid, sch.oid, 'CREATE')
        )
        and not exists (
          select 1 from pg_catalog.pg_proc p join accessible_schema sch on sch.oid = p.pronamespace
          where p.oid not in (a.oid, s.oid)
            and pg_catalog.has_function_privilege(r.oid, p.oid, 'EXECUTE')
        )
        and not exists (
          select 1 from pg_catalog.pg_class c join accessible_schema sch on sch.oid = c.relnamespace
          where
            (c.relkind in ('r', 'p', 'v', 'm', 'f') and (
              pg_catalog.has_table_privilege(r.oid, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
              or pg_catalog.has_any_column_privilege(r.oid, c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
            ))
            or (case when c.relkind = 'S'
              then pg_catalog.has_sequence_privilege(r.oid, c.oid, 'USAGE, SELECT, UPDATE')
              else false end)
        )
    ) as allowed
  `);
  return rows[0]?.allowed === true;
}
