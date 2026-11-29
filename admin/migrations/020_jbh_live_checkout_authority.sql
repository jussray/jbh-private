-- Owner-controlled checkout state; separate from receipt storage and Worker versions.
-- Apply only through an explicitly authorized database administrator. No live approval is seeded.
BEGIN;
CREATE TABLE public.jbh_live_checkout_authority (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  approved boolean NOT NULL DEFAULT false,
  emergency_clear boolean NOT NULL DEFAULT false,
  expires_at timestamptz
);
INSERT INTO public.jbh_live_checkout_authority(singleton) VALUES (true);
REVOKE ALL ON public.jbh_live_checkout_authority FROM PUBLIC;
-- Separately provision a read-only non-owner role with SELECT only. Do not grant
-- INSERT, UPDATE, DELETE, TRUNCATE, ownership, or membership in a writer role.
COMMIT;
