-- ============================================================
-- Migration 400: a call's analysis. No client reads or writes the
-- table; it goes with its transcript (deleted, transcribed again, the
-- recording erased); the score and the coaching come together; a
-- customer's export holds the insights and never the coaching; their
-- erasure takes it. Leaves nothing behind (one rolled-back block).
-- ============================================================
DO $verify$
DECLARE
  u_own uuid := gen_random_uuid();
  a_acct uuid; k uuid; c_id uuid;
  failed text[] := '{}'; n int := 0; r text; v_json jsonb;
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.pca_try(p_uid uuid, p_sql text)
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

  INSERT INTO auth.users (id, email) VALUES (u_own, 'pca-own@example.invalid');
  SELECT id INTO a_acct FROM accounts WHERE owner_user_id = u_own;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  INSERT INTO contacts (account_id, user_id, phone, name)
  VALUES (a_acct, u_own, '971500000400', 'pca customer') RETURNING id INTO c_id;
  INSERT INTO calls (account_id, pbx_call_id, direction, user_id, status, recording_state, contact_id, started_at)
  VALUES (a_acct, 'pca-1', 'inbound', u_own, 'answered', 'fetched', c_id, now())
  RETURNING id INTO k;
  INSERT INTO call_recordings (call_id, account_id, storage_path, announcement_played)
  VALUES (k, a_acct, 'account-' || a_acct || '/pca/' || k || '.mp3', true);
  INSERT INTO call_transcripts (call_id, account_id, status, body, language)
  VALUES (k, a_acct, 'done', 'pca the words of the call', 'en');

  INSERT INTO call_analyses (call_id, account_id, insights, coaching, agent_score, locale, created_by)
  VALUES (k, a_acct, '{"sentiment":"positive"}', '{"improve":["pca coaching"]}', 7, 'en', u_own);

  -- 1. No client reads or writes the table, an owner included.
  n := n + 1;
  r := pg_temp.pca_try(u_own, 'SELECT count(*)::text FROM public.call_analyses');
  IF r <> '42501' THEN failed := array_append(failed, 'an owner reads call_analyses directly: ' || r); END IF;
  n := n + 1;
  r := pg_temp.pca_try(u_own, format(
    'UPDATE public.call_analyses SET agent_score = 10 WHERE call_id = %L RETURNING ''upd''', k));
  IF r <> '42501' THEN failed := array_append(failed, 'a client writes call_analyses: ' || r); END IF;
  n := n + 1;
  r := pg_temp.pca_try(u_own, format('SELECT public.privacy_call_analyses_export(%L, %L)::text', a_acct, c_id));
  IF r <> '42501' THEN failed := array_append(failed, 'a client calls the export: ' || r); END IF;

  -- 2. A score comes with its coaching, and stays out of 1..10.
  n := n + 1;
  BEGIN
    UPDATE call_analyses SET coaching = NULL WHERE call_id = k;
    failed := array_append(failed, 'a score was kept without its coaching');
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  n := n + 1;
  BEGIN
    UPDATE call_analyses SET agent_score = 11 WHERE call_id = k;
    failed := array_append(failed, 'a score of 11 was accepted');
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- 3. The export holds the insights, never the coaching.
  n := n + 1;
  v_json := public.privacy_call_analyses_export(a_acct, c_id);
  IF jsonb_array_length(v_json) <> 1
     OR v_json -> 0 -> 'insights' ->> 'sentiment' IS DISTINCT FROM 'positive' THEN
    failed := array_append(failed, 'the export misses the insights: ' || v_json::text);
  END IF;
  IF v_json::text LIKE '%pca coaching%' OR v_json::text LIKE '%agent_score%' THEN
    failed := array_append(failed, 'the export carries the coaching');
  END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM privacy_extensions
                  WHERE name = 'call_analyses' AND erase_fn = 'privacy_call_analyses_erase') THEN
    failed := array_append(failed, 'call_analyses is not a privacy extension');
  END IF;

  -- 4. New words drop the report; the same words keep it.
  n := n + 1;
  UPDATE call_transcripts SET language = 'ar' WHERE call_id = k;
  IF NOT EXISTS (SELECT 1 FROM call_analyses WHERE call_id = k) THEN
    failed := array_append(failed, 'a change that kept the words dropped the report');
  END IF;
  n := n + 1;
  UPDATE call_transcripts SET body = 'pca other words' WHERE call_id = k;
  IF EXISTS (SELECT 1 FROM call_analyses WHERE call_id = k) THEN
    failed := array_append(failed, 'the report outlived the words it describes');
  END IF;

  -- 5. The recording erased (retention) takes the transcript, and the report.
  n := n + 1;
  INSERT INTO call_analyses (call_id, account_id, insights, locale) VALUES (k, a_acct, '{}', 'en') ON CONFLICT (call_id) DO NOTHING;
  UPDATE call_recordings SET erased_at = now() WHERE call_id = k;
  IF EXISTS (SELECT 1 FROM call_analyses WHERE call_id = k) THEN
    failed := array_append(failed, 'the report outlived its erased recording');
  END IF;

  -- 6. A customer's erasure takes it.
  n := n + 1;
  UPDATE call_recordings SET erased_at = NULL WHERE call_id = k;
  INSERT INTO call_transcripts (call_id, account_id, status, body) VALUES (k, a_acct, 'done', 'pca again')
    ON CONFLICT (call_id) DO UPDATE SET status = 'done', body = 'pca again';
  INSERT INTO call_analyses (call_id, account_id, insights, locale) VALUES (k, a_acct, '{}', 'en') ON CONFLICT (call_id) DO NOTHING;
  v_json := public.privacy_call_analyses_erase(a_acct, c_id);
  IF (v_json -> 'counts' ->> 'call_analyses')::int <> 1
     OR EXISTS (SELECT 1 FROM call_analyses WHERE call_id = k) THEN
    failed := array_append(failed, 'the erasure left the report: ' || v_json::text);
  END IF;

  RAISE EXCEPTION 'PCA_ROLLBACK';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'PCA_ROLLBACK' THEN RAISE; END IF;
  END;

  IF n <> 11 THEN RAISE EXCEPTION 'verify-call-analyses: only % checks ran', n; END IF;
  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-call-analyses: % failed: %', cardinality(failed), array_to_string(failed, '; ');
  END IF;
  RAISE NOTICE 'verify-call-analyses: % checks passed', n;
END $verify$;
