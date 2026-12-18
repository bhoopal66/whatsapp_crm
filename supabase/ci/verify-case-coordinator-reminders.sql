-- Behavioural regression suite for the coordinator's reminders (454).
--
-- case_coordinator_reminders_due names an open case whose Compass status
-- is on the "not submitted" list every day (kind not_submitted), and one
-- on the "bank fulfilment" list once bank_every_days have passed since the
-- status arrived or since the last bank_feedback question (kind
-- bank_feedback); never a case with another status, no status, a closed
-- case, a case with a live withdrawal request, nor any case with the
-- switch off. Status matching ignores case, `_` and spacing (151's key).
-- A due row names the coordinator only when 429's case_followup_record
-- would ask them (a live member who can read the case), else NULL.
-- case_followup_record takes the two new purposes. The sweep supersedes
-- the older of two open reminders of one kind to one person on a case,
-- every open one once the case leaves that state, and every open one to
-- somebody who is no longer the case's coordinator (changed or removed),
-- and leaves an answered one alone. The settings RPC refuses a non-admin, an empty list
-- and an interval out of 1-30, and stores the lists as keys, blanks and
-- repeats dropped. Grants: the three 454 functions are the service role's
-- only, the private helpers nobody's.
--
-- ONE statement, as verify-case-withdrawals.sql: the fixtures
-- (verify-ccr-) are rolled back by a sentinel exception and the collected
-- results survive. A writing call's result is taken first and its effect
-- read in a later statement.

DO $verify$
DECLARE
  u_own   UUID := '00000000-0000-4000-8000-000000438001';
  u_coord UUID := '00000000-0000-4000-8000-000000438002';
  u_agent UUID := '00000000-0000-4000-8000-000000438003';
  u_gone  UUID := '00000000-0000-4000-8000-000000438004';
  u_view  UUID := '00000000-0000-4000-8000-000000438005';
  u_next  UUID := '00000000-0000-4000-8000-000000438006';
  v_today DATE := (now() AT TIME ZONE 'Asia/Dubai')::date;
  a_acct  UUID;
  w1      UUID;
  ct      UUID[] := '{}';
  grp     UUID[] := '{}';
  k       UUID[] := '{}';
  i       INT;
  q_old   UUID;
  q_new   UUID;
  q_ans   UUID;
  r       TEXT;
  n       INT := 0;
  failed  TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ccr_try(p_sql text)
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
    CREATE FUNCTION pg_temp.ccr_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  -- The kind due for case p_case on p_day, or 'none'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ccr_due(p_account uuid, p_case uuid, p_day date)
    RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce((SELECT d.kind FROM public.case_coordinator_reminders_due(p_account, p_day) d
                        WHERE d.case_id = p_case), 'none')
    $body$
  $fn$;

  -- ---------- fixture: seven cases, one per situation ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_own, 'verify-ccr-own@example.invalid'), (u_coord, 'verify-ccr-coord@example.invalid'),
    (u_agent, 'verify-ccr-agent@example.invalid'),
    (u_gone, 'verify-ccrfix-gone@example.invalid'), (u_view, 'verify-ccrfix-view@example.invalid'),
    (u_next, 'verify-ccrfix-next@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_own;
  IF a_acct IS NULL THEN RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account'; END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_coord, u_agent, u_gone, u_next);
  UPDATE profiles SET account_id = a_acct, account_role = 'viewer' WHERE user_id = u_view;
  UPDATE profiles SET deactivated_at = now() WHERE user_id = u_gone;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_own, a_acct, 'whapi', 'VERIFY-CCR-A1', 'x', 'connected', true) RETURNING id INTO w1;
  SET CONSTRAINTS ALL IMMEDIATE;
  FOR i IN 1..11 LOOP
    INSERT INTO contacts (account_id, user_id, phone, name)
    VALUES (a_acct, u_agent, '97150043800' || i, 'verify-ccr ' || i) RETURNING id INTO q_old;
    ct := ct || q_old;
    grp := grp || (SELECT x.group_id FROM sg_open(a_acct, 'VERIFY-CCR-' || i, ct[i], w1, 'case ' || i, NULL,
              jsonb_build_array(jsonb_build_object('user_id', u_agent, 'label', 'agent')), NULL) x);
    k := k || (SELECT x.case_id FROM case_open(grp[i], 'ENBD', NULL, 'Card', NULL, NULL) x);
    IF k[i] IS NULL THEN RAISE EXCEPTION 'fixture: case % was not opened', i; END IF;
  END LOOP;
  UPDATE cases SET coordinator_id = u_coord WHERE id = ANY (k);
  -- 1 to submit; 2 bank fulfilment for 4 days; 3 bank fulfilment for 2
  -- days; 4 submitted; 5 no status; 6 not submitted but closed; 7 not
  -- submitted with a live withdrawal request. 8-11 to submit: 8's
  -- coordinator is deactivated, 9's a viewer (cannot read the case), 10's
  -- and 11's are changed and removed after being asked.
  PERFORM sg_note_submission_status(grp[1], 'to_submit');
  PERFORM sg_note_submission_status(grp[2], 'bank  fulfillment');
  PERFORM sg_note_submission_status(grp[3], 'Bank Fulfilment');
  PERFORM sg_note_submission_status(grp[4], 'Submitted');
  PERFORM sg_note_submission_status(grp[6], 'To Submit');
  PERFORM sg_note_submission_status(grp[7], 'To Submit');
  FOR i IN 8..11 LOOP
    PERFORM sg_note_submission_status(grp[i], 'To Submit');
  END LOOP;
  UPDATE cases SET coordinator_id = u_gone WHERE id = k[8];
  UPDATE cases SET coordinator_id = u_view WHERE id = k[9];
  UPDATE submission_groups SET submission_status_at = now() - interval '4 days' WHERE id = grp[2];
  UPDATE submission_groups SET submission_status_at = now() - interval '2 days' WHERE id = grp[3];
  UPDATE cases SET closed_at = now(), stage = 'Declined', outcome = 'Declined' WHERE id = k[6];
  INSERT INTO case_followup_settings (account_id, enabled) VALUES (a_acct, true);
  PERFORM case_withdrawal_open(u_own, k[7], 'customer found a lower rate elsewhere');

  -- ---------- who is due ----------
  n := n + 1; failed := failed || pg_temp.ccr_ok(pg_temp.ccr_due(a_acct, k[1], v_today) = 'not_submitted',
    'a not-submitted case is not due (' || pg_temp.ccr_due(a_acct, k[1], v_today) || ')');
  n := n + 1; failed := failed || pg_temp.ccr_ok(
    (SELECT d.coordinator_id = u_coord AND d.days = 0 FROM case_coordinator_reminders_due(a_acct, v_today) d WHERE d.case_id = k[1]),
    'the not-submitted row does not name the coordinator and 0 days');
  n := n + 1; failed := failed || pg_temp.ccr_ok(pg_temp.ccr_due(a_acct, k[2], v_today) = 'bank_feedback',
    'a case 4 days in bank fulfilment is not due');
  n := n + 1; failed := failed || pg_temp.ccr_ok(
    (SELECT d.days = 4 FROM case_coordinator_reminders_due(a_acct, v_today) d WHERE d.case_id = k[2]),
    'the bank row does not count 4 days');
  n := n + 1; failed := failed || pg_temp.ccr_ok(pg_temp.ccr_due(a_acct, k[3], v_today) = 'none',
    'a case 2 days in bank fulfilment is due already');
  n := n + 1; failed := failed || pg_temp.ccr_ok(pg_temp.ccr_due(a_acct, k[3], v_today + 1) = 'bank_feedback',
    'a case 3 days in bank fulfilment is not due');
  n := n + 1; failed := failed || pg_temp.ccr_ok(pg_temp.ccr_due(a_acct, k[4], v_today) = 'none',
    'a submitted case is due');
  n := n + 1; failed := failed || pg_temp.ccr_ok(pg_temp.ccr_due(a_acct, k[5], v_today) = 'none',
    'a case with no status is due');
  n := n + 1; failed := failed || pg_temp.ccr_ok(pg_temp.ccr_due(a_acct, k[6], v_today) = 'none',
    'a closed case is due');
  n := n + 1; failed := failed || pg_temp.ccr_ok(pg_temp.ccr_due(a_acct, k[7], v_today) = 'none',
    'a case with a live withdrawal request is due');
  n := n + 1; failed := failed || pg_temp.ccr_ok(
    (SELECT d.kind = 'not_submitted' AND d.coordinator_id IS NULL
       FROM case_coordinator_reminders_due(a_acct, v_today) d WHERE d.case_id = k[8]),
    'a due row names a deactivated coordinator (or the case is not due)');
  n := n + 1; failed := failed || pg_temp.ccr_ok(
    (SELECT d.kind = 'not_submitted' AND d.coordinator_id IS NULL
       FROM case_coordinator_reminders_due(a_acct, v_today) d WHERE d.case_id = k[9]),
    'a due row names a coordinator who cannot read the case (or the case is not due)');

  -- ---------- recording and cadence ----------
  r := pg_temp.ccr_try(format($q$SELECT (SELECT x.created FROM public.case_followup_record(%L, %L, %L, 4, 'none', NULL,
         jsonb_build_array(jsonb_build_object('purpose', 'bank_feedback', 'role', 'coordinator', 'user', %L::text,
           'question', 'Have you discussed it with the bank?'))) x)::text$q$, a_acct, k[2], v_today, u_coord));
  n := n + 1; failed := failed || pg_temp.ccr_ok(r = 'true', 'a bank_feedback question was not recorded (' || r || ')');
  n := n + 1; failed := failed || pg_temp.ccr_ok(
    EXISTS (SELECT 1 FROM case_agent_questions q WHERE q.case_id = k[2] AND q.purpose = 'bank_feedback' AND q.asked_user = u_coord),
    'the bank_feedback question is not stored');
  n := n + 1; failed := failed || pg_temp.ccr_ok(pg_temp.ccr_due(a_acct, k[2], v_today) = 'none',
    'a bank case asked today is due again today');
  n := n + 1; failed := failed || pg_temp.ccr_ok(pg_temp.ccr_due(a_acct, k[2], v_today + 2) = 'none',
    'a bank case asked 2 days ago is due');
  n := n + 1; failed := failed || pg_temp.ccr_ok(pg_temp.ccr_due(a_acct, k[2], v_today + 3) = 'bank_feedback',
    'a bank case asked 3 days ago is not due');
  r := pg_temp.ccr_try(format($q$SELECT (SELECT x.created FROM public.case_followup_record(%L, %L, %L, 0, 'none', NULL,
         jsonb_build_array(jsonb_build_object('purpose', 'not_submitted', 'role', 'coordinator', 'user', %L::text,
           'question', 'Why is it not submitted?'))) x)::text$q$, a_acct, k[1], v_today - 1, u_coord));
  n := n + 1; failed := failed || pg_temp.ccr_ok(r = 'true', 'a not_submitted question was not recorded (' || r || ')');
  n := n + 1; failed := failed || pg_temp.ccr_ok(pg_temp.ccr_due(a_acct, k[1], v_today) = 'not_submitted',
    'a not-submitted case asked yesterday is not due today');

  -- ---------- sweep ----------
  SELECT q.id INTO q_old FROM case_agent_questions q WHERE q.case_id = k[1] AND q.purpose = 'not_submitted';
  UPDATE case_agent_questions SET created_at = now() - interval '1 day' WHERE id = q_old;
  PERFORM case_followup_record(a_acct, k[1], v_today, 1, 'none', NULL,
    jsonb_build_array(jsonb_build_object('purpose', 'not_submitted', 'role', 'coordinator', 'user', u_coord::text,
      'question', 'Why is it still not submitted?')));
  SELECT q.id INTO q_new FROM case_agent_questions q
   WHERE q.case_id = k[1] AND q.purpose = 'not_submitted' AND q.id <> q_old;
  n := n + 1; failed := failed || pg_temp.ccr_ok(q_new IS NOT NULL,
    'an open not_submitted question blocked the next day''s one');
  r := pg_temp.ccr_try(format('SELECT public.case_coordinator_reminder_sweep(%L)::text', a_acct));
  n := n + 1; failed := failed || pg_temp.ccr_ok(r = '1', 'the sweep did not supersede exactly one (' || r || ')');
  n := n + 1; failed := failed || pg_temp.ccr_ok(
    (SELECT superseded_at IS NOT NULL FROM case_agent_questions WHERE id = q_old)
    AND (SELECT superseded_at IS NULL FROM case_agent_questions WHERE id = q_new),
    'the sweep kept the older question instead of the newer');
  n := n + 1; failed := failed || pg_temp.ccr_ok(
    (SELECT superseded_at IS NULL FROM case_agent_questions WHERE case_id = k[2] AND purpose = 'bank_feedback'),
    'the sweep superseded a reminder whose case is still in its state');
  -- Answered on case 2, then the bank moves on: an answered one stays.
  SELECT id INTO q_ans FROM case_agent_questions WHERE case_id = k[2] AND purpose = 'bank_feedback';
  PERFORM case_question_answer(u_coord, q_ans, 'bank asked for a salary letter');
  PERFORM sg_note_submission_status(grp[1], 'Submitted');
  PERFORM sg_note_submission_status(grp[2], 'Under_Review');
  r := pg_temp.ccr_try(format('SELECT public.case_coordinator_reminder_sweep(%L)::text', a_acct));
  n := n + 1; failed := failed || pg_temp.ccr_ok(r = '1', 'once submitted, the sweep did not supersede the open one (' || r || ')');
  n := n + 1; failed := failed || pg_temp.ccr_ok(
    (SELECT superseded_at IS NOT NULL FROM case_agent_questions WHERE id = q_new)
    AND (SELECT superseded_at IS NULL FROM case_agent_questions WHERE id = q_ans),
    'the sweep left a submitted case''s question open or superseded an answered one');
  n := n + 1; failed := failed || pg_temp.ccr_ok(pg_temp.ccr_due(a_acct, k[1], v_today) = 'none',
    'a case that became submitted is still due');
  -- The coordinator changes (10) or is removed (11) after being asked: the
  -- old coordinator's question is superseded, the new one's stays open.
  FOR i IN 10..11 LOOP
    PERFORM case_followup_record(a_acct, k[i], v_today, 0, 'none', NULL,
      jsonb_build_array(jsonb_build_object('purpose', 'not_submitted', 'role', 'coordinator', 'user', u_coord::text,
        'question', 'Why is it not submitted?')));
  END LOOP;
  UPDATE cases SET coordinator_id = u_next WHERE id = k[10];
  UPDATE cases SET coordinator_id = NULL WHERE id = k[11];
  PERFORM case_followup_record(a_acct, k[10], v_today + 1, 0, 'none', NULL,
    jsonb_build_array(jsonb_build_object('purpose', 'not_submitted', 'role', 'coordinator', 'user', u_next::text,
      'question', 'Why is it still not submitted?')));
  n := n + 1; failed := failed || pg_temp.ccr_ok(
    (SELECT count(*) FROM case_agent_questions q WHERE q.case_id = ANY (ARRAY[k[10], k[11]])
        AND q.purpose = 'not_submitted' AND q.superseded_at IS NULL) = 3,
    'fixture: the questions to the old and new coordinators were not recorded');
  r := pg_temp.ccr_try(format('SELECT public.case_coordinator_reminder_sweep(%L)::text', a_acct));
  n := n + 1; failed := failed || pg_temp.ccr_ok(r NOT LIKE 'ERROR%', 'the sweep failed (' || r || ')');
  n := n + 1; failed := failed || pg_temp.ccr_ok(
    (SELECT bool_and(q.superseded_at IS NOT NULL) FROM case_agent_questions q
      WHERE q.case_id = ANY (ARRAY[k[10], k[11]]) AND q.asked_user = u_coord),
    'the sweep left open a question to somebody who is no longer the coordinator');
  n := n + 1; failed := failed || pg_temp.ccr_ok(
    (SELECT q.superseded_at IS NULL FROM case_agent_questions q WHERE q.case_id = k[10] AND q.asked_user = u_next),
    'the sweep superseded the current coordinator''s question');

  -- ---------- settings ----------
  r := pg_temp.ccr_try(format('SELECT public.case_coordinator_reminder_settings_set(%L, %L, true, ARRAY[%L], ARRAY[%L], 3)::text',
         u_coord, a_acct, 'Open', 'Bank fulfillment'));
  n := n + 1; failed := failed || pg_temp.ccr_ok(r LIKE 'ERROR%', 'an agent could change the reminders (' || r || ')');
  r := pg_temp.ccr_try(format('SELECT public.case_coordinator_reminder_settings_set(%L, %L, true, ARRAY[%L], ARRAY[]::text[], 3)::text',
         u_own, a_acct, 'Open'));
  n := n + 1; failed := failed || pg_temp.ccr_ok(r LIKE 'ERROR%', 'an empty bank list was taken');
  r := pg_temp.ccr_try(format('SELECT public.case_coordinator_reminder_settings_set(%L, %L, true, ARRAY[%L], ARRAY[%L], 0)::text',
         u_own, a_acct, 'Open', 'X'));
  n := n + 1; failed := failed || pg_temp.ccr_ok(r LIKE 'ERROR%', 'an interval of 0 days was taken');
  r := pg_temp.ccr_try(format($q$SELECT public.case_coordinator_reminder_settings_set(%L, %L, true,
         ARRAY['to_submit ', 'To Submit', '  ', 'pending'], ARRAY['Bank Fulfillment'], 5)::text$q$, u_own, a_acct));
  n := n + 1; failed := failed || pg_temp.ccr_ok(r NOT LIKE 'ERROR%', 'the owner could not save the reminders (' || r || ')');
  n := n + 1; failed := failed || pg_temp.ccr_ok(
    (SELECT s.submit_statuses = ARRAY['TO SUBMIT', 'PENDING'] AND s.bank_every_days = 5 AND s.enabled
       FROM case_followup_settings s WHERE s.account_id = a_acct),
    'the lists were not stored as keys, or the follow-up switch was touched');
  PERFORM case_coordinator_reminder_settings_set(u_own, a_acct, false, ARRAY['To Submit'], ARRAY['Bank Fulfillment'], 3);
  n := n + 1; failed := failed || pg_temp.ccr_ok(
    NOT EXISTS (SELECT 1 FROM case_coordinator_reminders_due(a_acct, v_today + 10) d WHERE d.case_id = ANY (k)),
    'a case is due with the reminders switched off');

  -- ---------- grants ----------
  r := (SELECT string_agg(p.proname, ',') FROM pg_proc p
         WHERE p.pronamespace = 'public'::regnamespace
           AND p.proname IN ('case_coordinator_reminders_due', 'case_coordinator_reminder_sweep',
                             'case_coordinator_reminder_settings_set')
           AND NOT (has_function_privilege('service_role', p.oid, 'EXECUTE')
                    AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
                    AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE')));
  n := n + 1; failed := failed || pg_temp.ccr_ok(r IS NULL, 'a 454 function is not the service role''s only: ' || coalesce(r, ''));
  n := n + 1; failed := failed || pg_temp.ccr_ok(
    (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('case_coordinator_reminders_due', 'case_coordinator_reminder_sweep',
                        'case_coordinator_reminder_settings_set')) = 3,
    'a 454 function is missing');
  r := (SELECT string_agg(p.proname || '/' || g, ',' ORDER BY p.proname, g)
          FROM pg_proc p, unnest(ARRAY['anon', 'authenticated', 'service_role']) g
         WHERE p.pronamespace = 'private'::regnamespace
           AND p.proname IN ('ccr_kind', 'ccr_cases', 'ccr_status_list')
           AND has_function_privilege(g, p.oid, 'EXECUTE'));
  n := n + 1; failed := failed || pg_temp.ccr_ok(r IS NULL, 'a client role may run a private 454 helper: ' || coalesce(r, ''));

  RAISE EXCEPTION USING ERRCODE = 'ZT454', MESSAGE = 'verify-case-coordinator-reminders rollback';
  EXCEPTION WHEN SQLSTATE 'ZT454' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'coordinator reminders verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'coordinator reminders verification passed (% checks)', n;
END
$verify$;
