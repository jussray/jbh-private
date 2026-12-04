export function liveReceiptSecret(env: {JBH_JUSSPAY_LIVE_RECEIPTS_ENABLED?:string;JBH_JUSSPAY_LIVE_RECEIPT_SECRET?:string;JBH_JUSSPAY_RECEIPT_SECRET?:string}):string|null {
  const key=env.JBH_JUSSPAY_LIVE_RECEIPT_SECRET;
  return env.JBH_JUSSPAY_LIVE_RECEIPTS_ENABLED==="true"&&typeof key==="string"&&key.length>=32&&key.length<=512&&key!==env.JBH_JUSSPAY_RECEIPT_SECRET?key:null;
}
const ORDER = /^jbho_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EVENT = /^evt_[A-Za-z0-9_]{1,180}$/;
const PI = /^pi_[A-Za-z0-9_]{1,180}$/;
const STATES = ["awaiting_owner_dispatch", "refunded", "partially_refunded", "disputed"] as const;
export type LiveReceipt = { eventId: string; livemode: true; orderId: string; paymentIntentId: string; state: typeof STATES[number] };
export function parseLiveReceipt(value: unknown): LiveReceipt | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const b = value as Record<string, unknown>;
  if (Object.keys(b).sort().join(",") !== "eventId,livemode,orderId,paymentIntentId,state" ||
      b["livemode"] !== true || typeof b["eventId"] !== "string" || !EVENT.test(b["eventId"]) ||
      typeof b["orderId"] !== "string" || !ORDER.test(b["orderId"]) ||
      typeof b["paymentIntentId"] !== "string" || !PI.test(b["paymentIntentId"]) ||
      !STATES.includes(b["state"] as LiveReceipt["state"])) return null;
  return {eventId:b["eventId"],livemode:true,orderId:b["orderId"],paymentIntentId:b["paymentIntentId"],state:b["state"] as LiveReceipt["state"]};
}
export async function verifyLiveReceiptSignature(raw: string, signature: string, secret: string): Promise<boolean> {
  if (secret.length < 32 || !/^[a-f0-9]{64}$/.test(signature)) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw",enc.encode(secret),{name:"HMAC",hash:"SHA-256"},false,["verify"]);
  return crypto.subtle.verify("HMAC",key,Uint8Array.from(signature.match(/../g)!,x=>parseInt(x,16)),enc.encode(raw));
}
export function liveReceiptAcknowledgment(receipt: LiveReceipt, result: {state:unknown;duplicate:unknown}) {
  if ((result.state !== "hold" && result.state !== "awaiting_owner_review") || typeof result.duplicate !== "boolean" ||
      (receipt.state !== "awaiting_owner_dispatch" && result.state !== "hold")) return null;
  return {schema:"jbh-private/jusspay-live-receipt@v1",received:true,livemode:true,orderId:receipt.orderId,eventId:receipt.eventId,state:result.state,duplicate:result.duplicate};
}

/** Domain-separated MAC over the exact readiness response bytes. */
export async function signReadinessResponse(raw: string, secret: string): Promise<string> {
  if (secret.length < 32 || secret.length > 512) throw new Error("invalid_readiness_key");
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw",enc.encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const mac = await crypto.subtle.sign("HMAC",key,enc.encode("jbh-readiness-response@v3\n"+raw));
  return Array.from(new Uint8Array(mac),x=>x.toString(16).padStart(2,"0")).join("");
}

export const READINESS_SCHEMA = "jbh-private/jusspay-live-readiness@v3" as const;
const RELEASE_SHA = /^[a-f0-9]{40}$/;
const NONCE_V4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export type ReadinessProbe = { schema: typeof READINESS_SCHEMA; coreReleaseSha: string; nonce: string };
/** Exact probe contract the JussPay core sends: three keys, nothing else. */
export function parseReadinessProbe(value: unknown): ReadinessProbe | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const b = value as Record<string, unknown>;
  if (Object.keys(b).length !== 3 || b["schema"] !== READINESS_SCHEMA ||
      typeof b["coreReleaseSha"] !== "string" || !RELEASE_SHA.test(b["coreReleaseSha"]) ||
      typeof b["nonce"] !== "string" || !NONCE_V4.test(b["nonce"])) return null;
  return {schema: READINESS_SCHEMA, coreReleaseSha: b["coreReleaseSha"], nonce: b["nonce"]};
}
/** The signed reply the core verifies byte-for-byte; key order is part of the MAC. */
export function buildReadinessResult(probe: ReadinessProbe, releaseSha: string | undefined) {
  return {schema: READINESS_SCHEMA, livemode: true as const, configured: true as const,
    checkoutAuthority: "approved-v3" as const, coreReleaseSha: probe.coreReleaseSha,
    nonce: probe.nonce, releaseSha};
}
