-- Sandbox-only RPC used by the isolated jbh-private-payment-control-sandbox Worker.
-- Prerequisites: create the jbh_sandbox_api read/write role and enable Neon Data API
-- with an external JWT provider before applying this migration. The custom JWT role
-- is granted to the Data API authenticator, never inherited by ordinary app users.
--
-- Keep a durable event ledger: the one-row-per-order hold table is a current-state
-- projection and must not erase older Stripe event IDs when a later hold supersedes it.

DO $preflight$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.jusspay_sandbox_receipts r
    JOIN public.jusspay_sandbox_holds h USING (event_id)
  ) THEN
    RAISE EXCEPTION 'sandbox_receipt_event_id_collision';
  END IF;
END
$preflight$;

CREATE TABLE public.jusspay_sandbox_receipt_events (
  event_id text PRIMARY KEY CHECK (event_id ~ '^evt_[A-Za-z0-9_]+$'),
  order_id text NOT NULL CHECK (order_id ~ '^jbho_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  payment_intent_id text NOT NULL CHECK (payment_intent_id ~ '^pi_[A-Za-z0-9_]+$'),
  event_state text NOT NULL CHECK (event_state IN ('awaiting_owner_dispatch','partially_refunded','refunded','disputed')),
  -- Existing hold rows do not retain the original raw-body digest. NULL is used
  -- only for those backfilled legacy hold events; all new events require a digest.
  receipt_sha256 text CHECK (receipt_sha256 IS NULL OR receipt_sha256 ~ '^[a-f0-9]{64}$'),
  received_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX jusspay_sandbox_receipt_events_order_idx
  ON public.jusspay_sandbox_receipt_events(order_id);

INSERT INTO public.jusspay_sandbox_receipt_events
  (event_id, order_id, payment_intent_id, event_state, receipt_sha256)
SELECT event_id, order_id, payment_intent_id, 'awaiting_owner_dispatch', receipt_sha256
FROM public.jusspay_sandbox_receipts;

INSERT INTO public.jusspay_sandbox_receipt_events
  (event_id, order_id, payment_intent_id, event_state, receipt_sha256)
SELECT event_id, order_id, payment_intent_id, reason, NULL
FROM public.jusspay_sandbox_holds;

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
  v_event public.jusspay_sandbox_receipt_events%ROWTYPE;
  v_receipt record;
  v_hold record;
  v_reason text;
BEGIN
  -- Serialize every transition for an order and every use of a Stripe event ID.
  -- This closes absent-row races and keeps event IDs unique across both ledgers.
  PERFORM pg_advisory_xact_lock(hashtextextended('jusspay-sandbox-order:' || p_order_id, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('jusspay-sandbox-event:' || p_event_id, 0));

  IF p_order_id !~ '^jbho_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     OR p_event_id !~ '^evt_[A-Za-z0-9_]+$'
     OR p_payment_intent_id !~ '^pi_[A-Za-z0-9_]+$'
     OR p_state NOT IN ('awaiting_owner_dispatch','partially_refunded','refunded','disputed')
     OR p_receipt_sha256 !~ '^[a-f0-9]{64}$' THEN
    RETURN jsonb_build_object('error', 'receipt_conflict');
  END IF;

  -- An event remains immutable and globally reserved after the order projection
  -- advances to a newer hold event.
  SELECT * INTO v_event
    FROM public.jusspay_sandbox_receipt_events
   WHERE event_id = p_event_id
   FOR UPDATE;
  IF FOUND THEN
    IF v_event.order_id IS DISTINCT FROM p_order_id
       OR v_event.payment_intent_id IS DISTINCT FROM p_payment_intent_id
       OR v_event.event_state IS DISTINCT FROM p_state
       OR (v_event.receipt_sha256 IS NOT NULL AND v_event.receipt_sha256 IS DISTINCT FROM p_receipt_sha256) THEN
      RETURN jsonb_build_object('error', 'receipt_conflict');
    END IF;

    SELECT payment_intent_id, reason INTO v_hold
      FROM public.jusspay_sandbox_holds
     WHERE order_id = p_order_id
     FOR UPDATE;
    IF FOUND THEN
      IF v_hold.payment_intent_id IS DISTINCT FROM p_payment_intent_id THEN
        RETURN jsonb_build_object('error', 'receipt_conflict');
      END IF;
      RETURN jsonb_build_object(
        'received', true, 'state', 'hold', 'reason', v_hold.reason, 'duplicate', true
      );
    END IF;

    SELECT payment_intent_id, state INTO v_receipt
      FROM public.jusspay_sandbox_receipts
     WHERE order_id = p_order_id
     FOR UPDATE;
    IF FOUND THEN
      IF v_receipt.payment_intent_id IS DISTINCT FROM p_payment_intent_id THEN
        RETURN jsonb_build_object('error', 'receipt_conflict');
      END IF;
      RETURN jsonb_build_object(
        'received', true,
        'state', CASE WHEN v_receipt.state = 'hold' THEN 'hold' ELSE 'awaiting_owner_review' END,
        'duplicate', true
      );
    END IF;
    RETURN jsonb_build_object('error', 'receipt_conflict');
  END IF;

  -- Fail closed if a legacy row was not captured by the migration backfill.
  IF EXISTS (SELECT 1 FROM public.jusspay_sandbox_receipts WHERE event_id = p_event_id)
     OR EXISTS (SELECT 1 FROM public.jusspay_sandbox_holds WHERE event_id = p_event_id) THEN
    RETURN jsonb_build_object('error', 'receipt_conflict');
  END IF;

  IF p_state = 'awaiting_owner_dispatch' THEN
    SELECT payment_intent_id, reason INTO v_hold
      FROM public.jusspay_sandbox_holds
     WHERE order_id = p_order_id
     FOR UPDATE;
    IF FOUND THEN
      IF v_hold.payment_intent_id IS DISTINCT FROM p_payment_intent_id THEN
        RETURN jsonb_build_object('error', 'receipt_conflict');
      END IF;
      INSERT INTO public.jusspay_sandbox_receipt_events
        (event_id, order_id, payment_intent_id, event_state, receipt_sha256)
      VALUES (p_event_id, p_order_id, p_payment_intent_id, p_state, p_receipt_sha256);
      RETURN jsonb_build_object(
        'received', true, 'state', 'hold', 'reason', v_hold.reason, 'duplicate', true
      );
    END IF;

    SELECT event_id, payment_intent_id INTO v_receipt
      FROM public.jusspay_sandbox_receipts
     WHERE order_id = p_order_id
     FOR UPDATE;
    IF FOUND THEN
      -- A different paid event for the same order is not silently rebound.
      RETURN jsonb_build_object('error', 'receipt_conflict');
    END IF;

    INSERT INTO public.jusspay_sandbox_receipt_events
      (event_id, order_id, payment_intent_id, event_state, receipt_sha256)
    VALUES (p_event_id, p_order_id, p_payment_intent_id, p_state, p_receipt_sha256);
    INSERT INTO public.jusspay_sandbox_receipts
      (order_id, event_id, payment_intent_id, receipt_sha256)
    VALUES (p_order_id, p_event_id, p_payment_intent_id, p_receipt_sha256);
    RETURN jsonb_build_object('received', true, 'state', 'awaiting_owner_review', 'duplicate', false);
  END IF;

  SELECT event_id, payment_intent_id, reason INTO v_hold
    FROM public.jusspay_sandbox_holds
   WHERE order_id = p_order_id
   FOR UPDATE;
  IF FOUND THEN
    IF v_hold.payment_intent_id IS DISTINCT FROM p_payment_intent_id THEN
      RETURN jsonb_build_object('error', 'receipt_conflict');
    END IF;
    v_reason := CASE
      WHEN v_hold.reason = 'disputed' OR p_state = 'disputed' THEN 'disputed'
      WHEN v_hold.reason = 'refunded' OR p_state = 'refunded' THEN 'refunded'
      ELSE 'partially_refunded'
    END;
    INSERT INTO public.jusspay_sandbox_receipt_events
      (event_id, order_id, payment_intent_id, event_state, receipt_sha256)
    VALUES (p_event_id, p_order_id, p_payment_intent_id, p_state, p_receipt_sha256);
    UPDATE public.jusspay_sandbox_holds
       SET event_id = p_event_id, reason = v_reason
     WHERE order_id = p_order_id;
    UPDATE public.jusspay_sandbox_receipts
       SET state = 'hold'
     WHERE order_id = p_order_id AND payment_intent_id = p_payment_intent_id;
    RETURN jsonb_build_object(
      'received', true, 'state', 'hold', 'reason', v_reason, 'duplicate', false
    );
  END IF;

  SELECT payment_intent_id INTO v_receipt
    FROM public.jusspay_sandbox_receipts
   WHERE order_id = p_order_id
   FOR UPDATE;
  IF FOUND AND v_receipt.payment_intent_id IS DISTINCT FROM p_payment_intent_id THEN
    RETURN jsonb_build_object('error', 'receipt_conflict');
  END IF;

  INSERT INTO public.jusspay_sandbox_receipt_events
    (event_id, order_id, payment_intent_id, event_state, receipt_sha256)
  VALUES (p_event_id, p_order_id, p_payment_intent_id, p_state, p_receipt_sha256);
  INSERT INTO public.jusspay_sandbox_holds
    (order_id, event_id, payment_intent_id, reason)
  VALUES (p_order_id, p_event_id, p_payment_intent_id, p_state);
  UPDATE public.jusspay_sandbox_receipts
     SET state = 'hold'
   WHERE order_id = p_order_id AND payment_intent_id = p_payment_intent_id;
  RETURN jsonb_build_object('received', true, 'state', 'hold', 'reason', p_state, 'duplicate', false);

EXCEPTION WHEN unique_violation THEN
  RETURN jsonb_build_object('error', 'receipt_conflict');
END;
$fn$;

REVOKE ALL ON FUNCTION public.record_jusspay_sandbox_receipt(text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON public.jusspay_sandbox_receipt_events FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO jbh_sandbox_api;
GRANT SELECT, INSERT ON public.jusspay_sandbox_receipt_events TO jbh_sandbox_api;
REVOKE jbh_sandbox_api FROM authenticated;
GRANT jbh_sandbox_api TO authenticator;
