// The fan-out login may execute only the two reviewed functions. It must not
// read tables, other functions, schemas or roles directly.
export function fanoutDatabaseRoleAllowed(connection) {
  return roleAllowed(connection, false);
}

// Only the private fixed-statement gateway may accept the owner's provider
// baseline. Never use this exception for a direct relay, a pooled admin or
// a similarly named schema. An upgrade or effective ACL change needs review.
export function gatewayDatabaseRoleAllowed(connection) {
  return roleAllowed(connection, true);
}

// The session pooler can silently drop startup options other than search_path.
// Set safeguards with ordinary SQL after the authenticated TLS connection.
// A check in a separate query verifies the settings took effect, not just
// that SET returned successfully. No tracking SQL runs before this check.
export async function initializeGatewaySession(connection) {
  await connection.query('set default_transaction_read_only=on');
  await connection.query('set search_path=pg_catalog');
  await connection.query('set statement_timeout=2200');
  return gatewaySessionAllowed(connection);
}

export async function gatewaySessionAllowed(connection) {
  const { rows } = await connection.query(`
    select pg_catalog.current_setting('default_transaction_read_only')='on'
      and pg_catalog.current_setting('transaction_read_only')='on'
      and pg_catalog.current_setting('search_path')='pg_catalog'
      and exists(select from pg_catalog.pg_settings where name='statement_timeout'
        and setting='2200' and unit='ms') as allowed
  `);
  return rows[0]?.allowed === true;
}

export async function initializeGatewayConnection(connection) {
  if (!(await initializeGatewaySession(connection))) return false;
  return gatewayDatabaseRoleAllowed(connection);
}

async function roleAllowed(connection, isolated) {
  const { rows } = await connection.query(
    `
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
    ), provider as (
      select n.oid, e.oid as extension_id, n.nspowner as owner
      from pg_catalog.pg_namespace n
      join pg_catalog.pg_extension e on e.extnamespace=pg_catalog.to_regnamespace('extensions')
      where $1::boolean and n.nspname='net' and e.extname='pg_net' and e.extversion='0.20.4'
        and pg_catalog.pg_get_userbyid(n.nspowner)='supabase_admin' and e.extowner=n.nspowner
        and exists(select from pg_catalog.aclexplode(n.nspacl) x where x.grantee=0
          and x.privilege_type='USAGE' and not x.is_grantable)
    ), approved_objects as (
      select d.objid, d.classid, n.owner
      from provider n join pg_catalog.pg_depend d on d.refobjid=n.extension_id
      where d.deptype='e' and d.refclassid='pg_catalog.pg_extension'::regclass
    ), managed_functions as (
      select p.oid
      from approved_objects x join pg_catalog.pg_proc p on p.oid=x.objid
      join provider n on p.pronamespace=n.oid
      where x.classid='pg_catalog.pg_proc'::regclass and p.proowner=x.owner
        and p.proacl is null and p.prokind='f'
        and p.proname || '(' || pg_catalog.oidvectortypes(p.proargtypes) || ')' in (
          '_await_response(bigint)', '_encode_url_with_params_array(text, text[])',
          '_http_collect_response(bigint, boolean)', '_urlencode_string(character varying)',
          'check_worker_is_up()', 'http_collect_response(bigint, boolean)',
          'http_delete(text, jsonb, jsonb, integer, jsonb)', 'wait_until_running()',
          'wake()', 'worker_restart()')
    ), managed_relations as (
      select c.oid from approved_objects x join pg_catalog.pg_class c on c.oid=x.objid
      join provider n on c.relnamespace=n.oid
      where x.classid='pg_catalog.pg_class'::regclass and c.relowner=x.owner
        and ((c.relkind='r' and c.relname in ('http_request_queue','_http_response'))
          or (c.relkind='S' and c.relname='http_request_queue_id_seq'))
        and not exists(select from pg_catalog.aclexplode(c.relacl) a, fanout r
          where a.grantee=r.oid or (a.grantee=0 and a.is_grantable))
        and not exists(select from pg_catalog.pg_attribute a cross join lateral
          pg_catalog.aclexplode(a.attacl) acl, fanout r
          where a.attrelid=c.oid and acl.grantee in (0,r.oid))
        and (select count(*) from pg_catalog.aclexplode(c.relacl) a where a.grantee=0)
          = case when c.relkind='S' then 3 else 8 end
    )
    select exists (
      select 1 from fanout r, allowed_functions f
      join pg_catalog.pg_proc a on a.oid = f.authorize_oid
      join pg_catalog.pg_proc s on s.oid = f.snapshot_oid
      where a.prosecdef and s.prosecdef
        and (not $1 or (
          pg_catalog.current_setting('default_transaction_read_only')='on'
          and pg_catalog.current_setting('transaction_read_only')='on'
          and pg_catalog.current_setting('search_path')='pg_catalog'
          and not exists(select from pg_catalog.pg_namespace n cross join lateral
            pg_catalog.aclexplode(n.nspacl) x where n.nspname='net' and x.grantee=r.oid)
          and (
            not exists (
              select from accessible_schema sch join pg_catalog.pg_namespace n on n.oid=sch.oid
              where n.nspname='net'
            ) or (
              (select count(*) from managed_functions)=10
              and (select count(*) from managed_relations)=3
              and exists(select from provider n where pg_catalog.has_schema_privilege(r.oid,n.oid,'USAGE'))
            )
          )
        ))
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
          select 1 from pg_catalog.pg_namespace n where n.nspname !~ '^pg_'
            and n.nspname<>'information_schema' and n.nspname not in ('net','public','safebus_private')
            and pg_catalog.has_schema_privilege(r.oid,n.oid,'USAGE')
        )
        and not exists (
          select 1 from user_schema sch
          where pg_catalog.has_schema_privilege(r.oid, sch.oid, 'CREATE')
        )
        and not exists (
          select 1 from pg_catalog.pg_proc p join accessible_schema sch on sch.oid = p.pronamespace
          where p.oid not in (a.oid, s.oid)
            and pg_catalog.has_function_privilege(r.oid, p.oid, 'EXECUTE')
            and not exists(select from managed_functions f where f.oid=p.oid)
        )
        and not exists (
          select 1 from pg_catalog.pg_class c join accessible_schema sch on sch.oid = c.relnamespace
          where
            not exists(select from managed_relations t where t.oid=c.oid) and (
            (c.relkind in ('r', 'p', 'v', 'm', 'f') and (
              pg_catalog.has_table_privilege(r.oid, c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN')
              or pg_catalog.has_any_column_privilege(r.oid, c.oid, 'SELECT, INSERT, UPDATE, REFERENCES')
            ))
            or (case when c.relkind = 'S'
              then pg_catalog.has_sequence_privilege(r.oid, c.oid, 'USAGE, SELECT, UPDATE')
              else false end))
        )
    ) as allowed
  `,
    [isolated],
  );
  return rows[0]?.allowed === true;
}
