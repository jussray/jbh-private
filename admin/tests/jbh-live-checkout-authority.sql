-- Disposable CI database only.
BEGIN;
DO $fixture$
BEGIN
  IF (SELECT count(*) FROM public.jbh_live_checkout_authority) <> 1 OR
     NOT EXISTS (SELECT 1 FROM public.jbh_live_checkout_authority WHERE singleton AND NOT approved AND NOT emergency_clear AND expires_at IS NULL AND core_release_sha IS NULL AND receiver_release_sha IS NULL) THEN
    RAISE EXCEPTION 'authority must seed exactly one denied row';
  END IF;
  BEGIN
    UPDATE public.jbh_live_checkout_authority SET core_release_sha='invalid';
    RAISE EXCEPTION 'invalid core SHA accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE public.jbh_live_checkout_authority SET receiver_release_sha='invalid';
    RAISE EXCEPTION 'invalid receiver SHA accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE public.jbh_live_checkout_authority SET approved=true;
    RAISE EXCEPTION 'incomplete approval accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END
$fixture$;
CREATE ROLE receipt_authority_fixture_reader NOLOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB NOBYPASSRLS;
GRANT USAGE ON SCHEMA public TO receipt_authority_fixture_reader;
GRANT SELECT ON public.jbh_live_checkout_authority TO receipt_authority_fixture_reader;
SET LOCAL ROLE receipt_authority_fixture_reader;
DO $fixture$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.jbh_live_checkout_authority WHERE NOT approved) THEN
    RAISE EXCEPTION 'reader cannot read denied authority';
  END IF;
  BEGIN
    UPDATE public.jbh_live_checkout_authority SET approved=true;
    RAISE EXCEPTION 'reader has unauthorized write access';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$fixture$;
RESET ROLE;
ROLLBACK;
