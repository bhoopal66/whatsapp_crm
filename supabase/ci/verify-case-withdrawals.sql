-- Behavioural regression suite for customer withdrawals and the daily
-- follow-up (429).
--
-- The interview chat (case_withdrawal_chat) holds a sales chat's customer
-- and coordinator text, and never a personal chat, a message sent through
-- a personal number, a chat with an hr_conversations row, a chat on an HR
-- line, or a chat in any department inbox other than sales. The run day
-- (private.cwa_run_day) is today once run_at has passed, else yesterday,
-- due for 3 hours, never twice; case_followup_claim_runs leases a
-- workspace for 30 minutes and case_followup_finish_run marks the day
-- (true only the first time). The main path: an admin opens, the agent
-- asks the coordinator, the coordinator answers, the RO and the leader are
-- asked; someone taken off the case cannot answer (QUESTION_NOT_FOUND);
-- the opener cannot decide (SAME_PERSON), nor the case's own RO or
-- coordinator whatever their role (OWN_CASE); the owner approves someone
-- else's case; the coordinator submits; a repeated applied ack is a
-- success, an unknown request is not. Grants: the four tables are FORCE
-- RLS with no client grant, every 429 function is the service role's
-- only, the private helpers nobody's.
--
-- The notifier and the settings: case_followup_settings_set refuses a Meta
-- number, a personal number and a bank-guest digest person and takes a
-- company linked-device number; case_followup_record does not put a second
-- daily_followup / no_contact question to a person with one open on the
-- case (abroad_return still asked) and asks no deactivated member;
-- case_followup_due names no deactivated leader; case_questions_claim_notify
-- skips a question 25 h old, one with 5 attempts, one to a person moved off
-- the case and one to a deactivated member, and claims a fresh one once;
-- case_questions_notify_failed gives the claim back and counts it. Re-ask:
-- case_withdrawal_agent_work supersedes the feedback question of an RO or
-- leader moved off the case and puts it to the current one, and moves a
-- request whose questions are all answered or superseded to
-- awaiting_leader.
--
-- ONE statement, as verify-change-checks.sql: the fixtures (verify-cw-)
-- are rolled back by a sentinel exception and the collected results
-- survive. A writing call's result is taken first and its effect read in
-- a later statement.

DO $verify$
DECLARE
  u_own    UUID := '00000000-0000-4000-8000-000000429001';
  u_adm    UUID := '00000000-0000-4000-8000-000000429002';
  u_lead   UUID := '00000000-0000-4000-8000-000000429003';
  u_agent  UUID := '00000000-0000-4000-8000-000000429004';
  u_coord  UUID := '00000000-0000-4000-8000-000000429005';
  u_agent2 UUID := '00000000-0000-4000-8000-000000429006';
  u_lead2  UUID := '00000000-0000-4000-8000-000000429007';
  u_guest  UUID := '00000000-0000-4000-8000-000000429008';
  w_meta   UUID;
  ct2      UUID;
  grp2     UUID;
  k2       UUID;
  tm2      UUID;
  req2     UUID;
  q_a2     UUID;
  q_l2     UUID;
  q_n      UUID;
  ck       UUID;
  q_f1     UUID;
  q_f2     UUID;
  q_f3     UUID;
  q_mv     UUID;
  q_gone   UUID;
  v_today  DATE := (now() AT TIME ZONE 'Asia/Dubai')::date;
  a_acct   UUID;
  w1       UUID;
  w_pn     UUID;
  ct       UUID;
  grp      UUID;
  k        UUID;
  tm       UUID;
  conv_co  UUID;
  conv_pe  UUID;
  req      UUID;
  q_c      UUID;
  q_a      UUID;
  q_l      UUID;
  v_day    DATE;
  r        TEXT;
  n        INT := 0;
  failed   TEXT[] := '{}';
BEGIN
  BEGIN
  -- Run a statement: a SELECT's value, 'ok', or 'ERROR <sqlstate>: <message>'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.cw_try(p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text;
    BEGIN
      BEGIN
        IF p_sql ILIKE 'select%' THEN
          EXECUTE p_sql INTO v;
        ELSE
          EXECUTE p_sql;
        END IF;
        RETURN coalesce(v, 'ok');
      EXCEPTION WHEN OTHERS THEN
        RETURN 'ERROR ' || SQLSTATE || ': ' || SQLERRM;
      END;
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.cw_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  -- Whether the interview chat of p_req holds a message with this text.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.cw_in_chat(p_req uuid, p_body text)
    RETURNS boolean LANGUAGE sql AS $body$
      SELECT EXISTS (SELECT 1 FROM public.case_withdrawal_chat(p_req, 200) x WHERE x.body = p_body)
    $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_own, 'verify-cw-own@example.invalid'), (u_adm, 'verify-cw-adm@example.invalid'),
    (u_lead, 'verify-cw-lead@example.invalid'), (u_agent, 'verify-cw-agent@example.invalid'),
    (u_coord, 'verify-cw-coord@example.invalid'), (u_agent2, 'verify-cw-agent2@example.invalid'),
    (u_lead2, 'verify-cw-lead2@example.invalid'), (u_guest, 'verify-cw-guest@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_own;
  IF a_acct IS NULL THEN RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account'; END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'admin' WHERE user_id = u_adm;
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id IN (u_lead, u_lead2);
  UPDATE profiles SET account_id = a_acct, account_role = 'bank_guest', bank_code = 'ENBD' WHERE user_id = u_guest;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_agent, u_coord, u_agent2);
  INSERT INTO teams (account_id, name, leader_user_id) VALUES (a_acct, 'verify-cw team', u_lead) RETURNING id INTO tm;
  INSERT INTO team_members (team_id, user_id, account_id) VALUES (tm, u_agent, a_acct);
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_own, a_acct, 'whapi', 'VERIFY-CW-A1', 'x', 'connected', true) RETURNING id INTO w1;
  INSERT INTO contacts (account_id, user_id, phone, name)
  VALUES (a_acct, u_agent, '971500429001', 'verify-cw 1') RETURNING id INTO ct;
  SET CONSTRAINTS ALL IMMEDIATE;
  grp := (SELECT x.group_id FROM sg_open(a_acct, 'VERIFY-CW-1', ct, w1, 'case 1', NULL,
            jsonb_build_array(jsonb_build_object('user_id', u_agent, 'label', 'agent')), NULL) x);
  k := (SELECT x.case_id FROM case_open(grp, 'ENBD', NULL, 'Card', NULL, NULL) x);
  IF k IS NULL OR NOT EXISTS (SELECT 1 FROM cases WHERE id = k AND agent_id = u_agent) THEN
    RAISE EXCEPTION 'fixture: the case was not opened with u_agent as its agent';
  END IF;
  UPDATE cases SET coordinator_id = u_coord WHERE id = k;

  -- The contact's one company chat (conversations_company_chat), on w1.
  INSERT INTO conversations (account_id, user_id, contact_id, assigned_agent_id)
  VALUES (a_acct, u_coord, ct, u_coord)
  ON CONFLICT (account_id, contact_id) WHERE personal_owner_id IS NULL DO NOTHING;
  SELECT id INTO conv_co FROM conversations
   WHERE account_id = a_acct AND contact_id = ct AND personal_owner_id IS NULL;
  UPDATE conversations SET channel_id = w1, send_channel_id = NULL WHERE id = conv_co;
  INSERT INTO messages (conversation_id, channel_id, sender_type, sender_id, content_text, status) VALUES
    (conv_co, w1, 'customer', NULL, 'verify-cw sales customer', 'delivered'),
    (conv_co, w1, 'agent', u_coord, 'verify-cw sales coordinator', 'sent'),
    (conv_co, w1, 'agent', u_agent, 'verify-cw sales someone else', 'sent');
  -- The coordinator's own personal number and personal chat with the
  -- customer, and a company-chat message sent through that number. The
  -- guards refuse a number nobody was allowed and a company message on
  -- it, so they are off for the fixture (as verify-agent-results.sql).
  ALTER TABLE whatsapp_config DISABLE TRIGGER USER;
  ALTER TABLE conversations DISABLE TRIGGER USER;
  ALTER TABLE messages DISABLE TRIGGER USER;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_personal, is_primary)
  VALUES (u_coord, a_acct, 'openwa', 'verify-cw-pn', 't', 'connected', true, false) RETURNING id INTO w_pn;
  INSERT INTO conversations (account_id, user_id, contact_id, personal_owner_id, channel_id)
  VALUES (a_acct, u_coord, ct, u_coord, w_pn) RETURNING id INTO conv_pe;
  INSERT INTO messages (conversation_id, channel_id, sender_type, sender_id, content_text, status) VALUES
    (conv_pe, w_pn, 'customer', NULL, 'verify-cw personal customer', 'delivered'),
    (conv_pe, w_pn, 'agent', u_coord, 'verify-cw personal coordinator', 'sent'),
    (conv_co, w_pn, 'customer', NULL, 'verify-cw through a personal number', 'delivered');
  ALTER TABLE messages ENABLE TRIGGER USER;
  ALTER TABLE conversations ENABLE TRIGGER USER;
  ALTER TABLE whatsapp_config ENABLE TRIGGER USER;

  -- ---------- main path: open, interview ----------
  r := pg_temp.cw_try(format('SELECT public.case_withdrawal_open(%L, %L, %L)::text',
         u_adm, k, 'customer found a lower rate elsewhere'));
  n := n + 1; failed := failed || pg_temp.cw_ok(r NOT LIKE 'ERROR%', 'an admin could not open a withdrawal (' || r || ')');
  req := CASE WHEN r LIKE 'ERROR%' THEN NULL ELSE r::uuid END;
  IF req IS NULL THEN RAISE EXCEPTION 'fixture: no request (%)', r; END IF;
  n := n + 1; failed := failed || pg_temp.cw_ok(
    (SELECT w.step FROM case_withdrawal_agent_work(100) w WHERE w.request_id = req) = 'ask_coordinator',
    'a new request is not waiting for the coordinator''s questions');

  -- ---------- fix 1: the interview chat ----------
  n := n + 1; failed := failed || pg_temp.cw_ok(pg_temp.cw_in_chat(req, 'verify-cw sales customer'),
    'a sales chat''s customer text is not in the interview chat');
  n := n + 1; failed := failed || pg_temp.cw_ok(pg_temp.cw_in_chat(req, 'verify-cw sales coordinator'),
    'the coordinator''s text in a sales chat is not in the interview chat');
  n := n + 1; failed := failed || pg_temp.cw_ok(NOT pg_temp.cw_in_chat(req, 'verify-cw sales someone else'),
    'another staff member''s text is in the interview chat');
  n := n + 1; failed := failed || pg_temp.cw_ok(
    NOT pg_temp.cw_in_chat(req, 'verify-cw personal customer')
    AND NOT pg_temp.cw_in_chat(req, 'verify-cw personal coordinator'),
    'the coordinator''s personal chat is in the interview chat');
  n := n + 1; failed := failed || pg_temp.cw_ok(NOT pg_temp.cw_in_chat(req, 'verify-cw through a personal number'),
    'a message through a personal number is in the interview chat');

  INSERT INTO hr_conversations (conversation_id, account_id, inbox) VALUES (conv_co, a_acct, 'dept');
  n := n + 1; failed := failed || pg_temp.cw_ok(NOT pg_temp.cw_in_chat(req, 'verify-cw sales customer'),
    'a chat with an hr_conversations row is in the interview chat');
  DELETE FROM hr_conversations WHERE conversation_id = conv_co;

  INSERT INTO hr_lines (channel_id, account_id) VALUES (w1, a_acct);
  n := n + 1; failed := failed || pg_temp.cw_ok(NOT pg_temp.cw_in_chat(req, 'verify-cw sales customer'),
    'a chat on an HR line is in the interview chat');
  DELETE FROM hr_lines WHERE channel_id = w1;

  ALTER TABLE conversations DISABLE TRIGGER zz_conversations_inbox_department;
  UPDATE conversations SET inbox_department = 'hr' WHERE id = conv_co;
  n := n + 1; failed := failed || pg_temp.cw_ok(NOT pg_temp.cw_in_chat(req, 'verify-cw sales customer'),
    'a chat in the HR inbox is in the interview chat');
  UPDATE conversations SET inbox_department = 'it' WHERE id = conv_co;
  n := n + 1; failed := failed || pg_temp.cw_ok(NOT pg_temp.cw_in_chat(req, 'verify-cw sales customer'),
    'a chat in the IT inbox is in the interview chat');
  UPDATE conversations SET inbox_department = 'sales' WHERE id = conv_co;
  n := n + 1; failed := failed || pg_temp.cw_ok(pg_temp.cw_in_chat(req, 'verify-cw sales customer'),
    'a chat in the sales inbox is not in the interview chat');
  ALTER TABLE conversations ENABLE TRIGGER zz_conversations_inbox_department;

  -- ---------- main path: questions and answers ----------
  r := pg_temp.cw_try(format('SELECT public.case_withdrawal_agent_ask(%L, %L, %L::jsonb)::text', req, 'ask_coordinator',
         jsonb_build_array(jsonb_build_object('role', 'coordinator', 'user', u_coord,
                                              'question', 'Why does the customer withdraw?'))));
  n := n + 1; failed := failed || pg_temp.cw_ok(r = '1', 'the coordinator was not asked (' || r || ')');
  SELECT id INTO q_c FROM case_agent_questions WHERE request_id = req AND asked_user = u_coord;
  r := pg_temp.cw_try(format('SELECT public.case_question_answer(%L, %L, %L)::text', u_coord, q_c, 'they found a lower rate'));
  n := n + 1; failed := failed || pg_temp.cw_ok(r NOT LIKE 'ERROR%', 'the coordinator could not answer (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cw_ok(
    (SELECT w.step FROM case_withdrawal_agent_work(100) w WHERE w.request_id = req) = 'ask_feedback',
    'an answered interview is not waiting for the feedback questions');
  r := pg_temp.cw_try(format('SELECT public.case_withdrawal_agent_ask(%L, %L, %L::jsonb)::text', req, 'ask_feedback',
         jsonb_build_array(
           jsonb_build_object('role', 'agent', 'user', u_agent, 'question', 'Did you speak to the customer?'),
           jsonb_build_object('role', 'team_lead', 'user', u_lead, 'question', 'Do you agree with the withdrawal?'))));
  n := n + 1; failed := failed || pg_temp.cw_ok(r = '2', 'the RO and the leader were not asked (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cw_ok(
    (SELECT state FROM case_withdrawal_requests WHERE id = req) = 'feedback',
    'the request did not move to feedback');
  SELECT id INTO q_a FROM case_agent_questions WHERE request_id = req AND asked_user = u_agent;
  SELECT id INTO q_l FROM case_agent_questions WHERE request_id = req AND asked_user = u_lead;

  -- Fix 6: someone taken off the case cannot answer.
  UPDATE cases SET agent_id = u_agent2 WHERE id = k;
  r := pg_temp.cw_try(format('SELECT public.case_question_answer(%L, %L, %L)::text', u_agent, q_a, 'yes, last week'));
  n := n + 1; failed := failed || pg_temp.cw_ok(r LIKE 'ERROR P0002%' AND r LIKE '%not found%',
    'an RO taken off the case answered (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cw_ok(
    (SELECT answered_at IS NULL FROM case_agent_questions WHERE id = q_a),
    'the refused answer was stored');
  UPDATE cases SET agent_id = u_agent WHERE id = k;
  r := pg_temp.cw_try(format('SELECT public.case_question_answer(%L, %L, %L)::text', u_agent, q_a, 'yes, last week'));
  n := n + 1; failed := failed || pg_temp.cw_ok(r NOT LIKE 'ERROR%', 'the RO could not answer (' || r || ')');
  r := pg_temp.cw_try(format('SELECT public.case_question_answer(%L, %L, %L)::text', u_lead, q_l, 'yes, I agree'));
  n := n + 1; failed := failed || pg_temp.cw_ok(r NOT LIKE 'ERROR%', 'the leader could not answer (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cw_ok(
    (SELECT state FROM case_withdrawal_requests WHERE id = req) = 'awaiting_leader',
    'the last answer did not move the request to awaiting_leader');

  -- ---------- decide ----------
  r := pg_temp.cw_try(format('SELECT public.case_withdrawal_decide(%L, %L, true, NULL)', u_adm, req));
  n := n + 1; failed := failed || pg_temp.cw_ok(r LIKE 'ERROR 23514: SAME_PERSON%',
    'the person who asked decided (' || r || ')');
  UPDATE cases SET coordinator_id = u_own WHERE id = k;
  r := pg_temp.cw_try(format('SELECT public.case_withdrawal_decide(%L, %L, true, NULL)', u_own, req));
  n := n + 1; failed := failed || pg_temp.cw_ok(r LIKE 'ERROR 23514: OWN_CASE%',
    'the case''s own coordinator decided as superadmin (' || r || ')');
  UPDATE cases SET coordinator_id = u_coord WHERE id = k;
  n := n + 1; failed := failed || pg_temp.cw_ok(
    (SELECT state FROM case_withdrawal_requests WHERE id = req) = 'awaiting_leader',
    'a refused decision moved the request');
  r := pg_temp.cw_try(format('SELECT public.case_withdrawal_decide(%L, %L, true, NULL)', u_own, req));
  n := n + 1; failed := failed || pg_temp.cw_ok(r = 'approved',
    'the owner could not approve someone else''s case (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cw_ok(
    (SELECT state = 'approved' AND decided_by = u_own FROM case_withdrawal_requests WHERE id = req),
    'the approval was not recorded');

  -- ---------- submit and the Compass ack ----------
  r := pg_temp.cw_try(format('SELECT public.case_withdrawal_submit(%L, %L)::text', u_coord, req));
  n := n + 1; failed := failed || pg_temp.cw_ok(r NOT LIKE 'ERROR%', 'the coordinator could not submit (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cw_ok(
    (SELECT state FROM case_withdrawal_requests WHERE id = req) = 'submitted', 'the request was not submitted');
  r := pg_temp.cw_try(format('SELECT public.case_withdrawal_mark_synced(%L, %L, true, NULL)::text', a_acct, req));
  n := n + 1; failed := failed || pg_temp.cw_ok(r = 'true', 'the applied ack failed (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cw_ok(
    (SELECT state FROM case_withdrawal_requests WHERE id = req) = 'applied', 'the ack did not apply the request');
  r := pg_temp.cw_try(format('SELECT public.case_withdrawal_mark_synced(%L, %L, true, NULL)::text', a_acct, req));
  n := n + 1; failed := failed || pg_temp.cw_ok(r = 'true', 'a repeated applied ack failed (' || r || ')');
  r := pg_temp.cw_try(format('SELECT public.case_withdrawal_mark_synced(%L, %L, true, NULL)::text', a_acct, gen_random_uuid()));
  n := n + 1; failed := failed || pg_temp.cw_ok(r = 'false', 'an unknown request was acked (' || r || ')');

  -- ---------- fix 3: the run day ----------
  n := n + 1; failed := failed || pg_temp.cw_ok(
    private.cwa_run_day('2026-12-14 21:30', '21:00', NULL) = '2026-12-14'
    AND private.cwa_run_day('2026-12-14 23:59', '22:00', NULL) = '2026-12-14'
    AND private.cwa_run_day('2026-12-15 00:30', '23:00', NULL) = '2026-12-14'
    AND private.cwa_run_day('2026-12-14 09:30', '09:00', '2026-12-13') = '2026-12-14',
    'a due run did not get its day');
  n := n + 1; failed := failed || pg_temp.cw_ok(
    private.cwa_run_day('2026-12-14 12:00', '09:00', NULL) IS NULL
    AND private.cwa_run_day('2026-12-14 08:59', '09:00', NULL) IS NULL
    AND private.cwa_run_day('2026-12-14 09:30', '09:00', '2026-12-14') IS NULL,
    'a run outside its window or already done is due');

  -- The lease, with run_at a minute ago (Dubai).
  INSERT INTO case_followup_settings (account_id, enabled, run_at, idle_days, last_run_on, claimed_at)
  VALUES (a_acct, true, ((now() AT TIME ZONE 'Asia/Dubai') - interval '1 minute')::time, 7, NULL, NULL)
  ON CONFLICT (account_id) DO UPDATE
     SET enabled = true, run_at = EXCLUDED.run_at, idle_days = 7, last_run_on = NULL, claimed_at = NULL;
  SELECT c.run_on INTO v_day FROM case_followup_claim_runs() c WHERE c.account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.cw_ok(v_day IS NOT NULL, 'a due workspace was not claimed');
  n := n + 1; failed := failed || pg_temp.cw_ok(
    (SELECT claimed_at IS NOT NULL AND last_run_on IS NULL FROM case_followup_settings WHERE account_id = a_acct),
    'the claim did not take a lease, or marked the day');
  n := n + 1; failed := failed || pg_temp.cw_ok(
    NOT EXISTS (SELECT 1 FROM case_followup_claim_runs() c WHERE c.account_id = a_acct),
    'a workspace under lease was claimed twice');
  UPDATE case_followup_settings SET claimed_at = now() - interval '31 minutes' WHERE account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.cw_ok(
    (SELECT c.run_on FROM case_followup_claim_runs() c WHERE c.account_id = a_acct) = v_day,
    'a lapsed lease was not claimed again');
  r := pg_temp.cw_try(format('SELECT public.case_followup_finish_run(%L, %L)::text', a_acct, v_day));
  n := n + 1; failed := failed || pg_temp.cw_ok(r = 'true', 'the first finish did not answer true (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cw_ok(
    (SELECT last_run_on = v_day AND claimed_at IS NULL FROM case_followup_settings WHERE account_id = a_acct),
    'finish_run did not mark the day and release the lease');
  r := pg_temp.cw_try(format('SELECT public.case_followup_finish_run(%L, %L)::text', a_acct, v_day));
  n := n + 1; failed := failed || pg_temp.cw_ok(r = 'false',
    'a second finish of the same day answered true: the digest would go twice (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cw_ok(
    NOT EXISTS (SELECT 1 FROM case_followup_claim_runs() c WHERE c.account_id = a_acct),
    'a finished day was claimed again');


  -- ---------- the settings, through case_followup_settings_set ----------
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_own, a_acct, 'meta', 'VERIFY-CW-M1', 'x', 'connected', false) RETURNING id INTO w_meta;
  r := pg_temp.cw_try(format('SELECT public.case_followup_settings_set(%L, %L, true, ''09:00'', 7, %L, NULL)::text',
         u_own, a_acct, w_meta));
  n := n + 1; failed := failed || pg_temp.cw_ok(r LIKE 'ERROR 23514: CHANNEL_NOT_USABLE%',
    'settings took a Meta number (' || r || ')');
  r := pg_temp.cw_try(format('SELECT public.case_followup_settings_set(%L, %L, true, ''09:00'', 7, %L, NULL)::text',
         u_own, a_acct, w_pn));
  n := n + 1; failed := failed || pg_temp.cw_ok(r LIKE 'ERROR 23514: CHANNEL_NOT_USABLE%',
    'settings took a personal number (' || r || ')');
  r := pg_temp.cw_try(format('SELECT public.case_followup_settings_set(%L, %L, true, ''09:00'', 7, %L, %L)::text',
         u_own, a_acct, w1, u_guest));
  n := n + 1; failed := failed || pg_temp.cw_ok(r LIKE 'ERROR 23514: DIGEST_NOT_MEMBER%',
    'settings took a bank guest as the digest person (' || r || ')');
  r := pg_temp.cw_try(format('SELECT public.case_followup_settings_set(%L, %L, true, ''09:00'', 7, %L, %L)::text',
         u_own, a_acct, w1, u_lead));
  n := n + 1; failed := failed || pg_temp.cw_ok(r NOT LIKE 'ERROR%',
    'settings refused a company linked-device number (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cw_ok(
    (SELECT channel_id = w1 AND digest_user_id = u_lead AND enabled FROM case_followup_settings WHERE account_id = a_acct),
    'settings_set did not store the number and the digest person');

  -- ---------- re-ask: a feedback question of someone moved off the case ----------
  INSERT INTO teams (account_id, name, leader_user_id) VALUES (a_acct, 'verify-cw team 2', u_lead2) RETURNING id INTO tm2;
  INSERT INTO team_members (team_id, user_id, account_id) VALUES (tm2, u_agent2, a_acct);
  INSERT INTO contacts (account_id, user_id, phone, name)
  VALUES (a_acct, u_agent, '971500429002', 'verify-cw 2') RETURNING id INTO ct2;
  grp2 := (SELECT x.group_id FROM sg_open(a_acct, 'VERIFY-CW-2', ct2, w1, 'case 2', NULL,
             jsonb_build_array(jsonb_build_object('user_id', u_agent, 'label', 'agent')), NULL) x);
  k2 := (SELECT x.case_id FROM case_open(grp2, 'ENBD', NULL, 'Card', NULL, NULL) x);
  IF k2 IS NULL THEN RAISE EXCEPTION 'fixture: the second case was not opened'; END IF;
  UPDATE cases SET coordinator_id = u_coord WHERE id = k2;
  req2 := public.case_withdrawal_open(u_adm, k2, 'customer moved abroad for good');
  PERFORM public.case_withdrawal_agent_ask(req2, 'ask_coordinator',
    jsonb_build_array(jsonb_build_object('role', 'coordinator', 'user', u_coord, 'question', 'Why does the customer withdraw?')));
  PERFORM public.case_question_answer(u_coord,
    (SELECT id FROM case_agent_questions WHERE request_id = req2 AND asked_user = u_coord), 'they moved abroad');
  PERFORM public.case_withdrawal_agent_ask(req2, 'ask_feedback', jsonb_build_array(
    jsonb_build_object('role', 'agent', 'user', u_agent, 'question', 'Did you speak to the customer (2)?'),
    jsonb_build_object('role', 'team_lead', 'user', u_lead, 'question', 'Do you agree with the withdrawal (2)?')));
  SELECT id INTO q_a2 FROM case_agent_questions WHERE request_id = req2 AND asked_user = u_agent;
  SELECT id INTO q_l2 FROM case_agent_questions WHERE request_id = req2 AND asked_user = u_lead;
  r := pg_temp.cw_try('SELECT count(*)::text FROM public.case_withdrawal_agent_work(100)');
  n := n + 1; failed := failed || pg_temp.cw_ok(r NOT LIKE 'ERROR%', 'agent_work failed (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cw_ok(
    NOT EXISTS (SELECT 1 FROM case_agent_questions WHERE request_id = req2 AND superseded_at IS NOT NULL),
    'agent_work superseded a question whose person can still read the case');

  UPDATE cases SET agent_id = u_agent2 WHERE id = k2;
  r := pg_temp.cw_try('SELECT count(*)::text FROM public.case_withdrawal_agent_work(100)');
  n := n + 1; failed := failed || pg_temp.cw_ok(r NOT LIKE 'ERROR%', 'agent_work failed after the move (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cw_ok(
    (SELECT superseded_at IS NOT NULL FROM case_agent_questions WHERE id = q_a2)
    AND (SELECT superseded_at IS NOT NULL FROM case_agent_questions WHERE id = q_l2),
    'the feedback questions of an RO and a leader moved off the case were not superseded');
  SELECT id INTO q_n FROM case_agent_questions
   WHERE request_id = req2 AND asked_user = u_agent2 AND asked_role = 'agent'
     AND answered_at IS NULL AND superseded_at IS NULL;
  n := n + 1; failed := failed || pg_temp.cw_ok(
    q_n IS NOT NULL AND (SELECT question FROM case_agent_questions WHERE id = q_n) = 'Did you speak to the customer (2)?',
    'the RO''s feedback question was not put to the case''s current RO');
  n := n + 1; failed := failed || pg_temp.cw_ok(
    EXISTS (SELECT 1 FROM case_agent_questions WHERE request_id = req2 AND asked_user = u_lead2
             AND asked_role = 'team_lead' AND answered_at IS NULL AND superseded_at IS NULL),
    'the leader''s feedback question was not put to the current RO''s team leader');
  n := n + 1; failed := failed || pg_temp.cw_ok(
    (SELECT state FROM case_withdrawal_requests WHERE id = req2) = 'feedback',
    'the request left feedback with questions open');
  n := n + 1; failed := failed || pg_temp.cw_ok(
    (SELECT public.case_my_questions(u_agent2, a_acct)) @> jsonb_build_array(jsonb_build_object('id', q_n)),
    'the current RO does not see the re-asked question');
  PERFORM public.case_withdrawal_agent_work(100);
  n := n + 1; failed := failed || pg_temp.cw_ok(
    (SELECT count(*) FROM case_agent_questions WHERE request_id = req2
       AND answered_at IS NULL AND superseded_at IS NULL) = 2,
    'a second sweep asked again');
  r := pg_temp.cw_try(format('SELECT public.case_question_answer(%L, %L, %L)::text', u_agent2, q_n, 'yes, yesterday'));
  n := n + 1; failed := failed || pg_temp.cw_ok(r NOT LIKE 'ERROR%', 'the current RO could not answer (' || r || ')');
  -- The leader asked now leaves: superseded with nobody to ask (the team's
  -- leader is the one deactivated), so the sweep moves the request on.
  UPDATE profiles SET deactivated_at = now() WHERE user_id = u_lead2;
  r := pg_temp.cw_try('SELECT count(*)::text FROM public.case_withdrawal_agent_work(100)');
  n := n + 1; failed := failed || pg_temp.cw_ok(r NOT LIKE 'ERROR%', 'agent_work failed after the leader left (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cw_ok(
    NOT EXISTS (SELECT 1 FROM case_agent_questions WHERE request_id = req2
                 AND answered_at IS NULL AND superseded_at IS NULL),
    'a deactivated leader''s feedback question is still open');
  n := n + 1; failed := failed || pg_temp.cw_ok(
    (SELECT state FROM case_withdrawal_requests WHERE id = req2) = 'awaiting_leader',
    'a request with every question answered or superseded is stuck in feedback');

  -- ---------- follow-up: no deactivated leader, no pile-up ----------
  UPDATE cases SET agent_id = u_agent2 WHERE id = k;
  n := n + 1; failed := failed || pg_temp.cw_ok(
    EXISTS (SELECT 1 FROM case_followup_due(a_acct, 0, v_today) d WHERE d.case_id = k AND d.leader_id IS NULL),
    'case_followup_due named a deactivated team leader');
  UPDATE cases SET agent_id = u_agent WHERE id = k;
  r := pg_temp.cw_try(format('SELECT x.check_id::text FROM public.case_followup_record(%L, %L, %L, 9, ''none'', NULL, %L::jsonb) x',
         a_acct, k, date '2030-01-01', jsonb_build_array(
           jsonb_build_object('purpose', 'daily_followup', 'role', 'agent', 'user', u_agent, 'question', 'What have you done on this case?'),
           jsonb_build_object('purpose', 'daily_followup', 'role', 'team_lead', 'user', u_lead, 'question', 'What has the RO done on this case?'),
           jsonb_build_object('purpose', 'no_contact', 'role', 'agent', 'user', u_agent, 'question', 'Why was there no contact?'))));
  n := n + 1; failed := failed || pg_temp.cw_ok(r NOT LIKE 'ERROR%', 'the first check was not recorded (' || r || ')');
  ck := CASE WHEN r LIKE 'ERROR%' THEN NULL ELSE r::uuid END;
  n := n + 1; failed := failed || pg_temp.cw_ok(
    (SELECT count(*) FROM case_agent_questions WHERE check_id = ck) = 3, 'the first check did not ask its three questions');
  r := pg_temp.cw_try(format('SELECT x.check_id::text FROM public.case_followup_record(%L, %L, %L, 10, ''none'', NULL, %L::jsonb) x',
         a_acct, k, date '2030-01-02', jsonb_build_array(
           jsonb_build_object('purpose', 'daily_followup', 'role', 'agent', 'user', u_agent, 'question', 'What have you done on this case?'),
           jsonb_build_object('purpose', 'daily_followup', 'role', 'team_lead', 'user', u_lead, 'question', 'What has the RO done on this case?'),
           jsonb_build_object('purpose', 'no_contact', 'role', 'agent', 'user', u_agent, 'question', 'Why was there no contact?'),
           jsonb_build_object('purpose', 'abroad_return', 'role', 'agent', 'user', u_agent, 'question', 'The customer is back today: call them.'),
           jsonb_build_object('purpose', 'abroad_return', 'role', 'team_lead', 'user', u_lead2, 'question', 'The customer is back today: check.'))));
  n := n + 1; failed := failed || pg_temp.cw_ok(r NOT LIKE 'ERROR%', 'the second check was not recorded (' || r || ')');
  ck := CASE WHEN r LIKE 'ERROR%' THEN NULL ELSE r::uuid END;
  n := n + 1; failed := failed || pg_temp.cw_ok(
    NOT EXISTS (SELECT 1 FROM case_agent_questions WHERE check_id = ck AND purpose IN ('daily_followup', 'no_contact')),
    'case_followup_record asked a daily question of someone with one open on the case');
  n := n + 1; failed := failed || pg_temp.cw_ok(
    EXISTS (SELECT 1 FROM case_agent_questions WHERE check_id = ck AND purpose = 'abroad_return' AND asked_user = u_agent),
    'case_followup_record did not ask the abroad_return question');
  n := n + 1; failed := failed || pg_temp.cw_ok(
    NOT EXISTS (SELECT 1 FROM case_agent_questions WHERE check_id = ck AND asked_user = u_lead2),
    'case_followup_record asked a deactivated member');

  -- ---------- the notifier's claim ----------
  SELECT q.id INTO q_f1 FROM case_agent_questions q JOIN case_followup_checks f ON f.id = q.check_id
   WHERE f.case_id = k AND f.check_date = '2030-01-01' AND q.asked_user = u_agent AND q.purpose = 'daily_followup';
  SELECT q.id INTO q_f2 FROM case_agent_questions q JOIN case_followup_checks f ON f.id = q.check_id
   WHERE f.case_id = k AND f.check_date = '2030-01-01' AND q.asked_user = u_lead;
  SELECT q.id INTO q_f3 FROM case_agent_questions q JOIN case_followup_checks f ON f.id = q.check_id
   WHERE f.case_id = k AND f.check_date = '2030-01-01' AND q.purpose = 'no_contact';
  UPDATE case_agent_questions SET created_at = now() - interval '25 hours' WHERE id = q_f2;
  UPDATE case_agent_questions SET notify_attempts = 5 WHERE id = q_f3;
  -- Written directly: one to an active member moved off the case, one to a
  -- deactivated member (414 numbers stay on deactivation).
  INSERT INTO case_agent_questions (account_id, case_id, check_id, purpose, asked_user, asked_role, question)
  VALUES (a_acct, k, ck, 'daily_followup', u_agent2, 'agent', 'What have you done on this case?') RETURNING id INTO q_mv;
  INSERT INTO case_agent_questions (account_id, case_id, check_id, purpose, asked_user, asked_role, question)
  VALUES (a_acct, k, ck, 'daily_followup', u_lead2, 'team_lead', 'What has the RO done on this case?') RETURNING id INTO q_gone;
  r := pg_temp.cw_try(format('SELECT coalesce(string_agg(x.question_id::text, '',''), ''none'') FROM public.case_questions_claim_notify(%L, 200) x', a_acct));
  n := n + 1; failed := failed || pg_temp.cw_ok(r NOT LIKE 'ERROR%' AND position(q_f1::text IN r) > 0,
    'a fresh question was not claimed (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cw_ok(position(q_f2::text IN r) = 0,
    'a question 25 hours old was claimed');
  n := n + 1; failed := failed || pg_temp.cw_ok(position(q_f3::text IN r) = 0,
    'a question with 5 failed sends was claimed');
  n := n + 1; failed := failed || pg_temp.cw_ok(position(q_mv::text IN r) = 0,
    'a question to someone moved off the case was claimed');
  n := n + 1; failed := failed || pg_temp.cw_ok(position(q_gone::text IN r) = 0,
    'a question to a deactivated member was claimed');
  n := n + 1; failed := failed || pg_temp.cw_ok(
    (SELECT notified_at IS NULL FROM case_agent_questions WHERE id = q_gone)
    AND (SELECT notified_at IS NULL FROM case_agent_questions WHERE id = q_mv),
    'an unclaimable question was marked notified');
  r := pg_temp.cw_try(format('SELECT coalesce(string_agg(x.question_id::text, '',''), ''none'') FROM public.case_questions_claim_notify(%L, 200) x', a_acct));
  n := n + 1; failed := failed || pg_temp.cw_ok(r NOT LIKE 'ERROR%' AND position(q_f1::text IN r) = 0,
    'a question was claimed twice (' || r || ')');
  r := pg_temp.cw_try(format('SELECT public.case_questions_notify_failed(%L, ARRAY[%L]::uuid[])::text', a_acct, q_f1));
  n := n + 1; failed := failed || pg_temp.cw_ok(r = '1', 'notify_failed did not give one claim back (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cw_ok(
    (SELECT notified_at IS NULL AND notify_attempts = 1 FROM case_agent_questions WHERE id = q_f1),
    'notify_failed did not clear notified_at and count the attempt');

  -- ---------- grants ----------
  n := n + 1; failed := failed || pg_temp.cw_ok(
    (SELECT bool_and(c.relrowsecurity AND c.relforcerowsecurity) AND count(*) = 4
       FROM pg_class c
      WHERE c.oid IN ('public.case_withdrawal_requests'::regclass, 'public.case_followup_checks'::regclass,
                      'public.case_agent_questions'::regclass, 'public.case_followup_settings'::regclass))
    AND NOT EXISTS (
      SELECT 1 FROM unnest(ARRAY['public.case_withdrawal_requests', 'public.case_followup_checks',
                                 'public.case_agent_questions', 'public.case_followup_settings']) t,
                    unnest(ARRAY['anon', 'authenticated', 'service_role']) g,
                    unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) p
       WHERE has_table_privilege(g, t, p)),
    'a 429 table is not FORCE RLS, or a client role holds a grant on it');
  r := (SELECT string_agg(p.proname, ',' ORDER BY p.proname)
          FROM pg_proc p
         WHERE p.pronamespace = 'public'::regnamespace
           AND (p.proname LIKE 'case\_withdrawal\_%' OR p.proname LIKE 'case\_followup\_%'
                OR p.proname IN ('case_my_questions', 'case_question_answer', 'case_questions_claim_notify'))
           AND NOT (has_function_privilege('service_role', p.oid, 'EXECUTE')
                    AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
                    AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')));
  n := n + 1; failed := failed || pg_temp.cw_ok(r IS NULL, 'a 429 function is not the service role''s only: ' || coalesce(r, ''));
  n := n + 1; failed := failed || pg_temp.cw_ok(
    (SELECT count(*) FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace
        AND (p.proname LIKE 'case\_withdrawal\_%' OR p.proname LIKE 'case\_followup\_%'
             OR p.proname IN ('case_my_questions', 'case_question_answer', 'case_questions_claim_notify'))) >= 26,
    'fewer 429 functions than expected: the grant check above saw too little');
  r := (SELECT string_agg(p.proname || '/' || g, ',' ORDER BY p.proname, g)
          FROM pg_proc p, unnest(ARRAY['anon', 'authenticated', 'service_role']) g
         WHERE p.pronamespace = 'private'::regnamespace
           AND p.proname IN ('cwa_leader_of', 'cwa_refuse', 'cwa_run_day')
           AND has_function_privilege(g, p.oid, 'EXECUTE'));
  n := n + 1; failed := failed || pg_temp.cw_ok(r IS NULL, 'a client role may run a private 429 helper: ' || coalesce(r, ''));

  -- Undo every fixture; `failed` and `n` survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZT429', MESSAGE = 'verify-case-withdrawals rollback';
  EXCEPTION WHEN SQLSTATE 'ZT429' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'case withdrawals verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'case withdrawals verification passed (% checks)', n;
END
$verify$;
