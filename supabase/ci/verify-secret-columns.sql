-- Migration 329: secrets are not read through a person's own session.
-- One statement; rolled back by the sentinel at its end.
DO $$
DECLARE
  u uuid := '00000000-0000-4000-8000-000000329001';
  a uuid; q text; n int;
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES (u, 'sc329@example.invalid');
  SELECT account_id INTO a FROM profiles WHERE user_id = u;
  INSERT INTO ai_configs (account_id, created_by, provider, model, api_key) VALUES (a, u, 'openai', 'm', 'enc');
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', u::text, true);
  SET LOCAL ROLE authenticated;
  FOREACH q IN ARRAY ARRAY[
    'SELECT api_key FROM ai_configs', 'SELECT embeddings_api_key FROM ai_configs', 'SELECT * FROM ai_configs',
    'SELECT key_hash FROM api_keys', 'SELECT secret FROM webhook_endpoints',
    format('INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (%L, ''https://x.example/'', ''a'', ''b'')', u),
    'UPDATE ai_configs SET api_key = ''x''', 'UPDATE ai_configs SET is_active = true', 'DELETE FROM ai_configs',
    format('INSERT INTO ai_configs (account_id, created_by, provider, model, api_key) VALUES (%L, %L, ''openai'', ''m'', ''x'')', a, u)
  ] LOOP
    BEGIN
      EXECUTE q;
      ASSERT false, 'allowed: ' || q;
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  END LOOP;
  SELECT count(*) INTO n FROM (SELECT provider, model, is_active, auto_reply_enabled FROM ai_configs) x;
  ASSERT n = 1, 'an admin no longer reads the settings';
  SELECT count(*) INTO n FROM (SELECT id, name, key_prefix, scopes, revoked_at FROM api_keys) x;
  SELECT count(*) INTO n FROM (SELECT id, url, events, is_active, api_key_id FROM webhook_endpoints) x;
  RESET ROLE;
  RAISE EXCEPTION 'sc329 rollback';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'sc329 rollback' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'secret columns: ok';
END $$;
