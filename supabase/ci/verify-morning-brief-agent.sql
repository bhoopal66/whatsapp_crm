-- Behavioural regression suite for the morning brief agent (458).
--
-- Every switch is off until an owner or admin saves it, and only they read
-- or save it. Drafts go only on the person's own answer: the claim skips
-- an opted-out customer, one who wrote again, a chat answered since or no
-- longer the person's, and anything over their daily cap; a late answer
-- settles nothing; a send is finished once. Late reminders move to today
-- within the workspace's cap; a customer waiting 4 business hours on
-- somebody away goes, at most once a day, to an online teammate who can
-- open the chat and take one, with one bell each. A holding reply is
-- claimed once per wait and once a customer a day, one a minute per
-- number, never for HR chats or staff numbers, only in working hours and
-- under its caps; it is no answer (the wait and the owner's draft stay),
-- the shared daily count sees it, and a stopped run is settled. Clients call none of the service-role functions and read nothing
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
  c1 UUID; c2 UUID; c3 UUID; c4 UUID; c5 UUID; c6 UUID; c7 UUID; c8 UUID; c9 UUID;
  k6 UUID; k7 UUID; w1 UUID; w2 UUID; w3 UUID; wh UUID; m1 UUID; m2 UUID; seen TIMESTAMPTZ;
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
  -- 236 asks for a sign of life within 75 seconds of the real clock.
  seen := greatest(t10, now());
  -- A chat of a new customer, waiting since p_wait.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.mba_chat(p_acct uuid, p_user uuid, p_phone text, p_agent uuid, p_channel uuid, p_wait timestamptz)
    RETURNS uuid LANGUAGE sql AS $body$
      WITH k AS (INSERT INTO contacts (account_id, user_id, phone, name)
                 VALUES (p_acct, p_user, p_phone, 'mba458 ' || p_phone) RETURNING id)
      INSERT INTO conversations (account_id, user_id, contact_id, assigned_agent_id, channel_id, customer_waiting_since)
      SELECT p_acct, p_user, k.id, p_agent, p_channel, p_wait FROM k RETURNING id
    $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.mba_msg(p_conv uuid, p_sender text, p_text text, p_at timestamptz)
    RETURNS uuid LANGUAGE sql AS $body$
      INSERT INTO messages (conversation_id, sender_type, content_type, content_text, status, created_at)
      VALUES (p_conv, p_sender, 'text', p_text, CASE p_sender WHEN 'customer' THEN 'delivered' ELSE 'sent' END, p_at)
      RETURNING id
    $body$
  $fn$;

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
  INSERT INTO conversations (account_id, user_id, contact_id, assigned_agent_id) VALUES (a_acct, u_owner, k5, u_ag) RETURNING id INTO c5;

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
      ($q$SELECT public.morning_brief_draft_claim(%L, NULL, NULL, NULL)::text$q$),
      ($q$SELECT public.morning_brief_holding_handoff(%L, now(), 'x')$q$),
      ($q$SELECT public.morning_brief_holding_finish(%L, now(), 'sent')::text$q$),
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

  -- Service-role functions are the service role's alone; the helpers and
  -- the shared count are nobody's.
  SELECT string_agg(p.proname || '/' || g.role, ', ') INTO r
    FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
   CROSS JOIN (VALUES ('anon'), ('authenticated'), ('service_role')) g(role)
   WHERE ((ns.nspname = 'public' AND p.proname IN (
             'morning_brief_member_by_phone', 'morning_brief_draft_claim', 'morning_brief_draft_finish',
             'morning_brief_agent_switches', 'morning_brief_move_reminders', 'morning_brief_hand_over',
             'morning_brief_holding_claim', 'morning_brief_holding_handoff', 'morning_brief_holding_finish',
             'privacy_morning_brief_agent_export', 'privacy_morning_brief_agent_erase')
           AND has_function_privilege(g.role, p.oid, 'EXECUTE') <> (g.role = 'service_role'))
       OR (((ns.nspname = 'private' AND p.proname IN ('holding_reply_of', 'morning_brief_sales_chat', 'morning_brief_teammates'))
            OR (ns.nspname = 'public' AND p.proname = 'automated_sends_today'))
           AND has_function_privilege(g.role, p.oid, 'EXECUTE')));
  n := n + 1; failed := failed || pg_temp.mba_ok(r IS NULL, 'grants: ' || coalesce(r, ''));
  SELECT count(*) INTO i1 FROM pg_proc WHERE proname IN ('holding_reply_of', 'morning_brief_draft_claim', 'morning_brief_holding_handoff', 'morning_brief_teammates');
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 4, 'grants: one of each function (' || i1 || ')');

  -- ---------- 2. who answered ----------
  j := morning_brief_member_by_phone(a_acct, ARRAY['971554580003', '+971554580003']);
  n := n + 1; failed := failed || pg_temp.mba_ok((j->>'user_id')::uuid = u_ag AND j->>'full_name' = 'ag', 'phone: the agent (' || coalesce(j::text, '') || ')');
  j := morning_brief_member_by_phone(b_acct, ARRAY['971554580003']);
  n := n + 1; failed := failed || pg_temp.mba_ok(j IS NULL, 'phone: another workspace (' || coalesce(j::text, '') || ')');
  -- Two people with one number: nobody is known to have answered.
  INSERT INTO member_whatsapp_numbers (account_id, user_id, phone) VALUES (a_acct, u_ag2, '971554580003');
  j := morning_brief_member_by_phone(a_acct, ARRAY['971554580003']);
  n := n + 1; failed := failed || pg_temp.mba_ok(j IS NULL, 'phone: two people with one number (' || coalesce(j::text, '') || ')');
  UPDATE member_whatsapp_numbers SET phone = '971554580005' WHERE account_id = a_acct AND user_id = u_ag2;
  UPDATE profiles SET account_role = 'viewer' WHERE user_id = u_ag2;
  j := morning_brief_member_by_phone(a_acct, ARRAY['971554580005']);
  n := n + 1; failed := failed || pg_temp.mba_ok(j IS NULL, 'phone: a viewer (' || coalesce(j::text, '') || ')');
  UPDATE profiles SET account_role = 'agent' WHERE user_id = u_ag2;
  UPDATE profiles SET deactivated_at = now() WHERE user_id = u_ag;
  j := morning_brief_member_by_phone(a_acct, ARRAY['971554580003']);
  n := n + 1; failed := failed || pg_temp.mba_ok(j IS NULL, 'phone: a deactivated login (' || coalesce(j::text, '') || ')');
  UPDATE profiles SET deactivated_at = NULL WHERE user_id = u_ag;
  -- Teams after the deactivation above, which takes a leaver out of theirs.
  -- The leader leads the team without being one of its members, as most do.
  INSERT INTO team_members (team_id, user_id, account_id) VALUES (t_team, u_ag, a_acct);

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
  -- 6 is a colleague's chat now; 7 got only a holding reply since.
  c6 := pg_temp.mba_chat(a_acct, u_owner, '971500458006', u_ag2, NULL, NULL);
  c7 := pg_temp.mba_chat(a_acct, u_owner, '971500458007', u_ag, NULL, NULL);
  SELECT contact_id INTO k6 FROM conversations WHERE id = c6;
  SELECT contact_id INTO k7 FROM conversations WHERE id = c7;
  INSERT INTO morning_brief_drafts (account_id, user_id, local_date, n, conversation_id, contact_id, text, made_at) VALUES
    (a_acct, u_ag, day0, 6, c6, k6, 'mba458 draft six', now() - interval '1 hour'),
    (a_acct, u_ag, day0, 7, c7, k7, 'mba458 draft seven', now() - interval '1 hour');
  m1 := pg_temp.mba_msg(c7, 'bot', 'mba458 hold', now() - interval '10 minutes');
  INSERT INTO morning_brief_holding (account_id, conversation_id, contact_id, waiting_since, status, local_date, message_id)
  VALUES (a_acct, c7, k7, now() - interval '3 days', 'sent', day0 - 3, m1);
  r := pg_temp.mba_try('authenticated', u_ag, 'SELECT count(*)::text FROM public.morning_brief_drafts');
  n := n + 1; failed := failed || pg_temp.mba_ok(r = '6', 'drafts: the person reads their own, not the one whose chat is a colleague''s now (' || r || ')');
  r := pg_temp.mba_try('authenticated', u_ag2, 'SELECT count(*)::text FROM public.morning_brief_drafts');
  n := n + 1; failed := failed || pg_temp.mba_ok(r = '0', 'drafts: another person reads them (' || r || ')');
  r := pg_temp.mba_try('authenticated', u_ag, $q$UPDATE public.morning_brief_drafts SET status = 'sending' RETURNING 'x'$q$);
  n := n + 1; failed := failed || pg_temp.mba_ok(r LIKE 'ERROR 42501%' OR r = 'null', 'drafts: changed by a client (' || r || ')');

  -- An answer written before the drafts were made, or without a time.
  FOR x IN SELECT * FROM (VALUES (now() - interval '2 hours'), (NULL::timestamptz)) t(at) LOOP
    j := morning_brief_draft_claim(a_acct, u_ag, NULL, x.at, now());
    n := n + 1; failed := failed || pg_temp.mba_ok(j = '{"off": false, "late": true, "drafts": []}'::jsonb, 'drafts: a late answer (' || j::text || ')');
  END LOOP;
  -- Today's brief never went out, or stopped on its way: nobody read them.
  FOR x IN SELECT * FROM (VALUES (NULL, NULL), ('sending', NULL), ('failed', 'interrupted')) t(st, err) LOOP
    IF x.st IS NOT NULL THEN
      INSERT INTO staff_alert_sends (account_id, automation, rule_name, user_id, local_date, status, error)
      VALUES (a_acct, 'morning_brief', 'Morning brief', u_ag, day0, x.st, x.err)
      ON CONFLICT (account_id, automation, user_id, local_date) WHERE automation IS NOT NULL
      DO UPDATE SET status = excluded.status, error = excluded.error;
    END IF;
    j := morning_brief_draft_claim(a_acct, u_ag, NULL, now(), now());
    n := n + 1; failed := failed || pg_temp.mba_ok(j = '{"off": false, "late": false, "drafts": []}'::jsonb,
      'drafts: a brief nobody read, ' || coalesce(x.st, 'none') || ' (' || j::text || ')');
  END LOOP;
  SELECT count(*) INTO i1 FROM morning_brief_drafts WHERE account_id = a_acct AND status = 'ready';
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 7, 'drafts: an answer that counts for nothing settled some (' || i1 || ' of 7 left)');
  -- An unclear send may have been read: its drafts stand.
  UPDATE staff_alert_sends SET error = 'uncertain: mba458' WHERE account_id = a_acct AND automation = 'morning_brief' AND user_id = u_ag;

  -- Written in the second the drafts were made: not late.
  j := morning_brief_draft_claim(a_acct, u_ag, ARRAY[1, 2, 3, 4, 5, 6, 7], date_trunc('second', now() - interval '1 hour'), now());
  n := n + 1; failed := failed || pg_temp.mba_ok(j @> '{"off": false, "late": false}', 'drafts: not late (' || j::text || ')');
  SELECT jsonb_object_agg(e->>'n', coalesce(e->>'reason', e->>'status')) INTO j
    FROM jsonb_array_elements(j->'drafts') e;
  n := n + 1; failed := failed || pg_temp.mba_ok(
    j = '{"1": "sending", "2": "customer_wrote_again", "3": "opted_out", "4": "daily_cap", "5": "already_answered", "6": "no_access", "7": "daily_cap"}'::jsonb,
    'drafts: claim (' || coalesce(j::text, '') || ')');
  SELECT id, claimed_at INTO d1, ts1 FROM morning_brief_drafts d WHERE d.account_id = a_acct AND d.n = 1;
  -- One still on its way counts toward the cap of 1.
  UPDATE morning_brief_drafts d SET status = 'ready', reason = NULL, decided_at = NULL WHERE d.account_id = a_acct AND d.n = 4;
  j := morning_brief_draft_claim(a_acct, u_ag, ARRAY[4], now(), now());
  n := n + 1; failed := failed || pg_temp.mba_ok(j->'drafts'->0->>'reason' = 'daily_cap', 'drafts: the cap ignores one on its way (' || j::text || ')');
  -- The leader's brief carried the same chat: no second reply while the
  -- first is on its way, and none after it.
  INSERT INTO staff_alert_sends (account_id, automation, rule_name, user_id, local_date, status)
  VALUES (a_acct, 'morning_brief', 'Morning brief', u_tl, day0, 'sent');
  INSERT INTO morning_brief_drafts (account_id, user_id, local_date, n, conversation_id, contact_id, text, made_at)
  VALUES (a_acct, u_tl, day0, 1, c1, k1, 'mba458 leader draft', now() - interval '1 hour');
  FOR x IN SELECT * FROM (VALUES ('sending'), ('unconfirmed'), ('sent')) t(st) LOOP
    UPDATE morning_brief_drafts SET status = x.st WHERE id = d1;
    UPDATE morning_brief_drafts SET status = 'ready', reason = NULL, decided_at = NULL WHERE account_id = a_acct AND user_id = u_tl;
    j := morning_brief_draft_claim(a_acct, u_tl, ARRAY[1], now(), now());
    n := n + 1; failed := failed || pg_temp.mba_ok(j->'drafts'->0->>'reason' = 'already_answered',
      'drafts: a colleague''s is ' || x.st || ' (' || j::text || ')');
  END LOOP;
  UPDATE morning_brief_drafts SET status = 'skipped' WHERE id = d1;
  UPDATE morning_brief_drafts SET status = 'ready', reason = NULL, decided_at = NULL WHERE account_id = a_acct AND user_id = u_tl;
  j := morning_brief_draft_claim(a_acct, u_tl, ARRAY[1], now(), now());
  n := n + 1; failed := failed || pg_temp.mba_ok(j->'drafts'->0->>'status' = 'sending', 'drafts: a colleague''s that was not sent (' || j::text || ')');
  DELETE FROM morning_brief_drafts WHERE account_id = a_acct AND user_id = u_tl;
  UPDATE morning_brief_drafts SET status = 'sending' WHERE id = d1;
  j := morning_brief_draft_claim(a_acct, u_ag, NULL, now(), now());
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
  j := morning_brief_draft_claim(a_acct, u_ag, NULL, now(), now());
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
  INSERT INTO member_presence (user_id, account_id, status, last_seen_at) VALUES (u_tl, a_acct, 'online', seen)
  ON CONFLICT (user_id, account_id) DO UPDATE SET status = excluded.status, last_seen_at = excluded.last_seen_at;
  INSERT INTO response_settings (account_id, enabled, hours)
  SELECT a_acct, false, jsonb_object_agg(d, '[["00:00", "24:00"]]'::jsonb)
    FROM unnest(ARRAY['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']) d
  ON CONFLICT (account_id) DO UPDATE SET hours = excluded.hours;
  i1 := morning_brief_hand_over(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 0, 'hand-over: over the cap (' || i1 || ')');
  -- One left for today (two reminders moved).
  UPDATE morning_brief_agent_settings SET internal_cap = 3 WHERE account_id = a_acct;
  i1 := morning_brief_hand_over(pg_temp.mba_at(0, '21:00'));
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 0, 'hand-over: after 20:00 (' || i1 || ')');
  -- The agent was here 10 minutes ago, 'away' or not: nothing moves.
  FOR x IN SELECT * FROM (VALUES ('online'), ('away')) t(st) LOOP
    INSERT INTO member_presence (user_id, account_id, status, last_seen_at) VALUES (u_ag, a_acct, x.st, t10 - interval '10 minutes')
    ON CONFLICT (user_id, account_id) DO UPDATE SET status = excluded.status, last_seen_at = excluded.last_seen_at;
    i1 := morning_brief_hand_over(t10);
    n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 0, 'hand-over: the agent is here, ' || x.st || ' (' || i1 || ')');
  END LOOP;
  UPDATE member_presence SET last_seen_at = t10 - interval '40 minutes' WHERE user_id = u_ag;
  -- 5 hours since 05:00, but the default hours open at 09:00 (no row).
  SELECT hours INTO j FROM response_settings WHERE account_id = a_acct;
  DELETE FROM response_settings WHERE account_id = a_acct;
  i1 := morning_brief_hand_over(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 0, 'hand-over: 4 hours outside business hours (' || i1 || ')');
  INSERT INTO response_settings (account_id, enabled, hours) VALUES (a_acct, false, j);
  -- An HR chat stays.
  INSERT INTO hr_conversations (conversation_id, account_id, inbox) VALUES (c1, a_acct, 'dept');
  i1 := morning_brief_hand_over(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 0, 'hand-over: an HR chat (' || i1 || ')');
  DELETE FROM hr_conversations WHERE conversation_id = c1;
  -- A wait of 8 days is left out.
  UPDATE conversations SET customer_waiting_since = t10 - interval '8 days' WHERE id = c1;
  i1 := morning_brief_hand_over(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 0, 'hand-over: a wait of 8 days (' || i1 || ')');
  UPDATE conversations SET customer_waiting_since = ws WHERE id = c1;
  -- The teammate is at their chat limit.
  c8 := pg_temp.mba_chat(a_acct, u_owner, '971500458008', u_tl, NULL, NULL);
  INSERT INTO assignment_settings (account_id, limits_enabled, default_chat_limit) VALUES (a_acct, true, 1)
  ON CONFLICT (account_id) DO UPDATE SET limits_enabled = true, default_chat_limit = 1;
  i1 := morning_brief_hand_over(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 0, 'hand-over: over the chat limit (' || i1 || ')');
  UPDATE assignment_settings SET limits_enabled = false WHERE account_id = a_acct;
  -- An older wait nobody can take (its agent is in no team) does not use
  -- up the one place left.
  UPDATE conversations SET customer_waiting_since = ws - interval '1 hour' WHERE id = c6;
  i1 := morning_brief_hand_over(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 1, 'hand-over: handed (' || i1 || ')');
  SELECT assigned_agent_id INTO u1 FROM conversations WHERE id = c1;
  n := n + 1; failed := failed || pg_temp.mba_ok(u1 = u_tl, 'hand-over: to the online teammate (' || coalesce(u1::text, '') || ')');
  SELECT count(*) FILTER (WHERE user_id = u_ag AND meta ->> 'handed_by' = 'morning_brief'),
         count(*) FILTER (WHERE user_id = u_tl)
    INTO i1, i2 FROM notifications
   WHERE account_id = a_acct AND conversation_id = c1 AND type = 'conversation_assigned';
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 1 AND i2 = 1, 'hand-over: one bell each (' || i1 || ', ' || i2 || ')');
  -- Back with the away agent the same day: not handed over again.
  UPDATE morning_brief_agent_settings SET internal_cap = 10 WHERE account_id = a_acct;
  UPDATE conversations SET assigned_agent_id = u_ag WHERE id = c1;
  i1 := morning_brief_hand_over(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 0, 'hand-over: twice in a day (' || i1 || ')');
  UPDATE morning_brief_agent_actions SET local_date = day0 - 1 WHERE account_id = a_acct AND kind = 'chat_handed';
  i1 := morning_brief_hand_over(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 1, 'hand-over: the next day (' || i1 || ')');
  UPDATE morning_brief_agent_actions SET local_date = day0 - 1 WHERE account_id = a_acct AND kind = 'chat_handed';
  UPDATE morning_brief_settings SET enabled = false WHERE account_id = a_acct;
  UPDATE conversations SET assigned_agent_id = u_ag WHERE id = c1;
  i1 := morning_brief_hand_over(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 0, 'hand-over: without the brief (' || i1 || ')');
  i1 := morning_brief_move_reminders(a_acct, u_ag, t10);
  UPDATE morning_brief_agent_settings SET internal_work = false WHERE account_id = a_acct;

  -- ---------- 5. holding replies ----------
  -- c1 waits since ws (5 h), its number w1; c4 starts waiting 30 minutes
  -- before 10:00; c3's customer opted out. Nobody else waits.
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'MBA458-1', 'x', 'connected', true) RETURNING id INTO w1;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'MBA458-2', 'x', 'connected', false) RETURNING id INTO w2;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'MBA458-3', 'x', 'connected', false) RETURNING id INTO w3;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'MBA458-H', 'x', 'connected', false) RETURNING id INTO wh;
  INSERT INTO hr_lines (channel_id, account_id) VALUES (wh, a_acct);
  UPDATE conversations SET customer_waiting_since = NULL WHERE account_id = a_acct;
  UPDATE conversations SET channel_id = w1, customer_waiting_since = ws WHERE id = c1;
  UPDATE conversations SET channel_id = w2, customer_waiting_since = t10 - interval '30 minutes' WHERE id = c4;
  UPDATE conversations SET channel_id = w3, customer_waiting_since = t10 - interval '8 hours' WHERE id = c3;
  PERFORM pg_temp.mba_msg(c1, 'customer', 'mba458 hello', ws);
  j := morning_brief_holding_claim(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(j IS NULL, 'holding: switched off (' || coalesce(j::text, '') || ')');
  UPDATE morning_brief_agent_settings SET holding_reply = true, holding_cap = 1, holding_text = 'mba458 hold' WHERE account_id = a_acct;
  j := morning_brief_holding_claim(pg_temp.mba_at(0, '07:30'));
  n := n + 1; failed := failed || pg_temp.mba_ok(j IS NULL, 'holding: before 08:00 (' || coalesce(j::text, '') || ')');
  i1 := automated_sends_today(a_acct, k1, t10, 'Asia/Dubai');
  j := morning_brief_holding_claim(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(
    (j->>'conversation_id')::uuid = c1 AND j->>'text' = 'mba458 hold',
    'holding: the longest wait, not opted out (' || coalesce(j::text, '') || ')');
  d1 := (j->>'id')::uuid; ts1 := (j->>'claimed_at')::timestamptz;
  i2 := automated_sends_today(a_acct, k1, t10, 'Asia/Dubai');
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 0 AND i2 = 1, 'holding: the shared count (' || i1 || ', ' || i2 || ')');
  SELECT channel_id INTO u1 FROM morning_brief_holding WHERE id = d1;
  n := n + 1; failed := failed || pg_temp.mba_ok(u1 = w1, 'holding: its number kept');
  -- c4 has waited 61 minutes by then, on another number: only the cap stops it.
  UPDATE conversations SET customer_waiting_since = t10 - interval '55 minutes' WHERE id = c4;
  j := morning_brief_holding_claim(t10 + interval '6 minutes');
  n := n + 1; failed := failed || pg_temp.mba_ok(j IS NULL, 'holding: over the cap of 1 (' || coalesce(j::text, '') || ')');
  -- 45 minutes later c1's row, never handed over, is settled; the wait it
  -- was made for gets no second one.
  UPDATE conversations SET customer_waiting_since = NULL WHERE id = c4;
  j := morning_brief_holding_claim(t10 + interval '45 minutes');
  n := n + 1; failed := failed || pg_temp.mba_ok(j IS NULL, 'holding: c1 again after an interruption (' || coalesce(j::text, '') || ')');
  UPDATE conversations SET customer_waiting_since = t10 - interval '30 minutes' WHERE id = c4;
  SELECT status || ' ' || reason INTO r FROM morning_brief_holding WHERE id = d1;
  n := n + 1; failed := failed || pg_temp.mba_ok(r = 'held interrupted', 'holding: stopped before the gateway (' || coalesce(r, '') || ')');
  r := morning_brief_holding_handoff(d1, ts1, 'mba458 hold', t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(r = 'lost', 'hand-off: a settled row (' || coalesce(r, 'NULL') || ')');
  UPDATE morning_brief_holding SET status = 'sending', reason = NULL WHERE id = d1;
  UPDATE morning_brief_agent_settings SET holding_cap = 50 WHERE account_id = a_acct;
  j := morning_brief_holding_claim(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(j IS NULL, 'holding: c4 waited under 60 minutes, or c1 twice (' || coalesce(j::text, '') || ')');

  -- The hand-off, then the message: the wait and the owner's draft stay.
  UPDATE conversations SET ai_pending_draft = 'mba458 own', ai_pending_draft_at = now(), ai_pending_draft_source = 'owner_wait' WHERE id = c1;
  r := morning_brief_holding_handoff(d1, ts1 + interval '1 second', 'mba458 hold', t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(r = 'lost', 'hand-off: another claim (' || coalesce(r, 'NULL') || ')');
  r := morning_brief_holding_handoff(d1, ts1, 'mba458 hold', t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(r IS NULL, 'hand-off: go ahead (' || coalesce(r, '') || ')');
  SELECT count(*) INTO i1 FROM morning_brief_holding WHERE id = d1 AND handed_at = t10 AND sent_text = 'mba458 hold' AND status = 'sending';
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 1, 'hand-off: not stamped');
  m1 := pg_temp.mba_msg(c1, 'bot', 'mba458 hold', t10 + interval '1 minute');
  SELECT customer_waiting_since, ai_pending_draft INTO x FROM conversations WHERE id = c1;
  n := n + 1; failed := failed || pg_temp.mba_ok(x.customer_waiting_since = ws, 'holding: still waiting after it (' || coalesce(x.customer_waiting_since::text, 'NULL') || ')');
  n := n + 1; failed := failed || pg_temp.mba_ok(x.ai_pending_draft = 'mba458 own', 'holding: the owner draft stays');
  SELECT message_id INTO m2 FROM morning_brief_holding WHERE id = d1;
  n := n + 1; failed := failed || pg_temp.mba_ok(m2 = m1, 'holding: linked to its message');
  n := n + 1; failed := failed || pg_temp.mba_ok(morning_brief_holding_finish(d1, ts1, 'sent') IS TRUE, 'holding: finish');
  n := n + 1; failed := failed || pg_temp.mba_ok(morning_brief_holding_finish(d1, ts1, 'sent') IS FALSE, 'holding: finished twice');
  SELECT count(*) INTO i1 FROM morning_brief_agent_actions WHERE account_id = a_acct AND kind = 'holding_reply' AND conversation_id = c1;
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 1, 'holding: logged (' || i1 || ')');
  -- Its own failure, and the correction, change nothing.
  UPDATE messages SET status = 'failed' WHERE id = m1;
  UPDATE messages SET status = 'delivered' WHERE id = m1;
  SELECT customer_waiting_since INTO ts1 FROM conversations WHERE id = c1;
  n := n + 1; failed := failed || pg_temp.mba_ok(ts1 = ws, 'holding: its status changed the wait (' || coalesce(ts1::text, 'NULL') || ')');
  -- An agent's reply ends the wait; when it fails, the wait is back.
  m2 := pg_temp.mba_msg(c1, 'agent', 'mba458 answer', t10 + interval '5 minutes');
  SELECT customer_waiting_since INTO ts1 FROM conversations WHERE id = c1;
  n := n + 1; failed := failed || pg_temp.mba_ok(ts1 IS NULL, 'holding: an agent''s reply ends the wait');
  UPDATE messages SET status = 'failed' WHERE id = m2;
  SELECT customer_waiting_since INTO ts1 FROM conversations WHERE id = c1;
  n := n + 1; failed := failed || pg_temp.mba_ok(ts1 = ws, 'holding: a failed reply after it restores the wait (' || coalesce(ts1::text, 'NULL') || ')');
  -- Any other bot message, even with the same words, clears both.
  UPDATE conversations SET ai_pending_draft = 'mba458 own', ai_pending_draft_at = now(), ai_pending_draft_source = 'owner_wait' WHERE id = c1;
  PERFORM pg_temp.mba_msg(c1, 'bot', 'mba458 hold', t10 + interval '10 minutes');
  SELECT customer_waiting_since, ai_pending_draft INTO x FROM conversations WHERE id = c1;
  n := n + 1; failed := failed || pg_temp.mba_ok(x.customer_waiting_since IS NULL AND x.ai_pending_draft IS NULL, 'holding: another bot message is an answer');

  -- Once a customer a day; the next day again.
  UPDATE conversations SET customer_waiting_since = t10 + interval '11 minutes' WHERE id = c1;
  UPDATE conversations SET customer_waiting_since = NULL WHERE id = c4;
  j := morning_brief_holding_claim(t10 + interval '3 hours');
  n := n + 1; failed := failed || pg_temp.mba_ok(j IS NULL, 'holding: twice in a day (' || coalesce(j::text, '') || ')');
  UPDATE morning_brief_holding SET local_date = day0 - 1 WHERE id = d1;
  j := morning_brief_holding_claim(t10 + interval '3 hours');
  n := n + 1; failed := failed || pg_temp.mba_ok((j->>'conversation_id')::uuid = c1, 'holding: the next day (' || coalesce(j::text, '') || ')');
  DELETE FROM morning_brief_holding WHERE id = (j->>'id')::uuid;
  UPDATE conversations SET customer_waiting_since = NULL WHERE id = c1;

  -- One chat, left out for one reason after another, then taken.
  c9 := pg_temp.mba_chat(a_acct, u_owner, '971500458009', u_ag, w1, NULL);
  PERFORM pg_temp.mba_msg(c9, 'customer', 'mba458 thanks', t10 - interval '2 hours');
  INSERT INTO hr_conversations (conversation_id, account_id, inbox) VALUES (c9, a_acct, 'dept');
  j := morning_brief_holding_claim(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(j IS NULL, 'holding: an HR chat (' || coalesce(j::text, '') || ')');
  DELETE FROM hr_conversations WHERE conversation_id = c9;
  UPDATE conversations SET send_channel_id = wh WHERE id = c9;
  j := morning_brief_holding_claim(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(j IS NULL, 'holding: pinned to an HR line (' || coalesce(j::text, '') || ')');
  UPDATE conversations SET send_channel_id = NULL, channel_id = wh WHERE id = c9;
  j := morning_brief_holding_claim(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(j IS NULL, 'holding: on an HR line (' || coalesce(j::text, '') || ')');
  UPDATE conversations SET channel_id = w1 WHERE id = c9;
  n := n + 1; failed := failed || pg_temp.mba_ok(
    private.morning_brief_sales_chat(c9, NULL, w1, NULL) AND private.morning_brief_sales_chat(c9, 'sales', w1, w2)
    AND NOT private.morning_brief_sales_chat(c9, 'accounts', w1, NULL), 'holding: the department');
  UPDATE member_whatsapp_numbers SET phone = '971500458009' WHERE account_id = a_acct AND user_id = u_ag2;
  j := morning_brief_holding_claim(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(j IS NULL, 'holding: a staff number (' || coalesce(j::text, '') || ')');
  UPDATE member_whatsapp_numbers SET phone = '971554580005' WHERE account_id = a_acct AND user_id = u_ag2;
  INSERT INTO coordinator_phones (account_id, user_id, phone) VALUES (a_acct, u_ag2, '971500458009');
  j := morning_brief_holding_claim(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(j IS NULL, 'holding: a coordinator (' || coalesce(j::text, '') || ')');
  DELETE FROM coordinator_phones WHERE account_id = a_acct AND user_id = u_ag2;
  PERFORM set_config('app.insight_write', 'on', true);
  UPDATE conversations SET insight_needs_reply = 0.1, insight_at = t10 - interval '1 hour' WHERE id = c9;
  j := morning_brief_holding_claim(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(j IS NULL, 'holding: no answer needed (' || coalesce(j::text, '') || ')');
  UPDATE conversations SET insight_at = t10 - interval '3 hours' WHERE id = c9;
  PERFORM set_config('app.insight_write', '', true);
  -- The estimate is older than the message; an older wait of a customer
  -- not to be contacted does not block it.
  c8 := pg_temp.mba_chat(a_acct, u_owner, '971500458010', u_ag, w2, t10 - interval '4 hours');
  UPDATE contacts SET do_not_contact_at = now() WHERE id = (SELECT contact_id FROM conversations WHERE id = c8);
  j := morning_brief_holding_claim(t10);
  n := n + 1; failed := failed || pg_temp.mba_ok((j->>'conversation_id')::uuid = c9, 'holding: taken (' || coalesce(j::text, '') || ')');
  d1 := (j->>'id')::uuid;

  -- One a minute per number: c4 shares c9's number, c5 has its own.
  UPDATE conversations SET channel_id = w1, customer_waiting_since = t10 - interval '100 minutes' WHERE id = c4;
  UPDATE conversations SET channel_id = w3, customer_waiting_since = t10 - interval '90 minutes' WHERE id = c5;
  j := morning_brief_holding_claim(t10 + interval '30 seconds');
  n := n + 1; failed := failed || pg_temp.mba_ok((j->>'conversation_id')::uuid = c5, 'pace: another number goes first (' || coalesce(j::text, '') || ')');
  UPDATE morning_brief_agent_settings SET holding_reply = false WHERE account_id = a_acct;
  r := morning_brief_holding_handoff((j->>'id')::uuid, (j->>'claimed_at')::timestamptz, 'mba458 hold', t10);
  UPDATE morning_brief_agent_settings SET holding_reply = true WHERE account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.mba_ok(r = 'switched_off', 'hand-off: switched off (' || coalesce(r, 'NULL') || ')');
  SELECT status || ' ' || reason INTO r FROM morning_brief_holding WHERE id = (j->>'id')::uuid;
  n := n + 1; failed := failed || pg_temp.mba_ok(r = 'held switched_off', 'hand-off: settled (' || coalesce(r, '') || ')');
  j := morning_brief_holding_claim(t10 + interval '50 seconds');
  n := n + 1; failed := failed || pg_temp.mba_ok(j IS NULL, 'pace: the same number within a minute (' || coalesce(j::text, '') || ')');
  j := morning_brief_holding_claim(t10 + interval '61 seconds');
  n := n + 1; failed := failed || pg_temp.mba_ok((j->>'conversation_id')::uuid = c4, 'pace: a minute later (' || coalesce(j::text, '') || ')');
  -- Somebody answered since the claim.
  UPDATE conversations SET customer_waiting_since = NULL WHERE id = c4;
  r := morning_brief_holding_handoff((j->>'id')::uuid, (j->>'claimed_at')::timestamptz, 'mba458 hold', t10);
  n := n + 1; failed := failed || pg_temp.mba_ok(r = 'answered', 'hand-off: answered (' || coalesce(r, 'NULL') || ')');
  -- The customer opted out since the claim.
  c8 := pg_temp.mba_chat(a_acct, u_owner, '971500458011', u_ag, w2, t10 - interval '80 minutes');
  j := morning_brief_holding_claim(t10 + interval '2 minutes');
  UPDATE contacts SET opted_out_at = now() WHERE id = (j->>'contact_id')::uuid;
  r := morning_brief_holding_handoff((j->>'id')::uuid, (j->>'claimed_at')::timestamptz, 'mba458 hold', t10);
  n := n + 1; failed := failed || pg_temp.mba_ok((j->>'conversation_id')::uuid = c8 AND r = 'opted_out', 'hand-off: opted out (' || coalesce(r, 'NULL') || ')');
  -- c9 was handed over and never finished: unclear, and logged.
  UPDATE morning_brief_holding SET handed_at = t10 WHERE id = d1;
  j := morning_brief_holding_claim(t10 + interval '11 minutes');
  SELECT status || ' ' || reason INTO r FROM morning_brief_holding WHERE id = d1;
  n := n + 1; failed := failed || pg_temp.mba_ok(j IS NULL AND r = 'unconfirmed interrupted', 'holding: stopped after the hand-off (' || coalesce(r, '') || ')');
  SELECT count(*) INTO i1 FROM morning_brief_agent_actions WHERE conversation_id = c9 AND kind = 'holding_reply';
  n := n + 1; failed := failed || pg_temp.mba_ok(i1 = 1, 'holding: an unclear send is logged (' || i1 || ')');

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
    AND jsonb_array_length(j->'holding_replies') = 1
    AND j->'holding_replies'->0->>'text' = 'mba458 hold',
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
