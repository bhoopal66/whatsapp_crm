-- Behavioural regression suite for the morning brief agent (458).
--
-- Every switch is off until an owner or admin saves it, and only they read
-- or save it. Drafts go only on the person's own answer: the claim skips
-- an opted-out customer, one who wrote again, a chat answered since and
-- anything over the person's daily cap; a send is finished once. Late
-- reminders move to today within the workspace's cap; a customer waiting
-- 4 hours on somebody away goes to an online teammate who can open the
-- chat, with a bell to both. A holding reply is claimed once per wait,
-- only in working hours and under its cap, and the chat still waits after
-- it. Clients call none of the service-role functions and read nothing
-- but their own drafts and actions. Privacy exports and erases both
-- customer tables.
--
-- ONE statement, as verify-morning-brief.sql: the fixtures (mba458-) are
-- rolled back by a sentinel exception and the results survive. A writing
-- call's result is taken first and its effect read in a later statement.

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000458001';
  u_admin UUID := '00000000-0000-4000-8000-000000458002';
  u_ag    UUID := '00000000-0000-4000-8000-000000458003';  -- away, has a number
  u_tl    UUID := '00000000-0000-4000-8000-000000458004';  -- online team leader
  u_ag2   UUID := '00000000-0000-4000-8000-000000458005';  -- another agent
  u_bown  UUID := '00000000-0000-4000-8000-000000458006';
  day0    DATE := (now() AT TIME ZONE 'Asia/Dubai')::date;
  t10     TIMESTAMPTZ;
  a_acct  UUID; b_acct UUID; t_team UUID;
  k1 UUID; k2 UUID; k3 UUID; k4 UUID; k5 UUID;
  c1 UUID; c2 UUID; c3 UUID; c4 UUID; c5 UUID;
  d1 UUID; ts1 TIMESTAMPTZ; ws TIMESTAMPTZ;
  j JSONB; r TEXT; i1 INT; i2 INT; x RECORD; u1 UUID;
  n INT := 0;
  failed TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.mba_try(p_role text, p_uid uuid, p_sql text)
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
    CREATE FUNCTION pg_temp.mba_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  EXECUTE format($fn$
    CREATE FUNCTION pg_temp.mba_at(p_day int, p_time time)
    RETURNS timestamptz LANGUAGE sql AS $body$ SELECT ((%L::date + p_day) + p_time) AT TIME ZONE 'Asia/Dubai' $body$
  $fn$, day0);
  t10 := pg_temp.mba_at(0, '10:00');

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'mba458-owner@example.invalid'), (u_admin, 'mba458-admin@example.invalid'),
    (u_ag, 'mba458-ag@example.invalid'), (u_tl, 'mba458-tl@example.invalid'),
    (u_ag2, 'mba458-ag2@example.invalid'), (u_bown, 'mba458-bown@example.invalid');
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_bown;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision two accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_ag, u_ag2);
  UPDATE profiles SET account_id = a_acct, account_role = 'admin' WHERE user_id = u_admin;
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id = u_tl;
  UPDATE profiles p SET full_name = substr(u.email, 8, strpos(u.email, '@') - 8)
    FROM auth.users u WHERE u.id = p.user_id AND u.email LIKE 'mba458-%';
  INSERT INTO member_whatsapp_numbers (account_id, user_id, phone) VALUES (a_acct, u_ag, '971554580003');
  INSERT INTO teams (account_id, name, leader_user_id) VALUES (a_acct, 'mba458 team', u_tl) RETURNING id INTO t_team;
  -- Nobody else's switches take part.
  UPDATE morning_brief_settings SET enabled = false;
  UPDATE morning_brief_agent_settings SET reply_approve = false, internal_work = false, holding_reply = false;

  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_owner, '971500458001', 'mba458 one') RETURNING id INTO k1;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_owner, '971500458002', 'mba458 two') RETURNING id INTO k2;
  INSERT INTO contacts (account_id, user_id, phone, name, opted_out_at) VALUES (a_acct, u_owner, '971500458003', 'mba458 three', now()) RETURNING id INTO k3;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_owner, '971500458004', 'mba458 four') RETURNING id INTO k4;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_owner, '971500458005', 'mba458 five') RETURNING id INTO k5;
  INSERT INTO conversations (account_id, user_id, contact_id, assigned_agent_id) VALUES (a_acct, u_owner, k1, u_ag) RETURNING id INTO c1;
  INSERT INTO conversations (account_id, user_id, contact_id, assigned_agent_id) VALUES (a_acct, u_owner, k2, u_ag) RETURNING id INTO c2;
  INSERT INTO conversations (account_id, user_id, contact_id, assigned_agent_id) VALUES (a_acct, u_owner, k3, u_ag) RETURNING id INTO c3;
  INSERT INTO conversations (account_id, user_id, contact_id, assigned_agent_id) VALUES (a_acct, u_owner, k4, u_ag) RETURNING id INTO c4;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a_acct, u_owner, k5) RETURNING id INTO c5;

  -- ---------- 1. settings ----------
  r := pg_temp.mba_try('authenticated', u_admin, 'SELECT public.morning_brief_agent_settings_get()::text');
  j := r::jsonb;
  n := n + 1; failed := failed || pg_temp.mba_ok(
    j @> '{"reply_approve": false, "internal_work": false, "holding_reply": false, "reply_cap": 20, "internal_cap": 30, "holding_minutes": 60, "holding_cap": 100}',
    'settings: defaults (' || r || ')');
  FOR x IN SELECT * FROM (VALUES ('authenticated', u_ag, 'agent'), ('authenticated', u_tl, 'leader'),
                                 ('anon', NULL::uuid, 'anon')) v(role, uid, label) LOOP
    r := pg_temp.mba_try(x.role, x.uid, 'SELECT public.morning_brief_agent_settings_get()::text');
    n := n + 1; failed := failed || pg_temp.mba_ok(r LIKE 'ERROR 42501%', 'settings: read by ' || x.label || ' (' || r || ')');
    r := pg_temp.mba_try(x.role, x.uid, $q$SELECT public.morning_brief_agent_settings_save(true, 5, true, 5, true, 60, 5, NULL)::text$q$);
    n := n + 1; failed := failed || pg_temp.mba_ok(r LIKE 'ERROR 42501%', 'settings: saved by ' || x.label || ' (' || r || ')');
  END LOOP;
  r := pg_temp.mba_try('authenticated', u_admin, $q$SELECT public.morning_brief_agent_settings_save(true, 0, true, 5, true, 60, 5, NULL)::text$q$);
  n := n + 1; failed := failed || pg_temp.mba_ok(r LIKE 'ERROR 23514%', 'settings: cap 0 saved (' || r || ')');
  r := pg_temp.mba_try('authenticated', u_admin, $q$SELECT public.morning_brief_agent_settings_save(true, 1, false, 2, false, 60, 5, '  ')::text$q$);
  j := r::jsonb;
  n := n + 1; failed := failed || pg_temp.mba_ok(
    j @> '{"reply_approve": true, "reply_cap": 1, "internal_cap": 2, "holding_cap": 5}' AND j->'holding_text' = 'null'::jsonb,
    'settings: save (' || r || ')');
  SELECT count(*) INTO i1 FROM morning_brief_agent_settings WHERE account_id = b_acct;
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 0, 'settings: reached another workspace');
  -- The brief's own switch is off: no drafts and no internal work yet.
  j := morning_brief_agent_switches(a_acct);
  n := n + 1; failed := failed || pg_temp.mba_ok(j @> '{"reply_approve": false, "internal_work": false}', 'switches: without the brief (' || j::text || ')');
  UPDATE morning_brief_settings SET enabled = true WHERE account_id = a_acct;
  IF NOT FOUND THEN
    INSERT INTO morning_brief_settings (account_id, enabled) VALUES (a_acct, true);
  END IF;
  j := morning_brief_agent_switches(a_acct);
  n := n + 1; failed := failed || pg_temp.mba_ok(j @> '{"reply_approve": true, "internal_work": false, "holding_reply": false}', 'switches: with the brief (' || j::text || ')');

  -- No client calls a service-role function or reads a service table.
  FOR x IN SELECT * FROM (VALUES
      ($q$SELECT public.morning_brief_member_by_phone(%L, '{971554580003}')::text$q$),
      ($q$SELECT public.morning_brief_draft_claim(%L, NULL, NULL)::text$q$),
      ($q$SELECT public.morning_brief_draft_finish(%L, now(), 'sent')::text$q$),
      ($q$SELECT public.morning_brief_agent_switches(%L)::text$q$),
      ($q$SELECT public.morning_brief_move_reminders(%L, NULL)::text$q$),
      ($q$SELECT public.morning_brief_hand_over(now() + (%L::uuid IS NULL)::int * interval '1 s')::text$q$),
      ($q$SELECT public.morning_brief_holding_claim(now() + (%L::uuid IS NULL)::int * interval '1 s')::text$q$),
      ($q$SELECT public.privacy_morning_brief_agent_export(%L, NULL)::text$q$),
      ($q$SELECT count(*)::text FROM public.morning_brief_holding WHERE account_id = %L$q$),
      ($q$SELECT count(*)::text FROM public.morning_brief_agent_settings WHERE account_id = %L$q$)) v(q) LOOP
    r := pg_temp.mba_try('authenticated', u_admin, format(x.q, a_acct));
    n := n + 1; failed := failed || pg_temp.mba_ok(r LIKE 'ERROR 42501%', 'client: ' || left(x.q, 60) || ' (' || r || ')');
  END LOOP;

  -- ---------- 2. who answered ----------
  j := morning_brief_member_by_phone(a_acct, ARRAY['971554580003', '+971554580003']);
  n := n + 1; failed := failed || pg_temp.mba_ok((j->>'user_id')::uuid = u_ag AND j->>'full_name' = 'ag', 'phone: the agent (' || coalesce(j::text, '') || ')');
  j := morning_brief_member_by_phone(b_acct, ARRAY['971554580003']);
  n := n + 1; failed := failed || pg_temp.mba_ok(j IS NULL, 'phone: another workspace (' || coalesce(j::text, '') || ')');
  UPDATE profiles SET deactivated_at = now() WHERE user_id = u_ag;
  j := morning_brief_member_by_phone(a_acct, ARRAY['971554580003']);
  n := n + 1; failed := failed || pg_temp.mba_ok(j IS NULL, 'phone: a deactivated login (' || coalesce(j::text, '') || ')');
  UPDATE profiles SET deactivated_at = NULL WHERE user_id = u_ag;
  -- Teams after the deactivation above, which takes a leaver out of theirs.
  INSERT INTO team_members (team_id, user_id, account_id) VALUES (t_team, u_ag, a_acct), (t_team, u_tl, a_acct);

  -- ---------- 3. drafts ----------
  INSERT INTO morning_brief_drafts (account_id, user_id, local_date, n, conversation_id, contact_id, text, made_at) VALUES
    (a_acct, u_ag, day0, 1, c1, k1, 'mba458 draft one', now() - interval '1 hour'),
    (a_acct, u_ag, day0, 2, c2, k2, 'mba458 draft two', now() - interval '1 hour'),
    (a_acct, u_ag, day0, 3, c3, k3, 'mba458 draft three', now() - interval '1 hour'),
    (a_acct, u_ag, day0, 4, c4, k4, 'mba458 draft four', now() - interval '1 hour'),
    (a_acct, u_ag, day0, 5, c5, k5, 'mba458 draft five', now() - interval '1 hour');
  -- The customer of 2 wrote again; 5 was answered by a colleague.
  INSERT INTO messages (conversation_id, sender_type, content_type, content_text, status) VALUES
    (c2, 'customer', 'text', 'mba458 more', 'delivered'),
    (c5, 'agent', 'text', 'mba458 answered', 'sent');
  r := pg_temp.mba_try('authenticated', u_ag, 'SELECT count(*)::text FROM public.morning_brief_drafts');
  n := n + 1; failed := failed || pg_temp.mba_ok(r = '5', 'drafts: the person reads their own (' || r || ')');
  r := pg_temp.mba_try('authenticated', u_ag2, 'SELECT count(*)::text FROM public.morning_brief_drafts');
  n := n + 1; failed := failed || pg_temp.mba_ok(r = '0', 'drafts: another person reads them (' || r || ')');
  r := pg_temp.mba_try('authenticated', u_ag, $q$UPDATE public.morning_brief_drafts SET status = 'sending' RETURNING 'x'$q$);
  n := n + 1; failed := failed || pg_temp.mba_ok(r LIKE 'ERROR 42501%' OR r = 'null', 'drafts: changed by a client (' || r || ')');

  j := morning_brief_draft_claim(a_acct, u_ag, ARRAY[1, 2, 3, 4, 5], now());
  SELECT jsonb_object_agg(e->>'n', coalesce(e->>'reason', e->>'status')) INTO j
    FROM jsonb_array_elements(j->'drafts') e;
  n := n + 1; failed := failed || pg_temp.mba_ok(
    j = '{"1": "sending", "2": "customer_wrote_again", "3": "opted_out", "4": "daily_cap", "5": "already_answered"}'::jsonb,
    'drafts: claim (' || coalesce(j::text, '') || ')');
  SELECT id, claimed_at INTO d1, ts1 FROM morning_brief_drafts d WHERE d.account_id = a_acct AND d.n = 1;
  j := morning_brief_draft_claim(a_acct, u_ag, NULL, now());
  n := n + 1; failed := failed || pg_temp.mba_ok(jsonb_array_length(j->'drafts') = 0, 'drafts: claimed twice (' || j::text || ')');
  n := n + 1; failed := failed || pg_temp.mba_ok(morning_brief_draft_finish(d1, ts1, 'sent') IS TRUE, 'drafts: finish');
  n := n + 1; failed := failed || pg_temp.mba_ok(morning_brief_draft_finish(d1, ts1, 'sent') IS FALSE, 'drafts: finished twice');
  SELECT count(*) INTO i1 FROM morning_brief_agent_actions WHERE account_id = a_acct AND kind = 'draft_sent' AND user_id = u_ag;
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 1, 'drafts: logged (' || i1 || ')');
  r := pg_temp.mba_try('authenticated', u_ag, 'SELECT count(*)::text FROM public.morning_brief_agent_actions');
  n := n + 1; failed := failed || pg_temp.mba_ok(r = '1', 'actions: the person reads their own (' || r || ')');
  r := pg_temp.mba_try('authenticated', u_ag2, 'SELECT count(*)::text FROM public.morning_brief_agent_actions');
  n := n + 1; failed := failed || pg_temp.mba_ok(r = '0', 'actions: another agent reads them (' || r || ')');
  UPDATE morning_brief_agent_settings SET reply_approve = false WHERE account_id = a_acct;
  j := morning_brief_draft_claim(a_acct, u_ag, NULL, now());
  n := n + 1; failed := failed || pg_temp.mba_ok(j @> '{"off": true}', 'drafts: switched off (' || j::text || ')');

  -- ---------- 4. internal work ----------
  INSERT INTO tasks (account_id, kind, title, contact_id, assigned_to, due_at, source, created_by) VALUES
    (a_acct, 'manual', 'mba458 late a', k1, u_ag, t10 - interval '5 days', 'manual', u_ag),
    (a_acct, 'manual', 'mba458 late b', k1, u_ag, t10 - interval '3 days', 'manual', u_ag),
    (a_acct, 'manual', 'mba458 late c', k1, u_ag, t10 - interval '2 days 1 hour', 'manual', u_ag),
    (a_acct, 'manual', 'mba458 one day', k1, u_ag, t10 - interval '1 day', 'manual', u_ag);
  i1 := morning_brief_move_reminders(a_acct, u_ag, t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 0, 'reminders: switched off (' || i1 || ')');
  UPDATE morning_brief_agent_settings SET internal_work = true WHERE account_id = a_acct;
  i1 := morning_brief_move_reminders(a_acct, u_ag, t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 2, 'reminders: within the cap of 2 (' || i1 || ')');
  SELECT count(*) FILTER (WHERE due_at = pg_temp.mba_at(0, '11:00')),
         count(*) FILTER (WHERE title IN ('mba458 late c', 'mba458 one day') AND due_at < t10)
    INTO i1, i2 FROM tasks WHERE account_id = a_acct AND title LIKE 'mba458 %';
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 2 AND i2 = 2, 'reminders: moved to 11:00, the rest untouched (' || i1 || ', ' || i2 || ')');
  SELECT count(*) INTO i1 FROM morning_brief_agent_actions WHERE account_id = a_acct AND kind = 'reminder_moved';
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 2, 'reminders: logged (' || i1 || ')');

  -- A customer of the away agent (no presence) has waited 5 hours; the
  -- team leader is online. The cap is spent first.
  ws := t10 - interval '5 hours';
  PERFORM set_config('app.response_waiting', 'on', true);
  UPDATE conversations SET customer_waiting_since = ws WHERE id = c1;
  PERFORM set_config('app.response_waiting', '', true);
  INSERT INTO member_presence (user_id, account_id, status, last_seen_at) VALUES (u_tl, a_acct, 'online', t10 - interval '1 minute')
  ON CONFLICT (user_id, account_id) DO UPDATE SET status = excluded.status, last_seen_at = excluded.last_seen_at;
  i1 := morning_brief_hand_over(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 0, 'hand-over: over the cap (' || i1 || ')');
  UPDATE morning_brief_agent_settings SET internal_cap = 10 WHERE account_id = a_acct;
  i1 := morning_brief_hand_over(pg_temp.mba_at(0, '21:00'));
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 0, 'hand-over: after 20:00 (' || i1 || ')');
  -- The agent is here (seen a minute ago): nothing moves.
  INSERT INTO member_presence (user_id, account_id, status, last_seen_at) VALUES (u_ag, a_acct, 'online', t10 - interval '1 minute')
  ON CONFLICT (user_id, account_id) DO UPDATE SET status = excluded.status, last_seen_at = excluded.last_seen_at;
  i1 := morning_brief_hand_over(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 0, 'hand-over: the agent is online (' || i1 || ')');
  UPDATE member_presence SET last_seen_at = t10 - interval '40 minutes' WHERE user_id = u_ag;
  i1 := morning_brief_hand_over(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 1, 'hand-over: handed (' || i1 || ')');
  SELECT assigned_agent_id INTO u1 FROM conversations WHERE id = c1;
  n := n + 1; failed := failed || pg_temp.mba_ok(u1 = u_tl, 'hand-over: to the online teammate (' || coalesce(u1::text, '') || ')');
  SELECT count(*) INTO i1 FROM notifications
   WHERE account_id = a_acct AND conversation_id = c1 AND type = 'conversation_assigned'
     AND meta ->> 'handed_by' = 'morning_brief' AND user_id IN (u_ag, u_tl);
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 2, 'hand-over: two bells (' || i1 || ')');
  i1 := morning_brief_hand_over(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 0, 'hand-over: twice (' || i1 || ')');
  UPDATE morning_brief_settings SET enabled = false WHERE account_id = a_acct;
  UPDATE conversations SET assigned_agent_id = u_ag WHERE id = c1;
  i1 := morning_brief_hand_over(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 0, 'hand-over: without the brief (' || i1 || ')');
  i1 := morning_brief_move_reminders(a_acct, u_ag, t10);
  UPDATE morning_brief_agent_settings SET internal_work = false WHERE account_id = a_acct;

  -- ---------- 5. holding replies ----------
  -- c1 waits since ws (5 h); c4 starts waiting 30 minutes before 10:00.
  PERFORM set_config('app.response_waiting', 'on', true);
  UPDATE conversations SET customer_waiting_since = t10 - interval '30 minutes' WHERE id = c4;
  UPDATE conversations SET customer_waiting_since = t10 - interval '3 hours' WHERE id = c3;  -- opted out
  PERFORM set_config('app.response_waiting', '', true);
  j := morning_brief_holding_claim(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(j IS NULL, 'holding: switched off (' || coalesce(j::text, '') || ')');
  UPDATE morning_brief_agent_settings SET holding_reply = true, holding_cap = 1, holding_text = 'mba458 hold' WHERE account_id = a_acct;
  j := morning_brief_holding_claim(pg_temp.mba_at(0, '07:30'));
  n := n + 1; failed := failed || pg_temp.mba_ok(j IS NULL, 'holding: before 08:00 (' || coalesce(j::text, '') || ')');
  j := morning_brief_holding_claim(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(
    (j->>'conversation_id')::uuid = c1 AND j->>'text' = 'mba458 hold',
    'holding: the longest wait, not opted out (' || coalesce(j::text, '') || ')');
  j := morning_brief_holding_claim(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(j IS NULL, 'holding: over the cap of 1 (' || coalesce(j::text, '') || ')');
  UPDATE morning_brief_agent_settings SET holding_cap = 10 WHERE account_id = a_acct;
  j := morning_brief_holding_claim(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(j IS NULL, 'holding: c4 waited under 60 minutes, or c1 twice (' || coalesce(j::text, '') || ')');
  -- The bot's holding reply clears the wait (237); finishing puts it back.
  SELECT id, claimed_at INTO d1, ts1 FROM morning_brief_holding WHERE conversation_id = c1;
  INSERT INTO messages (conversation_id, sender_type, content_type, content_text, status) VALUES
    (c1, 'bot', 'text', 'mba458 hold', 'sent');
  PERFORM set_config('app.response_waiting', 'on', true);
  UPDATE conversations SET customer_waiting_since = NULL WHERE id = c1;
  PERFORM set_config('app.response_waiting', '', true);
  n := n + 1; failed := failed || pg_temp.mba_ok(morning_brief_holding_finish(d1, ts1, 'sent') IS TRUE, 'holding: finish');
  n := n + 1; failed := failed || pg_temp.mba_ok(morning_brief_holding_finish(d1, ts1, 'sent') IS FALSE, 'holding: finished twice');
  SELECT customer_waiting_since INTO ts1 FROM conversations WHERE id = c1;
  n := n + 1; failed := failed || pg_temp.mba_ok(ts1 = ws, 'holding: still waiting after it (' || coalesce(ts1::text, 'NULL') || ')');
  SELECT count(*) INTO i1 FROM morning_brief_agent_actions WHERE account_id = a_acct AND kind = 'holding_reply' AND conversation_id = c1;
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 1, 'holding: logged (' || i1 || ')');
  j := morning_brief_holding_claim(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(j IS NULL, 'holding: the same wait twice (' || coalesce(j::text, '') || ')');
  j := morning_brief_holding_claim(t10 + interval '45 minutes');
  n := n + 1; failed := failed || pg_temp.mba_ok((j->>'conversation_id')::uuid = c4, 'holding: c4 after an hour (' || coalesce(j::text, '') || ')');

  -- ---------- retention ----------
  INSERT INTO morning_brief_drafts (account_id, user_id, local_date, n, conversation_id, contact_id, text, made_at)
  VALUES (a_acct, u_ag, day0 - 15, 1, c2, k2, 'mba458 old draft', now() - interval '15 days'),
         (a_acct, u_ag, day0 - 13, 1, c2, k2, 'mba458 kept draft', now() - interval '13 days');
  PERFORM morning_brief_hand_over(now());
  SELECT count(*) FILTER (WHERE text = 'mba458 old draft'), count(*) FILTER (WHERE text = 'mba458 kept draft')
    INTO i1, i2 FROM morning_brief_drafts WHERE account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 0 AND i2 = 1, 'retention: drafts after 14 days (' || i1 || ', ' || i2 || ')');
  DELETE FROM morning_brief_drafts WHERE account_id = a_acct AND local_date < day0;

  -- ---------- 6. privacy ----------
  j := privacy_morning_brief_agent_export(a_acct, k1);
  n := n + 1; failed := failed || pg_temp.mba_ok(
    j->'drafts'->0->>'text' = 'mba458 draft one' AND j->'drafts'->0->>'status' = 'sent'
    AND jsonb_array_length(j->'holding_replies') = 1,
    'privacy: export (' || j::text || ')');
  j := privacy_morning_brief_agent_erase(a_acct, k1);
  SELECT count(*) INTO i1 FROM morning_brief_drafts WHERE contact_id = k1;
  SELECT count(*) INTO i2 FROM morning_brief_holding WHERE contact_id = k1;
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 0 AND i2 = 0
    AND j->'counts' = '{"morning_brief_drafts": 1, "morning_brief_holding": 1}'::jsonb,
    'privacy: erase (' || j::text || ')');
  SELECT count(*) INTO i1 FROM morning_brief_drafts WHERE contact_id = k2;
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 1, 'privacy: erased another customer');
  SELECT count(*) INTO i1 FROM privacy_extensions WHERE name = 'morning_brief_agent';
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 1, 'privacy: not registered');

  -- Undo every fixture; failed and n survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZM458', MESSAGE = 'verify-morning-brief-agent rollback';
  EXCEPTION WHEN SQLSTATE 'ZM458' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'Morning brief agent verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'Morning brief agent verification passed (% checks)', n;
END
$verify$;
