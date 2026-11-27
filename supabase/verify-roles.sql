-- What flpc_app and flpc_reader can do OUTSIDE schema flpc, and anything they
-- own or may create ANYWHERE, schema flpc included. The right answer is no rows. Run after supabase/flpc.sql (scripts/connect-supabase.ps1 does, and
-- stops if this returns anything).
--
-- Rights that every login has through PUBLIC (reading the system catalogs,
-- using schema public, calling functions that are open to everyone) are not
-- listed: they are the same for any role and give no table of another app.
-- What is listed: owning anything, membership of another role, a role
-- attribute, a table, column, sequence or schema right, a default right on
-- future objects, a foreign server, and any function outside flpc that runs
-- with its owner's rights and that the login may call (even when every login
-- may: in a shared project such a function is a way into another app).
with r as (select oid, rolname from pg_roles where rolname in ('flpc_app', 'flpc_reader'))
select r.rolname as role, 'attribute' as what, a.attr as detail
  from r join pg_roles p on p.oid = r.oid
  cross join lateral (values ('superuser', p.rolsuper), ('createrole', p.rolcreaterole), ('createdb', p.rolcreatedb),
                             ('replication', p.rolreplication), ('bypassrls', p.rolbypassrls)) a(attr, held)
 where a.held
union all
select r.rolname, 'member of', g.rolname
  from r join pg_auth_members m on m.member = r.oid join pg_roles g on g.oid = m.roleid
union all
select r.rolname, 'owns ' || case c.relkind when 'S' then 'sequence' when 'v' then 'view' else 'table' end, c.oid::regclass::text
  from r join pg_class c on c.relowner = r.oid
 -- Postgres keeps a table's long values in its own pg_toast storage, owned with the table: not counted.
 where c.relkind in ('r', 'p', 'v', 'm', 'S', 'f') and c.relnamespace <> 'pg_toast'::regnamespace
union all
select r.rolname, 'owns schema', n.nspname
  from r join pg_namespace n on n.nspowner = r.oid
union all
select r.rolname, 'owns function', p.oid::regprocedure::text
  from r join pg_proc p on p.proowner = r.oid
union all
select r.rolname, 'table right: ' || g.privilege_type, g.table_schema || '.' || g.table_name
  from r join information_schema.role_table_grants g on g.grantee = r.rolname
 where g.table_schema <> 'flpc'
union all
select r.rolname, 'can ' || pr.p || ' table', c.oid::regclass::text
  from r cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) pr(p)
  join pg_class c on c.relkind in ('r', 'p', 'v', 'm')
  join pg_namespace n on n.oid = c.relnamespace
 where n.nspname not in ('flpc', 'pg_catalog', 'information_schema') and n.nspname not like 'pg\_%'
   and has_table_privilege(r.oid, c.oid, pr.p)
union all
select r.rolname, 'can create in schema', n.nspname
  from r join pg_namespace n on n.nspname not like 'pg\_%'
 where has_schema_privilege(r.oid, n.oid, 'CREATE')
union all
select r.rolname, 'can use schema', n.nspname
  from r join pg_namespace n on n.nspname not in ('flpc', 'public', 'information_schema') and n.nspname not like 'pg\_%'
 where has_schema_privilege(r.oid, n.oid, 'USAGE')
   -- a schema open to every login is not this role's own right
   and not exists (select 1 from aclexplode(n.nspacl) a where a.grantee = 0 and a.privilege_type = 'USAGE')
union all
-- a right on single columns of another schema's table
select r.rolname, 'column right: ' || g.privilege_type, g.table_schema || '.' || g.table_name || '.' || g.column_name
  from r join information_schema.column_privileges g on g.grantee = r.rolname
 where g.table_schema <> 'flpc'
union all
-- rights it would be given on objects made later (default privileges), anywhere but flpc
select r.rolname, 'default right on future objects', coalesce(n.nspname, '(every schema)') || ': ' || a.privilege_type
  from r join pg_default_acl d on true
  cross join lateral aclexplode(d.defaclacl) a
  left join pg_namespace n on n.oid = d.defaclnamespace
 where a.grantee = r.oid and coalesce(n.nspname, '') <> 'flpc'
union all
-- a function elsewhere that runs with its OWNER's rights and that this login may call.
-- (A function that runs with the caller's rights gives the caller nothing new.) These
-- matter most for flpc_reader, which runs SQL written by a chatbot.
select r.rolname, 'can call a function that runs as its owner', p.oid::regprocedure::text
  from r join pg_proc p on p.prosecdef
  join pg_namespace n on n.oid = p.pronamespace
 where n.nspname not in ('flpc', 'pg_catalog', 'information_schema') and n.nspname not like 'pg\_%'
   and has_schema_privilege(r.oid, n.oid, 'USAGE') and has_function_privilege(r.oid, p.oid, 'EXECUTE')
union all
-- inside flpc: nothing that changes a table's shape or lets it run code
select r.rolname, 'can ' || pr.p || ' on flpc table', c.oid::regclass::text
  from r cross join (values ('TRUNCATE'), ('TRIGGER'), ('REFERENCES'), ('DELETE'), ('INSERT')) pr(p)
  join pg_class c on c.relnamespace = 'flpc'::regnamespace and c.relkind in ('r', 'p')
 where has_table_privilege(r.oid, c.oid, pr.p)
union all
select r.rolname, 'can use foreign server', s.srvname
  from r join pg_foreign_server s on has_server_privilege(r.oid, s.oid, 'USAGE')
union all
select r.rolname, 'owns large object', l.oid::text
  from r join pg_largeobject_metadata l on l.lomowner = r.oid
order by 1, 2, 3;
