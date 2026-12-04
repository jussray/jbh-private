import assert from "node:assert/strict";
import test from "node:test";
import {
  READINESS_SCHEMA,
  buildReadinessResult,
  liveReceiptSecret,
  parseLiveReceipt,
  parseReadinessProbe,
  signReadinessResponse,
  verifyLiveReceiptSignature,
} from "../../.worker-test-dist/jusspay-live-receipt-model.js";

// Cross-side handshake contract. The "core" helpers below mirror, line for
// line, the JussPay core's private-receiver client at JussPay main
// 51e7cb925c78 (src/jbh-orders.mjs: signedPrivateRequest signs the exact raw
// body with plain HMAC-SHA256 hex in x-jbh-jusspay-signature;
// requireLivePrivateReceiverReady verifies the reply MAC over
// "jbh-readiness-response@v3\n" + exact reply bytes and requires the schema,
// livemode, configured, checkoutAuthority, coreReleaseSha echo, nonce echo
// and a 40-hex releaseSha). The receiver functions under test are the real
// ones compiled from admin/payment-worker/src/jusspay-live-receipt-model.ts.
// If either side's wire contract drifts, this suite is the receiver-side
// witness that fails.
const secret = "live-handshake-fixture-" + "a".repeat(40);
const wrongSecret = "live-handshake-wrong-" + "b".repeat(40);
const coreReleaseSha = "a".repeat(40);
const receiverReleaseSha = "b".repeat(40);
const enc = new TextEncoder();

async function coreSign(raw, key) {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return Buffer.from(await crypto.subtle.sign("HMAC", k, enc.encode(raw))).toString("hex");
}

// The core's acceptance decision for a readiness reply, exactly as coded.
async function coreAcceptsReadiness(raw, signature, key, sentProbe) {
  if (!/^[a-f0-9]{64}$/.test(signature || "")) return false;
  if (!(await verifyLiveReceiptSignature("jbh-readiness-response@v3\n" + raw, signature, key))) return false;
  let result;
  try { result = JSON.parse(raw); } catch { return false; }
  return result?.schema === READINESS_SCHEMA && result.livemode === true &&
    result.configured === true && result.checkoutAuthority === "approved-v3" &&
    result.coreReleaseSha === sentProbe.coreReleaseSha && result.nonce === sentProbe.nonce &&
    /^[a-f0-9]{40}$/.test(result.releaseSha || "");
}

function coreProbe(nonce = crypto.randomUUID()) {
  // Key order matches the core's JSON.stringify({schema, coreReleaseSha, nonce}).
  return { schema: READINESS_SCHEMA, coreReleaseSha, nonce };
}

test("valid core probe passes the receiver's signature and shape gates", async () => {
  const probe = coreProbe();
  const raw = JSON.stringify(probe);
  const signature = await coreSign(raw, secret);
  assert.equal(await verifyLiveReceiptSignature(raw, signature, secret), true);
  assert.deepEqual(parseReadinessProbe(JSON.parse(raw)), probe);
});

test("tampered probe body is rejected by the receiver", async () => {
  const raw = JSON.stringify(coreProbe());
  const signature = await coreSign(raw, secret);
  const tampered = raw.replace(coreReleaseSha, "c".repeat(40));
  assert.equal(await verifyLiveReceiptSignature(tampered, signature, secret), false);
});

test("wrong-secret signatures are rejected in both directions", async () => {
  const probe = coreProbe();
  const raw = JSON.stringify(probe);
  assert.equal(await verifyLiveReceiptSignature(raw, await coreSign(raw, wrongSecret), secret), false);
  const replyRaw = JSON.stringify(buildReadinessResult(probe, receiverReleaseSha));
  const wrongMac = await signReadinessResponse(replyRaw, wrongSecret);
  assert.equal(await coreAcceptsReadiness(replyRaw, wrongMac, secret, probe), false);
});

test("signed readiness reply passes the core's exact acceptance checks", async () => {
  const probe = coreProbe();
  const raw = JSON.stringify(buildReadinessResult(probe, receiverReleaseSha));
  const mac = await signReadinessResponse(raw, secret);
  assert.equal(await coreAcceptsReadiness(raw, mac, secret, probe), true);
});

test("replayed readiness reply is rejected: it answers a stale nonce", async () => {
  const firstProbe = coreProbe();
  const raw = JSON.stringify(buildReadinessResult(firstProbe, receiverReleaseSha));
  const mac = await signReadinessResponse(raw, secret);
  const nextProbe = coreProbe();
  assert.notEqual(nextProbe.nonce, firstProbe.nonce);
  assert.equal(await coreAcceptsReadiness(raw, mac, secret, nextProbe), false);
});

test("unsigned, malformed or downgraded readiness replies are rejected", async () => {
  const probe = coreProbe();
  const result = buildReadinessResult(probe, receiverReleaseSha);
  const raw = JSON.stringify(result);
  const mac = await signReadinessResponse(raw, secret);
  assert.equal(await coreAcceptsReadiness(raw, "", secret, probe), false);
  assert.equal(await coreAcceptsReadiness(raw, "0".repeat(64), secret, probe), false);
  // Re-serialized bytes are different bytes: the MAC binds the exact reply.
  const reserialized = JSON.stringify({ nonce: result.nonce, schema: result.schema, livemode: true, configured: true, checkoutAuthority: "approved-v3", coreReleaseSha, releaseSha: receiverReleaseSha });
  assert.equal(await coreAcceptsReadiness(reserialized, mac, secret, probe), false);
  // A v2 downgrade never satisfies the v3 contract, even correctly MACed as v3.
  const downgraded = JSON.stringify({ ...result, schema: "jbh-private/jusspay-live-readiness@v2", checkoutAuthority: "approved-v2" });
  assert.equal(await coreAcceptsReadiness(downgraded, await signReadinessResponse(downgraded, secret), secret, probe), false);
});

test("probe shape is exact: extra keys, bad nonce and bad SHA are refused", () => {
  const probe = coreProbe();
  assert.equal(parseReadinessProbe({ ...probe, timestamp: 1 }), null);
  assert.equal(parseReadinessProbe({ schema: probe.schema, coreReleaseSha }), null);
  assert.equal(parseReadinessProbe({ ...probe, nonce: "11111111-1111-1111-8111-111111111111" }), null);
  assert.equal(parseReadinessProbe({ ...probe, nonce: "not-a-uuid" }), null);
  assert.equal(parseReadinessProbe({ ...probe, coreReleaseSha: "xyz" }), null);
  assert.equal(parseReadinessProbe({ ...probe, schema: "jbh-private/jusspay-live-readiness@v2" }), null);
  assert.equal(parseReadinessProbe([probe]), null);
  assert.equal(parseReadinessProbe(null), null);
});

test("live receipt round trip: the core's exact payload parses and verifies", async () => {
  // Key order matches the core's stored payload (src/jbh-orders.mjs).
  const payload = { eventId: "evt_handshake", livemode: true, orderId: "jbho_22222222-2222-4222-8222-222222222222", paymentIntentId: "pi_handshake", state: "awaiting_owner_dispatch" };
  const raw = JSON.stringify(payload);
  const signature = await coreSign(raw, secret);
  assert.equal(await verifyLiveReceiptSignature(raw, signature, secret), true);
  assert.deepEqual(parseLiveReceipt(JSON.parse(raw)), payload);
  // Tampering after signing (state flipped to a hold state) breaks the MAC.
  assert.equal(await verifyLiveReceiptSignature(raw.replace("awaiting_owner_dispatch", "refunded"), signature, secret), false);
  // A sandbox receipt is never a live receipt.
  assert.equal(parseLiveReceipt({ ...payload, livemode: false }), null);
});

test("missing, disabled or undersized secret fails closed before any acceptance", async () => {
  assert.equal(liveReceiptSecret({ JBH_JUSSPAY_LIVE_RECEIPTS_ENABLED: "true" }), null);
  assert.equal(liveReceiptSecret({ JBH_JUSSPAY_LIVE_RECEIPTS_ENABLED: "false", JBH_JUSSPAY_LIVE_RECEIPT_SECRET: secret }), null);
  assert.equal(liveReceiptSecret({ JBH_JUSSPAY_LIVE_RECEIPTS_ENABLED: "true", JBH_JUSSPAY_LIVE_RECEIPT_SECRET: "short" }), null);
  // The readiness signer itself refuses an unusable key instead of emitting
  // a reply the core would have to reject downstream.
  await assert.rejects(() => signReadinessResponse("{}", "short"), /invalid_readiness_key/);
});
