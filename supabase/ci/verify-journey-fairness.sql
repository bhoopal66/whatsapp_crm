-- Migration 328: every workspace's turn in the journey bot's queues.
-- One statement; rolled back by the sentinel at its end.
DO $$
DECLARE
  u  uuid := '00000000-0000-4000-8000-000000328001';
  u2 uuid := '00000000-0000-4000-8000-000000328002';
  a uuid; b uuid; x text; n int; bad text;
  wf text := 'taamul_welcome_to_close.v1';
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (u, 'jf328-a@example.invalid'), (u2, 'jf328-b@example.invalid');
  SELECT account_id INTO a FROM profiles WHERE user_id = u;
  SELECT account_id INTO b FROM profiles WHERE user_id = u2;
  INSERT INTO journey_settings (account_id, enabled) VALUES (a, true), (b, true)
    ON CONFLICT (account_id) DO UPDATE SET enabled = true;

  -- 60 held files of A, older than B's two.
  INSERT INTO contacts (account_id, user_id, phone, name)
  SELECT a, u, '97150328' || lpad(i::text, 4, '0'), 'jf328-a' || lpad(i::text, 2, '0') FROM generate_series(1, 60) i;
  INSERT INTO contacts (account_id, user_id, phone, name)
  SELECT b, u2, '97150329' || lpad(i::text, 4, '0'), 'jf328-b' || lpad(i::text, 2, '0') FROM generate_series(1, 2) i;
  INSERT INTO journey_files (account_id, contact_id, workflow_key, state, body)
  SELECT c.account_id, c.id, wf, 'NEW', '{}' FROM contacts c WHERE c.account_id IN (a, b);
  INSERT INTO journey_outbox (file_id, account_id, seq, action, not_before, committed_at)
  SELECT f.id, f.account_id, 1, '{"type":"SEND"}', now() - interval '1 hour',
         CASE WHEN f.account_id = a THEN now() - interval '2 days' ELSE now() - interval '1 day' END
           + make_interval(secs => right(c.name, 2)::int)
    FROM journey_files f JOIN contacts c ON c.id = f.contact_id WHERE f.account_id IN (a, b);

  -- ---------- 1. One file of each workspace per round ----------
  SELECT string_agg(c.name, ' ' ORDER BY k.o) INTO x
    FROM journey_drain_candidates(now(), 6, ARRAY[a, b]) WITH ORDINALITY k(file_id, account_id, o)
    JOIN journey_files f ON f.id = k.file_id JOIN contacts c ON c.id = f.contact_id;
  ASSERT x = 'jf328-a01 jf328-b01 jf328-a02 jf328-b02 jf328-a03 jf328-a04', 'turns: ' || coalesce(x, '(nothing)');
  SELECT count(*) INTO n FROM journey_drain_candidates(now(), 50, ARRAY[a, b]) k WHERE k.account_id = b;
  ASSERT n = 2, 'B waits behind 60 files of A: ' || n;

  -- Inside a workspace as 086 has it: never tried first, then the oldest try; backed off ones stay out.
  UPDATE journey_outbox o SET attempts = 1, last_attempt_at = now() - interval '1 hour'
    FROM journey_files f JOIN contacts c ON c.id = f.contact_id
   WHERE f.id = o.file_id AND c.name IN ('jf328-a01', 'jf328-b01');
  UPDATE journey_outbox o SET attempts = 9, last_attempt_at = now() - interval '59 minutes'
    FROM journey_files f JOIN contacts c ON c.id = f.contact_id
   WHERE f.id = o.file_id AND c.name = 'jf328-a02';
  SELECT string_agg(c.name, ' ' ORDER BY k.o) INTO x
    FROM journey_drain_candidates(now(), 4, ARRAY[a, b]) WITH ORDINALITY k(file_id, account_id, o)
    JOIN journey_files f ON f.id = k.file_id JOIN contacts c ON c.id = f.contact_id;
  ASSERT x = 'jf328-a03 jf328-b02 jf328-a04 jf328-b01', 'order inside a workspace: ' || coalesce(x, '(nothing)');

  -- Only enabled workspaces, only the ones asked for.
  SELECT count(*) INTO n FROM journey_drain_candidates(now(), 50, ARRAY[b]) k WHERE k.account_id <> b;
  ASSERT n = 0, 'a workspace not asked for';
  UPDATE journey_settings SET enabled = false WHERE account_id = b;
  SELECT count(*) INTO n FROM journey_drain_candidates(now(), 100, ARRAY[a, b]) k WHERE k.account_id = b;
  ASSERT n = 0, 'a workspace that switched the bot off';

  FOREACH x IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    ASSERT has_function_privilege(x, 'public.journey_drain_candidates(timestamptz,integer,uuid[])', 'EXECUTE')
         = (x = 'service_role'), 'candidates grant ' || x;
  END LOOP;

  -- ---------- 2. The key ----------
  ASSERT (SELECT pg_get_expr(adbin, adrelid) FROM pg_attrdef d JOIN pg_attribute t
            ON t.attrelid = d.adrelid AND t.attnum = d.adnum
           WHERE d.adrelid = 'journey_settings'::regclass AND t.attname = 'workflow_key')
         LIKE '''taamul_welcome_to_close.v1''%', 'the default key';
  FOREACH bad IN ARRAY ARRAY['constructor', '__proto__', 'x.v12345', 'X.v1', '.v1', 'a.v1 ', E'a.v1\n', repeat('a', 59) || '.v1'] LOOP
    BEGIN
      UPDATE journey_settings SET workflow_key = bad WHERE account_id = a;
      ASSERT false, 'a settings key: ' || bad;
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
      UPDATE journey_files SET workflow_key = bad WHERE account_id = a;
      ASSERT false, 'a file key: ' || bad;
    EXCEPTION WHEN check_violation THEN NULL;
    END;
  END LOOP;
  UPDATE journey_settings SET workflow_key = repeat('a', 58) || '.v9999' WHERE account_id = a;
  UPDATE journey_files SET workflow_key = 'pos_2.v2' WHERE account_id = a;

  -- ---------- 3. The copy ----------
  UPDATE journey_settings SET copy = jsonb_build_object('titles', jsonb_build_object('POS', repeat('x', 65000))) WHERE account_id = a;
  BEGIN
    UPDATE journey_settings SET copy = jsonb_build_object('titles', jsonb_build_object('POS', repeat('x', 65536))) WHERE account_id = a;
    ASSERT false, 'a copy over 64 kB';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- A clean database validates all three.
  SELECT count(*) INTO n FROM pg_constraint
   WHERE conname IN ('journey_settings_workflow_key_check', 'journey_files_workflow_key_check', 'journey_settings_copy_size_check')
     AND convalidated;
  ASSERT n = 3, 'validated: ' || n;

  -- ---------- 4. The tick parks with a plain UPDATE ----------
  ASSERT has_column_privilege('service_role', 'public.journey_files', 'next_timer_at', 'UPDATE'), 'the tick cannot park';
  ASSERT NOT has_column_privilege('authenticated', 'public.journey_files', 'next_timer_at', 'UPDATE'), 'a person can park';

  RAISE EXCEPTION 'jf328 rollback';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'jf328 rollback' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'journey fairness: ok';
END $$;
