-- Behavioural regression suite for migration 376: the Ready check's
-- sign-off and asking for a review.
--
-- Asserts: an old draft approved after a newer file passed is NOT a
-- sign-off (it never saw the file); a draft created after the newest
-- pass and approved IS; a case whose files passed before the reviewer
-- was switched on has nothing queued, and desk_case_request_review
-- queues one review when none is on its way and none when a review is
-- queued or a draft is pending; a rejected draft can be asked again;
-- refusals: another workspace's case or a non-reader (CASE_NOT_FOUND),
-- the reviewer off (REVIEWER_OFF), a closed case (CASE_CLOSED); grants
-- are service_role only.
--
-- ONE statement on purpose (`supabase db query --file` rejects several);
-- fixtures are rolled back by a sentinel exception. Fixture emails: rgs376-*.

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000376001';
  u_agent  UUID := '00000000-0000-4000-8000-000000376002';
  u_agent2 UUID := '00000000-0000-4000-8000-000000376003';
  u_other  UUID := '00000000-0000-4000-8000-000000376004';
  a_acct   UUID;
  b_acct   UUID;
  c_own    UUID;
  cv_own   UUID;
  k_r      UUID;
  f_tl     UUID;
  f_moa    UUID;
  d1       UUID;
  d2       UUID;
  today    DATE := (now() AT TIME ZONE 'Asia/Dubai')::date;
  j        JSONB;
  r        TEXT;
  n        INT := 0;
  failed   TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.rgs_try(p_sql text)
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
    CREATE FUNCTION pg_temp.rgs_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.rgs_file(p_account uuid, p_contact uuid, p_conv uuid, p_case uuid)
    RETURNS uuid LANGUAGE plpgsql AS $body$
    DECLARE m uuid; u text := 'https://x.invalid/rgs376-' || gen_random_uuid() || '.pdf'; d uuid;
    BEGIN
      INSERT INTO messages (conversation_id, sender_type, content_type, media_url)
      VALUES (p_conv, 'customer', 'document', u) RETURNING id INTO m;
      PERFORM customer_documents_record(p_account, p_contact, 'chat', 'document', u, now(), p_conv, m, NULL,
                                        'application/pdf', 'doc.pdf', NULL);
      SELECT x.id INTO d FROM customer_documents x WHERE x.message_id = m;
      RETURN case_document_file_register(NULL, p_case, d);
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.rgs_set(p_file uuid, p_status text, p_key text, p_version int, p_expires date)
    RETURNS void LANGUAGE sql AS $body$
      UPDATE case_document_files SET status = p_status, doc_key = p_key, version = p_version,
             renamed_name = p_key || '-' || p_version || '.pdf', classified_at = now(), expires_on = p_expires
       WHERE id = p_file
    $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.rgs_blockers(p jsonb)
    RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce(string_agg(b, ',' ORDER BY b), '') FROM jsonb_array_elements_text(p -> 'blockers') b
    $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.rgs_queued(p_case uuid)
    RETURNS int LANGUAGE sql AS $body$
      SELECT count(*)::int FROM case_review_queue q WHERE q.case_id = p_case AND q.state = 'queued'
    $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'rgs376-owner@example.invalid'), (u_agent, 'rgs376-agent@example.invalid'),
    (u_agent2, 'rgs376-agent2@example.invalid'), (u_other, 'rgs376-other@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_other;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_agent, u_agent2);
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500376001', 'RGS kite')
    RETURNING id INTO c_own;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a_acct, u_agent, c_own) RETURNING id INTO cv_own;
  INSERT INTO case_banks (account_id, code, name) VALUES (a_acct, 'RAK', 'RAKBANK') ON CONFLICT DO NOTHING;
  INSERT INTO case_file_specs (account_id, bank_code, product, doc_key, position, name_pattern, required, min_valid_days) VALUES
    (a_acct, 'RAK', 'Business account', 'trade_licence', 1, '{{doc}}', true, NULL),
    (a_acct, 'RAK', 'Business account', 'moa', 2, '{{doc}}', true, NULL);
  PERFORM desk_bank_code_set(u_owner, a_acct, 'RAK', 'RAK');
  SELECT x.case_id INTO k_r
    FROM desk_case_open(a_acct, 'RGS-1', 'Kite General Trading', 'RAK', 'Business account', c_own, u_agent, NULL, now()) x;
  -- Both files pass while the reviewer is off: 225's trigger queues nothing.
  f_tl := pg_temp.rgs_file(a_acct, c_own, cv_own, k_r);
  PERFORM pg_temp.rgs_set(f_tl, 'passed', 'trade_licence', 1, today + 400);
  f_moa := pg_temp.rgs_file(a_acct, c_own, cv_own, k_r);
  PERFORM pg_temp.rgs_set(f_moa, 'passed', 'moa', 1, NULL);

  -- ---------- 1. asking for a review ----------
  r := pg_temp.rgs_try(format('SELECT desk_case_request_review(%L, %L, %L)::text', u_agent, a_acct, k_r));
  n := n + 1; failed := failed || pg_temp.rgs_ok(r LIKE 'ERROR % REVIEWER_OFF:%',
    format('a review was asked with the reviewer off (%s)', r));
  PERFORM case_settings_set_review(u_owner, a_acct, true, false);
  j := desk_case_ready(u_agent, a_acct, k_r, now());
  n := n + 1; failed := failed || pg_temp.rgs_ok(pg_temp.rgs_blockers(j) = 'NO_SIGN_OFF'
    AND pg_temp.rgs_queued(k_r) = 0,
    format('files that passed before the reviewer went on should leave NO_SIGN_OFF and nothing queued (%s)', j->'blockers'));
  n := n + 1; failed := failed || pg_temp.rgs_ok(desk_case_request_review(u_agent, a_acct, k_r) IS TRUE
    AND pg_temp.rgs_queued(k_r) = 1,
    'asking for a review with none on its way did not queue one');
  n := n + 1; failed := failed || pg_temp.rgs_ok(desk_case_request_review(u_agent, a_acct, k_r) IS FALSE
    AND (SELECT count(*) FROM case_review_queue q WHERE q.case_id = k_r) = 1,
    'asking again while a review is queued queued another');
  -- The worker runs: the queue row is done and a draft waits.
  UPDATE case_review_queue SET state = 'done' WHERE case_id = k_r;
  SELECT x.draft_id INTO d1 FROM case_review_draft_create(k_r,
    '{"checklist": [], "flags": [], "narrative": ""}'::jsonb, 'deterministic', encode(sha256('rgs376-1'::bytea), 'hex')) x;
  n := n + 1; failed := failed || pg_temp.rgs_ok(desk_case_request_review(u_agent, a_acct, k_r) IS FALSE
    AND pg_temp.rgs_queued(k_r) = 0,
    'asking while a draft is pending queued a review');
  -- A rejected draft: the case may ask again.
  PERFORM case_review_draft_decide(u_agent, k_r, d1, false);
  n := n + 1; failed := failed || pg_temp.rgs_ok(desk_case_request_review(u_agent, a_acct, k_r) IS TRUE
    AND pg_temp.rgs_queued(k_r) = 1,
    'a case whose draft was rejected could not ask for another');
  UPDATE case_review_queue SET state = 'done' WHERE case_id = k_r;
  -- The rejected draft is older than everything below.
  UPDATE case_review_drafts SET created_at = now() - interval '1 hour' WHERE id = d1;

  -- ---------- 2. refusals ----------
  r := pg_temp.rgs_try(format('SELECT desk_case_request_review(%L, %L, %L)::text', u_other, b_acct, k_r));
  n := n + 1; failed := failed || pg_temp.rgs_ok(r LIKE 'ERROR % CASE_NOT_FOUND:%',
    format('another workspace asked a review of this case in its own account (%s)', r));
  r := pg_temp.rgs_try(format('SELECT desk_case_request_review(%L, %L, %L)::text', u_other, a_acct, k_r));
  n := n + 1; failed := failed || pg_temp.rgs_ok(r LIKE 'ERROR % CASE_NOT_FOUND:%',
    format('someone of another workspace asked a review of this case (%s)', r));
  r := pg_temp.rgs_try(format('SELECT desk_case_request_review(%L, %L, %L)::text', u_agent2, a_acct, k_r));
  n := n + 1; failed := failed || pg_temp.rgs_ok(r LIKE 'ERROR % CASE_NOT_FOUND:%'
    AND pg_temp.rgs_queued(k_r) = 0,
    format('someone who cannot read the case asked a review of it (%s)', r));

  -- ---------- 3. the sign-off covers only what the draft saw ----------
  -- An old draft (made ten minutes ago), the MOA passing five minutes
  -- ago, the draft approved now: it never saw that MOA.
  SELECT x.draft_id INTO d2 FROM case_review_draft_create(k_r,
    '{"checklist": [], "flags": [], "narrative": ""}'::jsonb, 'deterministic', encode(sha256('rgs376-2'::bytea), 'hex')) x;
  UPDATE case_review_drafts SET created_at = now() - interval '10 minutes' WHERE id = d2;
  UPDATE case_document_files SET passed_at = now() - interval '5 minutes' WHERE id = f_moa;
  UPDATE case_document_files SET passed_at = now() - interval '20 minutes' WHERE id = f_tl;
  PERFORM case_review_draft_decide(u_agent, k_r, d2, true);
  j := desk_case_ready(u_agent, a_acct, k_r, now());
  n := n + 1; failed := failed || pg_temp.rgs_ok(NOT (j->>'ready')::boolean
    AND pg_temp.rgs_blockers(j) = 'SIGN_OFF_STALE' AND j->'sign_off'->>'status' = 'stale',
    format('an old draft approved after a newer file passed counted as a sign-off (%s)', j));
  -- With the gate on, the build is refused.
  PERFORM desk_gate_set(u_owner, a_acct, true);
  r := pg_temp.rgs_try(format('SELECT case_file_build_gate(%L, %L)::text', u_owner, k_r));
  n := n + 1; failed := failed || pg_temp.rgs_ok(r LIKE 'ERROR 23514 READY_CHECK_FAILED:%SIGN_OFF_STALE%',
    format('the build went through on a sign-off that never saw the newest file (%s)', r));
  -- The way out: ask, the worker drafts afresh, a person approves.
  n := n + 1; failed := failed || pg_temp.rgs_ok(desk_case_request_review(u_agent, a_acct, k_r) IS TRUE,
    'a stale sign-off could not ask for a new review');
  UPDATE case_review_queue SET state = 'done' WHERE case_id = k_r;
  SELECT x.draft_id INTO d1 FROM case_review_draft_create(k_r,
    '{"checklist": [], "flags": [], "narrative": ""}'::jsonb, 'deterministic', encode(sha256('rgs376-3'::bytea), 'hex')) x;
  PERFORM case_review_draft_decide(u_agent, k_r, d1, true);
  j := desk_case_ready(u_agent, a_acct, k_r, now());
  r := pg_temp.rgs_try(format('SELECT case_file_build_gate(%L, %L)::text', u_owner, k_r));
  n := n + 1; failed := failed || pg_temp.rgs_ok((j->>'ready')::boolean AND pg_temp.rgs_blockers(j) = ''
    AND j->'sign_off'->>'status' = 'approved' AND (j->'sign_off'->>'decided_by')::uuid = u_agent AND r = '1',
    format('a draft created after the newest pass and approved is not a sign-off (%s, %s)', j, r));

  -- ---------- 4. a closed case ----------
  UPDATE cases SET stage = 'Withdrawn', closed_at = now() WHERE id = k_r;
  r := pg_temp.rgs_try(format('SELECT desk_case_request_review(%L, %L, %L)::text', u_agent, a_acct, k_r));
  n := n + 1; failed := failed || pg_temp.rgs_ok(r LIKE 'ERROR % CASE_CLOSED:%',
    format('a closed case asked for a review (%s)', r));

  -- ---------- 5. grants ----------
  n := n + 1; failed := failed || pg_temp.rgs_ok(
    has_function_privilege('service_role', 'public.desk_case_request_review(uuid, uuid, uuid)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.desk_case_request_review(uuid, uuid, uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.desk_case_request_review(uuid, uuid, uuid)', 'EXECUTE')
    AND NOT has_function_privilege('service_role', 'public.desk_case_ready_eval(uuid, timestamptz)', 'EXECUTE'),
    'grants');

  RAISE EXCEPTION 'RGS376_ROLLBACK';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'RGS376_ROLLBACK' THEN RAISE; END IF;
  END;

  IF n <> 15 THEN RAISE EXCEPTION 'verify-ready-gate-signoff: only % checks ran', n; END IF;
  failed := array_remove(failed, NULL);
  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-ready-gate-signoff failed: %', array_to_string(failed, '; ');
  END IF;
  RAISE NOTICE 'verify-ready-gate-signoff: % checks passed', n;
END $verify$;
