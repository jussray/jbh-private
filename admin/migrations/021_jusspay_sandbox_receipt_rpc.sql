-- Sandbox-only RPC used by the isolated jbh-private-payment-control-sandbox Worker.
-- Prerequisites: create the jbh_sandbox_api read/write role and enable Neon Data API
-- with an external JWT provider before applying this migration. The custom JWT role
-- is granted to the Data API authenticator, never inherited by ordinary app users.
CREATE OR REPLACE FUNCTION public.record_jusspay_sandbox_receipt(
  p_order_id text,
  p_event_id text,
  p_payment_intent_id text,
  p_state text,
  p_receipt_sha256 text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $fn$
DECLARE
  v_receipt record;
  v_hold record;
  v_rows integer;
  v_reason text;
BEGIN
  -- Serialize every transition for an order and every use of a Stripe event ID.
  -- This closes the absent-row race between first paid receipts and first holds,
  -- and prevents one event ID being accepted in both tables.
  PERFORM pg_advisory_xact_lock(hashtextextended('jusspay-sandbox-order:' || p_order_id, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('jusspay-sandbox-event:' || p_event_id, 0));

  IF p_state = 'awaiting_owner_dispatch' THEN
    -- Stripe event IDs are globally unique across the receipt and hold ledgers.
    SELECT order_id INTO v_receipt
      FROM jusspay_sandbox_holds
     WHERE event_id = p_event_id
     FOR UPDATE;
    IF FOUND THEN
      RETURN jsonb_build_object('error', 'receipt_conflict');
    END IF;

    SELECT order_id, payment_intent_id, reason
      INTO v_hold
      FROM jusspay_sandbox_holds
     WHERE order_id = p_order_id
     FOR UPDATE;
    IF FOUND THEN
      IF v_hold.payment_intent_id <> p_payment_intent_id THEN
        RETURN jsonb_build_object('error', 'receipt_conflict');
      END IF;
      RETURN jsonb_build_object(
        'received', true, 'state', 'hold', 'reason', v_hold.reason, 'duplicate', true
      );
    END IF;

    INSERT INTO jusspay_sandbox_receipts(order_id, event_id, payment_intent_id, receipt_sha256)
    VALUES (p_order_id, p_event_id, p_payment_intent_id, p_receipt_sha256)
    ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 1 THEN
      RETURN jsonb_build_object('received', true, 'state', 'awaiting_owner_review', 'duplicate', false);
    END IF;

    SELECT order_id, event_id, payment_intent_id, receipt_sha256, state
      INTO v_receipt
      FROM jusspay_sandbox_receipts
     WHERE order_id = p_order_id OR event_id = p_event_id
     FOR UPDATE;
    IF FOUND
       AND v_receipt.order_id = p_order_id
       AND v_receipt.event_id = p_event_id
       AND v_receipt.payment_intent_id = p_payment_intent_id
       AND v_receipt.receipt_sha256 = p_receipt_sha256 THEN
      RETURN jsonb_build_object('received', true, 'state', v_receipt.state, 'duplicate', true);
    END IF;
    RETURN jsonb_build_object('error', 'receipt_conflict');
  END IF;

  -- A hold event cannot reuse an event ID already recorded as a paid receipt.
  SELECT order_id INTO v_receipt
    FROM jusspay_sandbox_receipts
   WHERE event_id = p_event_id
   FOR UPDATE;
  IF FOUND THEN
    RETURN jsonb_build_object('error', 'receipt_conflict');
  END IF;

  SELECT order_id, event_id, payment_intent_id, reason
    INTO v_hold
    FROM jusspay_sandbox_holds
   WHERE order_id = p_order_id
   FOR UPDATE;
  IF FOUND THEN
    IF v_hold.payment_intent_id <> p_payment_intent_id THEN
      RETURN jsonb_build_object('error', 'receipt_conflict');
    END IF;
    SELECT order_id INTO v_receipt
      FROM jusspay_sandbox_holds
     WHERE event_id = p_event_id AND order_id <> p_order_id
     FOR UPDATE;
    IF FOUND THEN
      RETURN jsonb_build_object('error', 'receipt_conflict');
    END IF;
    v_reason := CASE
      WHEN v_hold.reason = 'disputed' OR p_state = 'disputed' THEN 'disputed'
      WHEN v_hold.reason = 'refunded' OR p_state = 'refunded' THEN 'refunded'
      ELSE 'partially_refunded'
    END;
    UPDATE jusspay_sandbox_holds
       SET event_id = p_event_id, reason = v_reason
     WHERE order_id = p_order_id;
    UPDATE jusspay_sandbox_receipts
       SET state = 'hold'
     WHERE order_id = p_order_id AND payment_intent_id = p_payment_intent_id;
    RETURN jsonb_build_object(
      'received', true, 'state', 'hold', 'reason', v_reason, 'duplicate', v_hold.event_id = p_event_id
    );
  END IF;

  SELECT order_id INTO v_receipt
    FROM jusspay_sandbox_holds
   WHERE event_id = p_event_id
   FOR UPDATE;
  IF FOUND THEN
    RETURN jsonb_build_object('error', 'receipt_conflict');
  END IF;

  SELECT payment_intent_id INTO v_receipt
    FROM jusspay_sandbox_receipts
   WHERE order_id = p_order_id
   FOR UPDATE;
  IF FOUND AND v_receipt.payment_intent_id <> p_payment_intent_id THEN
    RETURN jsonb_build_object('error', 'receipt_conflict');
  END IF;

  BEGIN
    INSERT INTO jusspay_sandbox_holds(order_id, event_id, payment_intent_id, reason)
    VALUES (p_order_id, p_event_id, p_payment_intent_id, p_state);
  EXCEPTION WHEN unique_violation THEN
    RETURN jsonb_build_object('error', 'receipt_conflict');
  END;

  UPDATE jusspay_sandbox_receipts
     SET state = 'hold'
   WHERE order_id = p_order_id AND payment_intent_id = p_payment_intent_id;
  RETURN jsonb_build_object('received', true, 'state', 'hold', 'reason', p_state, 'duplicate', false);
END;
$fn$;

REVOKE ALL ON FUNCTION public.record_jusspay_sandbox_receipt(text, text, text, text, text) FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO jbh_sandbox_api;
GRANT EXECUTE ON FUNCTION public.record_jusspay_sandbox_receipt(text, text, text, text, text) TO jbh_sandbox_api;
REVOKE jbh_sandbox_api FROM authenticated;
GRANT jbh_sandbox_api TO authenticator;
