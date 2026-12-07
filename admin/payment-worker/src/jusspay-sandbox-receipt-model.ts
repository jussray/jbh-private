const ORDER = /^jbho_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const EVENT = /^evt_[A-Za-z0-9_]+$/;
const PAYMENT_INTENT = /^pi_[A-Za-z0-9_]+$/;

export function sandboxReceiptAcknowledgment(
  receipt: { orderId: unknown; eventId: unknown; paymentIntentId: unknown },
  state: unknown,
  duplicate: unknown,
) {
  if (
    typeof receipt.orderId !== "string" || !ORDER.test(receipt.orderId) ||
    typeof receipt.eventId !== "string" || !EVENT.test(receipt.eventId) ||
    typeof receipt.paymentIntentId !== "string" || !PAYMENT_INTENT.test(receipt.paymentIntentId) ||
    (state !== "awaiting_owner_review" && state !== "hold") ||
    typeof duplicate !== "boolean"
  ) return null;

  return {
    schema: "jbh-private/jusspay-sandbox-receipt@v1",
    received: true,
    livemode: false,
    orderId: receipt.orderId,
    eventId: receipt.eventId,
    paymentIntentId: receipt.paymentIntentId,
    state,
    duplicate,
  };
}
