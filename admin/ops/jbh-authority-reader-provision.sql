\set ON_ERROR_STOP on
-- Run only as independent database owner on the independently selected authority DB.
-- Deliberately create NOLOGIN first; set credentials through an approved secret manager
-- or interactive psql \password, then enable LOGIN separately after validation.
BEGIN;
CREATE ROLE jbh_live_authority_ro NOLOGIN NOINHERIT
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
SELECT format('GRANT CONNECT ON DATABASE %I TO jbh_live_authority_ro',current_database()) \gexec
GRANT USAGE ON SCHEMA public TO jbh_live_authority_ro;
GRANT SELECT ON public.jbh_live_checkout_authority TO jbh_live_authority_ro;
COMMIT;
-- Do not broadly revoke PUBLIC privileges on a shared database.
-- If inherited privileges make the reader unsafe, stop and isolate the authority.
-- No approval rows are mutated here.
