-- Behavioural regression suite for the morning brief (453).
--
-- Off by default; only owners and admins of the active workspace read or
-- save the settings, and the time stays between 05:00 and 12:00. The claim
-- hands out every live staff member once a day in the three hours after
-- the send time (never a bank guest, a deactivated login or another
-- workspace), 'skipped' without a number. morning_brief_chats lists the
-- person's own chats and mentions, never one they cannot open, and no
-- text. Each person reads only their own brief and answers only its
-- items. Erasing a customer deletes the briefs that name them.
--
-- ONE statement, as verify-unfunded-reminders.sql: the fixtures (mb453-)
-- are rolled back by a sentinel exception and the results survive. A
-- writing call's result is taken first and its effect read in a later
-- statement.

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000453001';
  u_admin UUID := '00000000-0000-4000-8000-000000453002';
  u_ag    UUID := '00000000-0000-4000-8000-000000453003';  -- has a number
  u_ag2   UUID := '00000000-0000-4000-8000-000000453004';  -- none
  u_gone  UUID := '00000000-0000-4000-8000-000000453005';
  u_guest UUID := '00000000-0000-4000-8000-000000453006';
  u_view  UUID := '00000000-0000-4000-8000-000000453007';
  u_bown  UUID := '00000000-0000-4000-8000-000000453008';
  u_tl    UUID := '00000000-0000-4000-8000-000000453009';  -- a team leader, no admin
  day0    DATE := (now() AT TIME ZONE 'Asia/Dubai')::date - 3;
  a_acct  UUID; b_acct UUID;
  c_mine UUID; c_owned UUID; c_other UUID; c_ment UUID; ev UUID; ts1 TIMESTAMPTZ;
  k_mine UUID; k_owned UUID; k_other UUID; k_ment UUID;
  brief UUID; brief2 UUID; t_team UUID; t_team2 UUID;
  c_both UUID; c_moved UUID; k_both UUID; k_moved UUID;
  j JSONB; r TEXT; r2 TEXT; i1 INT; i2 INT; x RECORD;
  seen UUID[] := '{}';
  n INT := 0;
  failed TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.mb_try(p_role text, p_uid uuid, p_sql text)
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
    CREATE FUNCTION pg_temp.mb_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  EXECUTE format($fn$
    CREATE FUNCTION pg_temp.mb_at(p_day int, p_time time)
    RETURNS timestamptz LANGUAGE sql AS $body$ SELECT ((%L::date + p_day) + p_time) AT TIME ZONE 'Asia/Dubai' $body$
  $fn$, day0);

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'mb453-owner@example.invalid'), (u_admin, 'mb453-admin@example.invalid'),
    (u_ag, 'mb453-ag@example.invalid'), (u_ag2, 'mb453-ag2@example.invalid'),
    (u_gone, 'mb453-gone@example.invalid'), (u_guest, 'mb453-guest@example.invalid'),
    (u_view, 'mb453-view@example.invalid'), (u_bown, 'mb453-bown@example.invalid');
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_bown;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision two accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_ag, u_ag2, u_gone);
  UPDATE profiles SET account_id = a_acct, account_role = 'admin' WHERE user_id = u_admin;
  UPDATE profiles SET account_id = a_acct, account_role = 'viewer' WHERE user_id = u_view;
  INSERT INTO case_banks (account_id, code, name) VALUES (a_acct, 'M1', 'Mashreq') ON CONFLICT DO NOTHING;
  UPDATE profiles SET account_id = a_acct, account_role = 'bank_guest', bank_code = 'M1' WHERE user_id = u_guest;
  UPDATE profiles p SET full_name = substr(u.email, 7, strpos(u.email, '@') - 7)
    FROM auth.users u WHERE u.id = p.user_id AND u.email LIKE 'mb453-%';
  UPDATE profiles SET deactivated_at = now() WHERE user_id = u_gone;
  INSERT INTO member_whatsapp_numbers (account_id, user_id, phone) VALUES (a_acct, u_ag, '971554530003');
  -- Nobody else's settings take part.
  UPDATE morning_brief_settings SET enabled = false;

  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_owner, '971500453001', 'Assigned one') RETURNING id INTO k_mine;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_ag, '971500453002', 'Owned one') RETURNING id INTO k_owned;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_ag2, '971500453003', 'Not mine') RETURNING id INTO k_other;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_owner, '971500453004', 'Mentioned one') RETURNING id INTO k_ment;
  INSERT INTO conversations (account_id, user_id, contact_id, assigned_agent_id) VALUES (a_acct, u_owner, k_mine, u_ag) RETURNING id INTO c_mine;
  -- Unassigned, so 169 leaves the contact under the agent's name; the
  -- agent's own conversation row, so they can open it.
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a_acct, u_ag, k_owned) RETURNING id INTO c_owned;
  INSERT INTO conversations (account_id, user_id, contact_id, assigned_agent_id) VALUES (a_acct, u_owner, k_other, u_ag2) RETURNING id INTO c_other;
  -- The agent's own row, so the note they write there is in a chat they
  -- can open (a writer who cannot gets no bell).
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a_acct, u_ag, k_ment) RETURNING id INTO c_ment;
  INSERT INTO messages (conversation_id, sender_type, content_type, content_text, status) VALUES
    (c_mine, 'customer', 'text', 'mb453 secret words', 'delivered'),
    (c_mine, 'customer', 'audio', NULL, 'delivered'),
    (c_owned, 'customer', 'text', 'mb453 hello', 'delivered'),
    (c_other, 'customer', 'text', 'mb453 other', 'delivered');
  UPDATE conversations SET customer_waiting_since = now() - interval '6 hours', last_message_at = now() - interval '1 hour'
   WHERE id = c_mine;
  UPDATE conversations SET last_message_at = now() - interval '2 hours' WHERE id IN (c_owned, c_other);

  -- ---------- 1. settings ----------
  j := morning_brief_claim(pg_temp.mb_at(1, '09:00'));
  n := n + 1; failed := failed || pg_temp.mb_ok(j IS NULL, 'defaults: claimed without a row');
  FOR x IN SELECT * FROM (VALUES ('authenticated', u_ag, 'agent'), ('authenticated', u_view, 'viewer'),
                                 ('authenticated', u_guest, 'guest'), ('anon', NULL::uuid, 'anon'),
                                 ('service_role', NULL, 'service')) v(role, uid, label) LOOP
    r := pg_temp.mb_try(x.role, x.uid, 'SELECT public.morning_brief_settings_get()::text');
    r2 := pg_temp.mb_try(x.role, x.uid, $q$SELECT public.morning_brief_settings_save(true, '09:00')::text$q$);
    n := n + 1; failed := failed || pg_temp.mb_ok(r LIKE 'ERROR 42501%' AND r2 LIKE 'ERROR 42501%',
      'settings: open to ' || x.label || ' (' || r || ', ' || r2 || ')');
    r := pg_temp.mb_try(x.role, x.uid, 'SELECT count(*)::text FROM public.morning_brief_settings');
    n := n + 1; failed := failed || pg_temp.mb_ok(r LIKE 'ERROR 42501%', 'settings: table readable by ' || x.label || ' (' || r || ')');
  END LOOP;
  r := pg_temp.mb_try('authenticated', u_admin, 'SELECT public.morning_brief_settings_get()::text');
  n := n + 1; failed := failed || pg_temp.mb_ok(r::jsonb->>'enabled' = 'false' AND r::jsonb->>'send_time' = '09:00',
    'settings: defaults (' || r || ')');

  -- The server asks morning_brief_enabled, never the table (review of
  -- 453); nobody else may ask it.
  r := pg_temp.mb_try('service_role', NULL, format('SELECT public.morning_brief_enabled(%L)::text', a_acct));
  n := n + 1; failed := failed || pg_temp.mb_ok(r = 'false', 'enabled: not off by default for the server (' || r || ')');
  FOR x IN SELECT * FROM (VALUES ('authenticated', u_admin, 'admin'), ('authenticated', u_ag, 'agent'),
                                 ('anon', NULL::uuid, 'anon')) v(role, uid, label) LOOP
    r := pg_temp.mb_try(x.role, x.uid, format('SELECT public.morning_brief_enabled(%L)::text', a_acct));
    n := n + 1; failed := failed || pg_temp.mb_ok(r LIKE 'ERROR 42501%', 'enabled: open to ' || x.label || ' (' || r || ')');
  END LOOP;
  r := pg_temp.mb_try('authenticated', u_admin, $q$SELECT public.morning_brief_settings_save(true, '13:00')::text$q$);
  n := n + 1; failed := failed || pg_temp.mb_ok(r LIKE 'ERROR 23514%', 'settings: 13:00 accepted (' || r || ')');
  r := pg_temp.mb_try('authenticated', u_admin, $q$SELECT public.morning_brief_settings_save(true, '09:00')::text$q$);
  n := n + 1; failed := failed || pg_temp.mb_ok(r::jsonb->>'enabled' = 'true', 'settings: admin could not switch it on (' || r || ')');

  r := pg_temp.mb_try('service_role', NULL, format('SELECT public.morning_brief_enabled(%L)::text', a_acct));
  n := n + 1; failed := failed || pg_temp.mb_ok(r = 'true', 'enabled: the server does not see it on (' || r || ')');
  r := pg_temp.mb_try('service_role', NULL, format('SELECT public.morning_brief_enabled(%L)::text', b_acct));
  n := n + 1; failed := failed || pg_temp.mb_ok(r = 'false', 'enabled: on in another workspace (' || r || ')');
  -- Saved "now": move it back so the days below count.
  UPDATE morning_brief_settings SET updated_at = pg_temp.mb_at(0, '08:00') WHERE account_id = a_acct;

  -- ---------- 2. the claim ----------
  j := morning_brief_claim(pg_temp.mb_at(1, '08:59'));
  n := n + 1; failed := failed || pg_temp.mb_ok(j IS NULL, 'claim: before the send time (' || coalesce(j::text, '') || ')');
  j := morning_brief_claim(pg_temp.mb_at(1, '12:00'));
  n := n + 1; failed := failed || pg_temp.mb_ok(j IS NULL, 'claim: three hours after the send time (' || coalesce(j::text, '') || ')');
  FOR i1 IN 1..10 LOOP
    j := morning_brief_claim(pg_temp.mb_at(1, '09:05'));
    EXIT WHEN j IS NULL;
    seen := seen || (j->>'user_id')::uuid;
    IF (j->>'user_id')::uuid = u_ag THEN
      n := n + 1; failed := failed || pg_temp.mb_ok(j->>'phone' = '971554530003' AND j->>'local_date' = (day0 + 1)::text
        AND j->>'time_zone' = 'Asia/Dubai', 'claim: the agent''s claim (' || j::text || ')');
    END IF;
  END LOOP;
  n := n + 1; failed := failed || pg_temp.mb_ok(
    seen @> ARRAY[u_owner, u_admin, u_ag, u_ag2, u_view] AND NOT seen && ARRAY[u_gone, u_guest, u_bown]
    AND cardinality(seen) = 5, 'claim: who was handed out (' || seen::text || ')');
  SELECT count(*) FILTER (WHERE status = 'sending'), count(*) FILTER (WHERE status = 'skipped' AND error = 'no_number')
    INTO i1, i2 FROM staff_alert_sends WHERE account_id = a_acct AND automation = 'morning_brief';
  n := n + 1; failed := failed || pg_temp.mb_ok(i1 = 1 AND i2 = 4, 'claim: send rows (' || i1 || ' sending, ' || i2 || ' skipped)');
  j := morning_brief_claim(pg_temp.mb_at(1, '10:00'));
  n := n + 1; failed := failed || pg_temp.mb_ok(j IS NULL, 'claim: twice on one day (' || coalesce(j::text, '') || ')');
  -- A send that certainly did not go out comes back an hour later.
  PERFORM staff_alert_finish((SELECT id FROM staff_alert_sends WHERE account_id = a_acct AND automation = 'morning_brief' AND user_id = u_ag),
                             'failed', NULL, NULL, 'number_disconnected', NULL);
  j := morning_brief_claim(pg_temp.mb_at(1, '11:00'));
  n := n + 1; failed := failed || pg_temp.mb_ok((j->>'user_id')::uuid = u_ag, 'claim: no retry after nothing went out (' || coalesce(j::text, '') || ')');
  j := morning_brief_claim(pg_temp.mb_at(2, '09:01'));
  n := n + 1; failed := failed || pg_temp.mb_ok(j IS NOT NULL, 'claim: nothing the next day');
  r := pg_temp.mb_try('authenticated', u_admin, 'SELECT public.morning_brief_claim(now())::text');
  n := n + 1; failed := failed || pg_temp.mb_ok(r LIKE 'ERROR 42501%', 'claim: open to an admin (' || r || ')');

  -- ---------- 3. a person's chats ----------
  -- An admin sees every chat, so the agent's note may mention them.
  -- 241's trigger takes the author from auth.uid(): write it as the agent.
  PERFORM set_config('request.jwt.claim.sub', u_ag::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u_ag, 'role', 'authenticated')::text, true);
  INSERT INTO conversation_notes (account_id, conversation_id, author_id, body, mention_ids)
  VALUES (a_acct, c_ment, u_ag, 'mb453 note words', ARRAY[u_admin]);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '', true);
  j := morning_brief_chats(a_acct, u_ag, now() - interval '24 hours');
  n := n + 1; failed := failed || pg_temp.mb_ok(
    (SELECT array_agg((e->>'conversation_id')::uuid ORDER BY e->>'conversation_id') FROM jsonb_array_elements(j) e)
      = (SELECT array_agg(v ORDER BY v::text) FROM unnest(ARRAY[c_mine, c_owned]) v),
    'chats: the agent''s chats (' || j::text || ')');
  n := n + 1; failed := failed || pg_temp.mb_ok(
    (SELECT e FROM jsonb_array_elements(j) e WHERE e->>'conversation_id' = c_mine::text)
      -- 169 moved the contact to the agent when the chat was assigned.
      @> jsonb_build_object('assigned', true, 'owner', true, 'customer_messages', 2, 'voice_notes', 1, 'contact_name', 'Assigned one'),
    'chats: the assigned chat''s facts (' || j::text || ')');
  n := n + 1; failed := failed || pg_temp.mb_ok(
    (SELECT e FROM jsonb_array_elements(j) e WHERE e->>'conversation_id' = c_owned::text)
      @> jsonb_build_object('assigned', false, 'owner', true),
    'chats: the chat of a customer under the agent''s name (' || j::text || ')');
  j := morning_brief_chats(a_acct, u_admin, now() - interval '24 hours');
  n := n + 1; failed := failed || pg_temp.mb_ok(
    jsonb_array_length(j) = 1
    AND j->0 @> jsonb_build_object('conversation_id', c_ment, 'mentioned_by', 'ag', 'answered_mention', false)
    AND j->0->>'mention_note_id' IS NOT NULL,
    'chats: the mention (' || j::text || ')');
  n := n + 1; failed := failed || pg_temp.mb_ok(position('mb453 secret' IN j::text) = 0 AND position('mb453 note' IN j::text) = 0,
    'chats: message or note text handed out');
  r := pg_temp.mb_try('authenticated', u_ag, format('SELECT public.morning_brief_chats(%L, %L, now() - interval ''1 day'')::text', a_acct, u_ag));
  n := n + 1; failed := failed || pg_temp.mb_ok(r LIKE 'ERROR 42501%', 'chats: open to a signed-in person (' || r || ')');
  -- A chat of the agent's gone quiet 5 days ago is listed for a check-in;
  -- 20 days ago it is not.
  SELECT last_message_at INTO ts1 FROM conversations WHERE id = c_owned;
  UPDATE conversations SET last_message_at = now() - interval '5 days', customer_waiting_since = NULL WHERE id = c_owned;
  j := morning_brief_chats(a_acct, u_ag, now() - interval '24 hours');
  n := n + 1; failed := failed || pg_temp.mb_ok(
    EXISTS (SELECT 1 FROM jsonb_array_elements(j) e WHERE e->>'conversation_id' = c_owned::text),
    'chats: the quiet chat (' || j::text || ')');
  UPDATE conversations SET last_message_at = now() - interval '20 days' WHERE id = c_owned;
  j := morning_brief_chats(a_acct, u_ag, now() - interval '24 hours');
  n := n + 1; failed := failed || pg_temp.mb_ok(
    NOT EXISTS (SELECT 1 FROM jsonb_array_elements(j) e WHERE e->>'conversation_id' = c_owned::text),
    'chats: a chat quiet for 20 days (' || j::text || ')');
  UPDATE conversations SET last_message_at = ts1 WHERE id = c_owned;

  -- ---------- 3b. the team leader at noon ----------
  -- The admin leads a team with the agent in it; the agent's assigned chat
  -- has a customer waiting. 12:00 is the default check time.
  INSERT INTO teams (account_id, name, leader_user_id) VALUES (a_acct, 'mb453 team', u_admin) RETURNING id INTO t_team;
  INSERT INTO team_members (team_id, user_id, account_id) VALUES (t_team, u_ag, a_acct);
  -- Waiting since 09:00: only 3 hours at noon, so nobody is told.
  UPDATE conversations SET customer_waiting_since = pg_temp.mb_at(1, '09:00') WHERE id = c_mine;
  j := morning_brief_leader_claim(pg_temp.mb_at(1, '12:05'));
  n := n + 1; failed := failed || pg_temp.mb_ok(j IS NULL, 'leader: told about 3 hours (' || coalesce(j::text, '') || ')');
  UPDATE conversations SET customer_waiting_since = pg_temp.mb_at(1, '07:00') WHERE id = c_mine;
  j := morning_brief_leader_claim(pg_temp.mb_at(1, '11:59'));
  n := n + 1; failed := failed || pg_temp.mb_ok(j IS NULL, 'leader: before the check time (' || coalesce(j::text, '') || ')');
  j := morning_brief_leader_claim(pg_temp.mb_at(1, '12:05'));
  n := n + 1; failed := failed || pg_temp.mb_ok(
    (j->>'user_id')::uuid = u_admin AND j->>'phone' IS NULL
    AND jsonb_array_length(j->'chats') = 1
    AND j->'chats'->0 @> jsonb_build_object('conversation_id', c_mine, 'agent_name', 'ag', 'contact_name', 'Assigned one'),
    'leader: the claim (' || coalesce(j::text, '') || ')');
  SELECT count(*) INTO i1 FROM staff_alert_sends
   WHERE account_id = a_acct AND automation = 'morning_brief_leader' AND user_id = u_admin
     AND status = 'skipped' AND error = 'no_number' AND observed_count = 1;
  n := n + 1; failed := failed || pg_temp.mb_ok(i1 = 1, 'leader: send row (' || i1 || ')');
  j := morning_brief_leader_claim(pg_temp.mb_at(1, '13:00'));
  n := n + 1; failed := failed || pg_temp.mb_ok(j IS NULL, 'leader: twice on one day (' || coalesce(j::text, '') || ')');
  UPDATE morning_brief_settings SET leader_alert = false WHERE account_id = a_acct;
  j := morning_brief_leader_claim(pg_temp.mb_at(2, '12:05'));
  n := n + 1; failed := failed || pg_temp.mb_ok(j IS NULL, 'leader: switched off (' || coalesce(j::text, '') || ')');
  UPDATE morning_brief_settings SET leader_alert = true WHERE account_id = a_acct;
  -- A reminder of the agent's, 3 days or more overdue by day 5's noon.
  INSERT INTO tasks (account_id, kind, title, contact_id, assigned_to, due_at, source, created_by)
  VALUES (a_acct, 'manual', 'mb453 call back', k_mine, u_ag, pg_temp.mb_at(1, '09:00'), 'manual', u_ag);
  j := morning_brief_leader_claim(pg_temp.mb_at(5, '12:05'));
  n := n + 1; failed := failed || pg_temp.mb_ok(
    (j->>'user_id')::uuid = u_admin AND jsonb_array_length(j->'tasks') = 1
    AND j->'tasks'->0 @> jsonb_build_object('title', 'mb453 call back', 'agent_name', 'ag'),
    'leader: the overdue reminder (' || coalesce(j::text, '') || ')');
  -- A team leader (no admin) of the other agent: the name of a customer
  -- they may not see stays out, the reminder's title does not.
  INSERT INTO auth.users (id, email) VALUES (u_tl, 'mbq453-tl@example.invalid');
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader', full_name = 'tl' WHERE user_id = u_tl;
  INSERT INTO teams (account_id, name, leader_user_id) VALUES (a_acct, 'mbq453 team', u_tl) RETURNING id INTO t_team2;
  INSERT INTO team_members (team_id, user_id, account_id) VALUES (t_team2, u_ag2, a_acct);
  INSERT INTO tasks (account_id, kind, title, contact_id, assigned_to, due_at, source, created_by) VALUES
    (a_acct, 'manual', 'mbq453 hidden', k_ment, u_ag2, pg_temp.mb_at(1, '09:00'), 'manual', u_ag2),
    (a_acct, 'manual', 'mbq453 visible', k_other, u_ag2, pg_temp.mb_at(1, '10:00'), 'manual', u_ag2);
  j := morning_brief_leader_claim(pg_temp.mb_at(5, '12:06'));
  n := n + 1; failed := failed || pg_temp.mb_ok(
    (j->>'user_id')::uuid = u_tl AND jsonb_array_length(j->'tasks') = 2
    AND NOT public.sg_user_sees_contact(a_acct, u_tl, k_ment)
    AND j->'tasks'->0 @> jsonb_build_object('title', 'mbq453 hidden', 'agent_name', 'ag2', 'contact_name', NULL)
    AND j->'tasks'->1 @> jsonb_build_object('title', 'mbq453 visible', 'contact_name', 'Not mine')
    AND position('Mentioned one' IN j::text) = 0,
    'leader: a customer the leader may not see named (' || coalesce((j->'tasks')::text, '') || ')');
  r := pg_temp.mb_try('authenticated', u_admin, 'SELECT public.morning_brief_leader_claim(now())::text');
  n := n + 1; failed := failed || pg_temp.mb_ok(r LIKE 'ERROR 42501%', 'leader: open to an admin (' || r || ')');
  r := pg_temp.mb_try('authenticated', u_admin, $q$SELECT public.morning_brief_settings_save(true, '09:00', true, '08:00')::text$q$);
  n := n + 1; failed := failed || pg_temp.mb_ok(r LIKE 'ERROR 23514%', 'leader: a check before the send time accepted (' || r || ')');
  -- ---------- 3c. a note mention still unanswered at noon ----------
  -- The agent's note (section 3) mentioned the admin at 07:00; nobody
  -- answered, so at noon the agent, who wrote it, gets one bell.
  -- 241's triggers pin created_at: move the note with them held off.
  ALTER TABLE conversation_notes DISABLE TRIGGER USER;
  UPDATE conversation_notes SET created_at = pg_temp.mb_at(1, '07:00') WHERE conversation_id = c_ment;
  ALTER TABLE conversation_notes ENABLE TRIGGER USER;
  i1 := morning_brief_mention_bells(pg_temp.mb_at(1, '11:59'));
  n := n + 1; failed := failed || pg_temp.mb_ok(i1 = 0, 'mention bell: before the check time (' || i1 || ')');
  i1 := morning_brief_mention_bells(pg_temp.mb_at(1, '12:05'));
  n := n + 1; failed := failed || pg_temp.mb_ok(i1 = 1, 'mention bell: the bell (' || i1 || ')');
  SELECT count(*) INTO i1 FROM notifications
   WHERE account_id = a_acct AND user_id = u_ag AND type = 'chat_note_mention'
     AND conversation_id = c_ment AND meta ->> 'unanswered_by' = u_admin::text;
  n := n + 1; failed := failed || pg_temp.mb_ok(i1 = 1, 'mention bell: to the writer (' || i1 || ')');
  SELECT string_agg(title, ' | ') INTO r FROM notifications
   WHERE account_id = a_acct AND user_id = u_ag AND type = 'chat_note_mention' AND meta ->> 'unanswered_by' = u_admin::text;
  n := n + 1; failed := failed || pg_temp.mb_ok(r = 'admin has not answered your note yet', 'mention bell: the name of a person the writer sees (' || coalesce(r, '') || ')');
  i1 := morning_brief_mention_bells(pg_temp.mb_at(1, '13:00'));
  n := n + 1; failed := failed || pg_temp.mb_ok(i1 = 0, 'mention bell: twice (' || i1 || ')');
  -- A mention the admin answered with a note of their own rings nobody.
  ALTER TABLE conversation_notes DISABLE TRIGGER USER;
  UPDATE conversation_notes SET created_at = pg_temp.mb_at(2, '07:00') WHERE conversation_id = c_ment;
  ALTER TABLE conversation_notes ENABLE TRIGGER USER;
  PERFORM set_config('request.jwt.claim.sub', u_admin::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u_admin, 'role', 'authenticated')::text, true);
  INSERT INTO conversation_notes (account_id, conversation_id, author_id, body)
  VALUES (a_acct, c_ment, u_admin, 'mb453 on it');
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '', true);
  DELETE FROM notifications WHERE account_id = a_acct AND type = 'chat_note_mention' AND meta ? 'unanswered_by';
  i1 := morning_brief_mention_bells(pg_temp.mb_at(2, '12:05'));
  n := n + 1; failed := failed || pg_temp.mb_ok(i1 = 0, 'mention bell: an answered mention (' || i1 || ')');
  r := pg_temp.mb_try('authenticated', u_admin, 'SELECT public.morning_brief_mention_bells(now())::text');
  n := n + 1; failed := failed || pg_temp.mb_ok(r LIKE 'ERROR 42501%', 'mention bell: open to an admin (' || r || ')');
  -- ---------- 3d. whom the bell names, and whom it rings (mbq453-) ----------
  -- Agents do not see each other (449's rule, agent to agent: none).
  INSERT INTO chat_dm_rules (account_id, class_a, class_b, scope) VALUES (a_acct, 'agent', 'agent', 'none')
    ON CONFLICT (account_id, class_a, class_b) DO UPDATE SET scope = 'none';
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_owner, '971500453005', 'Both one') RETURNING id INTO k_both;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_owner, '971500453006', 'Moved one') RETURNING id INTO k_moved;
  -- Both agents open c_both: one's row, the other's assignment.
  INSERT INTO conversations (account_id, user_id, contact_id, assigned_agent_id) VALUES (a_acct, u_ag2, k_both, u_ag) RETURNING id INTO c_both;
  INSERT INTO conversations (account_id, user_id, contact_id, assigned_agent_id) VALUES (a_acct, u_owner, k_moved, u_ag2) RETURNING id INTO c_moved;
  UPDATE conversations SET last_message_at = now() - interval '1 hour' WHERE id IN (c_both, c_moved);
  PERFORM set_config('request.jwt.claim.sub', u_ag::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u_ag, 'role', 'authenticated')::text, true);
  INSERT INTO conversation_notes (account_id, conversation_id, author_id, body, mention_ids)
  VALUES (a_acct, c_both, u_ag, 'mbq453 note', ARRAY[u_ag2]);
  PERFORM set_config('request.jwt.claim.sub', u_ag2::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u_ag2, 'role', 'authenticated')::text, true);
  INSERT INTO conversation_notes (account_id, conversation_id, author_id, body, mention_ids)
  VALUES (a_acct, c_moved, u_ag2, 'mbq453 note', ARRAY[u_admin]);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '', true);
  -- The chat moves to the agent: its note's writer cannot open it any more.
  UPDATE conversations SET assigned_agent_id = u_ag WHERE id = c_moved;
  ALTER TABLE conversation_notes DISABLE TRIGGER USER;
  UPDATE conversation_notes SET created_at = pg_temp.mb_at(3, '07:00') WHERE conversation_id IN (c_both, c_moved);
  ALTER TABLE conversation_notes ENABLE TRIGGER USER;
  SELECT count(*) INTO i1 FROM conversation_notes WHERE conversation_id = c_both AND mention_ids = ARRAY[u_ag2];
  SELECT count(*) INTO i2 FROM conversation_notes WHERE conversation_id = c_moved AND mention_ids = ARRAY[u_admin];
  n := n + 1; failed := failed || pg_temp.mb_ok(i1 = 1 AND i2 = 1
    AND NOT (u_ag2 = ANY (private.people_visible_to(a_acct, u_ag)))
    AND NOT public.conversation_note_user_can_see(u_ag2, c_moved),
    'mention bell: the fixture of 3d (' || i1 || ', ' || i2 || ')');
  i1 := morning_brief_mention_bells(pg_temp.mb_at(3, '12:05'));
  SELECT string_agg(title, ' | ') INTO r FROM notifications
   WHERE account_id = a_acct AND user_id = u_ag AND type = 'chat_note_mention'
     AND conversation_id = c_both AND meta ->> 'unanswered_by' = u_ag2::text;
  n := n + 1; failed := failed || pg_temp.mb_ok(r = 'Colleague has not answered your note yet',
    'mention bell: names a person the writer may not see (' || coalesce(r, 'no bell') || ')');
  SELECT count(*) INTO i2 FROM notifications
   WHERE account_id = a_acct AND user_id = u_ag2 AND type = 'chat_note_mention' AND meta ? 'unanswered_by';
  n := n + 1; failed := failed || pg_temp.mb_ok(i2 = 0, 'mention bell: rings a writer who cannot open the chat (' || i2 || ')');
  -- Never a chat they cannot open: the customer is under the other
  -- agent's name, the chat no longer theirs.
  UPDATE contacts SET user_id = u_ag2 WHERE id = k_moved;
  j := morning_brief_chats(a_acct, u_ag2, now() - interval '24 hours');
  n := n + 1; failed := failed || pg_temp.mb_ok(
    (SELECT k.user_id FROM contacts k WHERE k.id = k_moved) = u_ag2
    AND (SELECT c.last_message_at FROM conversations c WHERE c.id = c_moved) >= now() - interval '24 hours'
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(j) e WHERE e->>'conversation_id' = c_moved::text),
    'chats: a chat under their name they cannot open (' || j::text || ')');
  -- Back as the fixtures were for the sections below.
  UPDATE conversations SET customer_waiting_since = now() - interval '6 hours' WHERE id = c_mine;

  -- ---------- 4. the briefs ----------
  INSERT INTO morning_briefs (account_id, user_id, local_date, items, contact_ids)
  VALUES (a_acct, u_ag, day0 + 1, jsonb_build_array(jsonb_build_object('id', 'chat:' || c_mine, 'contact_id', k_mine, 'summary', 'mb453 line')),
          ARRAY[k_mine]) RETURNING id INTO brief;
  INSERT INTO morning_briefs (account_id, user_id, local_date, items, contact_ids)
  VALUES (a_acct, u_ag2, day0 + 1, jsonb_build_array(jsonb_build_object('id', 'chat:' || c_other)), ARRAY[k_other]) RETURNING id INTO brief2;
  r := pg_temp.mb_try('authenticated', u_ag, 'SELECT count(*)::text FROM public.morning_briefs');
  n := n + 1; failed := failed || pg_temp.mb_ok(r = '1', 'briefs: the agent reads ' || r);
  r := pg_temp.mb_try('authenticated', u_admin, 'SELECT count(*)::text FROM public.morning_briefs');
  n := n + 1; failed := failed || pg_temp.mb_ok(r = '0', 'briefs: an admin reads somebody else''s (' || r || ')');
  r := pg_temp.mb_try('authenticated', u_ag, format('UPDATE public.morning_briefs SET items = ''[]'' WHERE id = %L RETURNING id::text', brief));
  n := n + 1; failed := failed || pg_temp.mb_ok(r LIKE 'ERROR 42501%', 'briefs: written by its person (' || r || ')');
  r := pg_temp.mb_try('authenticated', u_ag, format($q$SELECT public.morning_brief_item_set(%L, 'chat:%s', 'done')::text$q$, brief, c_mine));
  n := n + 1; failed := failed || pg_temp.mb_ok(r::jsonb->('chat:' || c_mine)->>'state' = 'done', 'item_set: own item (' || r || ')');
  r := pg_temp.mb_try('authenticated', u_ag, format($q$SELECT public.morning_brief_item_set(%L, 'chat:%s', 'done')::text$q$, brief2, c_other));
  n := n + 1; failed := failed || pg_temp.mb_ok(r LIKE 'ERROR P0002%', 'item_set: somebody else''s brief (' || r || ')');
  r := pg_temp.mb_try('authenticated', u_ag, format($q$SELECT public.morning_brief_item_set(%L, 'chat:%s', 'done')::text$q$, brief, c_other));
  n := n + 1; failed := failed || pg_temp.mb_ok(r LIKE 'ERROR P0002%', 'item_set: an item not in the brief (' || r || ')');
  r := pg_temp.mb_try('authenticated', u_ag, format($q$SELECT public.morning_brief_item_set(%L, 'chat:%s', 'sent')::text$q$, brief, c_mine));
  n := n + 1; failed := failed || pg_temp.mb_ok(r LIKE 'ERROR 22023%', 'item_set: an unknown state (' || r || ')');

  -- ---------- 4b. 15 minutes before a meeting of the brief ----------
  INSERT INTO calendar_events (account_id, created_by, title, start_at, end_at, time_zone)
  VALUES (a_acct, u_ag, 'mb453 call', pg_temp.mb_at(1, '15:00'), pg_temp.mb_at(1, '15:30'), 'Asia/Dubai')
  RETURNING id INTO ev;
  UPDATE morning_briefs SET today = jsonb_build_array(jsonb_build_object(
           'id', 'event:' || ev, 'kind', 'event', 'title', 'mb453 call',
           'start', pg_temp.mb_at(1, '15:00'), 'allDay', false, 'location', NULL))
   WHERE id = brief;
  i1 := morning_brief_meeting_bells(pg_temp.mb_at(1, '14:44'));
  n := n + 1; failed := failed || pg_temp.mb_ok(i1 = 0, 'meeting bell: 16 minutes before (' || i1 || ')');
  i1 := morning_brief_meeting_bells(pg_temp.mb_at(1, '14:46'));
  n := n + 1; failed := failed || pg_temp.mb_ok(i1 = 1, 'meeting bell: 14 minutes before (' || i1 || ')');
  i1 := morning_brief_meeting_bells(pg_temp.mb_at(1, '14:48'));
  n := n + 1; failed := failed || pg_temp.mb_ok(i1 = 0, 'meeting bell: twice (' || i1 || ')');
  SELECT count(*) INTO i1 FROM notifications
   WHERE account_id = a_acct AND user_id = u_ag AND type = 'event_reminder'
     AND meta ->> 'event_id' = ev::text AND (meta ->> 'offset')::int = 15;
  n := n + 1; failed := failed || pg_temp.mb_ok(i1 = 1, 'meeting bell: the bell (' || i1 || ')');
  r := pg_temp.mb_try('authenticated', u_ag, 'SELECT public.morning_brief_meeting_bells(now())::text');
  n := n + 1; failed := failed || pg_temp.mb_ok(r LIKE 'ERROR 42501%', 'meeting bell: open to a signed-in person (' || r || ')');

  -- ---------- 5. privacy ----------
  j := privacy_morning_brief_export(a_acct, k_mine);
  n := n + 1; failed := failed || pg_temp.mb_ok(j->0->>'summary' = 'mb453 line', 'privacy: export (' || j::text || ')');
  j := privacy_morning_brief_erase(a_acct, k_mine);
  SELECT count(*) INTO i1 FROM morning_briefs WHERE id = brief;
  SELECT count(*) INTO i2 FROM morning_briefs WHERE id = brief2;
  n := n + 1; failed := failed || pg_temp.mb_ok(i1 = 0 AND i2 = 1 AND j->'counts'->>'morning_briefs' = '1',
    'privacy: erase (' || j::text || ')');
  -- Voice notes as text: service role only, erased with the customer.
  INSERT INTO voice_note_transcripts (message_id, account_id, conversation_id, status, text)
  SELECT m.id, a_acct, c_mine, 'done', 'mb453 spoken words'
    FROM messages m WHERE m.conversation_id = c_mine AND m.content_type = 'audio';
  r := pg_temp.mb_try('authenticated', u_ag, 'SELECT count(*)::text FROM public.voice_note_transcripts');
  n := n + 1; failed := failed || pg_temp.mb_ok(r LIKE 'ERROR 42501%', 'voice: readable by a signed-in person (' || r || ')');
  r := pg_temp.mb_try('service_role', NULL, 'SELECT count(*)::text FROM public.voice_note_transcripts');
  n := n + 1; failed := failed || pg_temp.mb_ok(r = '1', 'voice: the service role cannot read it (' || r || ')');
  j := privacy_voice_notes_export(a_acct, k_mine);
  n := n + 1; failed := failed || pg_temp.mb_ok(j->0->>'text' = 'mb453 spoken words', 'voice: export (' || j::text || ')');
  j := privacy_voice_notes_erase(a_acct, k_mine);
  SELECT count(*) INTO i1 FROM voice_note_transcripts WHERE conversation_id = c_mine;
  n := n + 1; failed := failed || pg_temp.mb_ok(i1 = 0 AND (j->'counts'->>'voice_note_transcripts')::int = 1, 'voice: erase (' || j::text || ')');
  SELECT count(*) INTO i1 FROM privacy_extensions WHERE name = 'voice_notes';
  n := n + 1; failed := failed || pg_temp.mb_ok(i1 = 1, 'voice: privacy not registered');
  SELECT count(*) INTO i1 FROM privacy_extensions WHERE name = 'morning_brief';
  n := n + 1; failed := failed || pg_temp.mb_ok(i1 = 1, 'privacy: not registered');

  -- ---------- 6. re-running 453 keeps the later lists ----------
  SELECT pg_get_constraintdef(oid) INTO r FROM pg_constraint
   WHERE conrelid = 'public.staff_alert_sends'::regclass AND conname = 'staff_alert_sends_automation_check';
  n := n + 1; failed := failed || pg_temp.mb_ok(
    r LIKE '%''to_submit_coordinators''%' AND r LIKE '%''to_submit_people''%' AND r LIKE '%''unfunded_people''%'
    AND r LIKE '%''morning_brief''%' AND r LIKE '%''morning_brief_leader''%',
    'rerun: staff_alert_sends automations (' || coalesce(r, '') || ')');
  SELECT pg_get_constraintdef(oid) INTO r FROM pg_constraint
   WHERE conrelid = 'public.ai_usage_log'::regclass AND conname = 'ai_usage_log_mode_check';
  n := n + 1; failed := failed || pg_temp.mb_ok(
    r LIKE '%''staff_assist''%' AND r LIKE '%''case_withdrawal''%' AND r LIKE '%''owner_draft''%'
    AND r LIKE '%''deal_room_summary''%' AND r LIKE '%''morning_brief''%',
    'rerun: ai_usage_log modes (' || coalesce(r, '') || ')');

  -- Undo every fixture; failed and n survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZM453', MESSAGE = 'verify-morning-brief rollback';
  EXCEPTION WHEN SQLSTATE 'ZM453' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'Morning brief verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'Morning brief verification passed (% checks)', n;
END
$verify$;
