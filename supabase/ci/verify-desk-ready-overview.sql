-- Behavioural regression suite for migration 366: the case desk's Ready
-- check, its gate on the packet build, and the team-lead overview.
--
-- Asserts: a case is ready only with every required document passed and
-- valid for the bank's minimum and a person's sign-off at or after its
-- newest file passed (passed_at, stamped and cleared by 366); each
-- missing piece is named; with the reviewer off the documents alone
-- decide; a case with no
-- checklist is never ready; only readers of the case see its check; the
-- gate is off by default, only owners/admins set it, and only with the
-- reviewer on; with it on, the packet build of a desk case that is not
-- ready is refused READY_CHECK_FAILED, and a ready one, or a case that is
-- not a desk case, builds; the overview's extra columns are for team
-- leaders and up: each bank's coordinators, files to verify and ready
-- cases; nothing is granted to anon / authenticated.
--
-- ONE statement on purpose (`supabase db query --file` rejects several);
-- fixtures are rolled back by a sentinel exception. Fixture emails: dro-*.

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000366001';
  u_agent  UUID := '00000000-0000-4000-8000-000000366002';
  u_agent2 UUID := '00000000-0000-4000-8000-000000366003';
  u_lead   UUID := '00000000-0000-4000-8000-000000366004';
  u_r1     UUID := '00000000-0000-4000-8000-000000366005';
  u_r2     UUID := '00000000-0000-4000-8000-000000366006';
  a_acct   UUID;
  c_own    UUID;
  c_plain  UUID;
  cv_own   UUID;
  k_r      UUID;
  k_e      UUID;
  k_plain  UUID;
  f_tl     UUID;
  f_tl2    UUID;
  f_moa    UUID;
  f_wait   UUID;
  dr       UUID;
  today    DATE := (now() AT TIME ZONE 'Asia/Dubai')::date;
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
    CREATE FUNCTION pg_temp.dr_file(p_account uuid, p_contact uuid, p_conv uuid, p_case uuid)
    RETURNS uuid LANGUAGE plpgsql AS $body$
    DECLARE m uuid; u text := 'https://x.invalid/dro-' || gen_random_uuid() || '.pdf'; d uuid;
    BEGIN
      INSERT INTO messages (conversation_id, sender_type, content_type, media_url)
      VALUES (p_conv, 'customer', 'document', u) RETURNING id INTO m;
      PERFORM customer_documents_record(p_account, p_contact, 'chat', 'document', u, now(), p_conv, m, NULL,
                                        'application/pdf', 'doc.pdf', NULL);
      SELECT x.id INTO d FROM customer_documents x WHERE x.message_id = m;
      RETURN case_document_file_register(NULL, p_case, d);
    END $body$
  $fn$;
  -- A file classified with a status (the fixture bypasses the checker).
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.dr_set(p_file uuid, p_status text, p_key text, p_version int, p_expires date)
    RETURNS void LANGUAGE sql AS $body$
      UPDATE case_document_files SET status = p_status, doc_key = p_key, version = p_version,
             renamed_name = p_key || '-' || p_version || '.pdf', classified_at = now(), expires_on = p_expires
       WHERE id = p_file
    $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.dr_blockers(p jsonb)
    RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce(string_agg(b, ',' ORDER BY b), '') FROM jsonb_array_elements_text(p -> 'blockers') b
    $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'dro-owner@example.invalid'), (u_agent, 'dro-agent@example.invalid'),
    (u_agent2, 'dro-agent2@example.invalid'), (u_lead, 'dro-lead@example.invalid'),
    (u_r1, 'dro-r1@example.invalid'), (u_r2, 'dro-r2@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_agent, u_agent2, u_r1, u_r2);
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id = u_lead;
  UPDATE profiles SET full_name = 'Dro Primary' WHERE user_id = u_r1;
  UPDATE profiles SET full_name = 'Dro Second' WHERE user_id = u_r2;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500366001', 'DRO kite')
    RETURNING id INTO c_own;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a_acct, u_agent, c_own) RETURNING id INTO cv_own;
  INSERT INTO case_banks (account_id, code, name) VALUES
    (a_acct, 'RAK', 'RAKBANK'), (a_acct, 'ENBD', 'Emirates NBD')
  ON CONFLICT DO NOTHING;
  INSERT INTO coordinator_banks (account_id, user_id, bank_code) VALUES (a_acct, u_r1, 'RAK'), (a_acct, u_r2, 'RAK');
  INSERT INTO case_file_specs (account_id, bank_code, product, doc_key, position, name_pattern, required, min_valid_days) VALUES
    (a_acct, 'RAK', 'Business account', 'trade_licence', 1, '{{doc}}', true, 30),
    (a_acct, 'RAK', 'Business account', 'moa', 2, '{{doc}}', true, NULL),
    (a_acct, 'RAK', 'Business account', 'brochure', 9, '{{doc}}', false, NULL);
  PERFORM desk_bank_code_set(u_owner, a_acct, 'RAK', 'RAK');
  PERFORM desk_bank_code_set(u_owner, a_acct, 'ENBD', 'ENB');
  SELECT x.case_id INTO k_r
    FROM desk_case_open(a_acct, 'DRO-1', 'Kite General Trading', 'RAK', 'Business account', c_own, u_agent, NULL, now()) x;
  -- ENBD has no checklist for the product.
  SELECT x.case_id INTO k_e
    FROM desk_case_open(a_acct, 'DRO-1', NULL, 'ENBD', 'Business account', c_own, u_agent, NULL, now()) x;
  f_tl := pg_temp.dr_file(a_acct, c_own, cv_own, k_r);
  PERFORM pg_temp.dr_set(f_tl, 'passed', 'trade_licence', 1, today + 10);

  -- ---------- 1. what blocks a case ----------
  j := desk_case_ready(u_agent, a_acct, k_r, now());
  n := n + 1; failed := failed || pg_temp.dr_ok(NOT (j->>'ready')::boolean
    AND pg_temp.dr_blockers(j) = 'EXPIRES_TOO_SOON:trade_licence,MISSING:moa',
    format('a short-dated licence and a missing MOA were not both named (%s)', j->'blockers'));
  n := n + 1; failed := failed || pg_temp.dr_ok(jsonb_array_length(j->'documents') = 2
    AND j->'documents'->0->>'doc_key' = 'trade_licence' AND (j->'documents'->0->>'min_valid_days')::int = 30
    AND j->'documents'->1->>'problem' = 'missing' AND j->'sign_off'->>'status' = 'reviewer_off',
    format('the documents list is not the required checklist in order (%s)', j->'documents'));
  j := desk_case_ready(u_agent, a_acct, k_e, now());
  n := n + 1; failed := failed || pg_temp.dr_ok(NOT (j->>'ready')::boolean
    AND (j->'blockers') ? 'NO_CHECKLIST',
    format('a case with no checklist was not refused NO_CHECKLIST (%s)', j->'blockers'));
  n := n + 1; failed := failed || pg_temp.dr_ok(pg_temp.dr_try(format(
    'SELECT desk_case_ready(%L, %L, %L)::text', u_agent2, a_acct, k_r)) LIKE 'ERROR % CASE_NOT_FOUND:%',
    'someone who cannot read the case read its Ready check');

  -- A licence valid long enough, and an MOA with no expiry date.
  f_tl2 := pg_temp.dr_file(a_acct, c_own, cv_own, k_r);
  UPDATE case_document_files SET status = 'superseded' WHERE id = f_tl;
  PERFORM pg_temp.dr_set(f_tl2, 'passed', 'trade_licence', 2, today + 31);
  f_moa := pg_temp.dr_file(a_acct, c_own, cv_own, k_r);
  PERFORM pg_temp.dr_set(f_moa, 'passed', 'moa', 1, NULL);
  PERFORM case_settings_set_review(u_owner, a_acct, true, false);
  j := desk_case_ready(u_agent, a_acct, k_r, now());
  n := n + 1; failed := failed || pg_temp.dr_ok(pg_temp.dr_blockers(j) = 'NO_SIGN_OFF'
    AND j->'sign_off'->>'status' = 'none',
    format('with every document valid, only the missing sign-off should block (%s)', j->'blockers'));

  -- ---------- 2. the sign-off ----------
  SELECT x.draft_id INTO dr FROM case_review_draft_create(k_r,
    '{"checklist": [], "flags": [], "narrative": ""}'::jsonb, 'deterministic', encode(sha256('dro-1'::bytea), 'hex')) x;
  j := desk_case_ready(u_agent, a_acct, k_r, now());
  n := n + 1; failed := failed || pg_temp.dr_ok(pg_temp.dr_blockers(j) = 'NO_SIGN_OFF'
    AND j->'sign_off'->>'status' = 'pending', 'a pending draft counted as a sign-off');
  PERFORM case_review_draft_decide(u_agent, k_r, dr, true);
  j := desk_case_ready(u_agent, a_acct, k_r, now());
  n := n + 1; failed := failed || pg_temp.dr_ok((j->>'ready')::boolean AND pg_temp.dr_blockers(j) = ''
    AND j->'sign_off'->>'status' = 'approved' AND (j->'sign_off'->>'decided_by')::uuid = u_agent,
    format('a case with every document valid and an approved draft is not ready (%s)', j));
  -- A file that passed after the approval needs a new look (it may have
  -- been classified before: passed_at, not classified_at, decides).
  UPDATE case_document_files SET passed_at = now() + interval '1 minute' WHERE id = f_moa;
  j := desk_case_ready(u_agent, a_acct, k_r, now());
  n := n + 1; failed := failed || pg_temp.dr_ok(pg_temp.dr_blockers(j) = 'SIGN_OFF_STALE',
    format('an approval older than a passed file still counted (%s)', j->'blockers'));
  UPDATE case_document_files SET passed_at = now() WHERE id = f_moa;
  -- A newer failed version wins over the passed one.
  f_wait := pg_temp.dr_file(a_acct, c_own, cv_own, k_r);
  PERFORM pg_temp.dr_set(f_wait, 'failed', 'moa', 2, NULL);
  j := desk_case_ready(u_agent, a_acct, k_r, now());
  n := n + 1; failed := failed || pg_temp.dr_ok(pg_temp.dr_blockers(j) = 'NOT_PASSED:moa',
    format('a newer failed MOA did not block (%s)', j->'blockers'));
  -- Back to waiting for its checks: still not passed, and "to verify".
  UPDATE case_document_files SET status = 'unclassified', doc_key = NULL, version = NULL,
         renamed_name = NULL, classified_at = NULL WHERE id = f_wait;
  j := desk_case_ready(u_agent, a_acct, k_r, now());
  n := n + 1; failed := failed || pg_temp.dr_ok((j->>'ready')::boolean,
    format('an unclassified file blocked a ready case (%s)', j->'blockers'));
  n := n + 1; failed := failed || pg_temp.dr_ok(
    (SELECT passed_at IS NULL FROM case_document_files WHERE id = f_wait)
    AND (SELECT passed_at IS NOT NULL FROM case_document_files WHERE id = f_moa)
    AND (SELECT passed_at IS NULL FROM case_document_files WHERE id = f_tl),
    'passed_at is not stamped on a pass and cleared when the file leaves passed');

  -- ---------- 3. the gate ----------
  n := n + 1; failed := failed || pg_temp.dr_ok((desk_gate_get(a_acct)->>'build_requires_ready')::boolean = false
    AND NOT EXISTS (SELECT 1 FROM desk_gate_settings g WHERE g.account_id = a_acct),
    'the gate is not off by default');
  n := n + 1; failed := failed || pg_temp.dr_ok(pg_temp.dr_try(format(
    'SELECT desk_gate_set(%L, %L, true)::text', u_agent, a_acct)) LIKE 'ERROR % NOT_ALLOWED:%'
    AND pg_temp.dr_try(format('SELECT desk_gate_set(%L, %L, true)::text', u_lead, a_acct)) LIKE 'ERROR % NOT_ALLOWED:%',
    'an agent or a team leader set the gate');
  PERFORM case_settings_set_review(u_owner, a_acct, false, false);
  n := n + 1; failed := failed || pg_temp.dr_ok(pg_temp.dr_try(format(
    'SELECT desk_gate_set(%L, %L, true)::text', u_owner, a_acct)) LIKE 'ERROR % REVIEWER_OFF:%',
    'the gate went on with the reviewer off');
  PERFORM case_settings_set_review(u_owner, a_acct, true, false);
  n := n + 1; failed := failed || pg_temp.dr_ok(pg_temp.dr_try(format(
    'SELECT desk_gate_set(%L, %L, NULL)::text', u_owner, a_acct)) LIKE 'ERROR % INVALID:%',
    'a null switch was accepted');
  -- Off: a desk case that is not ready (ENBD: no checklist) is not held
  -- by this gate (182's own FILE_NOT_READY still applies to it).
  n := n + 1; failed := failed || pg_temp.dr_ok(desk_case_build_check(k_e, now()) IS NULL,
    'the gate held a build while switched off');
  j := desk_gate_set(u_owner, a_acct, true);
  n := n + 1; failed := failed || pg_temp.dr_ok((j->>'build_requires_ready')::boolean
    AND (SELECT g.updated_by FROM desk_gate_settings g WHERE g.account_id = a_acct) = u_owner,
    'the owner could not turn the gate on');
  -- On, and the case ready: it builds.
  n := n + 1; failed := failed || pg_temp.dr_ok(pg_temp.dr_try(format(
    'SELECT case_file_build_gate(%L, %L)::text', u_owner, k_r)) = '1',
    'a ready desk case was refused its packet build');
  -- On, and the sign-off gone stale: refused, naming why.
  UPDATE case_document_files SET passed_at = now() + interval '1 minute' WHERE id = f_moa;
  r := pg_temp.dr_try(format('SELECT case_file_build_gate(%L, %L)::text', u_owner, k_r));
  n := n + 1; failed := failed || pg_temp.dr_ok(r LIKE 'ERROR 23514 READY_CHECK_FAILED:%SIGN_OFF_STALE%',
    format('a desk case that is not ready was built (%s)', r));
  r := pg_temp.dr_try(format('SELECT case_file_build_reserve(%L, %L, now())::text', u_owner, k_r));
  n := n + 1; failed := failed || pg_temp.dr_ok(r LIKE 'ERROR % READY_CHECK_FAILED:%',
    format('the reservation went around the gate (%s)', r));
  -- The reviewer switched off after the gate went on: no sign-off can
  -- come, so the documents alone decide (never every build blocked).
  PERFORM case_settings_set_review(u_owner, a_acct, false, false);
  j := desk_case_ready(u_agent, a_acct, k_r, now());
  r := pg_temp.dr_try(format('SELECT case_file_build_gate(%L, %L)::text', u_owner, k_r));
  n := n + 1; failed := failed || pg_temp.dr_ok((j->>'ready')::boolean
    AND j->'sign_off'->>'status' = 'reviewer_off' AND r = '1',
    format('with the reviewer off a case with good documents was held (%s, %s)', j->'blockers', r));
  PERFORM case_settings_set_review(u_owner, a_acct, true, false);
  UPDATE case_document_files SET passed_at = now() WHERE id = f_moa;
  -- A case that is not a desk case is never held by it.
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500366002', 'DRO plain')
    RETURNING id INTO c_plain;
  k_plain := case_open_lead(u_owner, a_acct, c_plain, 'RAK', 'Business account', u_agent);
  n := n + 1; failed := failed || pg_temp.dr_ok(
    (SELECT desk_customer_id IS NULL FROM cases WHERE id = k_plain) AND desk_case_build_check(k_plain, now()) IS NULL,
    'the gate held a case that is not a desk case');
  -- 182 carries the same gate, so a re-run of 182 keeps it.
  n := n + 1; failed := failed || pg_temp.dr_ok(
    pg_get_functiondef('public.case_file_build_gate(uuid, uuid)'::regprocedure) LIKE '%READY_CHECK_FAILED%',
    'case_file_build_gate does not carry the Ready check');

  -- ---------- 4. the team-lead overview's extra columns ----------
  n := n + 1; failed := failed || pg_temp.dr_ok(pg_temp.dr_try(format(
    'SELECT count(*)::text FROM desk_overview_extra(%L, %L)', u_agent, a_acct)) LIKE 'ERROR % NOT_ALLOWED:%',
    'an agent read the team-lead overview');
  PERFORM desk_bank_role_set(u_owner, a_acct, 'RAK', 'primary', u_r1);
  -- f_wait is unclassified: one file to verify at RAK.
  n := n + 1; failed := failed || pg_temp.dr_ok(
    (SELECT array_agg(x.bank_code ORDER BY x.bank_code) FROM desk_overview_extra(u_lead, a_acct, now()) x)
      = ARRAY['ENBD', 'RAK'],
    'the overview does not list each bank of the workspace');
  n := n + 1; failed := failed || pg_temp.dr_ok(
    (SELECT x.primary_id = u_r1 AND x.primary_name = 'Dro Primary' AND x.second_id IS NULL
            AND x.to_verify = 1 AND x.ready = 1
       FROM desk_overview_extra(u_lead, a_acct, now()) x WHERE x.bank_code = 'RAK'),
    format('the RAK row is wrong (%s)', (SELECT row_to_json(x) FROM desk_overview_extra(u_lead, a_acct, now()) x
                                          WHERE x.bank_code = 'RAK')));
  n := n + 1; failed := failed || pg_temp.dr_ok(
    (SELECT x.primary_id IS NULL AND x.to_verify = 0 AND x.ready = 0
       FROM desk_overview_extra(u_owner, a_acct, now()) x WHERE x.bank_code = 'ENBD'),
    'a bank with no checklist counted a ready case, or shows a coordinator it has not');
  PERFORM desk_bank_role_set(u_owner, a_acct, 'RAK', 'second', u_r2);
  n := n + 1; failed := failed || pg_temp.dr_ok(
    (SELECT x.second_name = 'Dro Second' FROM desk_overview_extra(u_owner, a_acct, now()) x WHERE x.bank_code = 'RAK'),
    'the second coordinator is not shown');
  -- A case past pre-submission is not "ready"; a closed one counts nothing.
  UPDATE case_document_files SET passed_at = now() + interval '1 minute' WHERE id = f_moa;
  n := n + 1; failed := failed || pg_temp.dr_ok(
    (SELECT x.ready = 0 FROM desk_overview_extra(u_owner, a_acct, now()) x WHERE x.bank_code = 'RAK'),
    'a case whose sign-off went stale still counted as ready');
  UPDATE case_document_files SET passed_at = now() WHERE id = f_moa;
  UPDATE cases SET stage = 'Withdrawn', closed_at = now() WHERE id = k_r;
  n := n + 1; failed := failed || pg_temp.dr_ok(
    (SELECT x.ready = 0 AND x.to_verify = 0 FROM desk_overview_extra(u_owner, a_acct, now()) x WHERE x.bank_code = 'RAK'),
    'a closed case still counted as ready or to verify');

  -- ---------- 5. grants ----------
  n := n + 1; failed := failed || pg_temp.dr_ok(
    NOT has_function_privilege('authenticated', 'public.desk_case_ready(uuid, uuid, uuid, timestamptz)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.desk_overview_extra(uuid, uuid, timestamptz)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.desk_gate_set(uuid, uuid, boolean)', 'EXECUTE')
    AND NOT has_function_privilege('service_role', 'public.desk_case_ready_eval(uuid, timestamptz)', 'EXECUTE')
    AND NOT has_function_privilege('service_role', 'public.desk_case_build_check(uuid, timestamptz)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.desk_overview_extra(uuid, uuid, timestamptz)', 'EXECUTE')
    AND NOT has_table_privilege('authenticated', 'public.desk_gate_settings', 'SELECT')
    AND NOT has_table_privilege('service_role', 'public.desk_gate_settings', 'UPDATE')
    AND (SELECT relforcerowsecurity FROM pg_class WHERE oid = 'public.desk_gate_settings'::regclass),
    'grants');

  RAISE EXCEPTION 'DRO_ROLLBACK';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'DRO_ROLLBACK' THEN RAISE; END IF;
  END;

  IF n <> 31 THEN RAISE EXCEPTION 'verify-desk-ready-overview: only % checks ran', n; END IF;
  failed := array_remove(failed, NULL);
  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-desk-ready-overview failed: %', array_to_string(failed, '; ');
  END IF;
  RAISE NOTICE 'verify-desk-ready-overview: % checks passed', n;
END $verify$;
