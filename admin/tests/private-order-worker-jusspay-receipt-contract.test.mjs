import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const index = readFileSync(new URL("../payment-worker/src/index.ts", import.meta.url), "utf8");
const shared = readFileSync(new URL("../payment-worker/src/shared.ts", import.meta.url), "utf8");
const receipt = readFileSync(new URL("../payment-worker/src/jusspay-sandbox-receipt.ts", import.meta.url), "utf8");
import { sandboxReceiptAcknowledgment } from "../../.worker-test-dist/jusspay-sandbox-receipt-model.js";

test("sandbox JussPay receipt integration preserves the existing private routes", () => {
  assert.match(index, /from "\.\/release-identity"/);
  assert.match(index, /pathname === "\/version"/);
  assert.match(index, /from "\.\/vendor-adapters"/);
  assert.match(index, /pathname === "\/api\/admin\/vendor-adapters"/);
  assert.match(index, /pathname === "\/webhooks\/shopify\/orders-paid"/);
  assert.match(index, /pathname === "\/internal\/jusspay\/sandbox\/paid-receipt"/);
});

test("private JussPay receipt is sandbox-only and fail-closed", () => {
  assert.match(shared, /JBH_JUSSPAY_RECEIPTS_ENABLED\?: string/);
  assert.match(shared, /JBH_JUSSPAY_RECEIPT_SECRET\?: string/);
  assert.match(receipt, /env\.JBH_JUSSPAY_RECEIPTS_ENABLED !== "true"/);
  assert.match(receipt, /b\.livemode !== false/);
  assert.match(receipt, /crypto\.subtle\.verify\(/);
});

test("sandbox receipt acknowledgment binds the exact event, order, payment intent and test mode", () => {
  const identity = {
    orderId: "jbho_11111111-1111-4111-8111-111111111111",
    eventId: "evt_fixture",
    paymentIntentId: "pi_fixture",
  };
  assert.deepEqual(sandboxReceiptAcknowledgment(identity, "awaiting_owner_review", false), {
    schema: "jbh-private/jusspay-sandbox-receipt@v1",
    received: true,
    livemode: false,
    ...identity,
    state: "awaiting_owner_review",
    duplicate: false,
  });
  assert.deepEqual(sandboxReceiptAcknowledgment(identity, "hold", true), {
    schema: "jbh-private/jusspay-sandbox-receipt@v1",
    received: true,
    livemode: false,
    ...identity,
    state: "hold",
    duplicate: true,
  });
  for (const bad of [
    [{ ...identity, orderId: "bad" }, "hold", false],
    [{ ...identity, eventId: "bad" }, "hold", false],
    [{ ...identity, paymentIntentId: "bad" }, "hold", false],
    [identity, "dispatched", false],
    [identity, "hold", "false"],
  ]) assert.equal(sandboxReceiptAcknowledgment(...bad), null);
});

test("private sandbox receiver emits a bound acknowledgment only after durable writes", () => {
  assert.match(receipt, /sandboxReceiptAcknowledgment\(b, "awaiting_owner_review", false\)/);
  assert.match(receipt, /sandboxReceiptAcknowledgment\(b, "hold", !holds\.length\)/);
  assert.match(receipt, /sandboxReceiptAcknowledgment\(b, state, true\)/);
});
