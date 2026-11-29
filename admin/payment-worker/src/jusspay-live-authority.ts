import { neon } from "@neondatabase/serverless";
import type { Env } from "./shared";

// The independent database is read on every checkout probe; never cache approval.
export async function liveCheckoutAuthority(env: Env, coreReleaseSha: string): Promise<boolean> {
  const url = env.JBH_LIVE_AUTHORITY_DATABASE_URL;
  if (!url || url === env.DATABASE_URL || !/^[a-f0-9]{40}$/.test(coreReleaseSha) || !/^[a-f0-9]{40}$/.test(env.RELEASE_SHA||"")) return false;
  try {
    const sql = neon(url);
    const rows = await sql`
      SELECT approved AND emergency_clear AND expires_at > statement_timestamp()
        AND core_release_sha = ${coreReleaseSha}
        AND receiver_release_sha = ${env.RELEASE_SHA}
        AND NOT has_table_privilege(current_user,'public.jbh_live_checkout_authority','INSERT')
        AND NOT has_table_privilege(current_user,'public.jbh_live_checkout_authority','UPDATE')
        AND NOT has_table_privilege(current_user,'public.jbh_live_checkout_authority','DELETE')
        AND NOT has_table_privilege(current_user,'public.jbh_live_checkout_authority','TRUNCATE')
        AND NOT has_table_privilege(current_user,'public.jbh_live_checkout_authority','TRIGGER')
        AND NOT has_any_column_privilege(current_user,'public.jbh_live_checkout_authority','INSERT, UPDATE, REFERENCES')
        AND current_user = session_user
        -- A non-inheriting membership can still permit SET ROLE. Deny elevated
        -- memberships conservatively rather than relying on the current grants.
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_roles r
          WHERE (r.rolname=current_user OR pg_has_role(current_user,r.oid,'MEMBER'))
            AND (
              r.rolsuper OR r.rolcreaterole OR r.rolbypassrls
              OR has_table_privilege(r.oid,'public.jbh_live_checkout_authority','INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER')
              OR has_any_column_privilege(r.oid,'public.jbh_live_checkout_authority','INSERT, UPDATE, REFERENCES')
              OR has_schema_privilege(r.oid,'public','CREATE')
              OR r.oid=(SELECT relowner FROM pg_catalog.pg_class WHERE oid='public.jbh_live_checkout_authority'::regclass)
            )
        )
        AS allowed
      FROM public.jbh_live_checkout_authority WHERE singleton = true
    `;
    return rows.length === 1 && rows[0]?.allowed === true;
  } catch { return false; }
}
