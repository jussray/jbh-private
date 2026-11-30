const JWK = {"kty":"RSA","use":"sig","alg":"RS256","kid":"jbh-sandbox-2026-01","n":"yK___fQrjWjMZ6UfP9gcyHZ02W1Y3wLFwmAfiNw5-oi-90vpUOxSiagCMJxBoSxBBHpEi9cdgUmcxWP2gqzKKuPxssGX7pURVPoZU_eYn9v0x-hYV5KCehoEIIMFC0iaft1-kuprayJgSaZHX1oh-Or9uPE9sE9Wy_Lxv41bWr2P2M2rUpMeHfIJLya05OhNVjCPmlSRxiNj2qhcRipMCSXtgv5sPQzUyuRnyEOJDY9ZS4AoB-tanVQ9BBu3JImU-7bx3VFQL7Fh9qZuVeYPV_T1_fDWbczGD1BSMBm6SuC--3HywRmV0c0I40h7nwb1wEi6595KO6PVY2SXGbwp3w","e":"AQAB"};
const enc = new TextEncoder();
const json = (value, status = 200, cache = "no-store") => new Response(JSON.stringify(value), {
  status,
  headers: {
    "content-type": "application/json; charset=utf-8",
    "cache-control": cache,
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer"
  }
});
const b64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  .replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
const decodeBase64 = value => Uint8Array.from(atob(value), char => char.charCodeAt(0));

async function createDatabaseToken(env) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT", kid: JWK.kid })));
  const claims = b64url(enc.encode(JSON.stringify({
    role: "jbh_sandbox_api",
    sub: "jusspay-sandbox-receiver",
    aud: "jbh-sandbox-data-api",
    iat: now,
    exp: now + 120
  })));
  const signingInput = header + "." + claims;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    decodeBase64(env.JWT_PRIVATE_KEY_PKCS8),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(signingInput));
  return signingInput + "." + b64url(signature);
}

async function readBounded(request, maxBytes) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error("too_large");
  const raw = await request.text();
  if (enc.encode(raw).byteLength > maxBytes) throw new Error("too_large");
  return raw;
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;

    if (path === "/.well-known/jwks.json" && request.method === "GET") {
      return json({ keys: [JWK] }, 200, "public, max-age=300");
    }

    if (path === "/healthz" && request.method === "GET") {
      return json({
        service: "jbh-private-payment-control-sandbox",
        mode: "sandbox",
        enabled: env.JBH_JUSSPAY_RECEIPTS_ENABLED === "true",
        databaseConfigured: Boolean(env.NEON_DATA_API_URL && env.NEON_DATA_API_URL !== "pending"),
        signingConfigured: Boolean(env.JWT_PRIVATE_KEY_PKCS8 && env.JBH_JUSSPAY_RECEIPT_SECRET)
      });
    }

    if (path !== "/internal/jusspay/sandbox/paid-receipt") return json({ error: "not_found" }, 404);
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    if (env.JBH_JUSSPAY_RECEIPTS_ENABLED !== "true") return json({ error: "not_found" }, 404);
    if (!env.JBH_JUSSPAY_RECEIPT_SECRET || env.JBH_JUSSPAY_RECEIPT_SECRET.length < 32 ||
        !env.JWT_PRIVATE_KEY_PKCS8 || !env.NEON_DATA_API_URL || env.NEON_DATA_API_URL === "pending") {
      return json({ error: "not_configured" }, 503);
    }

    let raw;
    try {
      raw = await readBounded(request, 4096);
    } catch (error) {
      return json({ error: error.message === "too_large" ? "payload_too_large" : "invalid_body" }, error.message === "too_large" ? 413 : 400);
    }

    const signature = request.headers.get("x-jbh-jusspay-signature") || "";
    if (!/^[0-9a-f]{64}$/.test(signature)) return json({ error: "invalid_signature" }, 401);
    const hmacKey = await crypto.subtle.importKey(
      "raw",
      enc.encode(env.JBH_JUSSPAY_RECEIPT_SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );
    const valid = await crypto.subtle.verify(
      "HMAC",
      hmacKey,
      Uint8Array.from(signature.match(/../g), pair => parseInt(pair, 16)),
      enc.encode(raw)
    );
    if (!valid) return json({ error: "invalid_signature" }, 401);

    let body;
    try { body = JSON.parse(raw); } catch { return json({ error: "invalid_body" }, 400); }
    const keys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body).sort().join(",") : "";
    if (keys !== "eventId,livemode,orderId,paymentIntentId,state" ||
        body.livemode !== false ||
        !["awaiting_owner_dispatch", "refunded", "partially_refunded", "disputed"].includes(body.state) ||
        !/^jbho_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(body.orderId || "") ||
        !/^evt_[A-Za-z0-9_]+$/.test(body.eventId || "") ||
        !/^pi_[A-Za-z0-9_]+$/.test(body.paymentIntentId || "")) {
      return json({ error: "invalid_receipt" }, 400);
    }

    try {
      const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(raw)))]
        .map(byte => byte.toString(16).padStart(2, "0")).join("");
      let stage = "token";
      const token = await createDatabaseToken(env);
      stage = "data_api";
      const endpoint = env.NEON_DATA_API_URL.replace(/\/$/, "");
      const response = await fetch(endpoint + "/rpc/record_jusspay_sandbox_receipt", {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
          accept: "application/json"
        },
        body: JSON.stringify({
          p_order_id: body.orderId,
          p_event_id: body.eventId,
          p_payment_intent_id: body.paymentIntentId,
          p_state: body.state,
          p_receipt_sha256: digest
        })
      });
      if (!response.ok) return json({ error: "data_api_rejected", status: response.status, detail: (await response.text()).slice(0, 240) }, 503);
      const result = await response.json();
      if (result?.error === "receipt_conflict") return json({ error: "receipt_conflict" }, 409);
      if (result?.received !== true || !["awaiting_owner_review", "hold"].includes(result.state)) {
        return json({ error: "receipt_storage_unavailable" }, 503);
      }
      return json(result);
    } catch {
      return json({ error: "receiver_internal_error" }, 503);
    }
  }
};
