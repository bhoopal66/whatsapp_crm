-- Behavioural regression suite for the desk's Jev judgments (migration 247).
--
-- Settings are off and shadow by default, owners/admins write them,
-- version-checked (STALE) and range-checked (INVALID). The item input is
-- a sorter-in-scope read of an untagged queue item (ITEM_NOT_FOUND for
-- anyone else, another workspace included) with the workspace's banks,
-- checklists and only the candidate cases the actor may read and sort.
-- desk_jev_record stores option keys, never text (a row with free text
-- refuses the whole batch). The person's final decision is recorded once,
-- from what was filed. The weekly precision demotes Strong below the
-- target with at least 20 decided answers, per question VERSION and bank,
-- returns a demotion once, and leaves a new version alone. The tables
-- and functions are closed to the API roles; PDPL export/erase cover it.
--
-- ONE statement on purpose: `supabase db query --file` sends the file as
-- a single prepared statement and rejects several. Fixtures are rolled
-- back by a sentinel exception; failures are named in the final one.

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000247001';
  u_lead  UUID := '00000000-0000-4000-8000-000000247002';
  u_agent UUID := '00000000-0000-4000-8000-000000247003';
  u_crak  UUID := '00000000-0000-4000-8000-000000247004';
  u_cenb  UUID := '00000000-0000-4000-8000-000000247005';
  u_away  UUID := '00000000-0000-4000-8000-000000247006';
  a_acct  UUID;
  a_away  UUID;
  c_own   UUID;
  k_rak   UUID;
  k_enb   UUID;
  i_one   UUID := '00000000-0000-4000-8000-000000247101';
  sha     TEXT := repeat('d', 64);
  h       TEXT := repeat('e', 64);
  j       JSONB;
  ts      TIMESTAMPTZ;
  v       TEXT;
  k       BIGINT;
  n       INT := 0;
  failed  TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.jv_try(p_sql text)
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
    CREATE FUNCTION pg_temp.jv_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.jv_as(p_role text, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text;
    BEGIN
      BEGIN
        EXECUTE format('SET LOCAL ROLE %I', p_role);
        EXECUTE p_sql INTO v;
        RESET ROLE;
        RETURN coalesce(v, 'ok');
      EXCEPTION WHEN OTHERS THEN
        RESET ROLE;
        RETURN 'ERROR ' || SQLSTATE;
      END;
    END $body$
  $fn$;
  -- n decided Strong judgments on the fixture item, `good` of them right.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.jv_strong(p_account uuid, p_item uuid, p_q text, p_ver text, p_bank text,
      p_n int, p_good int)
    RETURNS void LANGUAGE sql AS $body$
      INSERT INTO jev_judgments (account_id, intake_item_id, question_id, question_version, bank_code, state_sha256,
                                 mode, answer, p, band, human_decision, human_correct, decided_at)
      SELECT p_account, p_item, p_q, p_ver, p_bank, repeat('f', 64), 'shadow', 'a', 0.95, 'strong',
             CASE WHEN g <= p_good THEN 'a' ELSE 'b' END, g <= p_good, now()
        FROM generate_series(1, p_n) g
    $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'djv-owner@example.invalid'), (u_lead, 'djv-lead@example.invalid'),
    (u_agent, 'djv-agent@example.invalid'), (u_crak, 'djv-crak@example.invalid'),
    (u_cenb, 'djv-cenb@example.invalid'), (u_away, 'djv-away@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO a_away FROM profiles WHERE user_id = u_away;
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id = u_lead;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_agent, u_crak, u_cenb);
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500247001', 'JV kite')
    RETURNING id INTO c_own;
  INSERT INTO case_banks (account_id, code, name) VALUES
    (a_acct, 'RAK', 'RAKBANK'), (a_acct, 'ENBD', 'Emirates NBD')
  ON CONFLICT DO NOTHING;
  INSERT INTO case_doc_requirements (account_id, bank_code, product, doc_key, label) VALUES
    (a_acct, 'RAK', 'Business account', 'trade_licence', 'Trade licence')
  ON CONFLICT DO NOTHING;
  INSERT INTO coordinator_banks (account_id, user_id, bank_code) VALUES
    (a_acct, u_crak, 'RAK'), (a_acct, u_cenb, 'ENBD');
  PERFORM desk_bank_code_set(u_owner, a_acct, 'RAK', 'RAK');
  PERFORM desk_bank_code_set(u_owner, a_acct, 'ENBD', 'ENB');
  SELECT x.case_id INTO STRICT k_rak
    FROM desk_case_open(a_acct, 'JV-1', 'Kite General Trading', 'RAK', 'Business account', c_own, u_agent, NULL, now()) x;
  SELECT x.case_id INTO STRICT k_enb
    FROM desk_case_open(a_acct, 'JV-1', NULL, 'ENBD', 'Business account', c_own, u_agent, NULL, now()) x;
  -- An untagged upload (no kind) for the company, waiting in the RAK queue.
  PERFORM intake_submit(u_agent, a_acct, i_one, 'djv-00001', NULL, 'RAK', NULL, 'Kite General Trading', 'JV-1',
                        NULL, c_own, NULL, 'licence for RAK', 'intake/' || i_one || '/' || sha || '.pdf',
                        'licence.pdf', 'application/pdf', 1000, sha, now());

  -- ---------- 1. settings ----------
  j := desk_jev_settings_get(u_agent, a_acct);
  n := n + 1; failed := failed || pg_temp.jv_ok(
    j->>'enabled' = 'false' AND j->>'mode' = 'shadow' AND (j->>'strong_min')::numeric = 0.9
    AND (j->>'possible_min')::numeric = 0.6 AND (j->>'margin_min')::numeric = 0.1
    AND (j->>'target_precision')::numeric = 0.98 AND j->'updated_at' = 'null'::jsonb,
    format('defaults are not off / shadow / 0.90 / 0.60 / 0.10 / 0.98 (%s)', j));
  v := pg_temp.jv_try(format('SELECT desk_jev_settings_get(%L, %L)::text', u_away, a_acct));
  n := n + 1; failed := failed || pg_temp.jv_ok(v LIKE 'ERROR % NOT_ALLOWED:%',
    format('a non-member read the settings (%s)', v));
  v := pg_temp.jv_try(format(
    'SELECT desk_jev_settings_set(%L, %L, true, ''live'', 0.9, 0.6, 0.1, 0.98, ''{}'', false, NULL)::text',
    u_agent, a_acct));
  n := n + 1; failed := failed || pg_temp.jv_ok(v LIKE 'ERROR % NOT_ALLOWED:%',
    format('an agent changed the settings (%s)', v));
  v := pg_temp.jv_try(format(
    'SELECT desk_jev_settings_set(%L, %L, true, ''shadow'', 0.6, 0.7, 0.1, 0.98, ''{}'', false, NULL)::text',
    u_owner, a_acct));
  n := n + 1; failed := failed || pg_temp.jv_ok(v LIKE 'ERROR % INVALID:%',
    format('Possible above Strong was accepted (%s)', v));
  v := pg_temp.jv_try(format(
    'SELECT desk_jev_settings_set(%L, %L, true, ''shadow'', 0.9, 0.6, 0.1, 0.98, ''{"j4_case": {"junk": 1}}'', false, NULL)::text',
    u_owner, a_acct));
  n := n + 1; failed := failed || pg_temp.jv_ok(v LIKE 'ERROR % INVALID:%',
    format('an unknown threshold key was accepted (%s)', v));
  ts := desk_jev_settings_set(u_owner, a_acct, true, 'shadow', 0.9, 0.6, 0.1, 0.98,
                              '{"j4_case": {"strong": 0.95}}', false, NULL);
  v := pg_temp.jv_try(format(
    'SELECT desk_jev_settings_set(%L, %L, true, ''live'', 0.9, 0.6, 0.1, 0.98, ''{}'', false, NULL)::text',
    u_owner, a_acct));
  n := n + 1; failed := failed || pg_temp.jv_ok(v LIKE 'ERROR 40001 STALE:%',
    format('a save over a newer version was not STALE (%s)', v));
  j := desk_jev_settings_get(u_lead, a_acct);
  n := n + 1; failed := failed || pg_temp.jv_ok(j->>'enabled' = 'true' AND j->>'mode' = 'shadow'
    AND (j#>>'{thresholds,j4_case,strong}')::numeric = 0.95,
    format('the saved settings did not read back (%s)', j));

  -- ---------- 2. what a judgment may see ----------
  v := pg_temp.jv_try(format('SELECT desk_jev_item_input(%L, %L, %L)::text', u_crak, a_acct, i_one));
  n := n + 1; failed := failed || pg_temp.jv_ok(v NOT LIKE 'ERROR%',
    format('the RAK holder could not read the RAK queue item (%s)', v));
  IF v NOT LIKE 'ERROR%' THEN
    j := v::jsonb;
    n := n + 1; failed := failed || pg_temp.jv_ok(
      jsonb_array_length(j->'candidates') = 1 AND j#>>'{candidates,0,case_id}' = k_rak::text
      AND j#>>'{candidates,0,legal_name}' = 'Kite General Trading',
      format('the RAK holder''s candidates were not exactly the RAK case (%s)', j->'candidates'));
    n := n + 1; failed := failed || pg_temp.jv_ok(
      jsonb_array_length(j->'banks') = 2 AND j#>>'{checklists,RAK,0,doc_key}' = 'trade_licence'
      AND j#>>'{item,note}' = 'licence for RAK' AND NOT (j->'item' ? 'sha256'),
      format('banks / checklist / item fields are not as expected (%s)', j));
  END IF;
  j := desk_jev_item_input(u_owner, a_acct, i_one);
  n := n + 1; failed := failed || pg_temp.jv_ok(jsonb_array_length(j->'candidates') = 2,
    format('the owner did not see both candidate cases (%s)', j->'candidates'));
  v := pg_temp.jv_try(format('SELECT desk_jev_item_input(%L, %L, %L)::text', u_cenb, a_acct, i_one));
  n := n + 1; failed := failed || pg_temp.jv_ok(v LIKE 'ERROR % ITEM_NOT_FOUND:%',
    format('another bank''s holder read a RAK queue item (%s)', v));
  v := pg_temp.jv_try(format('SELECT desk_jev_item_input(%L, %L, %L)::text', u_away, a_away, i_one));
  n := n + 1; failed := failed || pg_temp.jv_ok(v LIKE 'ERROR % ITEM_NOT_FOUND:%',
    format('another workspace read the item (%s)', v));
  v := pg_temp.jv_try(format('SELECT desk_jev_item_input(%L, %L, %L)::text', u_agent, a_acct, i_one));
  n := n + 1; failed := failed || pg_temp.jv_ok(v LIKE 'ERROR % ITEM_NOT_FOUND:%',
    format('a non-sorter (the uploader) read the judgment input (%s)', v));

  -- ---------- 3. recording: keys, never text ----------
  k := desk_jev_record(a_acct, i_one, jsonb_build_array(
    jsonb_build_object('question_id', 'j1_kind', 'question_version', 'qs-desk-judge-v1', 'bank_code', 'RAK',
      'state_sha256', h, 'mode', 'shadow', 'answer', 'info', 'p', 0.95,
      'probabilities', jsonb_build_object('info', 0.95, 'pending_doc', 0.05), 'band', 'strong', 'latency_ms', 120),
    jsonb_build_object('question_id', 'j4_case', 'question_version', 'qs-desk-judge-v1', 'bank_code', 'RAK',
      'state_sha256', h, 'mode', 'shadow', 'answer', k_rak::text, 'p', 0.97, 'band', 'strong'),
    jsonb_build_object('question_id', 'j7_legible', 'question_version', 'qs-desk-judge-v1',
      'state_sha256', h, 'mode', 'shadow', 'band', 'none', 'error_code', 'TIMEOUT')));
  n := n + 1; failed := failed || pg_temp.jv_ok(k = 3, format('expected 3 recorded rows, got %s', k));
  v := pg_temp.jv_try(format('SELECT desk_jev_record(%L, %L, %L)::text', a_acct, i_one, jsonb_build_array(
    jsonb_build_object('question_id', 'j2_bank', 'question_version', 'qs-desk-judge-v1',
      'state_sha256', h, 'mode', 'shadow', 'answer', 'RAK', 'band', 'strong'),
    jsonb_build_object('question_id', 'j8_legal_name', 'question_version', 'qs-desk-judge-v1',
      'state_sha256', h, 'mode', 'shadow', 'answer', 'Kite General Trading LLC', 'band', 'strong'))));
  n := n + 1; failed := failed || pg_temp.jv_ok(v LIKE 'ERROR % INVALID:%',
    format('a row carrying free text was stored (%s)', v));
  v := pg_temp.jv_try(format('SELECT desk_jev_record(%L, %L, %L)::text', a_acct, i_one, jsonb_build_array(
    jsonb_build_object('question_id', 'j2_bank', 'question_version', 'qs-desk-judge-v1',
      'state_sha256', h, 'mode', 'shadow', 'answer', 'RAK', 'band', 'strong', 'band_shown', 'strong'))));
  n := n + 1; failed := failed || pg_temp.jv_ok(v LIKE 'ERROR % INVALID:%',
    format('a shadow row was stored as shown (%s)', v));
  v := pg_temp.jv_try(format('SELECT desk_jev_record(%L, %L, %L)::text', a_away, i_one,
    '[{"question_id":"j1_kind","question_version":"qs-desk-judge-v1","state_sha256":"' || h ||
    '","mode":"shadow","band":"none"}]'));
  n := n + 1; failed := failed || pg_temp.jv_ok(v LIKE 'ERROR % ITEM_NOT_FOUND:%',
    format('a judgment was recorded under another workspace (%s)', v));
  SELECT count(*) INTO k FROM jev_judgments WHERE intake_item_id = i_one;
  n := n + 1; failed := failed || pg_temp.jv_ok(k = 3, format('a refused batch left rows behind (%s rows)', k));

  -- ---------- 4. the person's final decision ----------
  k := desk_jev_decide_from_item(u_owner, a_acct, i_one);
  n := n + 1; failed := failed || pg_temp.jv_ok(k = 0, format('an unfiled item recorded decisions (%s)', k));
  PERFORM intake_file(u_owner, a_acct, i_one, k_rak, 'pending_doc', 'trade_licence', now());
  k := desk_jev_decide_from_item(u_owner, a_acct, i_one);
  n := n + 1; failed := failed || pg_temp.jv_ok(k = 2, format('expected 2 decisions (j1, j4), got %s', k));
  SELECT string_agg(question_id || '=' || human_decision || ':' || human_correct, ',' ORDER BY question_id) INTO v
    FROM jev_judgments WHERE intake_item_id = i_one AND human_decision IS NOT NULL;
  n := n + 1; failed := failed || pg_temp.jv_ok(v = 'j1_kind=pending_doc:false,j4_case=' || k_rak || ':true',
    format('decisions do not match what was filed (%s)', v));
  k := desk_jev_decide_from_item(u_owner, a_acct, i_one);
  n := n + 1; failed := failed || pg_temp.jv_ok(k = 0, format('a decision was recorded twice (%s)', k));
  SELECT count(*) INTO k FROM jev_judgments WHERE intake_item_id = i_one AND error_code IS NOT NULL
     AND human_decision IS NOT NULL;
  n := n + 1; failed := failed || pg_temp.jv_ok(k = 0, 'a failed judgment received a decision');

  -- ---------- 5. weekly precision and demotion ----------
  PERFORM pg_temp.jv_strong(a_acct, i_one, 'j3_doc_type', 'qs-desk-judge-v1', 'RAK', 20, 18);   -- 0.90
  PERFORM pg_temp.jv_strong(a_acct, i_one, 'j3_doc_type', 'qs-desk-judge-v2', 'RAK', 25, 25);   -- new version
  PERFORM pg_temp.jv_strong(a_acct, i_one, 'j2_bank', 'qs-desk-judge-v1', 'RAK', 19, 10);       -- too few
  j := desk_jev_precision(a_acct, 7);
  n := n + 1; failed := failed || pg_temp.jv_ok(
    (SELECT count(*) FROM jsonb_array_elements(j->'demoted') d
      WHERE d->>'question_id' = 'j3_doc_type' AND d->>'question_version' = 'qs-desk-judge-v1') = 2
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(j->'demoted') d
                     WHERE d->>'question_version' = 'qs-desk-judge-v2' OR d->>'question_id' = 'j2_bank')
    AND j->>'notify' = u_owner::text,
    format('expected j3 v1 demoted for RAK and all banks only, telling the owner (%s)', j));
  SELECT strong_precision INTO v FROM desk_jev_band_state
   WHERE account_id = a_acct AND question_id = 'j3_doc_type' AND question_version = 'qs-desk-judge-v1' AND bank_code = 'RAK';
  n := n + 1; failed := failed || pg_temp.jv_ok(v::numeric = 0.9, format('stored precision is %s, not 0.9', v));
  j := desk_jev_precision(a_acct, 7);
  n := n + 1; failed := failed || pg_temp.jv_ok(jsonb_array_length(j->'demoted') = 0,
    format('a demotion was reported twice (%s)', j->'demoted'));
  j := desk_jev_settings_get(u_agent, a_acct);
  n := n + 1; failed := failed || pg_temp.jv_ok(
    jsonb_array_length(j->'demoted') = 2 AND j->'demoted' @> '[{"question_id":"j3_doc_type","bank_code":"RAK"}]',
    format('the settings do not list the demotion (%s)', j->'demoted'));
  SELECT count(*) INTO k FROM desk_jev_precision_all(7) x WHERE x.account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.jv_ok(k = 1, 'the cron pass skipped a switched-on workspace');
  v := pg_temp.jv_try(format('SELECT desk_jev_precision_report(%L, %L, 7)::text', u_agent, a_acct));
  n := n + 1; failed := failed || pg_temp.jv_ok(v LIKE 'ERROR % NOT_ALLOWED:%',
    format('an agent read the precision report (%s)', v));
  j := desk_jev_precision_report(u_lead, a_acct, 7);
  n := n + 1; failed := failed || pg_temp.jv_ok(
    j->'rows' @> '[{"question_id":"j3_doc_type","question_version":"qs-desk-judge-v1","bank_code":"RAK","demoted":true}]'
    AND j->'rows' @> '[{"question_id":"j3_doc_type","question_version":"qs-desk-judge-v2","bank_code":"RAK","demoted":false}]',
    format('the team lead''s report is not as expected (%s)', j));
  SELECT updated_at INTO ts FROM desk_jev_settings WHERE account_id = a_acct;
  PERFORM desk_jev_settings_set(u_owner, a_acct, true, 'live', 0.9, 0.6, 0.1, 0.98, '{}', true, ts);
  SELECT count(*) INTO k FROM desk_jev_band_state WHERE account_id = a_acct AND strong_demoted;
  n := n + 1; failed := failed || pg_temp.jv_ok(k = 0, format('an admin reset left %s demotions', k));

  -- ---------- 6. PDPL ----------
  j := privacy_desk_jev_export(a_acct, c_own);
  n := n + 1; failed := failed || pg_temp.jv_ok(jsonb_array_length(j->'judgments') > 60,
    format('the export missed the customer''s judgments (%s)', jsonb_array_length(j->'judgments')));
  n := n + 1; failed := failed || pg_temp.jv_ok(EXISTS (SELECT 1 FROM privacy_extensions
    WHERE name = 'desk_jev' AND export_fn = 'privacy_desk_jev_export' AND erase_fn = 'privacy_desk_jev_erase'),
    'the PDPL functions are not registered');
  j := privacy_desk_jev_erase(a_acct, c_own);
  SELECT count(*) INTO k FROM jev_judgments WHERE intake_item_id = i_one;
  n := n + 1; failed := failed || pg_temp.jv_ok(k = 0 AND (j#>>'{counts,jev_judgments}')::int > 60,
    format('erase left %s rows (%s)', k, j));

  -- ---------- 7. the API roles ----------
  n := n + 1; failed := failed || pg_temp.jv_ok(pg_temp.jv_as('authenticated', format(
    'SELECT desk_jev_settings_get(%L, %L)::text', u_owner, a_acct)) LIKE 'ERROR 42501',
    'authenticated called desk_jev_settings_get');
  n := n + 1; failed := failed || pg_temp.jv_ok(pg_temp.jv_as('authenticated', format(
    'SELECT desk_jev_record(%L, %L, ''[]'')::text', a_acct, i_one)) LIKE 'ERROR 42501',
    'authenticated called desk_jev_record');
  n := n + 1; failed := failed || pg_temp.jv_ok(pg_temp.jv_as('service_role',
    'SELECT count(*)::text FROM jev_judgments') LIKE 'ERROR 42501',
    'the service role read jev_judgments directly');
  n := n + 1; failed := failed || pg_temp.jv_ok(pg_temp.jv_as('service_role',
    'SELECT count(*)::text FROM desk_jev_settings') LIKE 'ERROR 42501',
    'the service role read desk_jev_settings directly');
  n := n + 1; failed := failed || pg_temp.jv_ok(pg_temp.jv_as('service_role', format(
    'SELECT desk_jev_precision_rows(%L, 7, now())::text', a_acct)) LIKE 'ERROR 42501',
    'the service role called the internal desk_jev_precision_rows');
  n := n + 1; failed := failed || pg_temp.jv_ok(pg_temp.jv_as('service_role', format(
    'SELECT desk_jev_settings_get(%L, %L)::text', u_owner, a_acct)) NOT LIKE 'ERROR%',
    'the service role could not call desk_jev_settings_get');

  RAISE EXCEPTION USING ERRCODE = 'ZT247', MESSAGE = 'verify-desk-jev rollback';
  EXCEPTION WHEN SQLSTATE 'ZT247' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'desk jev verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'desk jev verification passed (% checks)', n;
END
$verify$;
