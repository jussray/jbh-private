\set ON_ERROR_STOP on
BEGIN READ ONLY;
SELECT approved, emergency_clear,
       COALESCE(expires_at > statement_timestamp(),false) AS unexpired,
       expires_at - statement_timestamp() AS time_left,
       current_user = session_user AS no_set_role,
       has_table_privilege(current_user,'public.jbh_live_checkout_authority','SELECT') AS can_read,
       has_table_privilege(current_user,'public.jbh_live_checkout_authority','INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER') AS can_write,
       has_any_column_privilege(current_user,'public.jbh_live_checkout_authority','INSERT, UPDATE, REFERENCES') AS can_write_columns,
       has_schema_privilege(current_user,'public','CREATE') AS can_create,
       has_database_privilege(current_user,current_database(),'CREATE') AS can_create_schema,
       EXISTS (
         SELECT 1 FROM pg_catalog.pg_roles r
         WHERE (r.rolname=current_user OR pg_has_role(current_user,r.oid,'MEMBER'))
           AND (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls
             OR has_table_privilege(r.oid,'public.jbh_live_checkout_authority','INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER')
             OR has_any_column_privilege(r.oid,'public.jbh_live_checkout_authority','INSERT, UPDATE, REFERENCES')
             OR has_schema_privilege(r.oid,'public','CREATE')
             OR has_database_privilege(r.oid,current_database(),'CREATE')
             OR r.oid=(SELECT relowner FROM pg_catalog.pg_class WHERE oid='public.jbh_live_checkout_authority'::regclass))
       ) AS unsafe_role,
       CASE WHEN NOT approved OR NOT emergency_clear OR expires_at IS NULL
                   OR expires_at <= statement_timestamp() THEN 'denied'
            WHEN expires_at <= statement_timestamp() + interval '4 hours' THEN 'expiring'
            ELSE 'active' END AS alert_state
FROM public.jbh_live_checkout_authority WHERE singleton = true;
ROLLBACK;
