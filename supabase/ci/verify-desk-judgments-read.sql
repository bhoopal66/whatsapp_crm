-- Behavioural regression suite for migration 373: the sorter's read of
-- Jev's shown judgments on one waiting upload.
--
-- Asserts: a non-sorter is refused; in shadow nothing is returned; in
-- mode on only the shown (Strong / Possible) answers are returned, not a
-- 'none' band; switching the bank back to shadow, or Jev off, hides them
-- again; another workspace's sorter, and an upload already sorted, get
-- nothing; only service_role may execute it.
--
-- ONE statement on purpose (`supabase db query --file` rejects several);
-- fixtures are rolled back by a sentinel exception. Fixture emails: djr-*.

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000373001';
  u_agent  UUID := '00000000-0000-4000-8000-000000373002';
  u_lead   UUID := '00000000-0000-4000-8000-000000373003';
  u_other  UUID := '00000000-0000-4000-8000-000000373004';
  a_acct   UUID;
  a_other  UUID;
  c_own    UUID;
  i_rak    UUID := gen_random_uuid();
  sha      TEXT := encode(sha256('djr-state'::bytea), 'hex');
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
    (u_owner, 'djr-owner@example.invalid'), (u_agent, 'djr-agent@example.invalid'),
    (u_lead, 'djr-lead@example.invalid'), (u_other, 'djr-other@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO a_other FROM profiles WHERE user_id = u_other;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id = u_agent;
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id = u_lead;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500373001', 'DJR kite')
    RETURNING id INTO c_own;
  INSERT INTO case_banks (account_id, code, name) VALUES (a_acct, 'RAK', 'RAKBANK') ON CONFLICT DO NOTHING;
  PERFORM desk_bank_code_set(u_owner, a_acct, 'RAK', 'RAK');
  PERFORM intake_submit(u_agent, a_acct, i_rak, 'djr-000001', NULL, 'RAK', NULL, NULL, NULL, NULL, NULL, NULL,
                        'the moa', NULL, NULL, NULL, NULL, NULL, now());
  j := desk_judge_set(u_owner, a_acct, true, 0.98);
  j := desk_judge_threshold_set(u_owner, a_acct, 'J1', 0.9, 0.6);
  j := desk_judge_threshold_set(u_owner, a_acct, 'J2', 0.9, 0.6);
  j := desk_judge_threshold_set(u_owner, a_acct, 'J3', 0.9, 0.6);

  -- ---------- 1. who may read ----------
  n := n + 1; failed := failed || pg_temp.dr_ok(pg_temp.dr_try(format(
    'SELECT count(*)::text FROM desk_judgments_shown(%L, %L, %L)', u_agent, a_acct, i_rak)) LIKE 'ERROR % NOT_ALLOWED:%',
    'a non-sorter read judgments');

  -- ---------- 2. shadow: stored, never returned ----------
  j := desk_judge_bank_set(u_owner, a_acct, 'RAK', 'shadow');
  PERFORM desk_judgment_record(i_rak, 'qs-v1', sha, 120, rows3);
  n := n + 1; failed := failed || pg_temp.dr_ok(
    (SELECT count(*) FROM desk_judgments WHERE item_id = i_rak) = 3
    AND pg_temp.dr_shown(u_lead, a_acct, i_rak) = '',
    'a shadow judgment was returned');

  -- ---------- 3. on: only shown bands, newest version ----------
  j := desk_judge_bank_set(u_owner, a_acct, 'RAK', 'on');
  n := n + 1; failed := failed || pg_temp.dr_ok(pg_temp.dr_shown(u_lead, a_acct, i_rak) = '',
    'a judgment stored in shadow was shown once the bank went on');
  PERFORM desk_judgment_record(i_rak, 'qs-v2', sha, 120, rows3);
  r := pg_temp.dr_shown(u_lead, a_acct, i_rak);
  n := n + 1; failed := failed || pg_temp.dr_ok(r = 'J1:pending_doc:strong,J2:RAK:possible',
    format('mode on did not return exactly the shown answers (%s)', r));
  n := n + 1; failed := failed || pg_temp.dr_ok(pg_temp.dr_shown(u_owner, a_acct, i_rak) = r,
    'an owner does not read what a lead reads');

  -- ---------- 4. switched back: nothing ----------
  j := desk_judge_bank_set(u_owner, a_acct, 'RAK', 'shadow');
  n := n + 1; failed := failed || pg_temp.dr_ok(pg_temp.dr_shown(u_lead, a_acct, i_rak) = '',
    'judgments still shown after the bank went back to shadow');
  j := desk_judge_bank_set(u_owner, a_acct, 'RAK', 'on');
  j := desk_judge_set(u_owner, a_acct, false, 0.98);
  n := n + 1; failed := failed || pg_temp.dr_ok(pg_temp.dr_shown(u_lead, a_acct, i_rak) = '',
    'judgments still shown with Jev switched off');
  j := desk_judge_set(u_owner, a_acct, true, 0.98);

  -- ---------- 5. another workspace, a sorted upload ----------
  n := n + 1; failed := failed || pg_temp.dr_ok(
    pg_temp.dr_shown(u_other, a_other, i_rak) = ''
    AND pg_temp.dr_try(format('SELECT count(*)::text FROM desk_judgments_shown(%L, %L, %L)', u_other, a_acct, i_rak))
        LIKE 'ERROR % NOT_ALLOWED:%',
    'another workspace read this workspace''s judgments');
  UPDATE intake_items SET state = 'rejected', reject_reason = 'not ours', decided_by = u_lead, decided_at = now()
   WHERE id = i_rak;
  n := n + 1; failed := failed || pg_temp.dr_ok(pg_temp.dr_shown(u_lead, a_acct, i_rak) = '',
    'judgments shown on an upload no longer waiting');

  -- ---------- 6. grants ----------
  n := n + 1; failed := failed || pg_temp.dr_ok(
    NOT has_function_privilege('anon', 'public.desk_judgments_shown(uuid, uuid, uuid)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.desk_judgments_shown(uuid, uuid, uuid)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.desk_judgments_shown(uuid, uuid, uuid)', 'EXECUTE')
    AND (SELECT p.prosecdef AND p.proconfig @> ARRAY['search_path=""'] FROM pg_proc p
          WHERE p.oid = 'public.desk_judgments_shown(uuid, uuid, uuid)'::regprocedure),
    'grants');

  RAISE EXCEPTION 'DJR_ROLLBACK';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'DJR_ROLLBACK' THEN RAISE; END IF;
  END;

  IF n <> 10 THEN RAISE EXCEPTION 'verify-desk-judgments-read: only % checks ran', n; END IF;
  failed := array_remove(failed, NULL);
  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-desk-judgments-read failed: %', array_to_string(failed, '; ');
  END IF;
  RAISE NOTICE 'verify-desk-judgments-read: % checks passed', n;
END $verify$;
