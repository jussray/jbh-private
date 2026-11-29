import { neon } from "@neondatabase/serverless";
import type { Env } from "./shared";

// The independent database is read on every checkout probe; never cache approval.
export async function liveCheckoutAuthority(env: Env): Promise<boolean> {
  const url = env.JBH_LIVE_AUTHORITY_DATABASE_URL;
  if (!url || url === env.DATABASE_URL) return false;
  try {
    const sql = neon(url);
    const rows = await sql`
      SELECT approved AND emergency_clear AND expires_at > statement_timestamp()
        AND NOT has_table_privilege(current_user,'public.jbh_live_checkout_authority','INSERT')
        AND NOT has_table_privilege(current_user,'public.jbh_live_checkout_authority','UPDATE')
        AND NOT has_table_privilege(current_user,'public.jbh_live_checkout_authority','DELETE')
        AND NOT has_table_privilege(current_user,'public.jbh_live_checkout_authority','TRUNCATE')
        AND NOT has_table_privilege(current_user,'public.jbh_live_checkout_authority','TRIGGER')
        AS allowed
      FROM public.jbh_live_checkout_authority WHERE singleton = true
    `;
    return rows.length === 1 && rows[0]?.allowed === true;
  } catch { return false; }
}
