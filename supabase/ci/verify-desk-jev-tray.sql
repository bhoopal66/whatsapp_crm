-- Behavioural regression suite for Jev judgments on TRAY documents
-- (migration 250, on top of 247).
--
-- jev_judgments holds exactly one subject (a queue upload or a tray
-- document). desk_jev_tray_input is a read of an OPEN tray document for
-- someone who may sort it (230's desk_tray_can_sort): a candidate bank's
-- holder sees only the candidates they may file to, a team leader all;
-- anyone else, another bank's holder, another workspace and a closed item
-- get TRAY_NOT_FOUND, and no person's name or phone is in it.
-- desk_jev_tray_record stores option keys, never text. The person's final
-- decision is recorded once, from the dismissal or the filing. 247's
-- weekly precision counts tray judgments as they are. PDPL: the
-- 'desk_jev_tray' registration exports and erases them, 247's erase
-- leaves them alone, and a deleted tray row takes its judgments. The
-- functions are closed to the API roles.
--
-- ONE statement on purpose: `supabase db query --file` sends the file as
-- a single prepared statement and rejects several. Fixtures are rolled
-- back by a sentinel exception; failures are named in the final one.

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000250001';
  u_lead  UUID := '00000000-0000-4000-8000-000000250002';
  u_agent UUID := '00000000-0000-4000-8000-000000250003';
  u_crak  UUID := '00000000-0000-4000-8000-000000250004';
  u_cadc  UUID := '00000000-0000-4000-8000-000000250005';
  u_away  UUID := '00000000-0000-4000-8000-000000250006';
  a_acct  UUID;
  a_away  UUID;
  c_own   UUID;
  cv_own  UUID;
  k_rak   UUID;
  k_enb   UUID;
  t1      UUID;
  t2      UUID;
  h       TEXT := repeat('e', 64);
  j       JSONB;
  v       TEXT;
  k       BIGINT;
  n       INT := 0;
  failed  TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.jt_try(p_sql text)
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
    CREATE FUNCTION pg_temp.jt_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.jt_as(p_role text, p_sql text)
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
  -- One customer WhatsApp document routed (to the tray, here).
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.jt_doc(p_account uuid, p_contact uuid, p_conv uuid, p_url text)
    RETURNS uuid LANGUAGE plpgsql AS $body$
    DECLARE m uuid; d uuid; t uuid;
    BEGIN
      INSERT INTO messages (conversation_id, sender_type, content_type, media_url, content_text)
      VALUES (p_conv, 'customer', 'document', p_url, 'licence copy') RETURNING id INTO m;
      PERFORM customer_documents_record(p_account, p_contact, 'chat', 'document', p_url, now(), p_conv, m,
                                        NULL, 'application/pdf', 'licence.pdf', 'licence copy');
      SELECT x.id INTO d FROM customer_documents x WHERE x.message_id = m;
      SELECT x.tray_id INTO t FROM desk_route_customer_document(p_account, d, NULL, now()) x;
      RETURN t;
    END $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'djt-owner@example.invalid'), (u_lead, 'djt-lead@example.invalid'),
    (u_agent, 'djt-agent@example.invalid'), (u_crak, 'djt-crak@example.invalid'),
    (u_cadc, 'djt-cadc@example.invalid'), (u_away, 'djt-away@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO a_away FROM profiles WHERE user_id = u_away;
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id = u_lead;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_agent, u_crak, u_cadc);
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500250001', 'JT Sender Person')
    RETURNING id INTO c_own;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a_acct, u_agent, c_own) RETURNING id INTO cv_own;
  INSERT INTO case_banks (account_id, code, name) VALUES
    (a_acct, 'RAK', 'RAKBANK'), (a_acct, 'ENBD', 'Emirates NBD'), (a_acct, 'ADCB', 'ADCB')
  ON CONFLICT DO NOTHING;
  INSERT INTO case_doc_requirements (account_id, bank_code, product, doc_key, label) VALUES
    (a_acct, 'RAK', 'Business account', 'trade_licence', 'Trade licence')
  ON CONFLICT DO NOTHING;
  INSERT INTO coordinator_banks (account_id, user_id, bank_code) VALUES
    (a_acct, u_crak, 'RAK'), (a_acct, u_cadc, 'ADCB');
  PERFORM desk_bank_code_set(u_owner, a_acct, 'RAK', 'RAK');
  PERFORM desk_bank_code_set(u_owner, a_acct, 'ENBD', 'ENB');
  PERFORM desk_bank_code_set(u_owner, a_acct, 'ADCB', 'ADC');
  SELECT x.case_id INTO STRICT k_rak
    FROM desk_case_open(a_acct, 'JT-1', 'Kite General Trading', 'RAK', 'Business account', c_own, u_agent, NULL, now()) x;
  SELECT x.case_id INTO STRICT k_enb
    FROM desk_case_open(a_acct, 'JT-1', NULL, 'ENBD', 'Business account', c_own, u_agent, NULL, now()) x;
  PERFORM desk_settings_set(u_owner, a_acct, true, '{}', 120);
  t1 := pg_temp.jt_doc(a_acct, c_own, cv_own, 'https://x.invalid/jt1.pdf');
  t2 := pg_temp.jt_doc(a_acct, c_own, cv_own, 'https://x.invalid/jt2.pdf');
  n := n + 1; failed := failed || pg_temp.jt_ok(t1 IS NOT NULL AND t2 IS NOT NULL,
    'the fixture documents did not land in the tray');

  -- ---------- 1. the table: one subject ----------
  n := n + 1; failed := failed || pg_temp.jt_ok(pg_temp.jt_try(format(
    'INSERT INTO jev_judgments (account_id, question_id, question_version, state_sha256, mode, band)
     VALUES (%L, ''j4_case'', ''qs-desk-tray-v1'', %L, ''shadow'', ''none'') RETURNING 1', a_acct, h)) LIKE 'ERROR 23514%',
    'a judgment about nothing was stored');

  -- ---------- 2. what a judgment may see ----------
  v := pg_temp.jt_try(format('SELECT desk_jev_tray_input(%L, %L, %L)::text', u_crak, a_acct, t1));
  n := n + 1; failed := failed || pg_temp.jt_ok(v NOT LIKE 'ERROR%',
    format('a candidate bank''s holder could not read the tray document (%s)', v));
  IF v NOT LIKE 'ERROR%' THEN
    j := v::jsonb;
    n := n + 1; failed := failed || pg_temp.jt_ok(
      jsonb_array_length(j->'candidates') = 1 AND j#>>'{candidates,0,case_id}' = k_rak::text
      AND j#>>'{candidates,0,legal_name}' = 'Kite General Trading'
      AND j#>>'{candidates,0,missing,0}' = 'trade_licence',
      format('the RAK holder''s candidates were not exactly the RAK case (%s)', j->'candidates'));
    n := n + 1; failed := failed || pg_temp.jt_ok(
      j->'candidate_banks' @> '["RAK","ENBD"]' AND jsonb_array_length(j->'banks') = 3
      AND j#>>'{tray,mime}' = 'application/pdf' AND j#>>'{tray,caption}' = 'licence copy'
      AND j#>>'{checklists,RAK,0,doc_key}' = 'trade_licence',
      format('tray / banks / checklist fields are not as expected (%s)', j));
    n := n + 1; failed := failed || pg_temp.jt_ok(
      position('971500250001' IN v) = 0 AND position('JT Sender Person' IN v) = 0,
      'the judgment input carried the sender''s name or phone');
  END IF;
  j := desk_jev_tray_input(u_owner, a_acct, t1);
  n := n + 1; failed := failed || pg_temp.jt_ok(jsonb_array_length(j->'candidates') = 2,
    format('the owner did not see both candidate cases (%s)', j->'candidates'));
  -- A team leader sorts every tray item but is offered only the cases
  -- they read (case_can_read: not another team's agent's case).
  j := desk_jev_tray_input(u_lead, a_acct, t1);
  n := n + 1; failed := failed || pg_temp.jt_ok(jsonb_array_length(j->'candidates') = 0
    AND jsonb_array_length(j->'candidate_banks') = 2,
    format('a team leader was offered cases they cannot read (%s)', j->'candidates'));
  v := pg_temp.jt_try(format('SELECT desk_jev_tray_input(%L, %L, %L)::text', u_agent, a_acct, t1));
  n := n + 1; failed := failed || pg_temp.jt_ok(v LIKE 'ERROR % TRAY_NOT_FOUND:%',
    format('someone who may not sort it read the judgment input (%s)', v));
  v := pg_temp.jt_try(format('SELECT desk_jev_tray_input(%L, %L, %L)::text', u_cadc, a_acct, t1));
  n := n + 1; failed := failed || pg_temp.jt_ok(v LIKE 'ERROR % TRAY_NOT_FOUND:%',
    format('another bank''s holder read the judgment input (%s)', v));
  v := pg_temp.jt_try(format('SELECT desk_jev_tray_input(%L, %L, %L)::text', u_away, a_away, t1));
  n := n + 1; failed := failed || pg_temp.jt_ok(v LIKE 'ERROR % TRAY_NOT_FOUND:%',
    format('another workspace read the judgment input (%s)', v));
  v := pg_temp.jt_try(format('SELECT desk_jev_tray_input(%L, %L, %L)::text', u_away, a_acct, t1));
  n := n + 1; failed := failed || pg_temp.jt_ok(v LIKE 'ERROR % TRAY_NOT_FOUND:%',
    format('a non-member named the workspace and read the input (%s)', v));
  v := pg_temp.jt_try(format('SELECT count(*)::text FROM desk_jev_tray_versions(%L, %L, %L, %L, ''trade_licence'')',
                             u_crak, a_acct, t1, k_rak));
  n := n + 1; failed := failed || pg_temp.jt_ok(v = '0', format('versions of an empty slot were not empty (%s)', v));
  v := pg_temp.jt_try(format('SELECT count(*)::text FROM desk_jev_tray_versions(%L, %L, %L, %L, ''trade_licence'')',
                             u_agent, a_acct, t1, k_rak));
  n := n + 1; failed := failed || pg_temp.jt_ok(v LIKE 'ERROR % TRAY_NOT_FOUND:%',
    format('a non-sorter read the earlier versions (%s)', v));

  -- ---------- 3. recording: keys, never text ----------
  k := desk_jev_tray_record(a_acct, t1, jsonb_build_array(
    jsonb_build_object('question_id', 'j4_case', 'question_version', 'qs-desk-tray-v1',
      'state_sha256', h, 'mode', 'live', 'answer', k_rak::text, 'p', 0.95,
      'probabilities', jsonb_build_object('c1', 0.95, 'c2', 0.05), 'band', 'strong', 'band_shown', 'strong'),
    jsonb_build_object('question_id', 'j3_doc_type', 'question_version', 'qs-desk-tray-v1',
      'state_sha256', h, 'mode', 'live', 'answer', 'trade_licence', 'p', 0.91, 'band', 'strong', 'band_shown', 'strong'),
    jsonb_build_object('question_id', 'j7_legible', 'question_version', 'qs-desk-tray-v1',
      'state_sha256', h, 'mode', 'live', 'band', 'none', 'error_code', 'TIMEOUT')));
  n := n + 1; failed := failed || pg_temp.jt_ok(k = 3, format('expected 3 recorded rows, got %s', k));
  SELECT count(*) INTO k FROM jev_judgments WHERE tray_id = t1 AND intake_item_id IS NULL AND account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.jt_ok(k = 3, format('the tray rows do not name the tray (%s)', k));
  v := pg_temp.jt_try(format('SELECT desk_jev_tray_record(%L, %L, %L)::text', a_acct, t1, jsonb_build_array(
    jsonb_build_object('question_id', 'j8_legal_name', 'question_version', 'qs-desk-tray-v1',
      'state_sha256', h, 'mode', 'shadow', 'answer', 'Kite General Trading LLC', 'band', 'strong'))));
  n := n + 1; failed := failed || pg_temp.jt_ok(v LIKE 'ERROR % INVALID:%',
    format('a row carrying free text was stored (%s)', v));
  v := pg_temp.jt_try(format('SELECT desk_jev_tray_record(%L, %L, %L)::text', a_away, t1,
    '[{"question_id":"j4_case","question_version":"qs-desk-tray-v1","state_sha256":"' || h ||
    '","mode":"shadow","band":"none"}]'));
  n := n + 1; failed := failed || pg_temp.jt_ok(v LIKE 'ERROR % TRAY_NOT_FOUND:%',
    format('a judgment was recorded under another workspace (%s)', v));
  SELECT count(*) INTO k FROM jev_judgments WHERE tray_id = t1;
  n := n + 1; failed := failed || pg_temp.jt_ok(k = 3, format('a refused batch left rows behind (%s rows)', k));

  -- ---------- 4. the person's final decision ----------
  k := desk_jev_tray_decide(u_crak, a_acct, t1);
  n := n + 1; failed := failed || pg_temp.jt_ok(k = 0, format('an open tray item recorded decisions (%s)', k));
  v := pg_temp.jt_try(format('SELECT desk_jev_tray_decide(%L, %L, %L)::text', u_agent, a_acct, t1));
  n := n + 1; failed := failed || pg_temp.jt_ok(v LIKE 'ERROR % TRAY_NOT_FOUND:%',
    format('a non-sorter recorded a decision (%s)', v));
  PERFORM desk_tray_dismiss(u_lead, a_acct, t1, 'not a case document', now());
  k := desk_jev_tray_decide(u_lead, a_acct, t1);
  n := n + 1; failed := failed || pg_temp.jt_ok(k = 1, format('expected 1 decision (j4 none), got %s', k));
  SELECT string_agg(question_id || '=' || human_decision || ':' || human_correct, ',' ORDER BY question_id) INTO v
    FROM jev_judgments WHERE tray_id = t1 AND human_decision IS NOT NULL;
  n := n + 1; failed := failed || pg_temp.jt_ok(v = 'j4_case=none:false',
    format('the dismissal did not count against the suggested case (%s)', v));
  k := desk_jev_tray_decide(u_lead, a_acct, t1);
  n := n + 1; failed := failed || pg_temp.jt_ok(k = 0, format('a decision was recorded twice (%s)', k));
  v := pg_temp.jt_try(format('SELECT desk_jev_tray_input(%L, %L, %L)::text', u_lead, a_acct, t1));
  n := n + 1; failed := failed || pg_temp.jt_ok(v LIKE 'ERROR % TRAY_NOT_FOUND:%',
    format('a closed tray item was still judged (%s)', v));

  PERFORM desk_jev_tray_record(a_acct, t2, jsonb_build_array(
    jsonb_build_object('question_id', 'j4_case', 'question_version', 'qs-desk-tray-v1',
      'state_sha256', h, 'mode', 'shadow', 'answer', k_rak::text, 'p', 0.93, 'band', 'strong'),
    jsonb_build_object('question_id', 'j2_bank', 'question_version', 'qs-desk-tray-v1',
      'state_sha256', h, 'mode', 'shadow', 'answer', 'ENBD', 'p', 0.7, 'band', 'possible')));
  v := pg_temp.jt_try(format('SELECT x.outcome FROM desk_tray_file(%L, %L, %L, %L, %L) x',
                             u_crak, a_acct, t2, k_rak, 'Kite General Trading'));
  n := n + 1; failed := failed || pg_temp.jt_ok(v = 'filed', format('the fixture document was not filed (%s)', v));
  k := desk_jev_tray_decide(u_crak, a_acct, t2);
  n := n + 1; failed := failed || pg_temp.jt_ok(k = 2, format('expected 2 decisions (j2, j4), got %s', k));
  SELECT string_agg(question_id || '=' || human_decision || ':' || human_correct, ',' ORDER BY question_id) INTO v
    FROM jev_judgments WHERE tray_id = t2 AND human_decision IS NOT NULL;
  n := n + 1; failed := failed || pg_temp.jt_ok(v = 'j2_bank=RAK:false,j4_case=' || k_rak || ':true',
    format('decisions do not match what was filed (%s)', v));

  -- ---------- 5. 247's weekly precision counts tray judgments ----------
  INSERT INTO jev_judgments (account_id, tray_id, question_id, question_version, bank_code, state_sha256,
                             mode, answer, p, band, human_decision, human_correct, decided_at)
  SELECT a_acct, t2, 'j4_case', 'qs-desk-tray-v1', 'RAK', repeat('f', 64), 'shadow', 'a', 0.95, 'strong',
         CASE WHEN g <= 17 THEN 'a' ELSE 'b' END, g <= 17, now()
    FROM generate_series(1, 20) g;
  j := desk_jev_precision(a_acct, 7);
  n := n + 1; failed := failed || pg_temp.jt_ok(
    EXISTS (SELECT 1 FROM jsonb_array_elements(j->'demoted') x
             WHERE x->>'question_id' = 'j4_case' AND x->>'question_version' = 'qs-desk-tray-v1'
               AND x->>'bank_code' = 'RAK'),
    format('tray judgments were not in the weekly precision (%s)', j));

  -- ---------- 6. PDPL ----------
  n := n + 1; failed := failed || pg_temp.jt_ok(EXISTS (SELECT 1 FROM privacy_extensions
    WHERE name = 'desk_jev_tray' AND export_fn = 'privacy_desk_jev_tray_export'
      AND erase_fn = 'privacy_desk_jev_tray_erase' AND name < 'desk_tray'),
    'the tray PDPL functions are not registered (before desk_tray)');
  j := privacy_desk_jev_tray_export(a_acct, c_own);
  n := n + 1; failed := failed || pg_temp.jt_ok(jsonb_array_length(j->'tray_judgments') >= 25,
    format('the export missed the customer''s tray judgments (%s)', jsonb_array_length(j->'tray_judgments')));
  j := privacy_desk_jev_erase(a_acct, c_own);
  SELECT count(*) INTO k FROM jev_judgments WHERE tray_id IN (t1, t2);
  n := n + 1; failed := failed || pg_temp.jt_ok(k >= 25, format('247''s erase touched tray judgments (%s left)', k));
  j := privacy_desk_jev_tray_erase(a_acct, c_own);
  SELECT count(*) INTO k FROM jev_judgments WHERE tray_id IN (t1, t2);
  n := n + 1; failed := failed || pg_temp.jt_ok(k = 0 AND (j#>>'{counts,jev_judgments_tray}')::int >= 25,
    format('the tray erase left %s rows (%s)', k, j));
  PERFORM desk_jev_tray_record(a_acct, t2, jsonb_build_array(
    jsonb_build_object('question_id', 'j4_case', 'question_version', 'qs-desk-tray-v1',
      'state_sha256', h, 'mode', 'shadow', 'band', 'none', 'error_code', 'TIMEOUT')));
  DELETE FROM desk_tray WHERE id = t2;
  SELECT count(*) INTO k FROM jev_judgments WHERE tray_id = t2;
  n := n + 1; failed := failed || pg_temp.jt_ok(k = 0, format('a deleted tray row left %s judgments', k));

  -- ---------- 7. the API roles ----------
  n := n + 1; failed := failed || pg_temp.jt_ok(pg_temp.jt_as('authenticated', format(
    'SELECT desk_jev_tray_input(%L, %L, %L)::text', u_lead, a_acct, t1)) LIKE 'ERROR 42501',
    'authenticated called desk_jev_tray_input');
  n := n + 1; failed := failed || pg_temp.jt_ok(pg_temp.jt_as('authenticated', format(
    'SELECT desk_jev_tray_record(%L, %L, ''[]'')::text', a_acct, t1)) LIKE 'ERROR 42501',
    'authenticated called desk_jev_tray_record');
  n := n + 1; failed := failed || pg_temp.jt_ok(pg_temp.jt_as('anon', format(
    'SELECT desk_jev_tray_decide(%L, %L, %L)::text', u_lead, a_acct, t1)) LIKE 'ERROR 42501',
    'anon called desk_jev_tray_decide');
  n := n + 1; failed := failed || pg_temp.jt_ok(pg_temp.jt_as('service_role', format(
    'SELECT privacy_desk_jev_tray_erase(%L, %L)::text', a_acct, c_own)) LIKE 'ERROR 42501',
    'the service role called the PDPL erase directly');
  n := n + 1; failed := failed || pg_temp.jt_ok(pg_temp.jt_as('service_role',
    'SELECT count(*)::text FROM jev_judgments') LIKE 'ERROR 42501',
    'the service role read jev_judgments directly');
  n := n + 1; failed := failed || pg_temp.jt_ok(pg_temp.jt_as('service_role', format(
    'SELECT desk_jev_tray_decide(%L, %L, %L)::text', u_lead, a_acct, t1)) NOT LIKE 'ERROR%',
    'the service role could not call desk_jev_tray_decide');

  RAISE EXCEPTION USING ERRCODE = 'ZT250', MESSAGE = 'verify-desk-jev-tray rollback';
  EXCEPTION WHEN SQLSTATE 'ZT250' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'desk jev tray verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'desk jev tray verification passed (% checks)', n;
END
$verify$;
