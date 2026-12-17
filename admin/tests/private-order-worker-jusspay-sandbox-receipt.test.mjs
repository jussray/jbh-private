import assert from "node:assert/strict";
import test from "node:test";
import { handleJussPaySandboxReceipt } from "../../.worker-test-dist/jusspay-sandbox-receipt.js";

const secret = "sandbox-receipt-fixture-" + "r".repeat(40);
const orderId = "jbho_11111111-1111-4111-8111-111111111111";
const paymentIntentId = "pi_test_1";
const baseEnv = {
  JBH_JUSSPAY_RECEIPTS_ENABLED: "true",
  DATABASE_URL: "postgres://sandbox-fixture.invalid/neondb",
  JBH_JUSSPAY_RECEIPT_SECRET: secret,
};

async function signedRequest(payload, signatureOverride) {
  const raw = JSON.stringify(payload);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = Buffer.from(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw))).toString("hex");
  return new Request("https://private.example/internal/jusspay/sandbox/paid-receipt", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-jbh-jusspay-signature": signatureOverride ?? mac,
    },
    body: raw,
  });
}

function fakeSql(responses) {
  const calls = [];
  const factory = (connectionString) => {
    assert.equal(connectionString, baseEnv.DATABASE_URL);
    return async (parts, ...values) => {
      calls.push({ query: parts.join(" $ "), values });
      if (!responses.length) throw new Error("unexpected_sql_call");
      return responses.shift();
    };
  };
  return { factory, calls };
}

async function sha256(raw) {
  return Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw))).toString("hex");
}

const paid = (eventId = "evt_paid_1") => ({
  eventId,
  livemode: false,
  orderId,
  paymentIntentId,
  state: "awaiting_owner_dispatch",
});

test("signed sandbox paid receipt writes first, then returns exact identity acknowledgment", async () => {
  const db = fakeSql([[{ order_id: orderId }]]);
  const response = await handleJussPaySandboxReceipt(await signedRequest(paid()), baseEnv, db.factory);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    schema: "jbh-private/jusspay-sandbox-receipt@v1",
    received: true,
    livemode: false,
    orderId,
    eventId: "evt_paid_1",
    paymentIntentId,
    state: "awaiting_owner_review",
    duplicate: false,
  });
  assert.equal(db.calls.length, 1);
  assert.match(db.calls[0].query, /INSERT INTO jusspay_sandbox_receipts/);
});

test("refund hold is persisted and acknowledged as hold before the caller can settle delivery", async () => {
  const db = fakeSql([
    [],
    [{ order_id: orderId, reason: "refunded" }],
    [],
    [{ payment_intent_id: paymentIntentId, reason: "refunded" }],
  ]);
  const payload = { ...paid("evt_refund_1"), state: "refunded" };
  const response = await handleJussPaySandboxReceipt(await signedRequest(payload), baseEnv, db.factory);
  assert.equal(response.status, 200);
  const ack = await response.json();
  assert.deepEqual(ack, {
    schema: "jbh-private/jusspay-sandbox-receipt@v1",
    received: true,
    livemode: false,
    orderId,
    eventId: "evt_refund_1",
    paymentIntentId,
    state: "hold",
    duplicate: false,
  });
  assert.equal(db.calls.length, 4);
  assert.match(db.calls[1].query, /INSERT INTO jusspay_sandbox_holds/);
  assert.match(db.calls[2].query, /UPDATE jusspay_sandbox_receipts SET state = 'hold'/);
});

test("idempotent paid replay returns duplicate true only when the stored digest and identity match", async () => {
  const payload = paid("evt_paid_replay");
  const raw = JSON.stringify(payload);
  const db = fakeSql([
    [],
    [],
    [{
      order_id: orderId,
      event_id: payload.eventId,
      payment_intent_id: paymentIntentId,
      receipt_sha256: await sha256(raw),
      state: "awaiting_owner_review",
    }],
  ]);
  const response = await handleJussPaySandboxReceipt(await signedRequest(payload), baseEnv, db.factory);
  assert.equal(response.status, 200);
  const ack = await response.json();
  assert.equal(ack.schema, "jbh-private/jusspay-sandbox-receipt@v1");
  assert.equal(ack.orderId, orderId);
  assert.equal(ack.eventId, payload.eventId);
  assert.equal(ack.paymentIntentId, paymentIntentId);
  assert.equal(ack.state, "awaiting_owner_review");
  assert.equal(ack.duplicate, true);
  assert.equal(db.calls.length, 3);
});

test("exact hold-event replay is acknowledged as a duplicate only after identity matches", async () => {
  const payload = { ...paid("evt_refund_replay"), state: "refunded" };
  const db = fakeSql([
    [],
    [],
    [{
      order_id: orderId,
      event_id: payload.eventId,
      payment_intent_id: paymentIntentId,
      reason: "refunded",
    }],
    [],
    [{ payment_intent_id: paymentIntentId, reason: "refunded" }],
  ]);
  const response = await handleJussPaySandboxReceipt(await signedRequest(payload), baseEnv, db.factory);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    schema: "jbh-private/jusspay-sandbox-receipt@v1",
    received: true,
    livemode: false,
    orderId,
    eventId: payload.eventId,
    paymentIntentId,
    state: "hold",
    duplicate: true,
  });
  assert.equal(db.calls.length, 5);
  assert.ok(db.calls[1].query.includes("jusspay_sandbox_holds.event_id <> EXCLUDED.event_id"));
});

test("invalid signature and live-mode payload never reach the database", async () => {
  const db = fakeSql([]);
  const invalidSignature = await handleJussPaySandboxReceipt(
    await signedRequest(paid(), "0".repeat(64)),
    baseEnv,
    db.factory,
  );
  assert.equal(invalidSignature.status, 401);

  const livePayload = await handleJussPaySandboxReceipt(
    await signedRequest({ ...paid("evt_live_wrong"), livemode: true }),
    baseEnv,
    db.factory,
  );
  assert.equal(livePayload.status, 400);
  assert.equal(db.calls.length, 0);
});

test("sandbox hold acknowledgment fails closed without a valid persisted hold readback", async () => {
  for (const current of [[], [{ reason: "unknown" }], [{ reason: "refunded" }, { reason: "disputed" }]]) {
    const db = fakeSql([
      [],
      [{ order_id: orderId, reason: "refunded" }],
      [],
      current,
    ]);
    const payload = { ...paid("evt_refund_missing_readback"), state: "refunded" };
    const response = await handleJussPaySandboxReceipt(await signedRequest(payload), baseEnv, db.factory);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "receipt_storage_unavailable" });
    assert.equal(db.calls.length, 4);
  }
});

test("sandbox hold readback must match payment identity and preserve hold severity", async () => {
  for (const [reason, intent, expected] of [
    ["partially_refunded", paymentIntentId, 503],
    ["refunded", "pi_other_fixture", 503],
    ["refunded", paymentIntentId, 200],
    ["disputed", paymentIntentId, 200],
  ]) {
    const db = fakeSql([
      [],
      [{ order_id: orderId, reason: "refunded" }],
      [],
      [{ payment_intent_id: intent, reason }],
    ]);
    const response = await handleJussPaySandboxReceipt(
      await signedRequest({ ...paid("evt_refund_readback_identity"), state: "refunded" }),
      baseEnv, db.factory,
    );
    assert.equal(response.status, expected);
    assert.equal(db.calls.length, 4);
  }
});

test("paid receipt replay rejects an unknown persisted state instead of acknowledging review", async () => {
  const payload = paid("evt_paid_unknown_state");
  for (const state of ["unknown", null, undefined]) {
    const db = fakeSql([
      [],
      [],
      [{
        order_id: orderId,
        event_id: payload.eventId,
        payment_intent_id: paymentIntentId,
        receipt_sha256: await sha256(JSON.stringify(payload)),
        state,
      }],
    ]);
    const response = await handleJussPaySandboxReceipt(await signedRequest(payload), baseEnv, db.factory);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "receipt_storage_unavailable" });
    assert.equal(db.calls.length, 3);
  }
});

test("paid replay fails closed for an invalid stored state despite matching identity and digest", async () => {
  const payload = paid("evt_paid_invalid_stored_state");
  const digest = await sha256(JSON.stringify(payload));
  for (const state of [null, "", "awaiting_owner_dispatch", "shipped"]) {
    const db = fakeSql([[], [], [{
      order_id: orderId,
      event_id: payload.eventId,
      payment_intent_id: paymentIntentId,
      receipt_sha256: digest,
      state,
    }]]);
    const response = await handleJussPaySandboxReceipt(await signedRequest(payload), baseEnv, db.factory);
    assert.equal(response.status, 503, String(state));
    assert.deepEqual(await response.json(), { error: "receipt_storage_unavailable" });
    assert.equal(db.calls.length, 3);
  }
});

test("sandbox hold readback enforces the full severity matrix for the same intent", async () => {
  const severity = ["partially_refunded", "refunded", "disputed"];
  for (const [requestedRank, requested] of severity.entries()) {
    for (const [storedRank, stored] of severity.entries()) {
      const db = fakeSql([[], [{ order_id: orderId, reason: requested }], [],
        [{ payment_intent_id: paymentIntentId, reason: stored }]]);
      const response = await handleJussPaySandboxReceipt(
        await signedRequest({ ...paid("evt_hold_matrix"), state: requested }), baseEnv, db.factory,
      );
      const result = await response.json();
      const label = `requested ${requested}; stored ${stored}`;
      assert.equal(response.status, storedRank >= requestedRank ? 200 : 503, label);
      if (storedRank >= requestedRank) {
        assert.equal(result.state, "hold", label);
        assert.equal(result.paymentIntentId, paymentIntentId, label);
      } else {
        assert.deepEqual(result, { error: "receipt_storage_unavailable" }, label);
      }
    }
  }
});

test("paid sandbox insert must return exactly the requested order before acknowledging", async () => {
  for (const rows of [
    [{ order_id: "jbho_22222222-2222-4222-8222-222222222222" }],
    [{ order_id: orderId }, { order_id: orderId }],
    [{}],
  ]) {
    const db = fakeSql([rows]);
    const response = await handleJussPaySandboxReceipt(await signedRequest(paid()), baseEnv, db.factory);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "receipt_storage_unavailable" });
    assert.equal(db.calls.length, 1);
  }
});


test("paid sandbox receipt cannot acknowledge an ambiguous hold lookup", async () => {
  const db = fakeSql([[], [
    { payment_intent_id: paymentIntentId },
    { payment_intent_id: paymentIntentId },
  ]]);
  const response = await handleJussPaySandboxReceipt(await signedRequest(paid()), baseEnv, db.factory);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "receipt_storage_unavailable" });
  assert.equal(db.calls.length, 2);
});

test("refund hold cannot proceed on ambiguous existing paid receipt identity", async () => {
  const db = fakeSql([[
    { payment_intent_id: paymentIntentId },
    { payment_intent_id: paymentIntentId },
  ]]);
  const response = await handleJussPaySandboxReceipt(
    await signedRequest({ ...paid("evt_ambiguous_paid"), state: "refunded" }), baseEnv, db.factory,
  );
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "receipt_storage_unavailable" });
  assert.equal(db.calls.length, 1);
});
