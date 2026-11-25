-- Migration 322: whatsapp_config is written by the server only.
-- One statement; rolled back by the sentinel at its end.
DO $$
DECLARE
  u_owner uuid := '00000000-0000-4000-8000-000000322001';
  u_admin uuid := '00000000-0000-4000-8000-000000322002';
  u_other uuid := '00000000-0000-4000-8000-000000322003';
  u_agent uuid := '00000000-0000-4000-8000-000000322004';
  a uuid; w1 uuid; w2 uuid; wp uuid; n int; q text; c text;
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES (u_owner, 'wc322-owner@example.invalid'),
    (u_admin, 'wc322-admin@example.invalid'), (u_other, 'wc322-other@example.invalid'),
    (u_agent, 'wc322-agent@example.invalid');
  SELECT account_id INTO a FROM profiles WHERE user_id = u_owner;
  UPDATE profiles SET account_id = a, account_role = 'admin' WHERE user_id = u_admin;
  UPDATE profiles SET account_id = a, account_role = 'agent' WHERE user_id = u_agent;
  UPDATE profiles SET may_connect_personal_whatsapp = true WHERE user_id = u_agent;
  INSERT INTO whatsapp_config (account_id, user_id, provider, phone_number_id, access_token, is_primary)
  VALUES (a, u_owner, 'whapi', 'wc322-1', 'x', true) RETURNING id INTO w1;
  INSERT INTO whatsapp_config (account_id, user_id, provider, phone_number_id, access_token, is_primary)
  VALUES (a, u_owner, 'whapi', 'wc322-2', 'x', false) RETURNING id INTO w2;
  INSERT INTO whatsapp_config (account_id, user_id, provider, phone_number_id, access_token, is_primary, is_personal)
  VALUES (a, u_agent, 'openwa', 'wc322-p', 'x', false, true) RETURNING id INTO wp;

  -- ---------- 1. No session writes it, not even the owner's ----------
  FOREACH q IN ARRAY ARRAY[u_owner::text, u_admin::text, u_agent::text] LOOP
    PERFORM set_config('request.jwt.claims', json_build_object('sub', q, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', q, true);
    SET LOCAL ROLE authenticated;
    BEGIN
      INSERT INTO whatsapp_config (account_id, user_id, provider, phone_number_id, access_token, is_primary, waba_id)
      VALUES (a, q::uuid, 'whapi', 'wc322-fake', 'x', false, '971500000000');
      ASSERT false, 'a session adds a number';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    FOREACH c IN ARRAY ARRAY['waba_id', 'access_token', 'verify_token', 'label', 'is_primary', 'mirror_inbound_media'] LOOP
      BEGIN
        EXECUTE format('UPDATE whatsapp_config SET %I = DEFAULT WHERE account_id = %L', c, a);
        ASSERT false, 'a session writes ' || c;
      EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    END LOOP;
    BEGIN
      DELETE FROM whatsapp_config WHERE id = wp;
      ASSERT false, 'a session deletes a number';
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
    FOREACH c IN ARRAY ARRAY['access_token', 'verify_token', 'app_secret'] LOOP
      ASSERT NOT has_column_privilege('authenticated', 'whatsapp_config', c, 'SELECT'), 'readable: ' || c;
    END LOOP;
    SELECT count(id) INTO n FROM whatsapp_config WHERE account_id = a;
    ASSERT n = 3, 'the numbers are no longer listed: ' || n;
    RESET ROLE;
  END LOOP;

  -- ---------- 4. The admin RPCs still work, for an admin only ----------
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', u_admin::text, true);
  SET LOCAL ROLE authenticated;
  PERFORM set_primary_channel(w2);
  PERFORM set_channel_access(w2, ARRAY[u_agent], '{}', '{}', '{}');
  PERFORM set_channel_members(w2, ARRAY[u_admin]);
  PERFORM set_channel_teams(w2, '{}');
  BEGIN
    PERFORM set_primary_channel(wp);
    ASSERT false, 'a personal number became the default';
  EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  RESET ROLE;
  ASSERT (SELECT is_primary AND access_restricted FROM whatsapp_config WHERE id = w2)
     AND NOT (SELECT is_primary FROM whatsapp_config WHERE id = w1), 'the default or the access did not change';
  FOREACH q IN ARRAY ARRAY[u_agent::text, u_other::text] LOOP
    PERFORM set_config('request.jwt.claims', json_build_object('sub', q, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', q, true);
    SET LOCAL ROLE authenticated;
    FOREACH c IN ARRAY ARRAY['set_primary_channel(%L)', 'set_channel_access(%L, ''{}'', ''{}'')',
                             'set_channel_members(%L, ''{}'')', 'set_channel_teams(%L, ''{}'')'] LOOP
      BEGIN
        EXECUTE format('SELECT ' || c, w1);
        ASSERT false, 'not an admin here, and ran ' || c;
      EXCEPTION WHEN no_data_found THEN NULL; END;
    END LOOP;
    RESET ROLE;
  END LOOP;

  -- ---------- 2. With the grant back, a personal number is still safe ----------
  GRANT INSERT, UPDATE, DELETE ON whatsapp_config TO authenticated;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', u_admin::text, true);
  SET LOCAL ROLE authenticated;
  UPDATE whatsapp_config SET label = 'wc322' WHERE id = wp;
  GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 0, 'an admin changed a colleague''s personal number';
  DELETE FROM whatsapp_config WHERE id = wp;
  GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 0, 'an admin deleted a colleague''s personal number';
  RESET ROLE;
  REVOKE INSERT, UPDATE, DELETE ON whatsapp_config FROM authenticated;

  -- ---------- 3. Bounds ----------
  INSERT INTO whatsapp_config (account_id, user_id, provider, phone_number_id, access_token, is_primary)
  SELECT a, u_owner, 'whapi', 'wc322-n' || g, 'x', false FROM generate_series(1, 197) g;
  BEGIN
    INSERT INTO whatsapp_config (account_id, user_id, provider, phone_number_id, access_token, is_primary)
    VALUES (a, u_owner, 'whapi', 'wc322-201', 'x', false);
    ASSERT false, 'a 201st number';
  EXCEPTION WHEN program_limit_exceeded THEN NULL; END;
  BEGIN
    UPDATE whatsapp_config SET verify_token = repeat('x', 10000) WHERE id = w1;
    ASSERT false, 'a secret has no length limit';
  EXCEPTION WHEN check_violation THEN NULL; END;

  RAISE EXCEPTION 'wc322 rollback';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'wc322 rollback' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'whatsapp_config server only: ok';
END $$;
