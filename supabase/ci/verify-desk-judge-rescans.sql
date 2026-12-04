-- Behavioural regression suite for migration 394: Jev's J9 (a re-scan of
-- an earlier file?) on waiting uploads that name a case and on filed case
-- files.
--
-- Asserts: a waiting upload naming an open case gets that case's earlier
-- PDFs of its document type, newest first, never its own bytes, and
-- nothing once sorted or without a case; a filed file is due only while
-- Jev is on or in shadow for the case's bank, only with an earlier
-- version, never when unclassified, superseded, not a PDF or on a closed
-- case; the record keeps the band rules and refuses a file that is not an
-- earlier version, is idempotent and ends the file's turn; three failed
-- tries end it too; the case's screen shows only mode-on "yes" answers
-- with the band the current thresholds give, to case readers only, and
-- nothing once the bank is back in shadow; the
-- person's yes/no is recorded by who may change the case and counted by
-- 367's precision; a row about an upload AND a file is refused; grants.
--
-- ONE statement on purpose (`supabase db query --file` rejects several);
-- fixtures are rolled back by a sentinel exception. Fixture emails: djs-*.

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000394001';
  u_agent  UUID := '00000000-0000-4000-8000-000000394002';
  u_other  UUID := '00000000-0000-4000-8000-000000394003';
  a_acct   UUID;
  a_other  UUID;
  c_own    UUID;
  cv_own   UUID;
  k_r      UUID;
  k_num    TEXT;
  f1       UUID;
  f2       UUID;
  f3       UUID;
  f_moa    UUID;
  f_jpg    UUID;
  i_w      UUID := gen_random_uuid();
  i_none   UUID := gen_random_uuid();
  sha_up   TEXT := encode(sha256('djs-upload'::bytea), 'hex');
  sha_st   TEXT := encode(sha256('djs-state'::bytea), 'hex');
  j        JSONB;
  r        TEXT;
  v_n      INT;
  n        INT := 0;
  failed   TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ds_try(p_sql text)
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
    CREATE FUNCTION pg_temp.ds_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  -- A chat document registered on the case, classified (bypassing the checker).
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ds_file(p_account uuid, p_contact uuid, p_conv uuid, p_case uuid, p_key text,
      p_version int, p_status text, p_mime text, p_sha text)
    RETURNS uuid LANGUAGE plpgsql AS $body$
    DECLARE m uuid; u text := 'https://x.invalid/djs-' || gen_random_uuid() || '.pdf'; d uuid; f uuid;
    BEGIN
      INSERT INTO messages (conversation_id, sender_type, content_type, media_url)
      VALUES (p_conv, 'customer', 'document', u) RETURNING id INTO m;
      PERFORM customer_documents_record(p_account, p_contact, 'chat', 'document', u, now(), p_conv, m, NULL,
                                        p_mime, 'doc', NULL);
      SELECT x.id INTO d FROM customer_documents x WHERE x.message_id = m;
      UPDATE customer_documents SET sha256 = p_sha WHERE id = d;
      f := case_document_file_register(NULL, p_case, d);
      IF p_status <> 'unclassified' THEN
        UPDATE case_document_files SET status = p_status, doc_key = p_key, version = p_version,
               renamed_name = p_key || '-' || p_version || '.pdf', classified_at = now()
         WHERE id = f;
      END IF;
      RETURN f;
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ds_prev_item(p_item uuid)
    RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce(string_agg(p.doc_key || ':' || p.version, ',' ORDER BY p.version DESC), '')
        FROM desk_judge_previous_files(p_item) p
    $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ds_prev_file(p_file uuid)
    RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce(string_agg(p.version::text, ',' ORDER BY p.version DESC), '')
        FROM desk_judge_file_previous(p_file) p
    $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ds_due(p_account uuid)
    RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce(string_agg(d.doc_key || ':' || d.version, ',' ORDER BY d.doc_key, d.version), '')
        FROM desk_judge_files_due('qs-v1', 50, now()) d WHERE d.account_id = p_account
    $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ds_shown(p_actor uuid, p_account uuid, p_case uuid)
    RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce(string_agg(s.question_id || ':v' || s.compared_version || ':' || s.band || ':'
                                 || coalesce(s.human_decision, '-'), ',' ORDER BY s.question_id), '')
        FROM desk_file_judgments_shown(p_actor, p_account, p_case) s
    $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'djs-owner@example.invalid'), (u_agent, 'djs-agent@example.invalid'),
    (u_other, 'djs-other@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO a_other FROM profiles WHERE user_id = u_other;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id = u_agent;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500394001', 'DJS kite')
    RETURNING id INTO c_own;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a_acct, u_agent, c_own) RETURNING id INTO cv_own;
  INSERT INTO case_banks (account_id, code, name) VALUES (a_acct, 'RAK', 'RAKBANK') ON CONFLICT DO NOTHING;
  PERFORM desk_bank_code_set(u_owner, a_acct, 'RAK', 'RAK');
  SELECT x.case_id INTO k_r
    FROM desk_case_open(a_acct, 'DJS-1', 'Kite General Trading', 'RAK', 'Business account', c_own, u_agent,
                        NULL, now()) x;
  SELECT case_number INTO k_num FROM cases WHERE id = k_r;
  f1 := pg_temp.ds_file(a_acct, c_own, cv_own, k_r, 'trade_licence', 1, 'superseded', 'application/pdf',
                        encode(sha256('djs-v1'::bytea), 'hex'));
  f2 := pg_temp.ds_file(a_acct, c_own, cv_own, k_r, 'trade_licence', 2, 'passed', 'application/pdf',
                        encode(sha256('djs-v2'::bytea), 'hex'));
  f_moa := pg_temp.ds_file(a_acct, c_own, cv_own, k_r, 'moa', 1, 'passed', 'application/pdf',
                           encode(sha256('djs-moa'::bytea), 'hex'));
  -- A photo of the licence (v3 is a PDF below, so this one is v4 and not a PDF).
  f_jpg := pg_temp.ds_file(a_acct, c_own, cv_own, k_r, 'trade_licence', 4, 'pending_checks', 'image/jpeg',
                           encode(sha256('djs-jpg'::bytea), 'hex'));

  -- ---------- 1. a waiting upload that names the case ----------
  -- No kind: it waits (220: NO_KIND). Its own bytes are v2's, so v2 is left out.
  PERFORM intake_submit(u_agent, a_acct, i_w, 'djs-000001', NULL, 'RAK', k_num, NULL, NULL, NULL, NULL,
                        'trade_licence', 'licence again', 'intake/' || i_w || '/' || encode(sha256('djs-v2'::bytea), 'hex') || '.pdf',
                        'tl.pdf', 'application/pdf', 1000, encode(sha256('djs-v2'::bytea), 'hex'), now());
  PERFORM intake_submit(u_agent, a_acct, i_none, 'djs-000002', NULL, 'RAK', NULL, NULL, NULL, NULL, NULL,
                        'trade_licence', 'no case', NULL, NULL, NULL, NULL, NULL, now());
  n := n + 1; failed := failed || pg_temp.ds_ok(
    (SELECT state FROM intake_items WHERE id = i_w) = 'untagged'
    AND pg_temp.ds_prev_item(i_w) = 'trade_licence:1',
    format('a waiting upload did not get the case''s other licence PDF only (%s)', pg_temp.ds_prev_item(i_w)));
  n := n + 1; failed := failed || pg_temp.ds_ok(pg_temp.ds_prev_item(i_none) = ''
    AND pg_temp.ds_prev_item(gen_random_uuid()) = '',
    'an upload naming no case (or no upload) got earlier files');
  UPDATE intake_items SET doc_key = NULL WHERE id = i_w;
  n := n + 1; failed := failed || pg_temp.ds_ok(pg_temp.ds_prev_item(i_w) = '',
    format('an upload naming no document type got earlier files (%s)', pg_temp.ds_prev_item(i_w)));
  UPDATE intake_items SET doc_key = 'trade_licence' WHERE id = i_w;
  UPDATE intake_items SET state = 'rejected', reject_reason = 'not ours', decided_by = u_owner, decided_at = now()
   WHERE id = i_w;
  n := n + 1; failed := failed || pg_temp.ds_ok(pg_temp.ds_prev_item(i_w) = '',
    'a sorted upload still got earlier files');

  -- ---------- 2. filed files due ----------
  f3 := pg_temp.ds_file(a_acct, c_own, cv_own, k_r, 'trade_licence', 3, 'pending_checks', 'application/pdf',
                        encode(sha256('djs-v3'::bytea), 'hex'));
  n := n + 1; failed := failed || pg_temp.ds_ok(pg_temp.ds_due(a_acct) = '',
    format('files were due with Jev off (%s)', pg_temp.ds_due(a_acct)));
  j := desk_judge_set(u_owner, a_acct, true, 0.98);
  j := desk_judge_bank_set(u_owner, a_acct, 'RAK', 'shadow');
  r := pg_temp.ds_due(a_acct);
  -- v2 has v1 before it; v3 has v2 and v1; v1 and the MOA have nothing
  -- earlier, v1 is superseded, the photo is not a PDF.
  n := n + 1; failed := failed || pg_temp.ds_ok(r = 'trade_licence:2,trade_licence:3',
    format('the due files are not exactly the PDFs with an earlier version (%s)', r));
  n := n + 1; failed := failed || pg_temp.ds_ok(pg_temp.ds_prev_file(f3) = '2,1'
    AND pg_temp.ds_prev_file(f2) = '1' AND pg_temp.ds_prev_file(f1) = '' AND pg_temp.ds_prev_file(f_moa) = '',
    format('earlier versions are not newest first, of the same type (%s)', pg_temp.ds_prev_file(f3)));
  -- The same bytes as v2: v2 is left out of v3's earlier versions.
  UPDATE customer_documents SET sha256 = encode(sha256('djs-v2'::bytea), 'hex')
   WHERE id = (SELECT customer_document_id FROM case_document_files WHERE id = f3);
  n := n + 1; failed := failed || pg_temp.ds_ok(pg_temp.ds_prev_file(f3) = '1',
    format('an earlier file with the same bytes was offered (%s)', pg_temp.ds_prev_file(f3)));
  UPDATE customer_documents SET sha256 = encode(sha256('djs-v3'::bytea), 'hex')
   WHERE id = (SELECT customer_document_id FROM case_document_files WHERE id = f3);

  -- ---------- 3. recording ----------
  j := desk_judge_threshold_set(u_owner, a_acct, 'J9a', 0.9, 0.6);
  j := desk_judge_threshold_set(u_owner, a_acct, 'J9b', 0.9, 0.6);
  n := n + 1; failed := failed || pg_temp.ds_ok(pg_temp.ds_try(format(
    'SELECT desk_file_judgment_record(%L, %L, %L, 100, %L::jsonb)::text', f3, 'qs-v1', sha_st,
    jsonb_build_array(jsonb_build_object('question_id', 'J9a', 'compared_file_id', f_moa, 'answer', 'yes',
      'probabilities', jsonb_build_object('yes', 0.95, 'no', 0.05), 'p_answer', 0.95))))
    LIKE 'ERROR % INVALID:%',
    'a row comparing with a file that is not an earlier version was stored');
  n := n + 1; failed := failed || pg_temp.ds_ok(pg_temp.ds_try(format(
    'SELECT desk_file_judgment_record(%L, %L, %L, 100, %L::jsonb)::text', f3, 'qs-v1', sha_st,
    jsonb_build_array(jsonb_build_object('question_id', 'J9a', 'compared_file_id', f2, 'answer', 'maybe',
      'probabilities', jsonb_build_object('yes', 0.95), 'p_answer', 0.95))))
    LIKE 'ERROR % INVALID:%'
    AND pg_temp.ds_try(format(
    'SELECT desk_file_judgment_record(%L, %L, %L, 100, %L::jsonb)::text', f3, 'qs-v1', sha_st,
    jsonb_build_array(jsonb_build_object('question_id', 'J9a', 'compared_file_id', f2, 'answer', 'yes',
      'probabilities', jsonb_build_object('yes', 0.95)))))
    LIKE 'ERROR % INVALID:%',
    'a row with no yes/no answer or no probability was stored');
  v_n := desk_file_judgment_record(f3, 'qs-v1', sha_st, 100, jsonb_build_array(
    jsonb_build_object('question_id', 'J9a', 'compared_file_id', f2, 'answer', 'yes',
      'probabilities', jsonb_build_object('yes', 0.95, 'no', 0.05), 'p_answer', 0.95),
    jsonb_build_object('question_id', 'J9b', 'compared_file_id', f1, 'answer', 'no',
      'probabilities', jsonb_build_object('yes', 0.3, 'no', 0.7), 'p_answer', 0.7)));
  n := n + 1; failed := failed || pg_temp.ds_ok(v_n = 2
    AND (SELECT string_agg(question_id || ':' || band || ':' || mode || ':' || shown, ',' ORDER BY question_id)
           FROM desk_judgments WHERE file_id = f3) = 'J9a:strong:shadow:false,J9b:possible:shadow:false',
    'shadow answers were not stored with their bands and hidden');
  n := n + 1; failed := failed || pg_temp.ds_ok(
    desk_file_judgment_record(f3, 'qs-v1', sha_st, 100, jsonb_build_array(
      jsonb_build_object('question_id', 'J9a', 'compared_file_id', f2, 'answer', 'yes',
        'probabilities', jsonb_build_object('yes', 0.95), 'p_answer', 0.95))) = 0,
    'recording the same answer twice stored it twice');
  n := n + 1; failed := failed || pg_temp.ds_ok(pg_temp.ds_due(a_acct) = 'trade_licence:2',
    format('a recorded file was still due (%s)', pg_temp.ds_due(a_acct)));

  -- ---------- 4. tries ----------
  PERFORM desk_file_judge_attempt(f2, 'qs-v1', 'TIMEOUT', false, now() - interval '1 hour');
  PERFORM desk_file_judge_attempt(f2, 'qs-v1', 'TIMEOUT', false, now() - interval '1 hour');
  n := n + 1; failed := failed || pg_temp.ds_ok(pg_temp.ds_due(a_acct) = 'trade_licence:2',
    'a file was given up after two failed tries');
  PERFORM desk_file_judge_attempt(f2, 'qs-v1', 'TIMEOUT', false, now() - interval '1 hour');
  n := n + 1; failed := failed || pg_temp.ds_ok(pg_temp.ds_due(a_acct) = '',
    'a file was still due after three failed tries');

  -- ---------- 5. the case's screen ----------
  n := n + 1; failed := failed || pg_temp.ds_ok(pg_temp.ds_shown(u_owner, a_acct, k_r) = '',
    'a shadow answer was shown');
  j := desk_judge_bank_set(u_owner, a_acct, 'RAK', 'on');
  v_n := desk_file_judgment_record(f3, 'qs-v2', sha_st, 100, jsonb_build_array(
    jsonb_build_object('question_id', 'J9a', 'compared_file_id', f2, 'answer', 'yes',
      'probabilities', jsonb_build_object('yes', 0.95, 'no', 0.05), 'p_answer', 0.95),
    jsonb_build_object('question_id', 'J9b', 'compared_file_id', f1, 'answer', 'no',
      'probabilities', jsonb_build_object('yes', 0.3, 'no', 0.7), 'p_answer', 0.7)));
  r := pg_temp.ds_shown(u_owner, a_acct, k_r);
  n := n + 1; failed := failed || pg_temp.ds_ok(r = 'J9a:v2:strong:-',
    format('mode on did not show exactly the "yes, a re-scan" answer (%s)', r));
  n := n + 1; failed := failed || pg_temp.ds_ok(pg_temp.ds_shown(u_agent, a_acct, k_r) = r
    AND pg_temp.ds_try(format('SELECT count(*)::text FROM desk_file_judgments_shown(%L, %L, %L)',
                              u_other, a_other, k_r)) LIKE 'ERROR % NOT_ALLOWED:%'
    AND pg_temp.ds_try(format('SELECT count(*)::text FROM desk_file_judgments_shown(%L, %L, %L)',
                              u_other, a_acct, k_r)) LIKE 'ERROR % NOT_ALLOWED:%',
    'the case''s agent did not read what the owner reads, or another workspace read it');
  j := desk_judge_threshold_set(u_owner, a_acct, 'J9a', 0.97, 0.6);
  n := n + 1; failed := failed || pg_temp.ds_ok(pg_temp.ds_shown(u_owner, a_acct, k_r) = 'J9a:v2:possible:-',
    format('a raised threshold did not lower the shown band (%s)', pg_temp.ds_shown(u_owner, a_acct, k_r)));
  j := desk_judge_threshold_set(u_owner, a_acct, 'J9a', 0.9, 0.6);
  j := desk_judge_bank_set(u_owner, a_acct, 'RAK', 'shadow');
  n := n + 1; failed := failed || pg_temp.ds_ok(pg_temp.ds_shown(u_owner, a_acct, k_r) = '',
    'an answer was still shown after the bank went back to shadow');
  j := desk_judge_bank_set(u_owner, a_acct, 'RAK', 'on');

  -- ---------- 6. the person's answer ----------
  n := n + 1; failed := failed || pg_temp.ds_ok(
    pg_temp.ds_try(format('SELECT desk_file_judgment_decide(%L, %L, %L, %L, %L, %L)::text',
                          u_owner, a_acct, k_r, f3, f2, 'maybe')) LIKE 'ERROR % INVALID:%'
    AND pg_temp.ds_try(format('SELECT desk_file_judgment_decide(%L, %L, %L, %L, %L, %L)::text',
                              u_other, a_other, k_r, f3, f2, 'yes')) LIKE 'ERROR % NOT_ALLOWED:%'
    AND pg_temp.ds_try(format('SELECT desk_file_judgment_decide(%L, %L, %L, %L, %L, %L)::text',
                              u_owner, a_acct, gen_random_uuid(), f3, f2, 'yes')) LIKE 'ERROR % NOT_ALLOWED:%'
    AND pg_temp.ds_try(format('SELECT desk_file_judgment_decide(%L, %L, %L, %L, %L, %L)::text',
                              u_owner, a_acct, k_r, f3, f_moa, 'yes')) LIKE 'ERROR % FILE_NOT_FOUND:%',
    'a bad decision, another workspace, another case or a file with no shown answer was accepted');
  -- An older version's answer about the same pair, shown at the time but a
  -- "no": never decided by the person's click on the hint.
  v_n := desk_file_judgment_record(f3, 'qs-v1b', sha_st, 100, jsonb_build_array(
    jsonb_build_object('question_id', 'J9a', 'compared_file_id', f2, 'answer', 'no',
      'probabilities', jsonb_build_object('yes', 0.05, 'no', 0.95), 'p_answer', 0.95)));
  UPDATE desk_judgments SET created_at = created_at - interval '1 hour'
   WHERE file_id = f3 AND question_version = 'qs-v1b';
  j := desk_judge_bank_set(u_owner, a_acct, 'RAK', 'shadow');
  n := n + 1; failed := failed || pg_temp.ds_ok(
    pg_temp.ds_try(format('SELECT desk_file_judgment_decide(%L, %L, %L, %L, %L, %L)::text',
                          u_owner, a_acct, k_r, f3, f2, 'yes')) LIKE 'ERROR % FILE_NOT_FOUND:%',
    'a hint was answered while the bank was back in shadow');
  j := desk_judge_bank_set(u_owner, a_acct, 'RAK', 'on');
  PERFORM desk_file_judgment_decide(u_agent, a_acct, k_r, f3, f2, 'yes');
  n := n + 1; failed := failed || pg_temp.ds_ok(
    (SELECT string_agg(question_version || ':' || coalesce(human_decision, '-'), ',' ORDER BY question_version)
       FROM desk_judgments WHERE file_id = f3 AND question_id = 'J9a') = 'qs-v1:-,qs-v1b:-,qs-v2:yes',
    format('the click decided rows the screen never showed (%s)',
           (SELECT string_agg(question_version || ':' || coalesce(human_decision, '-'), ',' ORDER BY question_version)
              FROM desk_judgments WHERE file_id = f3 AND question_id = 'J9a')));
  n := n + 1; failed := failed || pg_temp.ds_ok(pg_temp.ds_shown(u_owner, a_acct, k_r) = 'J9a:v2:strong:yes'
    AND (SELECT decided_by FROM desk_judgments WHERE file_id = f3 AND question_id = 'J9a'
          AND question_version = 'qs-v2') = u_agent,
    format('the case''s agent''s answer was not recorded (%s)', pg_temp.ds_shown(u_owner, a_acct, k_r)));
  n := n + 1; failed := failed || pg_temp.ds_ok(
    (SELECT p.decided::text || '/' || p.correct::text FROM desk_judge_precision(NULL, a_acct, now() - interval '1 day', now() + interval '1 minute') p
      WHERE p.question_id = 'J9a' AND p.band = 'strong') = '1/1',
    '367''s precision did not count the person''s answer on a file');

  -- ---------- 7. one subject per row ----------
  n := n + 1; failed := failed || pg_temp.ds_ok(pg_temp.ds_try(format(
    $q$INSERT INTO desk_judgments (account_id, item_id, file_id, compared_file_id, question_id, question_version,
        state_sha256, answer, probabilities, p_answer, mode, band, shown, latency_ms)
       VALUES (%L, %L, %L, %L, 'J9a', 'qs-v9', %L, 'yes', '{}', 0.5, 'shadow', 'none', false, 1)
       RETURNING 'stored'$q$, a_acct, i_none, f3, f2, sha_st)) LIKE 'ERROR 23514%'
    AND pg_temp.ds_try(format(
    $q$INSERT INTO desk_judgments (account_id, file_id, compared_file_id, question_id, question_version,
        state_sha256, answer, probabilities, p_answer, mode, band, shown, latency_ms)
       VALUES (%L, %L, %L, 'J1', 'qs-v9', %L, 'yes', '{}', 0.5, 'shadow', 'none', false, 1)
       RETURNING 'stored'$q$, a_acct, f3, f2, sha_st)) LIKE 'ERROR 23514%',
    'a row about an upload and a file, or a non-J9 file row, was stored');

  -- ---------- 8. a closed case ----------
  UPDATE cases SET stage = 'Withdrawn', closed_at = now() WHERE id = k_r;
  n := n + 1; failed := failed || pg_temp.ds_ok(pg_temp.ds_prev_file(f3) = '' AND pg_temp.ds_due(a_acct) = '',
    'a closed case''s files were still compared');

  -- ---------- 9. grants ----------
  n := n + 1; failed := failed || pg_temp.ds_ok(
    NOT has_function_privilege('authenticated', 'public.desk_file_judgments_shown(uuid, uuid, uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.desk_file_judgment_decide(uuid, uuid, uuid, uuid, uuid, text)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.desk_judge_files_due(text, integer, timestamptz)', 'EXECUTE')
    AND NOT has_function_privilege('service_role',
          'public.desk_judge_earlier_files(uuid, uuid, text, integer, text, integer)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.desk_judge_previous_files(uuid, integer)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.desk_judge_files_due(text, integer, timestamptz)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.desk_judge_file_previous(uuid, integer)', 'EXECUTE')
    AND has_function_privilege('service_role',
          'public.desk_file_judgment_record(uuid, text, text, integer, jsonb)', 'EXECUTE')
    AND has_function_privilege('service_role',
          'public.desk_file_judge_attempt(uuid, text, text, boolean, timestamptz)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.desk_file_judgments_shown(uuid, uuid, uuid)', 'EXECUTE')
    AND has_function_privilege('service_role',
          'public.desk_file_judgment_decide(uuid, uuid, uuid, uuid, uuid, text)', 'EXECUTE')
    AND NOT has_table_privilege('service_role', 'public.desk_file_judge_attempts', 'SELECT')
    AND (SELECT relforcerowsecurity FROM pg_class WHERE oid = 'public.desk_file_judge_attempts'::regclass),
    'grants');

  RAISE EXCEPTION 'DJS_ROLLBACK';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'DJS_ROLLBACK' THEN RAISE; END IF;
  END;

  IF n <> 28 THEN RAISE EXCEPTION 'verify-desk-judge-rescans: only % checks ran', n; END IF;
  failed := array_remove(failed, NULL);
  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-desk-judge-rescans failed: %', array_to_string(failed, '; ');
  END IF;
  RAISE NOTICE 'verify-desk-judge-rescans: % checks passed', n;
END $verify$;
