-- ============================================================
-- Migration 448: the call analysis trial. No client reads or writes its
-- tables or calls its functions; the volume and the candidates count only
-- recorded calls with somebody outside that may be played; a start adds
-- them up to the trial's limit, or none at all; a piece of work
-- goes to one caller, a text before a recording, one that waits for its
-- retry is passed over, and a step that never came back frees its call, or
-- gives it up after the third try; the words go with the recording while
-- the figures stay; a customer's export holds the text and the insights
-- and never the coaching, and their erasure takes the row; the transfer
-- register takes the destination 'together'.
-- Leaves nothing behind (one rolled-back block). Fixture emails: ctr-*.
-- ============================================================
DO $verify$
DECLARE
  u_own   uuid := gen_random_uuid();
  u_peer  uuid := gen_random_uuid();
  a_acct  uuid;
  c_id    uuid;
  k       uuid[] := '{}';
  v_id    uuid;
  failed  text[] := '{}';
  n       int := 0;
  i       int;
  r       text;
  v       record;
  v_json  jsonb;
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ctr_try(p_uid uuid, p_sql text)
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
    (u_own, 'ctr-own@example.invalid'), (u_peer, 'ctr-peer@example.invalid');
  SELECT id INTO a_acct FROM accounts WHERE owner_user_id = u_own;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  INSERT INTO contacts (account_id, user_id, phone, name)
  VALUES (a_acct, u_own, '971500000448', 'ctr customer') RETURNING id INTO c_id;

  -- 1..4 the owner's, newest first, all usable; 5 too short; 6 internal;
  -- 7 no notice played (not playable); 8 its recording erased; 9 the
  -- colleague's; 10 older than the month.
  FOR i IN 1..10 LOOP
    INSERT INTO calls (account_id, pbx_call_id, direction, user_id, status, recording_state,
                       contact_id, started_at, answered_at, talk_seconds)
    VALUES (a_acct, 'ctr-' || i, CASE WHEN i = 6 THEN 'internal' ELSE 'outbound' END,
            CASE WHEN i = 9 THEN u_peer ELSE u_own END, 'answered', 'fetched',
            CASE WHEN i = 1 THEN c_id END,
            now() - CASE WHEN i = 10 THEN interval '40 days' ELSE make_interval(hours => i) END,
            now() - make_interval(hours => i), CASE WHEN i = 5 THEN 20 ELSE 100 + i END)
    RETURNING id INTO v_id;
    k := array_append(k, v_id);
    INSERT INTO call_recordings (call_id, account_id, storage_path, bytes, announcement_played, erased_at)
    VALUES (v_id, a_acct, 'account-' || a_acct || '/ctr/' || v_id || '.wav', 1000, i <> 7,
            CASE WHEN i = 8 THEN now() END);
  END LOOP;

  -- ---------- 1. closed to clients ----------
  INSERT INTO call_trial_settings (account_id, api_key_encrypted, key_saved_at) VALUES (a_acct, 'ctr-cipher', now());
  n := n + 1;
  r := pg_temp.ctr_try(u_own, 'SELECT count(*)::text FROM public.call_trial_settings');
  IF r <> '42501' THEN failed := array_append(failed, 'an owner reads the key''s table: ' || r); END IF;
  n := n + 1;
  r := pg_temp.ctr_try(u_own, 'SELECT count(*)::text FROM public.call_trial_calls');
  IF r <> '42501' THEN failed := array_append(failed, 'an owner reads the trial''s table: ' || r); END IF;
  n := n + 1;
  r := pg_temp.ctr_try(u_own, format('SELECT count(*)::text FROM public.call_trial_claim(%L)', a_acct))
       || pg_temp.ctr_try(u_own, format('SELECT count(*)::text FROM public.call_trial_volume(%L, 30, 60)', a_acct))
       || pg_temp.ctr_try(u_own, format('SELECT count(*)::text FROM public.call_trial_candidates(%L, ARRAY[%L]::uuid[], 5, 60, 600)', a_acct, u_own))
       || pg_temp.ctr_try(u_own, format('SELECT public.call_trial_queue(%L, %L, ARRAY[%L]::uuid[], 5, 60, 600, 500)::text', a_acct, u_own, u_own))
       || pg_temp.ctr_try(u_own, format('SELECT public.privacy_call_trial_export(%L, %L)::text', a_acct, c_id));
  IF r <> '4250142501425014250142501' THEN failed := array_append(failed, 'a client calls a trial function: ' || r); END IF;

  -- ---------- 2. what there is, and what a start takes ----------
  n := n + 1;
  SELECT string_agg(x.calls || ':' || x.seconds, ',' ORDER BY x.calls) INTO r
    FROM call_trial_volume(a_acct, 30, 60) x;
  -- The owner's 1, 2, 3, 4 and 7 (its notice is the player's question); the colleague's 9.
  IF r IS DISTINCT FROM '1:109,5:517' THEN failed := array_append(failed, 'the volume is wrong: ' || coalesce(r, 'null')); END IF;
  n := n + 1;
  SELECT string_agg(array_position(k, x.call_id)::text, ',' ORDER BY x.started_at DESC) INTO r
    FROM call_trial_candidates(a_acct, ARRAY[u_own], 10, 60, 600) x;
  IF r IS DISTINCT FROM '1,2,3,4' THEN failed := array_append(failed, 'the candidates are wrong: ' || coalesce(r, 'null')); END IF;
  n := n + 1;
  SELECT string_agg(array_position(k, x.call_id)::text, ',' ORDER BY x.started_at DESC) INTO r
    FROM call_trial_candidates(a_acct, ARRAY[u_own, u_peer, u_own], 2, 60, 600) x;
  IF r IS DISTINCT FROM '1,2,9' THEN failed := array_append(failed, 'not two of each person''s newest: ' || coalesce(r, 'null')); END IF;

  -- A start that would pass the limit adds nothing; one that fits adds what
  -- the candidates were, under the name of who pressed it.
  n := n + 1;
  i := call_trial_queue(a_acct, u_own, ARRAY[u_own], 3, 60, 600, 2);
  IF i <> -1 OR EXISTS (SELECT 1 FROM call_trial_calls WHERE account_id = a_acct) THEN
    failed := array_append(failed, 'a start passed the limit: ' || i);
  END IF;
  n := n + 1;
  i := call_trial_queue(a_acct, u_own, ARRAY[u_own], 3, 60, 600, 3);
  SELECT string_agg(array_position(k, t.call_id) || '/' || t.status || '/' || (t.added_by = u_own), ',' ORDER BY array_position(k, t.call_id))
    INTO r FROM call_trial_calls t WHERE t.account_id = a_acct AND t.user_id = u_own;
  IF i <> 3 OR r IS DISTINCT FROM '1/queued/true,2/queued/true,3/queued/true' THEN
    failed := array_append(failed, 'a start did not put its calls in line: ' || i || ' ' || coalesce(r, 'null'));
  END IF;

  -- ---------- 3. one piece of work to one caller ----------
  UPDATE call_trial_calls t SET created_at = now() - make_interval(mins => 10 - array_position(k, t.call_id))
   WHERE t.account_id = a_acct;
  n := n + 1;
  SELECT string_agg(array_position(k, x.call_id)::text, ',') INTO r
    FROM call_trial_candidates(a_acct, ARRAY[u_own], 10, 60, 600) x;
  IF r IS DISTINCT FROM '4' THEN failed := array_append(failed, 'a call in the trial is offered again: ' || coalesce(r, 'null')); END IF;
  n := n + 1;
  SELECT * INTO v FROM call_trial_claim(a_acct);
  IF v.call_id IS DISTINCT FROM k[1] OR v.stage <> 'speech' OR v.attempts <> 1 THEN
    failed := array_append(failed, 'the first claim is not the first call''s speech');
  END IF;
  n := n + 1;
  SELECT * INTO v FROM call_trial_claim(a_acct);
  IF v.call_id IS DISTINCT FROM k[2] THEN failed := array_append(failed, 'the same call was given out twice'); END IF;
  -- The first is written down: its analysis goes before the third's speech.
  UPDATE call_trial_calls SET status = 'transcribed', attempts = 0, lines = '[{"s":1,"a":0,"b":2,"t":"ctr words"}]'
   WHERE call_id = k[1];
  n := n + 1;
  SELECT * INTO v FROM call_trial_claim(a_acct);
  IF v.call_id IS DISTINCT FROM k[1] OR v.stage <> 'analysis' OR v.attempts <> 1 THEN
    failed := array_append(failed, 'a text does not go before a recording');
  END IF;
  -- One that waits for its retry is passed over until it is due.
  UPDATE call_trial_calls SET next_try_at = now() + interval '1 minute' WHERE call_id = k[3];
  n := n + 1;
  SELECT count(*)::text INTO r FROM call_trial_claim(a_acct);
  IF r <> '0' THEN failed := array_append(failed, 'a call was taken before its retry was due'); END IF;
  UPDATE call_trial_calls SET next_try_at = now() WHERE call_id = k[3];
  n := n + 1;
  SELECT * INTO v FROM call_trial_claim(a_acct);
  IF v.call_id IS DISTINCT FROM k[3] THEN failed := array_append(failed, 'a due retry was not taken'); END IF;
  -- A step that never came back: free again, its try counted; given up after three.
  UPDATE call_trial_calls SET claimed_at = now() - interval '6 minutes' WHERE call_id = k[2];
  UPDATE call_trial_calls SET claimed_at = now() - interval '6 minutes', attempts = 3 WHERE call_id = k[3];
  n := n + 1;
  SELECT * INTO v FROM call_trial_claim(a_acct);
  IF v.call_id IS DISTINCT FROM k[2] OR v.attempts <> 2 THEN
    failed := array_append(failed, 'an interrupted call was not given out again');
  END IF;
  n := n + 1;
  SELECT status || '/' || error INTO r FROM call_trial_calls WHERE call_id = k[3];
  IF r IS DISTINCT FROM 'failed/interrupted' THEN failed := array_append(failed, 'three interrupted tries: ' || coalesce(r, 'null')); END IF;
  n := n + 1;
  SELECT count(*)::text INTO r FROM call_trial_claim(gen_random_uuid());
  IF r <> '0' THEN failed := array_append(failed, 'another workspace was given this one''s call'); END IF;

  -- ---------- 4. a customer's export ----------
  UPDATE call_trial_calls
     SET status = 'done', insights = '{"sentiment":{"overall":"positive"}}',
         coaching = '{"score":7,"improvements":["ctr coaching"]}', agent_score = 7,
         speech_cost_usd = 0.0025, finished_at = now()
   WHERE call_id = k[1];
  n := n + 1;
  v_json := public.privacy_call_trial_export(a_acct, c_id);
  IF jsonb_array_length(v_json) <> 1 OR v_json::text NOT LIKE '%ctr words%' OR v_json::text NOT LIKE '%positive%'
     OR v_json::text LIKE '%ctr coaching%' THEN
    failed := array_append(failed, 'the export is not the text and the insights: ' || v_json::text);
  END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM privacy_extensions
                  WHERE name = 'call_trial' AND erase_fn = 'privacy_call_trial_erase') THEN
    failed := array_append(failed, 'call_trial is not a privacy extension');
  END IF;

  -- ---------- 5. the words go with the recording, the figures stay ----------
  UPDATE call_recordings SET erased_at = now() WHERE call_id IN (k[1], k[2]);
  n := n + 1;
  SELECT concat_ws('/', status, lines IS NULL, insights IS NULL, coaching IS NULL, words_erased_at IS NOT NULL,
                   agent_score, speech_cost_usd) INTO r
    FROM call_trial_calls WHERE call_id = k[1];
  IF r IS DISTINCT FROM 'done/t/t/t/t/7/0.002500' THEN
    failed := array_append(failed, 'an erased recording left its words, or took the figures: ' || coalesce(r, 'null'));
  END IF;
  n := n + 1;
  SELECT status || '/' || error INTO r FROM call_trial_calls WHERE call_id = k[2];
  IF r IS DISTINCT FROM 'failed/erased' THEN
    failed := array_append(failed, 'a call in work outlived its erased recording: ' || coalesce(r, 'null'));
  END IF;
  -- Its step comes back and saves by the state it took: nothing is written.
  n := n + 1;
  UPDATE call_trial_calls SET lines = '[{"t":"ctr late"}]', status = 'transcribed'
   WHERE call_id = k[2] AND status = 'transcribing' AND attempts = 2;
  IF FOUND THEN failed := array_append(failed, 'a late step wrote words of an erased recording'); END IF;
  n := n + 1;
  BEGIN
    UPDATE call_trial_calls SET lines = '[]' WHERE call_id = k[1];
    failed := array_append(failed, 'erased words could be written again');
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- ---------- 6. a customer's erasure, and a deleted recording ----------
  n := n + 1;
  v_json := public.privacy_call_trial_erase(a_acct, c_id);
  IF (v_json -> 'counts' ->> 'call_trial_calls')::int <> 1
     OR EXISTS (SELECT 1 FROM call_trial_calls WHERE call_id = k[1]) THEN
    failed := array_append(failed, 'the erasure left the call: ' || v_json::text);
  END IF;
  n := n + 1;
  DELETE FROM call_recordings WHERE call_id = k[3];
  IF EXISTS (SELECT 1 FROM call_trial_calls WHERE call_id = k[3]) THEN
    failed := array_append(failed, 'the trial''s row outlived its deleted recording');
  END IF;

  -- ---------- 7. the transfer register ----------
  n := n + 1;
  BEGIN
    IF NOT ai_transfer_check(a_acct, 'together', 'call_trial_speech', 'openai/whisper-large-v3', 1000) THEN
      failed := array_append(failed, 'the transfer rule refused a workspace without a rule');
    END IF;
  EXCEPTION WHEN check_violation THEN
    failed := array_append(failed, 'the transfer register refuses together');
  END;

  RAISE EXCEPTION 'CTR_ROLLBACK';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'CTR_ROLLBACK' THEN RAISE; END IF;
  END;

  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-call-trial: % failed: %', cardinality(failed), array_to_string(failed, '; ');
  END IF;
  IF n <> 26 THEN RAISE EXCEPTION 'verify-call-trial: only % checks ran', n; END IF;
  RAISE NOTICE 'verify-call-trial: % checks passed', n;
END $verify$;
