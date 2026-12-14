import { neon } from "@neondatabase/serverless";
import { type Env, json, readBoundedText } from "./shared.js";
import { sandboxReceiptAcknowledgment } from "./jusspay-sandbox-receipt-model.js";

const ORDER = /^jbho_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EVENT = /^evt_[A-Za-z0-9_]+$/;
const PI = /^pi_[A-Za-z0-9_]+$/;
const encoder = new TextEncoder();
const hex = (bytes: Uint8Array) => [...bytes].map(x => x.toString(16).padStart(2, "0")).join("");

export async function handleJussPaySandboxReceipt(request: Request, env: Env, sqlFactory: typeof neon = neon): Promise<Response> {
  if (env.JBH_JUSSPAY_RECEIPTS_ENABLED !== "true") return json({ error: "not_found" }, 404);
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (!env.DATABASE_URL || !env.JBH_JUSSPAY_RECEIPT_SECRET || env.JBH_JUSSPAY_RECEIPT_SECRET.length < 32) {
    return json({ error: "not_configured" }, 503);
  }
  let raw: string;
  try { raw = await readBoundedText(request, 4096); } catch { return json({ error: "invalid_body" }, 400); }
  const signature = request.headers.get("x-jbh-jusspay-signature") || "";
  if (!/^[0-9a-f]{64}$/.test(signature)) return json({ error: "invalid_signature" }, 401);
  const key = await crypto.subtle.importKey("raw", encoder.encode(env.JBH_JUSSPAY_RECEIPT_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const valid = await crypto.subtle.verify("HMAC", key, Uint8Array.from(signature.match(/../g)!, x => parseInt(x, 16)), encoder.encode(raw));
  if (!valid) return json({ error: "invalid_signature" }, 401);
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return json({ error: "invalid_body" }, 400); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "invalid_body" }, 400);
  const b = body as Record<string, unknown>;
  if (Object.keys(b).sort().join(",") !== "eventId,livemode,orderId,paymentIntentId,state" ||
      b.livemode !== false || !["awaiting_owner_dispatch","refunded","partially_refunded","disputed"].includes(b.state as string) ||
      typeof b.orderId !== "string" || !ORDER.test(b.orderId) ||
      typeof b.eventId !== "string" || !EVENT.test(b.eventId) ||
      typeof b.paymentIntentId !== "string" || !PI.test(b.paymentIntentId)) {
    return json({ error: "invalid_receipt" }, 400);
  }
  const digest = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(raw))));
  try {
    const sql = sqlFactory(env.DATABASE_URL);
    if (b.state !== "awaiting_owner_dispatch") {
      const existingPaid = await sql`SELECT payment_intent_id FROM jusspay_sandbox_receipts WHERE order_id = ${b.orderId}`;
      if (existingPaid.length > 1) return json({ error: "receipt_storage_unavailable" }, 503);
      if (existingPaid.length && existingPaid[0].payment_intent_id !== b.paymentIntentId) return json({ error: "receipt_conflict" }, 409);
      const holds = await sql`
        INSERT INTO jusspay_sandbox_holds (order_id, event_id, payment_intent_id, reason)
        VALUES (${b.orderId}, ${b.eventId}, ${b.paymentIntentId}, ${b.state})
        ON CONFLICT (order_id) DO UPDATE SET
          event_id = EXCLUDED.event_id,
          reason = CASE
            WHEN jusspay_sandbox_holds.reason = 'disputed' OR EXCLUDED.reason = 'disputed' THEN 'disputed'
            WHEN jusspay_sandbox_holds.reason = 'refunded' OR EXCLUDED.reason = 'refunded' THEN 'refunded'
            ELSE 'partially_refunded'
          END
        WHERE jusspay_sandbox_holds.payment_intent_id = EXCLUDED.payment_intent_id
          AND jusspay_sandbox_holds.event_id <> EXCLUDED.event_id
          AND (SELECT COUNT(*) FROM jusspay_sandbox_holds h WHERE h.event_id = EXCLUDED.event_id AND h.order_id <> EXCLUDED.order_id) = 0
        RETURNING order_id, reason
      `;
      if (!holds.length) {
        const previous = await sql`
          SELECT order_id, event_id, payment_intent_id, reason
          FROM jusspay_sandbox_holds WHERE order_id = ${b.orderId} OR event_id = ${b.eventId}
        `;
        if (previous.length !== 1 || previous[0].order_id !== b.orderId ||
            previous[0].payment_intent_id !== b.paymentIntentId ||
            previous[0].event_id !== b.eventId) return json({ error: "receipt_conflict" }, 409);
      }
      await sql`
        UPDATE jusspay_sandbox_receipts SET state = 'hold'
        WHERE order_id = ${b.orderId} AND payment_intent_id = ${b.paymentIntentId}
      `;
      const current = await sql`SELECT payment_intent_id, reason FROM jusspay_sandbox_holds WHERE order_id = ${b.orderId}`;
      const reason = current[0]?.reason;
      // A concurrent stronger hold is safe; a different intent or weaker hold is not.
      const preservesHold = reason === "disputed" || reason === b.state ||
        (b.state === "partially_refunded" && reason === "refunded");
      if (current.length !== 1 || current[0]?.payment_intent_id !== b.paymentIntentId || !preservesHold) {
        return json({ error: "receipt_storage_unavailable" }, 503);
      }
      const ack = sandboxReceiptAcknowledgment(b, "hold", !holds.length);
      return ack ? json(ack) : json({ error: "receipt_storage_unavailable" }, 503);
    }
    const rows = await sql`
      INSERT INTO jusspay_sandbox_receipts (order_id, event_id, payment_intent_id, receipt_sha256)
      SELECT ${b.orderId}, ${b.eventId}, ${b.paymentIntentId}, ${digest}
      WHERE NOT EXISTS (SELECT 1 FROM jusspay_sandbox_holds WHERE order_id = ${b.orderId})
      ON CONFLICT DO NOTHING
      RETURNING order_id
    `;
    if (rows.length) {
      if (rows.length !== 1 || rows[0]?.order_id !== b.orderId) {
        return json({ error: "receipt_storage_unavailable" }, 503);
      }
      const ack = sandboxReceiptAcknowledgment(b, "awaiting_owner_review", false);
      return ack ? json(ack) : json({ error: "receipt_storage_unavailable" }, 503);
    }
    const held = await sql`SELECT payment_intent_id FROM jusspay_sandbox_holds WHERE order_id = ${b.orderId}`;
    if (held.length) {
      if (held.length !== 1) return json({ error: "receipt_storage_unavailable" }, 503);
      if (held[0].payment_intent_id !== b.paymentIntentId) return json({ error: "receipt_conflict" }, 409);
      const ack = sandboxReceiptAcknowledgment(b, "hold", true);
      return ack ? json(ack) : json({ error: "receipt_storage_unavailable" }, 503);
    }
    const existing = await sql`
      SELECT order_id, event_id, payment_intent_id, receipt_sha256, state
      FROM jusspay_sandbox_receipts WHERE order_id = ${b.orderId} OR event_id = ${b.eventId}
    `;
    if (existing.length !== 1 || existing[0].order_id !== b.orderId ||
        existing[0].event_id !== b.eventId || existing[0].payment_intent_id !== b.paymentIntentId ||
        existing[0].receipt_sha256 !== digest) return json({ error: "receipt_conflict" }, 409);
    const state = existing[0].state;
    if (state !== "hold" && state !== "awaiting_owner_review") {
      return json({ error: "receipt_storage_unavailable" }, 503);
    }
    const ack = sandboxReceiptAcknowledgment(b, state, true);
    return ack ? json(ack) : json({ error: "receipt_storage_unavailable" }, 503);
  } catch {
    return json({ error: "receipt_storage_unavailable" }, 503);
  }
}
