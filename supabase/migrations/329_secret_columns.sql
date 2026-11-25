-- 329: secrets are not read through a person's own database session.
--
-- The encrypted AI provider keys, the webhook signing secrets (both under the
-- app's ENCRYPTION_KEY) and the API key hashes could be selected, and the AI
-- settings rewritten, by any admin through PostgREST, past the routes that
-- hide and check them. Only the server reads or writes them now (column
-- grants, as whatsapp_config has). A column added to one of these tables later
-- needs its own GRANT SELECT.
--
-- Needs 030 and 315. Deploy the build first: the one before it reads the AI
-- keys as the admin. Re-run after a file that grants these tables. Safe to run
-- twice. supabase/ci/verify-secret-columns.sql asserts it.

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '329 must be applied by a superuser or BYPASSRLS role';
  END IF;
END $$;

DO $$
DECLARE r record; v_cols text;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('ai_configs', ARRAY['api_key', 'embeddings_api_key']),
    ('api_keys', ARRAY['key_hash']),
    ('webhook_endpoints', ARRAY['secret'])
  ) AS t(tbl, secret) LOOP
    SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum) INTO v_cols
      FROM pg_attribute a
     WHERE a.attrelid = ('public.' || r.tbl)::regclass AND a.attnum > 0 AND NOT a.attisdropped
       AND a.attname <> ALL (r.secret);
    EXECUTE format('REVOKE SELECT ON TABLE public.%I FROM anon, authenticated', r.tbl);
    EXECUTE format('GRANT SELECT (%s) ON TABLE public.%I TO authenticated', v_cols, r.tbl);
  END LOOP;
END $$;

REVOKE INSERT, UPDATE, DELETE ON TABLE public.ai_configs FROM anon, authenticated;

-- Push devices are registered by the server, for a session that still exists.
REVOKE INSERT ON TABLE public.push_subscriptions FROM anon, authenticated;

RESET lock_timeout;
