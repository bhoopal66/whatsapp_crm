-- ============================================================
-- Migration 357: call transcripts. No client reads or writes the table;
-- the switch is admin-only; a transcript read is logged like a play and
-- refused when the recording is not playable; the text goes with its
-- recording (erased mark, deleted row); a customer's export and erasure
-- include it. Leaves nothing behind (one rolled-back block).
-- ============================================================
DO $verify$
DECLARE
  u_own uuid := gen_random_uuid();
  u_agent uuid := gen_random_uuid();
  a_acct uuid; k uuid; k2 uuid; c_id uuid;
  failed text[] := '{}'; n int := 0; r text; v_json jsonb;
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.pct_try(p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text; st text;
    BEGIN
      BEGIN
        PERFORM set_config('request.jwt.claim.sub', p_uid::text, true);
        PERFORM set_config('request.jwt.claims',
          json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
        SET LOCAL ROLE authenticated;
        EXECUTE p_sql INTO v;
        RESET ROLE;
        PERFORM set_config('request.jwt.claims', '', true);
        PERFORM set_config('request.jwt.claim.sub', '', true);
        RETURN coalesce(nullif(v, ''), 'ok');
      EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS st = RETURNED_SQLSTATE;
        RESET ROLE;
        PERFORM set_config('request.jwt.claims', '', true);
        PERFORM set_config('request.jwt.claim.sub', '', true);
        RETURN st;
      END;
    END $body$
  $fn$;

  INSERT INTO auth.users (id, email) VALUES
    (u_own, 'pct-own@example.invalid'), (u_agent, 'pct-agent@example.invalid');
  SELECT id INTO a_acct FROM accounts WHERE owner_user_id = u_own;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id = u_agent;
  INSERT INTO pbx_settings (account_id, announcement_required, exclude_bank_numbers)
  VALUES (a_acct, false, false)
  ON CONFLICT (account_id) DO UPDATE SET announcement_required = false, exclude_bank_numbers = false;

  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_own, '971500000335', 'pct customer')
  RETURNING id INTO c_id;
  INSERT INTO calls (account_id, pbx_call_id, direction, user_id, status, recording_state, contact_id, started_at)
  VALUES (a_acct, 'pct-1', 'inbound', u_agent, 'answered', 'fetched', c_id, now())
  RETURNING id INTO k;
  INSERT INTO call_recordings (call_id, account_id, storage_path, announcement_played)
  VALUES (k, a_acct, 'account-' || a_acct || '/pct/' || k || '.mp3', true);
  INSERT INTO call_transcripts (call_id, account_id, status, body, language)
  VALUES (k, a_acct, 'done', 'pct the words of the call', 'en');

  -- 1. No client reads or writes the table.
  n := n + 1;
  r := pg_temp.pct_try(u_own, 'SELECT count(*)::text FROM public.call_transcripts');
  IF r <> '42501' THEN failed := array_append(failed, 'an owner reads call_transcripts directly: ' || r); END IF;
  n := n + 1;
  r := pg_temp.pct_try(u_own, format(
    'INSERT INTO public.call_transcripts (call_id, account_id, status, body) VALUES (%L, %L, ''done'', ''x'') RETURNING ''ins''', k, a_acct));
  IF r <> '42501' THEN failed := array_append(failed, 'a client writes call_transcripts: ' || r); END IF;

  -- 2. The switch: owner yes, agent no.
  n := n + 1;
  r := pg_temp.pct_try(u_own, 'SELECT public.pbx_set_transcripts_enabled(true)::text');
  IF r <> 'true' THEN failed := array_append(failed, 'an owner switches transcripts on: ' || r); END IF;
  n := n + 1;
  r := pg_temp.pct_try(u_agent, 'SELECT public.pbx_set_transcripts_enabled(false)::text');
  IF r <> '42501' THEN failed := array_append(failed, 'an agent switches transcripts: ' || r); END IF;
  n := n + 1;
  IF NOT (SELECT transcripts_enabled FROM pbx_settings WHERE account_id = a_acct) THEN
    failed := array_append(failed, 'the switch did not stay on');
  END IF;

  -- 3. A read is logged as 'transcript', and refused when not playable.
  n := n + 1;
  BEGIN
    INSERT INTO call_access_log (call_id, account_id, user_id, action) VALUES (k, a_acct, u_agent, 'transcript');
  EXCEPTION WHEN OTHERS THEN
    failed := array_append(failed, 'a transcript read of a playable recording is refused: ' || SQLSTATE);
  END;
  UPDATE pbx_settings SET announcement_required = true WHERE account_id = a_acct;
  UPDATE call_recordings SET announcement_played = false WHERE call_id = k;
  n := n + 1;
  BEGIN
    INSERT INTO call_access_log (call_id, account_id, user_id, action) VALUES (k, a_acct, u_agent, 'transcript');
    failed := array_append(failed, 'a transcript read of a held recording is logged');
  EXCEPTION WHEN SQLSTATE '55000' THEN
    NULL;
  END;
  UPDATE call_recordings SET announcement_played = true WHERE call_id = k;

  -- 4. Export and erasure through privacy_extensions.
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM privacy_extensions WHERE name = 'call_transcripts'
                   AND export_fn = 'privacy_call_transcripts_export'
                   AND erase_fn = 'privacy_call_transcripts_erase') THEN
    failed := array_append(failed, 'not registered in privacy_extensions');
  END IF;
  n := n + 1;
  v_json := public.privacy_call_transcripts_export(a_acct, c_id);
  IF jsonb_array_length(v_json) <> 1 OR v_json -> 0 ->> 'text' <> 'pct the words of the call' THEN
    failed := array_append(failed, 'export: ' || v_json::text);
  END IF;

  -- 5. The retention mark takes the text.
  n := n + 1;
  UPDATE call_recordings SET erased_at = now() WHERE call_id = k;
  IF EXISTS (SELECT 1 FROM call_transcripts WHERE call_id = k) THEN
    failed := array_append(failed, 'a recording marked erased kept its transcript');
  END IF;

  -- 6. Deleting the recording takes it too; the erasure takes a linked one.
  INSERT INTO calls (account_id, pbx_call_id, direction, user_id, status, recording_state, contact_id, started_at)
  VALUES (a_acct, 'pct-2', 'inbound', u_agent, 'answered', 'fetched', c_id, now())
  RETURNING id INTO k2;
  INSERT INTO call_recordings (call_id, account_id, storage_path, announcement_played)
  VALUES (k2, a_acct, 'account-' || a_acct || '/pct/' || k2 || '.mp3', true);
  INSERT INTO call_transcripts (call_id, account_id, status, body) VALUES (k2, a_acct, 'done', 'pct second');
  n := n + 1;
  v_json := public.privacy_call_transcripts_erase(a_acct, c_id);
  IF (v_json -> 'counts' ->> 'call_transcripts')::int <> 1
     OR EXISTS (SELECT 1 FROM call_transcripts WHERE call_id = k2) THEN
    failed := array_append(failed, 'erase: ' || v_json::text);
  END IF;
  INSERT INTO call_transcripts (call_id, account_id, status, body) VALUES (k2, a_acct, 'done', 'pct again');
  DELETE FROM call_recordings WHERE call_id = k2;
  n := n + 1;
  IF EXISTS (SELECT 1 FROM call_transcripts WHERE call_id = k2) THEN
    failed := array_append(failed, 'a deleted recording kept its transcript');
  END IF;

  -- 7. A done row has text; a failure carries a code, not words.
  n := n + 1;
  BEGIN
    INSERT INTO call_transcripts (call_id, account_id, status, body) VALUES (k, a_acct, 'done', NULL);
    failed := array_append(failed, 'a done transcript without text');
  EXCEPTION WHEN OTHERS THEN NULL;
  END;
  n := n + 1;
  BEGIN
    UPDATE call_recordings SET erased_at = NULL WHERE call_id = k;
    INSERT INTO call_transcripts (call_id, account_id, status, error) VALUES (k, a_acct, 'failed', 'The caller said: my IBAN');
    failed := array_append(failed, 'a failure stores free text');
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- 8. Grants.
  n := n + 1;
  IF has_function_privilege('anon', 'public.pbx_set_transcripts_enabled(boolean)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.pbx_set_transcripts_enabled(boolean)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.privacy_call_transcripts_export(uuid, uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.privacy_call_transcripts_erase(uuid, uuid)', 'EXECUTE')
     OR has_table_privilege('authenticated', 'public.call_transcripts', 'SELECT') THEN
    failed := array_append(failed, 'grants');
  END IF;

  -- 9. 398: a read by an API key names the key, on its creator's
  -- standing; the guard is unchanged for it.
  n := n + 1;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'call_access_log'
       AND column_name = 'api_key_id' AND data_type = 'uuid' AND is_nullable = 'YES'
  ) THEN
    failed := array_append(failed, '398 call_access_log.api_key_id missing');
  END IF;
  n := n + 1;
  IF has_table_privilege('authenticated', 'public.call_access_log', 'INSERT')
     OR has_table_privilege('authenticated', 'public.call_access_log', 'UPDATE') THEN
    failed := array_append(failed, '398 a client can write the access log');
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT357', MESSAGE = 'verify-call-transcripts rollback';
  EXCEPTION WHEN SQLSTATE 'ZT357' THEN
    NULL;
  END;
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'call transcripts verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'call transcripts verification passed (% checks)', n;
END
$verify$;
