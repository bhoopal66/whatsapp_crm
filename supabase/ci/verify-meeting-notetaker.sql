-- Behavioural regression suite for migration 359: the meeting note
-- taker's settings and sessions.
--
-- Asserts: no client role can read or write notetaker_settings (the API
-- key lives there); a session is read by its sender and by owners/admins
-- of the workspace, not by another agent nor by another workspace; no
-- client role writes a session; one live bot per meeting code, and the
-- code is free again once the earlier session ended; a malformed meeting
-- code is refused; a session linked to a customer is in their PDPL
-- export (only their workspace's) and deleted by their erasure; the
-- usage log takes 'meeting_notes' and keeps 343's list.
--
-- ONE statement on purpose (the pinned CLI rejects several); fixtures
-- are rolled back through a sentinel. Fixture emails: nt359-*.

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000359001';
  u_admin  UUID := '00000000-0000-4000-8000-000000359002';
  u_agent  UUID := '00000000-0000-4000-8000-000000359003';
  u_agent2 UUID := '00000000-0000-4000-8000-000000359004';
  u_owner2 UUID := '00000000-0000-4000-8000-000000359005';
  a_acct UUID; b_acct UUID;
  s_one UUID;
  c_one UUID;
  r TEXT;
  n INT := 0;
  failed TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.nt_try(p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text; c bigint;
    BEGIN
      BEGIN
        PERFORM set_config('request.jwt.claim.sub', p_uid::text, true);
        PERFORM set_config('request.jwt.claims',
          json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
        SET LOCAL ROLE authenticated;
        IF p_sql ILIKE 'select%' THEN
          EXECUTE p_sql INTO v;
        ELSE
          EXECUTE p_sql;
          GET DIAGNOSTICS c = ROW_COUNT;
          v := c::text;
        END IF;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN coalesce(v, 'null');
      EXCEPTION WHEN OTHERS THEN
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ERROR: ' || SQLERRM;
      END;
    END $body$
  $fn$;

  INSERT INTO auth.users (id, email) VALUES
    (u_owner,  'nt359-owner@example.invalid'),
    (u_admin,  'nt359-admin@example.invalid'),
    (u_agent,  'nt359-agent@example.invalid'),
    (u_agent2, 'nt359-agent2@example.invalid'),
    (u_owner2, 'nt359-owner2@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_owner2;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision two accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'admin' WHERE user_id = u_admin;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_agent, u_agent2);

  -- ---------- settings: no client role at all ----------
  INSERT INTO notetaker_settings (account_id, enabled, vexa_url, api_key_encrypted)
  VALUES (a_acct, true, 'https://vexa.example.invalid', 'enc:secret');
  r := pg_temp.nt_try(u_owner, 'select count(*)::text from public.notetaker_settings');
  IF r NOT LIKE 'ERROR:%' THEN failed := failed || ('owner read settings: ' || r); END IF; n := n + 1;
  r := pg_temp.nt_try(u_admin, 'update public.notetaker_settings set enabled = false');
  IF r NOT LIKE 'ERROR:%' THEN failed := failed || ('admin wrote settings: ' || r); END IF; n := n + 1;
  IF has_table_privilege('anon', 'public.notetaker_settings', 'SELECT')
     OR has_table_privilege('authenticated', 'public.notetaker_settings', 'SELECT') THEN
    failed := failed || 'settings grants'::text; END IF; n := n + 1;
  BEGIN
    INSERT INTO notetaker_settings (account_id, vexa_url) VALUES (b_acct, 'ftp://x');
    failed := failed || 'a non-http URL was taken'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  n := n + 1;

  -- ---------- sessions: who reads ----------
  INSERT INTO notetaker_sessions (account_id, requested_by, native_meeting_id, title)
  VALUES (a_acct, u_agent, 'abc-defg-hij', 'Sales meeting') RETURNING id INTO s_one;
  INSERT INTO notetaker_sessions (account_id, requested_by, native_meeting_id, status)
  VALUES (b_acct, u_owner2, 'abc-defg-hij', 'active');

  r := pg_temp.nt_try(u_agent, 'select count(*)::text from public.notetaker_sessions');
  IF r <> '1' THEN failed := failed || ('sender sees ' || r); END IF; n := n + 1;
  r := pg_temp.nt_try(u_agent2, 'select count(*)::text from public.notetaker_sessions');
  IF r <> '0' THEN failed := failed || ('another agent sees ' || r); END IF; n := n + 1;
  r := pg_temp.nt_try(u_admin, 'select count(*)::text from public.notetaker_sessions');
  IF r <> '1' THEN failed := failed || ('admin sees ' || r); END IF; n := n + 1;
  r := pg_temp.nt_try(u_owner, 'select count(*)::text from public.notetaker_sessions');
  IF r <> '1' THEN failed := failed || ('owner sees ' || r); END IF; n := n + 1;
  r := pg_temp.nt_try(u_owner2, 'select count(*)::text from public.notetaker_sessions where account_id = ''' || a_acct || '''');
  IF r <> '0' THEN failed := failed || ('another workspace sees ' || r); END IF; n := n + 1;

  -- ---------- sessions: no client writes ----------
  r := pg_temp.nt_try(u_agent, 'update public.notetaker_sessions set notes = ''{}''::jsonb');
  IF r NOT LIKE 'ERROR:%' THEN failed := failed || ('sender updated: ' || r); END IF; n := n + 1;
  r := pg_temp.nt_try(u_owner, 'insert into public.notetaker_sessions (account_id, requested_by, native_meeting_id) values (''' || a_acct || ''', ''' || u_owner || ''', ''xyz-abcd-efg'')');
  IF r NOT LIKE 'ERROR:%' THEN failed := failed || ('owner inserted: ' || r); END IF; n := n + 1;

  -- ---------- one live bot per meeting code ----------
  BEGIN
    INSERT INTO notetaker_sessions (account_id, requested_by, native_meeting_id)
    VALUES (a_acct, u_admin, 'abc-defg-hij');
    failed := failed || 'two live bots on one code'::text;
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  n := n + 1;
  UPDATE notetaker_sessions SET status = 'completed', ended_at = now() WHERE id = s_one;
  BEGIN
    INSERT INTO notetaker_sessions (account_id, requested_by, native_meeting_id)
    VALUES (a_acct, u_admin, 'abc-defg-hij');
  EXCEPTION WHEN unique_violation THEN
    failed := failed || 'the code stays taken after the meeting ended'::text;
  END;
  n := n + 1;
  BEGIN
    INSERT INTO notetaker_sessions (account_id, requested_by, native_meeting_id)
    VALUES (a_acct, u_admin, 'https://meet.google.com/abc');
    failed := failed || 'a malformed code was taken'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  n := n + 1;

  -- ---------- PDPL export and erase (a session linked to a customer) ----------
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_admin, '971500359001', 'nt359 customer')
  RETURNING id INTO c_one;
  INSERT INTO notetaker_sessions (account_id, requested_by, native_meeting_id, status, contact_id, title)
  VALUES (a_acct, u_admin, 'pdp-lexp-ort', 'completed', c_one, 'With the customer');
  IF jsonb_array_length(public.privacy_notetaker_export(a_acct, c_one)) <> 1
     OR jsonb_array_length(public.privacy_notetaker_export(b_acct, c_one)) <> 0 THEN
    failed := failed || 'export'::text; END IF; n := n + 1;
  -- Read back in a separate statement: one in the same expression sees
  -- the snapshot from before the erase.
  r := (public.privacy_notetaker_erase(a_acct, c_one))->'counts'->>'notetaker_sessions';
  IF r <> '1' OR EXISTS (SELECT 1 FROM notetaker_sessions WHERE contact_id = c_one) THEN
    failed := failed || ('erase: ' || coalesce(r, 'null')); END IF; n := n + 1;

  -- ---------- usage mode ----------
  IF pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'ai_usage_log_mode_check'))
       !~ 'auto_reply.*draft.*translate.*hr_agent.*kb_learn.*chat_assist.*meeting_notes'
     OR NOT (SELECT convalidated FROM pg_constraint WHERE conname = 'ai_usage_log_mode_check') THEN
    failed := failed || 'usage mode check'::text; END IF; n := n + 1;
  INSERT INTO ai_usage_log (account_id, conversation_id, mode, provider, model, prompt_tokens, completion_tokens, total_tokens)
  VALUES (a_acct, NULL, 'meeting_notes', 'openai', 'gpt-4o-mini', 10, 5, 15);
  BEGIN
    INSERT INTO ai_usage_log (account_id, conversation_id, mode, provider, model, prompt_tokens, completion_tokens, total_tokens)
    VALUES (a_acct, NULL, 'meeting_notes_x', 'openai', 'gpt-4o-mini', 10, 5, 15);
    failed := failed || 'usage mode accepts anything'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  n := n + 1;

  RAISE EXCEPTION 'NT_ROLLBACK';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'NT_ROLLBACK' THEN RAISE; END IF;
  END;

  IF n <> 18 THEN RAISE EXCEPTION 'verify-meeting-notetaker: only % checks ran', n; END IF;
  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-meeting-notetaker failed: %', array_to_string(failed, '; ');
  END IF;
  RAISE NOTICE 'verify-meeting-notetaker: % checks passed', n;
END $verify$;
