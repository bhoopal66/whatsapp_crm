-- Behavioural regression suite for migration 380: the band a sorter
-- sees is the band the answer earns under the CURRENT thresholds.
--
-- Asserts: as recorded at first; a Strong band demoted by the daily
-- precision check reads Possible (or hides); a raised threshold hides
-- an answer it no longer covers; setting the threshold again brings
-- Strong back; a lowered threshold applies too; an answer recorded with
-- no band is never shown; with no threshold nothing shows; still a sorter's read, service_role only.
--
-- ONE statement on purpose (`supabase db query --file` rejects several);
-- fixtures are rolled back by a sentinel exception. Fixture emails: djb-*.

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000380001';
  u_agent  UUID := '00000000-0000-4000-8000-000000380002';
  u_lead   UUID := '00000000-0000-4000-8000-000000380003';
  u_other  UUID := '00000000-0000-4000-8000-000000380004';
  a_acct   UUID;
  a_other  UUID;
  c_own    UUID;
  i_rak    UUID := gen_random_uuid();
  sha      TEXT := encode(sha256('djb-state'::bytea), 'hex');
  rows3    JSONB := '[
    {"question_id": "J1", "answer": "pending_doc", "probabilities": {"pending_doc": 0.95, "info": 0.05}, "p_answer": 0.95},
    {"question_id": "J2", "answer": "RAK", "probabilities": {"RAK": 0.7, "none_stated": 0.3}, "p_answer": 0.7},
    {"question_id": "J3", "answer": "moa", "probabilities": {"moa": 0.5, "other": 0.5}, "p_answer": 0.5}]';
  j        JSONB;
  r        TEXT;
  n        INT := 0;
  failed   TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.dr_try(p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text; h text;
    BEGIN
      EXECUTE p_sql INTO v;
      RETURN coalesce(v, 'ok');
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS h = PG_EXCEPTION_HINT;
      RETURN 'ERROR ' || SQLSTATE || ' ' || coalesce(nullif(h, ''), '-') || ': ' || SQLERRM;
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.dr_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.dr_shown(p_actor uuid, p_account uuid, p_item uuid)
    RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce(string_agg(s.question_id || ':' || s.answer || ':' || s.band, ',' ORDER BY s.question_id), '')
        FROM desk_judgments_shown(p_actor, p_account, p_item) s
    $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'djb-owner@example.invalid'), (u_agent, 'djb-agent@example.invalid'),
    (u_lead, 'djb-lead@example.invalid'), (u_other, 'djb-other@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO a_other FROM profiles WHERE user_id = u_other;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id = u_agent;
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id = u_lead;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500380001', 'DJB kite')
    RETURNING id INTO c_own;
  INSERT INTO case_banks (account_id, code, name) VALUES (a_acct, 'RAK', 'RAKBANK') ON CONFLICT DO NOTHING;
  PERFORM desk_bank_code_set(u_owner, a_acct, 'RAK', 'RAK');
  PERFORM intake_submit(u_agent, a_acct, i_rak, 'djb-000001', NULL, 'RAK', NULL, NULL, NULL, NULL, NULL, NULL,
                        'the moa', NULL, NULL, NULL, NULL, NULL, now());
  j := desk_judge_set(u_owner, a_acct, true, 0.98);
  j := desk_judge_threshold_set(u_owner, a_acct, 'J1', 0.9, 0.6);
  j := desk_judge_threshold_set(u_owner, a_acct, 'J2', 0.9, 0.6);
  j := desk_judge_threshold_set(u_owner, a_acct, 'J3', 0.9, 0.6);

  -- J3: Strong 0.9 / Possible 0.6; its answer (0.5) earns no band.
  j := desk_judge_bank_set(u_owner, a_acct, 'RAK', 'on');
  PERFORM desk_judgment_record(i_rak, 'qs-v1', sha, 120, rows3);

  -- ---------- 1. as recorded ----------
  r := pg_temp.dr_shown(u_lead, a_acct, i_rak);
  n := n + 1; failed := failed || pg_temp.dr_ok(r = 'J1:pending_doc:strong,J2:RAK:possible',
    format('the baseline is not the recorded bands (%s)', r));

  -- ---------- 2. Strong demoted by the daily check: Possible now ----------
  UPDATE desk_judge_thresholds SET demoted_at = now(), demoted_reason = 'test'
   WHERE account_id = a_acct AND question_id = 'J1';
  r := pg_temp.dr_shown(u_lead, a_acct, i_rak);
  n := n + 1; failed := failed || pg_temp.dr_ok(r = 'J1:pending_doc:possible,J2:RAK:possible',
    format('a demoted Strong band still showed as Strong (%s)', r));

  -- ---------- 3. a threshold raised: the answer it no longer covers hides ----------
  j := desk_judge_threshold_set(u_owner, a_acct, 'J2', 0.9, 0.8);
  r := pg_temp.dr_shown(u_lead, a_acct, i_rak);
  n := n + 1; failed := failed || pg_temp.dr_ok(r = 'J1:pending_doc:possible',
    format('an answer below a raised threshold still showed (%s)', r));

  -- ---------- 4. the threshold set again: Strong is back ----------
  j := desk_judge_threshold_set(u_owner, a_acct, 'J1', 0.9, 0.6);
  r := pg_temp.dr_shown(u_lead, a_acct, i_rak);
  n := n + 1; failed := failed || pg_temp.dr_ok(r = 'J1:pending_doc:strong',
    format('Strong did not come back when its threshold was set again (%s)', r));

  -- ---------- 5. current thresholds both ways; an unbanded answer stays hidden ----------
  -- J3 earned no band when recorded (0.5 < 0.6); a lowered threshold now
  -- covers it, yet an answer never shown is not shown. J2 (0.7) meets a
  -- lowered Strong threshold, so it now reads Strong.
  j := desk_judge_threshold_set(u_owner, a_acct, 'J3', 0.9, 0.4);
  j := desk_judge_threshold_set(u_owner, a_acct, 'J2', 0.5, 0.4);
  r := pg_temp.dr_shown(u_lead, a_acct, i_rak);
  n := n + 1; failed := failed || pg_temp.dr_ok(r = 'J1:pending_doc:strong,J2:RAK:strong',
    format('the current thresholds did not decide, or an unbanded answer was shown (%s)', r));

  -- ---------- 6. thresholds removed: nothing ----------
  DELETE FROM desk_judge_thresholds WHERE account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.dr_ok(pg_temp.dr_shown(u_lead, a_acct, i_rak) = '',
    'an answer showed with no threshold set');

  -- ---------- 7. still a sorter's read only ----------
  n := n + 1; failed := failed || pg_temp.dr_ok(pg_temp.dr_try(format(
    'SELECT count(*)::text FROM desk_judgments_shown(%L, %L, %L)', u_agent, a_acct, i_rak)) LIKE 'ERROR % NOT_ALLOWED:%'
    AND NOT has_function_privilege('authenticated', 'public.desk_judgments_shown(uuid, uuid, uuid)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.desk_judgments_shown(uuid, uuid, uuid)', 'EXECUTE'),
    'a non-sorter read judgments, or the grants changed');

  RAISE EXCEPTION 'DJB_ROLLBACK';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'DJB_ROLLBACK' THEN RAISE; END IF;
  END;

  IF n <> 7 THEN RAISE EXCEPTION 'verify-desk-judgments-band-now: only % checks ran', n; END IF;
  failed := array_remove(failed, NULL);
  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-desk-judgments-band-now failed: %', array_to_string(failed, '; ');
  END IF;
  RAISE NOTICE 'verify-desk-judgments-band-now: % checks passed', n;
END $verify$;
