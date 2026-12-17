-- Behavioural regression suite for the bank pack agent (433).
--
-- Switches: agent_keys() lists bank_pack and agent_settings_agent_check
-- takes it; a missing row is on, and an owner switches it off and on.
-- agent_bank_pack_cases (service role only) answers a workspace's open
-- case in stage Review that is File ready (181), passes the Ready check
-- (366/376: with the reviewer on, not without a sign-off) and has no
-- ready build, and not one in another stage, one that is not File
-- ready, one with a ready build (a superseded one does not count), one
-- with a withdrawal request in a live state (a settled one does not
-- count), nor another workspace's case. Each row names the case's
-- coordinator while they hold the case's bank, else the leader of the
-- case agent's team, else nobody (NULL); `since` is no earlier than
-- the moment the case entered its stage, nor the newest file's pass.
-- The limit caps one workspace's answer.
--
-- ONE statement, as verify-case-agents.sql: the fixtures (bp433-) are
-- rolled back by a sentinel exception and the collected results
-- survive. A writing call's result is taken first and its effect read in
-- a later statement.

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000432001';
  u_coord  UUID := '00000000-0000-4000-8000-000000432002';  -- holds ADCB
  u_coord2 UUID := '00000000-0000-4000-8000-000000432003';  -- holds no bank
  u_agent  UUID := '00000000-0000-4000-8000-000000432004';  -- in u_lead's team
  u_agent2 UUID := '00000000-0000-4000-8000-000000432005';  -- in no team
  u_lead   UUID := '00000000-0000-4000-8000-000000432006';
  u_bown   UUID := '00000000-0000-4000-8000-000000432007';
  u_bcoord UUID := '00000000-0000-4000-8000-000000432008';  -- an agent of B, holds ADCB there
  sha      TEXT := repeat('a', 64);
  spec     JSONB := '[{"doc_key": "passport", "name_pattern": "{{doc}}", "position": 1, "merged": false},
                      {"doc_key": "emirates_id", "name_pattern": "{{doc}}", "position": 2, "merged": false}]';
  a_acct   UUID;
  b_acct   UUID;
  wa       UUID;
  wb       UUID;
  ca       UUID;
  cb       UUID;
  tm       UUID;
  w1       UUID;
  k1 UUID; k2 UUID; k3 UUID; k4 UUID; k5 UUID; k6 UUID; k7 UUID; kb UUID; kx UUID;
  q        RECORD;
  r        TEXT;
  n        INT := 0;
  failed   TEXT[] := '{}';
BEGIN
  BEGIN
  -- Run a statement as p_role (NULL: as the current user) signed in as
  -- p_uid: a SELECT's value, 'ok', or 'ERROR <sqlstate>: <message>'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.bp_try(p_role text, p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text;
    BEGIN
      BEGIN
        IF p_role IS NOT NULL THEN
          PERFORM set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
          PERFORM set_config('request.jwt.claims',
            json_build_object('sub', p_uid, 'role', p_role)::text, true);
          EXECUTE format('SET LOCAL ROLE %I', p_role);
        END IF;
        IF p_sql ILIKE 'select%' THEN
          EXECUTE p_sql INTO v;
        ELSE
          EXECUTE p_sql;
        END IF;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN coalesce(v, 'ok');
      EXCEPTION WHEN OTHERS THEN
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ERROR ' || SQLSTATE || ': ' || SQLERRM;
      END;
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.bp_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  -- A staff-uploaded PDF of a contact (as verify-case-file-builds.sql).
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.bp_doc(p_account uuid, p_contact uuid)
    RETURNS uuid LANGUAGE sql AS $body$
      SELECT x.document_id FROM public.customer_documents_record_internal(p_account, p_contact, 'staff_upload',
        'document', 'case-files', 'v433/' || gen_random_uuid()::text || '.pdf', now(), 'application/pdf',
        'scan.pdf', NULL, (SELECT k.user_id FROM public.contacts k WHERE k.id = p_contact)) x
    $body$
  $fn$;
  -- A fresh document of the case's customer, registered, classified as
  -- p_key and passed (no expiry date); returns the file id.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.bp_file(p_actor uuid, p_case uuid, p_key text)
    RETURNS uuid LANGUAGE plpgsql AS $body$
    DECLARE v_c public.cases%ROWTYPE; v_f uuid; v_seq int;
    BEGIN
      SELECT * INTO v_c FROM public.cases WHERE id = p_case;
      v_f := public.case_document_file_register(p_actor, p_case, pg_temp.bp_doc(v_c.account_id, v_c.contact_id));
      SELECT x.classify_seq INTO v_seq FROM public.case_document_file_classify(p_actor, v_f, p_key) x;
      PERFORM public.case_document_file_check_result(v_f, p_key, v_seq,
        jsonb_build_array(jsonb_build_object('name', 'size', 'ok', true, 'detail', 'ok')), 1, NULL);
      RETURN v_f;
    END $body$
  $fn$;
  -- The ids agent_bank_pack_cases answers for a workspace, sorted.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.bp_ids(p_account uuid, p_limit int DEFAULT 500)
    RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce(string_agg(x.case_id::text, ',' ORDER BY x.case_id::text), '')
        FROM public.agent_bank_pack_cases(p_account, now(), p_limit) x
    $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'bp433-owner@example.invalid'), (u_coord, 'bp433-coord@example.invalid'),
    (u_coord2, 'bp433-coord2@example.invalid'), (u_agent, 'bp433-agent@example.invalid'),
    (u_agent2, 'bp433-agent2@example.invalid'), (u_lead, 'bp433-lead@example.invalid'),
    (u_bown, 'bp433-bown@example.invalid'), (u_bcoord, 'bp433-bcoord@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_bown;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision two accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent'
   WHERE user_id IN (u_coord, u_coord2, u_agent, u_agent2);
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id = u_lead;
  UPDATE profiles SET account_id = b_acct, account_role = 'agent' WHERE user_id = u_bcoord;
  DELETE FROM public.agent_settings WHERE account_id IN (a_acct, b_acct);
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'BP433-A1', 'x', 'connected', true) RETURNING id INTO wa;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_bown, b_acct, 'whapi', 'BP433-B1', 'x', 'connected', true) RETURNING id INTO wb;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_owner, '971500432001', 'BP433 A')
    RETURNING id INTO ca;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (b_acct, u_bown, '971500432002', 'BP433 B')
    RETURNING id INTO cb;
  -- u_lead leads a team u_agent is in; u_agent2 is in no team.
  INSERT INTO teams (account_id, name, leader_user_id) VALUES (a_acct, 'BP433 team', u_lead) RETURNING id INTO tm;
  INSERT INTO team_members (team_id, user_id, account_id) VALUES (tm, u_agent, a_acct);
  SET CONSTRAINTS ALL IMMEDIATE;

  -- k1: coordinator u_coord (holds ADCB). k2: coordinator u_coord2 (holds
  -- no bank). k3: not File ready. k4: File ready, not in Review. k5: a
  -- ready build. k6: a live withdrawal request. k7: agent u_agent2, no
  -- coordinator, in no team.
  -- Review is a pre-submission stage, so these are leads (no submission
  -- group; 130's cases_presub_group). One open lead per contact and bank,
  -- so each case has its own contact.
  INSERT INTO case_banks (account_id, code, name) VALUES (a_acct, 'ADCB', 'ADCB Bank'), (b_acct, 'ADCB', 'ADCB Bank')
  ON CONFLICT DO NOTHING;
  FOR q IN SELECT * FROM (VALUES
      (1, 'BP433-1', u_coord, u_agent), (2, 'BP433-2', u_coord2, u_agent), (3, 'BP433-3', u_coord, u_agent),
      (4, 'BP433-4', u_coord, u_agent), (5, 'BP433-5', u_coord, u_agent), (6, 'BP433-6', u_coord, u_agent),
      (7, 'BP433-7', NULL::uuid, u_agent2)) v(i, ref, coord, agent) LOOP
    INSERT INTO contacts (account_id, user_id, phone, name)
    VALUES (a_acct, q.agent, '97150043210' || q.i::text, q.ref) RETURNING id INTO ca;  -- the agent's own contact: 130 needs the agent to see it
    kx := case_open_lead(u_owner, a_acct, ca, 'ADCB', 'Loan', q.agent, 1000, q.coord);
    IF kx IS NULL OR NOT EXISTS (SELECT 1 FROM cases WHERE id = kx AND agent_id = q.agent
                                   AND coordinator_id IS NOT DISTINCT FROM q.coord) THEN
      RAISE EXCEPTION 'fixture: case % was not opened with its agent and coordinator', q.ref;
    END IF;
    CASE q.i WHEN 1 THEN k1 := kx; WHEN 2 THEN k2 := kx; WHEN 3 THEN k3 := kx; WHEN 4 THEN k4 := kx;
             WHEN 5 THEN k5 := kx; WHEN 6 THEN k6 := kx; ELSE k7 := kx; END CASE;
  END LOOP;
  -- B's case has a coordinator who holds the bank, so it has someone to
  -- build it (433 answers only cases with an assignee).
  INSERT INTO coordinator_banks (account_id, user_id, bank_code) VALUES (b_acct, u_bcoord, 'ADCB')
  ON CONFLICT DO NOTHING;
  kb := case_open_lead(u_bown, b_acct, cb, 'ADCB', 'Loan', u_bown, 1000, u_bcoord);
  INSERT INTO case_doc_requirements (account_id, bank_code, product, doc_key, label, position) VALUES
    (a_acct, 'ADCB', 'Loan', 'passport', 'Passport', 1),
    (a_acct, 'ADCB', 'Loan', 'emirates_id', 'Emirates ID', 2),
    (b_acct, 'ADCB', 'Loan', 'passport', 'Passport', 1),
    (b_acct, 'ADCB', 'Loan', 'emirates_id', 'Emirates ID', 2);
  PERFORM case_file_spec_set(u_owner, 'ADCB', 'Loan', spec);
  PERFORM case_file_spec_set(u_bown, 'ADCB', 'Loan', spec);
  INSERT INTO coordinator_banks (account_id, user_id, bank_code) VALUES (a_acct, u_coord, 'ADCB')
  ON CONFLICT DO NOTHING;
  FOREACH kx IN ARRAY ARRAY[k1, k2, k4, k5, k6, k7] LOOP
    PERFORM pg_temp.bp_file(u_owner, kx, 'passport');
    PERFORM pg_temp.bp_file(u_owner, kx, 'emirates_id');
  END LOOP;
  PERFORM pg_temp.bp_file(u_owner, k3, 'passport');
  PERFORM pg_temp.bp_file(u_bown, kb, 'passport');
  PERFORM pg_temp.bp_file(u_bown, kb, 'emirates_id');
  UPDATE cases SET stage = 'Review' WHERE id IN (k1, k2, k3, k5, k6, k7, kb);
  -- k5's build, as 182 records one (the fixture writes the row itself).
  INSERT INTO case_file_builds (account_id, case_id, version, built_by, merged, manifest, object_path, sha256)
  VALUES (a_acct, k5, 1, u_coord, false, '[{"position": 1}]'::jsonb,
          'cases/' || k5::text || '/index-' || sha || '.pdf', sha);
  INSERT INTO case_withdrawal_requests (account_id, case_id, state, reason, requested_by)
  VALUES (a_acct, k6, 'interview', 'the customer withdraws', u_agent) RETURNING id INTO w1;
  IF NOT case_file_ready(k1) OR case_file_ready(k3) OR NOT case_file_ready(k4) OR NOT case_file_ready(kb)
     OR (SELECT stage FROM cases WHERE id = k4) = 'Review' THEN
    RAISE EXCEPTION 'fixture: k1/k4/kb not File ready, k3 File ready, or k4 in Review';
  END IF;

  -- ---------- 1. the switch ----------
  n := n + 1; failed := failed || pg_temp.bp_ok('bank_pack' = ANY (agent_keys()),
    'agent_keys() does not list bank_pack');
  n := n + 1; failed := failed || pg_temp.bp_ok(agent_enabled(a_acct, 'bank_pack'),
    'with no row the bank pack agent is not on');
  r := pg_temp.bp_try('authenticated', u_owner, 'SELECT public.agent_set_enabled(''bank_pack'', false)');
  n := n + 1; failed := failed || pg_temp.bp_ok(r::jsonb ->> 'enabled' = 'false',
    'the owner could not switch the bank pack agent off (' || r || ')');
  n := n + 1; failed := failed || pg_temp.bp_ok(
    NOT agent_enabled(a_acct, 'bank_pack') AND agent_enabled(b_acct, 'bank_pack'),
    'switching off did not take, or reached another workspace');
  r := pg_temp.bp_try('authenticated', u_owner, 'SELECT public.agent_set_enabled(''bank_pack'', true)');
  n := n + 1; failed := failed || pg_temp.bp_ok(r::jsonb ->> 'enabled' = 'true',
    'the owner could not switch the bank pack agent on (' || r || ')');

  -- ---------- 2. which cases ----------
  r := pg_temp.bp_ids(a_acct);
  n := n + 1; failed := failed || pg_temp.bp_ok(
    r = (SELECT string_agg(x::text, ',' ORDER BY x::text) FROM unnest(ARRAY[k1, k2]) x),
    'the ready cases are not exactly k1 and k2 (k7 has nobody to build it) (' || r || ')');
  r := pg_temp.bp_ids(b_acct);
  n := n + 1; failed := failed || pg_temp.bp_ok(r = kb::text,
    'workspace B was not answered just its own ready case (' || r || ')');
  -- The limit caps one workspace's answer.
  r := pg_temp.bp_try(NULL, NULL, format(
    'SELECT count(*)::text FROM public.agent_bank_pack_cases(%L, now(), 1)', a_acct));
  n := n + 1; failed := failed || pg_temp.bp_ok(r = '1', 'the limit did not cap the answer (' || r || ')');
  r := pg_temp.bp_try(NULL, NULL, format(
    'SELECT count(*)::text FROM public.agent_bank_pack_cases(%L, NULL, 500)', a_acct));
  n := n + 1; failed := failed || pg_temp.bp_ok(r = '0', 'no clock still answered rows (' || r || ')');

  -- ---------- 3. who would build it ----------
  n := n + 1; failed := failed || pg_temp.bp_ok(
    (SELECT x.assignee = u_coord AND x.bank_code = 'ADCB' AND x.account_id = a_acct
       FROM agent_bank_pack_cases(a_acct, now(), 500) x WHERE x.case_id = k1),
    'k1 is not its coordinator''s, who holds the bank');
  n := n + 1; failed := failed || pg_temp.bp_ok(
    (SELECT x.assignee = u_lead FROM agent_bank_pack_cases(a_acct, now(), 500) x WHERE x.case_id = k2),
    'k2 (its coordinator holds no bank) is not the team leader''s');
  n := n + 1; failed := failed || pg_temp.bp_ok(
    NOT EXISTS (SELECT 1 FROM agent_bank_pack_cases(a_acct, now(), 500) x WHERE x.case_id = k7),
    'k7 (no coordinator, no team) was answered');
  -- The stage UPDATE above wrote no history row: record k1's entry into
  -- Review as the app does, so the `since` check below has one to compare.
  INSERT INTO case_stage_history (case_id, account_id, from_stage, to_stage, actor_id, actor_role)
  VALUES (k1, a_acct, NULL, 'Review', u_owner, 'admin');
  n := n + 1; failed := failed || pg_temp.bp_ok(
    (SELECT x.since >= (SELECT max(h.changed_at) FROM case_stage_history h WHERE h.case_id = k1 AND h.to_stage = 'Review')
            AND x.since >= (SELECT max(coalesce(f.passed_at, f.classified_at)) FROM case_document_files f
                             WHERE f.case_id = k1 AND f.status = 'passed')
            AND x.since >= (SELECT opened_at FROM cases WHERE id = k1)
       FROM agent_bank_pack_cases(a_acct, now(), 500) x WHERE x.case_id = k1)
    IS TRUE,
    'k1''s since is earlier than its last stage entry or its newest pass');
  -- The coordinator gives up the bank: the team leader builds k1.
  DELETE FROM coordinator_banks WHERE account_id = a_acct AND user_id = u_coord AND bank_code = 'ADCB';
  n := n + 1; failed := failed || pg_temp.bp_ok(
    (SELECT x.assignee = u_lead FROM agent_bank_pack_cases(a_acct, now(), 500) x WHERE x.case_id = k1),
    'k1 stayed its coordinator''s after they gave up the bank');
  INSERT INTO coordinator_banks (account_id, user_id, bank_code) VALUES (a_acct, u_coord, 'ADCB');
  -- The agent is deactivated and so off the team: still the leader's (446).
  UPDATE profiles SET deactivated_at = now() WHERE user_id = u_agent;
  n := n + 1; failed := failed || pg_temp.bp_ok(
    (SELECT x.assignee = u_lead FROM agent_bank_pack_cases(a_acct, now(), 500) x WHERE x.case_id = k2) IS TRUE
    AND NOT EXISTS (SELECT 1 FROM team_members WHERE user_id = u_agent),
    'k2 is not their old team leader''s once its agent is deactivated');
  UPDATE profiles SET deactivated_at = NULL WHERE user_id = u_agent;
  INSERT INTO team_members (team_id, user_id, account_id) VALUES (tm, u_agent, a_acct);

  -- An open bank_pack proposal hides the case, so the limit is not spent
  -- on it. Rejected since the case last changed, it still does (or the
  -- agent would propose it again every 5 minutes); older than that
  -- change, the case is back.
  r := pg_temp.bp_try('service_role', NULL, format(
    'SELECT public.agent_proposal_create(%L, ''bank_pack'', ''case_file_build'', %L::jsonb, %L, ''case'', %L, %L, ''The case file is ready to build for ADCB.'', %L)',
    a_acct, jsonb_build_object('caseId', k1), repeat('b', 64), k1, k1, u_coord));
  n := n + 1; failed := failed || pg_temp.bp_ok(r ~ '^[0-9a-f-]{36}$', 'a bank pack proposal was refused (' || r || ')');
  r := pg_temp.bp_ids(a_acct);
  n := n + 1; failed := failed || pg_temp.bp_ok(r = k2::text,
    'an open bank_pack proposal did not hide its case (' || r || ')');
  r := pg_temp.bp_try(NULL, NULL, format(
    'SELECT count(*)::text FROM public.agent_bank_pack_cases(%L, now(), 1)', a_acct));
  n := n + 1; failed := failed || pg_temp.bp_ok(r = '1', 'the limit did not count only the cases left (' || r || ')');
  UPDATE agent_proposals SET status = 'rejected', decided_at = now(), decided_by = u_coord,
         created_at = clock_timestamp()
   WHERE case_id = k1 AND agent = 'bank_pack';
  r := pg_temp.bp_ids(a_acct);
  n := n + 1; failed := failed || pg_temp.bp_ok(r = k2::text,
    'a proposal rejected since the case last changed did not keep it out (' || r || ')');
  UPDATE agent_proposals SET created_at = now() - interval '2 days', expires_at = now() + interval '1 day'
   WHERE case_id = k1 AND agent = 'bank_pack';
  r := pg_temp.bp_ids(a_acct);
  n := n + 1; failed := failed || pg_temp.bp_ok(position(k1::text IN r) > 0,
    'a settled proposal made before the case last changed still hid it (' || r || ')');

  -- ---------- 4. what takes a case out, and back ----------
  -- A superseded build is no ready build.
  UPDATE case_file_builds SET status = 'superseded' WHERE case_id = k5;
  r := pg_temp.bp_ids(a_acct);
  n := n + 1; failed := failed || pg_temp.bp_ok(position(k5::text IN r) > 0,
    'a case whose only build is superseded was not answered (' || r || ')');
  -- A settled withdrawal request does not hold the case.
  UPDATE case_withdrawal_requests SET state = 'cancelled' WHERE id = w1;
  r := pg_temp.bp_ids(a_acct);
  n := n + 1; failed := failed || pg_temp.bp_ok(position(k6::text IN r) > 0,
    'a case with a cancelled withdrawal request was not answered (' || r || ')');
  -- With the reviewer on, a case without a sign-off does not pass the
  -- Ready check (366/376), though every file passed.
  PERFORM case_settings_set_review(u_owner, a_acct, true, false);
  r := pg_temp.bp_ids(a_acct);
  n := n + 1; failed := failed || pg_temp.bp_ok(r = '',
    'with the reviewer on, cases with no sign-off were answered (' || r || ')');
  PERFORM case_settings_set_review(u_owner, a_acct, false, false);

  -- ---------- 5. grants ----------
  r := pg_temp.bp_try('authenticated', u_owner, format(
    'SELECT count(*)::text FROM public.agent_bank_pack_cases(%L, now(), 500)', a_acct));
  n := n + 1; failed := failed || pg_temp.bp_ok(r LIKE 'ERROR 42501%', 'a signed-in person read the ready cases (' || r || ')');
  r := pg_temp.bp_try('service_role', NULL, format(
    'SELECT count(*)::text FROM public.agent_bank_pack_cases(%L, now(), 500)', a_acct));
  n := n + 1; failed := failed || pg_temp.bp_ok(r ~ '^[0-9]+$', 'the service role could not read the ready cases (' || r || ')');
  n := n + 1; failed := failed || pg_temp.bp_ok(
    NOT has_function_privilege('anon', 'public.agent_bank_pack_cases(uuid, timestamptz, integer)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.agent_bank_pack_cases(uuid, timestamptz, integer)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.agent_bank_pack_cases(uuid, timestamptz, integer)', 'EXECUTE'),
    'grants: agent_bank_pack_cases is not service-role only');

  -- Undo every fixture; `failed` and `n` survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZT433', MESSAGE = 'verify-bank-pack-agent rollback';
  EXCEPTION WHEN SQLSTATE 'ZT433' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'bank pack agent verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'bank pack agent verification passed (% checks)', n;
END
$verify$;
