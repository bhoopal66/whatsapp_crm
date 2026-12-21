-- Behavioural regression suite for the team leader's evening task list
-- (460).
--
-- Only owners and admins read or save its settings (on, 17:00 by
-- default, 12:00 to 22:00). The claim runs only while the morning brief
-- is on, from the evening time for three hours, once per leader and day;
-- it hands out the open tasks of live members of the leader's teams due
-- by the end of the day (never the leader's own, a later one, one with no
-- due date or one already done), and names the members with nothing
-- left. A leader of two teams gets one list for both, a customer the
-- leader cannot see has no name, a leader set back to agent
-- gets neither this list nor the noon alert (453), a send that surely
-- went nowhere is tried again after an hour (three tries), and a leader
-- without a number gets a row that says so. Service role only.
--
-- ONE statement, as verify-morning-brief.sql: the fixtures (le460-) are
-- rolled back by a sentinel exception and the results survive. A writing
-- call's result is taken first and its effect read in a later statement.

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000460001';
  u_tl    UUID := '00000000-0000-4000-8000-000000460002';  -- leads the team, has a number
  u_ag    UUID := '00000000-0000-4000-8000-000000460003';  -- has open tasks
  u_ag2   UUID := '00000000-0000-4000-8000-000000460004';  -- nothing left
  u_gone  UUID := '00000000-0000-4000-8000-000000460005';  -- deactivated, has a task
  u_bown  UUID := '00000000-0000-4000-8000-000000460006';
  day0    DATE := (now() AT TIME ZONE 'Asia/Dubai')::date - 3;
  a_acct  UUID; b_acct UUID; t_team UUID; t_two UUID; k_one UUID; k_hid UUID; t_done UUID; v_send UUID;
  j JSONB; r TEXT; i1 INT; x RECORD;
  n INT := 0;
  failed TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.le_try(p_role text, p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text;
    BEGIN
      BEGIN
        PERFORM set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
        PERFORM set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', p_role)::text, true);
        EXECUTE format('SET LOCAL ROLE %I', p_role);
        EXECUTE p_sql INTO v;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN coalesce(v, 'null');
      EXCEPTION WHEN OTHERS THEN
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ERROR ' || SQLSTATE || ': ' || SQLERRM;
      END;
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.le_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  EXECUTE format($fn$
    CREATE FUNCTION pg_temp.le_at(p_day int, p_time time)
    RETURNS timestamptz LANGUAGE sql AS $body$ SELECT ((%L::date + p_day) + p_time) AT TIME ZONE 'Asia/Dubai' $body$
  $fn$, day0);

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'le460-owner@example.invalid'), (u_tl, 'le460-tl@example.invalid'),
    (u_ag, 'le460-ag@example.invalid'), (u_ag2, 'le460-ag2@example.invalid'),
    (u_gone, 'le460-gone@example.invalid'), (u_bown, 'le460-bown@example.invalid');
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_bown;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision two accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_ag, u_ag2, u_gone);
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id = u_tl;
  UPDATE profiles p SET full_name = substr(u.email, 7, strpos(u.email, '@') - 7)
    FROM auth.users u WHERE u.id = p.user_id AND u.email LIKE 'le460-%';
  INSERT INTO member_whatsapp_numbers (account_id, user_id, phone) VALUES (a_acct, u_tl, '971554600002');
  -- Nobody else's settings take part.
  UPDATE morning_brief_settings SET enabled = false;

  INSERT INTO teams (account_id, name, leader_user_id) VALUES (a_acct, 'le460 team', u_tl) RETURNING id INTO t_team;
  -- A second team of the same leader: one message for both.
  INSERT INTO teams (account_id, name, leader_user_id) VALUES (a_acct, 'le460 team two', u_tl) RETURNING id INTO t_two;
  INSERT INTO team_members (team_id, user_id, account_id) VALUES
    (t_team, u_ag, a_acct), (t_two, u_ag2, a_acct), (t_team, u_gone, a_acct), (t_team, u_tl, a_acct);
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_ag, '971500460001', 'Evening one') RETURNING id INTO k_one;

  INSERT INTO tasks (account_id, kind, title, contact_id, assigned_to, due_at, source, created_by) VALUES
    (a_acct, 'manual', 'le460 today',     k_one, u_ag, pg_temp.le_at(1, '09:00'), 'manual', u_ag),
    (a_acct, 'manual', 'le460 yesterday', NULL,  u_ag, pg_temp.le_at(0, '09:00'), 'manual', u_ag),
    (a_acct, 'manual', 'le460 tomorrow',  NULL,  u_ag, pg_temp.le_at(2, '09:00'), 'manual', u_ag),
    (a_acct, 'manual', 'le460 no date',   NULL,  u_ag, NULL,                      'manual', u_ag),
    (a_acct, 'manual', 'le460 leader',    NULL,  u_tl, pg_temp.le_at(1, '09:00'), 'manual', u_tl),
    (a_acct, 'manual', 'le460 gone',      NULL,  u_gone, pg_temp.le_at(1, '09:00'), 'manual', u_gone);
  INSERT INTO tasks (account_id, kind, title, assigned_to, due_at, source, created_by)
  VALUES (a_acct, 'manual', 'le460 done', u_ag2, pg_temp.le_at(1, '08:00'), 'manual', u_ag2) RETURNING id INTO t_done;
  UPDATE tasks SET status = 'done' WHERE id = t_done;
  UPDATE profiles SET deactivated_at = now() WHERE user_id = u_gone;

  -- ---------- 1. settings ----------
  r := pg_temp.le_try('authenticated', u_owner, 'SELECT public.morning_brief_evening_get()::text');
  n := n + 1; failed := failed || pg_temp.le_ok(
    r::jsonb->>'evening_tasks' = 'true' AND r::jsonb->>'evening_time' = '17:00',
    'settings: defaults (' || r || ')');
  FOR x IN SELECT * FROM (VALUES ('authenticated', u_ag, 'agent'), ('authenticated', u_tl, 'team leader'),
                                 ('anon', NULL::uuid, 'anon'), ('service_role', NULL, 'service')) v(role, uid, label) LOOP
    r := pg_temp.le_try(x.role, x.uid, $q$SELECT public.morning_brief_evening_save(true, '18:00')::text$q$);
    n := n + 1; failed := failed || pg_temp.le_ok(r LIKE 'ERROR 42501%', 'settings: save open to ' || x.label || ' (' || r || ')');
  END LOOP;
  r := pg_temp.le_try('authenticated', u_owner, $q$SELECT public.morning_brief_evening_save(true, '23:00')::text$q$);
  n := n + 1; failed := failed || pg_temp.le_ok(r LIKE 'ERROR 23514%', 'settings: 23:00 accepted (' || r || ')');
  r := pg_temp.le_try('authenticated', u_owner, $q$SELECT public.morning_brief_evening_save(true, '18:30')::text$q$);
  n := n + 1; failed := failed || pg_temp.le_ok(r::jsonb->>'evening_time' = '18:30', 'settings: save (' || r || ')');
  SELECT count(*) INTO i1 FROM morning_brief_settings
   WHERE account_id = a_acct AND NOT enabled AND evening_time = '18:30';
  n := n + 1; failed := failed || pg_temp.le_ok(i1 = 1, 'settings: a new row is not left with the brief on');

  -- ---------- 2. the claim ----------
  -- The brief is off: nothing.
  j := morning_brief_evening_claim(pg_temp.le_at(1, '18:35'));
  n := n + 1; failed := failed || pg_temp.le_ok(j IS NULL, 'claim: while the brief is off (' || coalesce(j::text, '') || ')');
  UPDATE morning_brief_settings SET enabled = true, evening_time = '17:00', updated_at = now() - interval '30 days'
   WHERE account_id = a_acct;
  j := morning_brief_evening_claim(pg_temp.le_at(1, '16:59'));
  n := n + 1; failed := failed || pg_temp.le_ok(j IS NULL, 'claim: before the evening time (' || coalesce(j::text, '') || ')');
  j := morning_brief_evening_claim(pg_temp.le_at(1, '17:05'));
  n := n + 1; failed := failed || pg_temp.le_ok(
    (j->>'user_id')::uuid = u_tl AND j->>'phone' = '971554600002'
    AND jsonb_array_length(j->'tasks') = 2
    AND j->'tasks'->0 @> jsonb_build_object('title', 'le460 yesterday', 'agent_name', 'ag', 'days_late', 1)
    AND j->'tasks'->1 @> jsonb_build_object('title', 'le460 today', 'agent_name', 'ag', 'days_late', 0,
          'contact_name', CASE WHEN public.sg_user_sees_contact(a_acct, u_tl, k_one) THEN 'Evening one' END)
    AND j->'all_done' = '["ag2"]'::jsonb,
    'claim: the list (' || coalesce(j::text, '') || ')');
  SELECT count(*) INTO i1 FROM staff_alert_sends
   WHERE account_id = a_acct AND automation = 'morning_brief_evening' AND user_id = u_tl
     AND status = 'sending' AND observed_count = 2 AND message_text IS NULL;
  n := n + 1; failed := failed || pg_temp.le_ok(i1 = 1, 'claim: send row (' || i1 || ')');
  j := morning_brief_evening_claim(pg_temp.le_at(1, '17:10'));
  n := n + 1; failed := failed || pg_temp.le_ok(j IS NULL, 'claim: twice on one day (' || coalesce(j::text, '') || ')');
  j := morning_brief_evening_claim(pg_temp.le_at(2, '20:01'));
  n := n + 1; failed := failed || pg_temp.le_ok(j IS NULL, 'claim: three hours after the time (' || coalesce(j::text, '') || ')');

  -- Tried again: only what surely went nowhere, after an hour, three times.
  SELECT id INTO v_send FROM staff_alert_sends
   WHERE account_id = a_acct AND automation = 'morning_brief_evening' AND user_id = u_tl;
  UPDATE staff_alert_sends SET status = 'failed', error = 'uncertain: timeout' WHERE id = v_send;
  j := morning_brief_evening_claim(pg_temp.le_at(1, '18:30'));
  n := n + 1; failed := failed || pg_temp.le_ok(j IS NULL, 'retry: a send that may have gone (' || coalesce(j::text, '') || ')');
  UPDATE staff_alert_sends SET error = 'gateway_refused: no' WHERE id = v_send;
  j := morning_brief_evening_claim(pg_temp.le_at(1, '17:50'));
  n := n + 1; failed := failed || pg_temp.le_ok(j IS NULL, 'retry: within the hour (' || coalesce(j::text, '') || ')');
  j := morning_brief_evening_claim(pg_temp.le_at(1, '18:06'));
  n := n + 1; failed := failed || pg_temp.le_ok(
    (j->>'send_id')::uuid = v_send AND jsonb_array_length(j->'tasks') = 2, 'retry: after an hour (' || coalesce(j::text, '') || ')');
  SELECT attempts INTO i1 FROM staff_alert_sends WHERE id = v_send;
  n := n + 1; failed := failed || pg_temp.le_ok(i1 = 2, 'retry: counted (' || coalesce(i1::text, '') || ')');
  UPDATE staff_alert_sends SET status = 'failed', error = 'gateway_refused: no', attempts = 3 WHERE id = v_send;
  j := morning_brief_evening_claim(pg_temp.le_at(1, '19:30'));
  n := n + 1; failed := failed || pg_temp.le_ok(j IS NULL, 'retry: a fourth time (' || coalesce(j::text, '') || ')');

  -- A customer outside the leader's teams: the task, without the name.
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_owner, '971500460002', 'Hidden one') RETURNING id INTO k_hid;
  UPDATE tasks SET contact_id = k_hid WHERE account_id = a_acct AND title = 'le460 tomorrow';
  -- Set back to agent, still named as the teams' leader: nothing, at noon
  -- (three days late is on that list) or in the evening.
  UPDATE profiles SET account_role = 'agent' WHERE user_id = u_tl;
  j := morning_brief_evening_claim(pg_temp.le_at(4, '17:05'));
  n := n + 1; failed := failed || pg_temp.le_ok(j IS NULL, 'demoted: the evening list (' || coalesce(j::text, '') || ')');
  j := morning_brief_leader_claim(pg_temp.le_at(4, '12:05'));
  n := n + 1; failed := failed || pg_temp.le_ok(j IS NULL, 'demoted: the noon alert (' || coalesce(j::text, '') || ')');
  UPDATE profiles SET account_role = 'team_leader' WHERE user_id = u_tl;
  j := morning_brief_leader_claim(pg_temp.le_at(4, '12:05'));
  n := n + 1; failed := failed || pg_temp.le_ok((j->>'user_id')::uuid = u_tl, 'leader again: the noon alert (' || coalesce(j::text, '') || ')');
  -- Without a number: the row says so, and the list still says who.
  DELETE FROM member_whatsapp_numbers WHERE account_id = a_acct AND user_id = u_tl;
  j := morning_brief_evening_claim(pg_temp.le_at(4, '17:05'));
  n := n + 1; failed := failed || pg_temp.le_ok(
    j->>'phone' IS NULL AND j->'tasks' @> '[{"title": "le460 tomorrow", "contact_name": null}]'::jsonb
    AND j->'tasks' @> '[{"title": "le460 today", "contact_name": "Evening one"}]'::jsonb
    AND j::text NOT LIKE '%Hidden one%', 'no number: the list and a hidden name (' || coalesce(j::text, '') || ')');
  SELECT count(*) INTO i1 FROM staff_alert_sends
   WHERE account_id = a_acct AND automation = 'morning_brief_evening' AND user_id = u_tl
     AND local_date = day0 + 4 AND status = 'skipped' AND error = 'no_number' AND attempts = 0;
  n := n + 1; failed := failed || pg_temp.le_ok(i1 = 1, 'no number: the row (' || i1 || ')');
  j := morning_brief_evening_claim(pg_temp.le_at(4, '17:06'));
  n := n + 1; failed := failed || pg_temp.le_ok(j IS NULL, 'no number: asked again (' || coalesce(j::text, '') || ')');
  INSERT INTO member_whatsapp_numbers (account_id, user_id, phone) VALUES (a_acct, u_tl, '971554600002');

  UPDATE morning_brief_settings SET evening_tasks = false WHERE account_id = a_acct;
  j := morning_brief_evening_claim(pg_temp.le_at(3, '17:05'));
  n := n + 1; failed := failed || pg_temp.le_ok(j IS NULL, 'claim: switched off (' || coalesce(j::text, '') || ')');
  UPDATE morning_brief_settings SET evening_tasks = true WHERE account_id = a_acct;

  FOR x IN SELECT * FROM (VALUES ('authenticated', u_owner, 'owner'), ('authenticated', u_tl, 'team leader'),
                                 ('anon', NULL::uuid, 'anon')) v(role, uid, label) LOOP
    r := pg_temp.le_try(x.role, x.uid, 'SELECT public.morning_brief_evening_claim(now())::text');
    n := n + 1; failed := failed || pg_temp.le_ok(r LIKE 'ERROR 42501%', 'claim: open to ' || x.label || ' (' || r || ')');
  END LOOP;

  -- ---------- 3. the log's list keeps every automation ----------
  SELECT pg_get_constraintdef(oid) INTO r FROM pg_constraint
   WHERE conrelid = 'public.staff_alert_sends'::regclass AND conname = 'staff_alert_sends_automation_check';
  n := n + 1; failed := failed || pg_temp.le_ok(
    r LIKE '%''morning_brief''%' AND r LIKE '%''morning_brief_leader''%' AND r LIKE '%''morning_brief_evening''%'
    AND r LIKE '%''unfunded_people''%',
    'automations (' || coalesce(r, '') || ')');

  -- Undo every fixture; failed and n survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZL460', MESSAGE = 'verify-leader-evening-tasks rollback';
  EXCEPTION WHEN SQLSTATE 'ZL460' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'Evening task list verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'Evening task list verification passed (% checks)', n;
END
$verify$;
