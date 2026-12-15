-- Behavioural regression suite for the deal room summary agent (436).
--
-- Switches: agent_keys() lists deal_room_summary and
-- agent_settings_agent_check takes it; a missing row is on.
-- agent_deal_room_summary_since and agent_deal_room_summary_rooms are the
-- service role's only (a signed-in person is refused). A room's `since`
-- is its opening, then the `upto` of the newest system post in its Team
-- notes whose meta source is deal_room_summary (another source does not
-- count). The rooms answer: a room under SUMMARY_MIN_MESSAGES (20) new
-- group messages is not answered, one at it is, with its channel admin
-- as the assignee; a room with an open deal_room_summary proposal is
-- hidden; one rejected under 24 hours ago is hidden (even if it was
-- proposed 25 hours ago: the window runs from the decision), one
-- rejected over 24 hours ago is not; another workspace's room never is. The index
-- agent_proposals_one_open_record refuses a second open proposal of the
-- same action on a record with no case. 436's privacy extension is
-- registered, exports the summary notes of the customer's rooms and
-- empties them on erasure (another customer's room untouched, `since`
-- kept).
--
-- Rooms are made the real way (088): deal_room_create as a signed-in
-- admin on a customer with their consent, then the service role's
-- deal_room_mark_requested and deal_room_group_created, and messages
-- through deal_room_record_message. Only the opening time is moved back
-- (the whole file is one transaction, so every message is stamped now()).
--
-- ONE statement, as verify-bank-pack-agent.sql: the fixtures (drs436-)
-- are rolled back by a sentinel exception and the collected results
-- survive. A writing call's result is taken first and its effect read in
-- a later statement.

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000435001';
  u_admin  UUID := '00000000-0000-4000-8000-000000435002';
  u_agent  UUID := '00000000-0000-4000-8000-000000435003';
  u_bown   UUID := '00000000-0000-4000-8000-000000435004';
  consent  TEXT := '{"text_version": "drs436-v1", "method": "verbal",
                     "consent_text": "The customer agreed to a WhatsApp group with the partner."}';
  a_acct   UUID;
  b_acct   UUID;
  wa       UUID;
  wb       UUID;
  c        UUID[] := '{}';
  rm       UUID[] := '{}';
  ch_at    UUID;
  p1       UUID;
  p2       UUID;
  hash     TEXT;
  q        RECORD;
  i        INT;
  r        TEXT;
  n        INT := 0;
  failed   TEXT[] := '{}';
BEGIN
  BEGIN
  -- Run a statement as p_role (NULL: as the current user) signed in as
  -- p_uid: a SELECT's value, 'ok', or 'ERROR <sqlstate>: <message>'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.drs_try(p_role text, p_uid uuid, p_sql text)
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
    CREATE FUNCTION pg_temp.drs_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  -- The rooms agent_deal_room_summary_rooms answers for a workspace, as
  -- room:count:assignee, sorted.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.drs_rooms(p_account uuid)
    RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce(string_agg(x.room_id::text || ':' || x.new_messages || ':' || coalesce(x.assignee::text, '-'),
                                 ',' ORDER BY x.room_id::text), '')
        FROM public.agent_deal_room_summary_rooms(p_account, now(), 20, 100) x
    $body$
  $fn$;
  -- A room the real way: created by p_by on p_contact (its customer with
  -- consent), requested and opened by the service role on group p_group,
  -- its opening moved back two days, then p_msgs inbound messages.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.drs_room(p_by uuid, p_acct uuid, p_cfg uuid, p_contact uuid, p_group text,
                                     p_consent text, p_msgs int)
    RETURNS uuid LANGUAGE plpgsql AS $body$
    DECLARE v_r text; v_room uuid; v_phone text; k int;
    BEGIN
      SELECT phone INTO v_phone FROM public.contacts WHERE id = p_contact;
      v_r := pg_temp.drs_try('authenticated', p_by, format(
        'SELECT public.deal_room_create(%L, NULL, %L, %L, NULL, %L::jsonb, %L::jsonb)::text',
        p_contact, p_cfg, 'DRS436 room',
        jsonb_build_array(jsonb_build_object('display_name', 'DRS436 customer', 'phone', v_phone, 'role', 'customer'))::text,
        p_consent));
      IF v_r !~ '^[0-9a-f]{8}-' THEN
        RAISE EXCEPTION 'fixture: deal_room_create refused (%): %', p_group, v_r;
      END IF;
      v_room := v_r::uuid;
      v_r := pg_temp.drs_try('service_role', NULL,
               format('SELECT ''requested'' FROM public.deal_room_mark_requested(%L, %L)', v_room, p_group || '-req'))
             || ' / ' || pg_temp.drs_try('service_role', NULL,
               format('SELECT public.deal_room_group_created(%L, %L, %L, %L)::text', p_acct, p_group || '-req',
                      p_group || '@g.us', p_group || '-hash'));
      IF v_r IS DISTINCT FROM ('requested / ' || v_room::text) THEN
        RAISE EXCEPTION 'fixture: room % did not open: %', p_group, v_r;
      END IF;
      UPDATE public.deal_rooms SET opened_at = now() - interval '2 days' WHERE id = v_room;
      FOR k IN 1 .. p_msgs LOOP
        v_r := pg_temp.drs_try('service_role', NULL,
                 format('SELECT public.deal_room_record_message(%L, %L, %L, %L, %L, %L, %L)::text', p_acct,
                        p_group || '@g.us', 'in', 'text', 'wamid.' || p_group || '-' || k, v_phone, 'Message ' || k));
        IF v_r !~ '^[0-9a-f]{8}-' THEN
          RAISE EXCEPTION 'fixture: message % of room % not recorded: %', k, p_group, v_r;
        END IF;
      END LOOP;
      RETURN v_room;
    END $body$
  $fn$;
  -- One deal_room_summary proposal on a room, as the agent makes it.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.drs_propose(p_acct uuid, p_room uuid, p_assignee uuid)
    RETURNS text LANGUAGE sql AS $body$
      SELECT pg_temp.drs_try('service_role', NULL, format(
        'SELECT public.agent_proposal_create(%L, %L, %L, %L::jsonb, %L, %L, %L, NULL, %L, %L)::text',
        p_acct, 'deal_room_summary', 'deal_room_summarise', jsonb_build_object('roomId', p_room)::text,
        encode(sha256(convert_to('drs436:' || p_room::text, 'UTF8')), 'hex'), 'deal_room', p_room,
        'Summarise the deal room: 20 new messages', p_assignee))
    $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'drs436-owner@example.invalid'), (u_admin, 'drs436-admin@example.invalid'),
    (u_agent, 'drs436-agent@example.invalid'), (u_bown, 'drs436-bown@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_bown;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision two accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'admin' WHERE user_id = u_admin;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id = u_agent;
  UPDATE accounts SET internal_chat_enabled = true WHERE id IN (a_acct, b_acct);
  DELETE FROM public.agent_settings WHERE account_id IN (a_acct, b_acct);
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, waba_id, status, is_primary)
  VALUES (u_owner, a_acct, 'meta', 'DRS436-A1', 'x', 'DRS436-WABA-A', 'connected', true) RETURNING id INTO wa;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, waba_id, status, is_primary)
  VALUES (u_bown, b_acct, 'meta', 'DRS436-B1', 'x', 'DRS436-WABA-B', 'connected', true) RETURNING id INTO wb;
  -- Five customers of the agent in A (one room each), one in B.
  FOR i IN 1 .. 5 LOOP
    INSERT INTO contacts (account_id, user_id, phone, name)
    VALUES (a_acct, u_agent, '97150043500' || i::text, 'DRS436 ' || i) RETURNING id INTO p1;
    c := c || p1;
  END LOOP;
  INSERT INTO contacts (account_id, user_id, phone, name)
  VALUES (b_acct, u_bown, '971500435009', 'DRS436 B') RETURNING id INTO p1;
  c := c || p1;
  SET CONSTRAINTS ALL IMMEDIATE;
  -- rm[1]: 19 messages. rm[2]: 20. rm[3]: 20, an open proposal. rm[4]:
  -- 20, rejected now. rm[5]: 20, rejected 25 hours ago. rm[6]: B's, 20.
  FOR q IN SELECT * FROM (VALUES
      (1, 'drs436-g1', 19), (2, 'drs436-g2', 20), (3, 'drs436-g3', 20),
      (4, 'drs436-g4', 20), (5, 'drs436-g5', 20)) v(k, grp, msgs) LOOP
    rm := rm || pg_temp.drs_room(u_admin, a_acct, wa, c[q.k], q.grp, consent, q.msgs);
  END LOOP;
  rm := rm || pg_temp.drs_room(u_bown, b_acct, wb, c[6], 'drs436-gb', consent, 20);
  SELECT channel_id INTO ch_at FROM deal_rooms WHERE id = rm[2];

  -- ---------- the switch ----------
  n := n + 1; failed := failed || pg_temp.drs_ok('deal_room_summary' = ANY (agent_keys()),
    'agent_keys() does not list deal_room_summary');
  r := pg_temp.drs_try(NULL, NULL, format(
         'INSERT INTO public.agent_settings (account_id, agent, enabled) VALUES (%L, %L, true)', a_acct, 'deal_room_summary'));
  n := n + 1; failed := failed || pg_temp.drs_ok(r = 'ok',
    'agent_settings_agent_check refused deal_room_summary (' || r || ')');
  DELETE FROM public.agent_settings WHERE account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.drs_ok(agent_enabled(a_acct, 'deal_room_summary'),
    'a missing switch row is not on');

  -- ---------- service role only ----------
  r := pg_temp.drs_try('authenticated', u_owner, format(
         'SELECT count(*)::text FROM public.agent_deal_room_summary_rooms(%L, now(), 20, 100)', a_acct));
  n := n + 1; failed := failed || pg_temp.drs_ok(r LIKE 'ERROR 42501%',
    'a signed-in person read the rooms (' || r || ')');
  r := pg_temp.drs_try('authenticated', u_owner, format(
         'SELECT public.agent_deal_room_summary_since(%L, %L)::text', a_acct, rm[2]));
  n := n + 1; failed := failed || pg_temp.drs_ok(r LIKE 'ERROR 42501%',
    'a signed-in person read a room''s since (' || r || ')');
  r := pg_temp.drs_try('service_role', NULL, format(
         'SELECT count(*)::text FROM public.agent_deal_room_summary_rooms(%L, now(), 20, 100)', a_acct));
  n := n + 1; failed := failed || pg_temp.drs_ok(r ~ '^[0-9]+$',
    'the service role could not read the rooms (' || r || ')');
  n := n + 1; failed := failed || pg_temp.drs_ok(
    NOT has_function_privilege('authenticated', 'public.agent_deal_room_summary_rooms(uuid, timestamptz, integer, integer)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.agent_deal_room_summary_rooms(uuid, timestamptz, integer, integer)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.agent_deal_room_summary_rooms(uuid, timestamptz, integer, integer)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.agent_deal_room_summary_since(uuid, uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.agent_deal_room_summary_since(uuid, uuid)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.agent_deal_room_summary_since(uuid, uuid)', 'EXECUTE'),
    'the two functions are not the service role''s only');

  -- ---------- since ----------
  n := n + 1; failed := failed || pg_temp.drs_ok(
    agent_deal_room_summary_since(a_acct, rm[2]) = (SELECT opened_at FROM deal_rooms WHERE id = rm[2]),
    'since is not the room''s opening before any summary');
  n := n + 1; failed := failed || pg_temp.drs_ok(agent_deal_room_summary_since(a_acct, rm[6]) IS NULL,
    'another workspace''s room has a since');

  -- ---------- which rooms ----------
  r := pg_temp.drs_rooms(a_acct);
  n := n + 1; failed := failed || pg_temp.drs_ok(position(rm[1]::text IN r) = 0,
    'a room under the minimum was answered (' || r || ')');
  n := n + 1; failed := failed || pg_temp.drs_ok(position(rm[2]::text || ':20:' || u_admin::text IN r) > 0,
    'a room at the minimum was not answered with its channel admin (' || r || ')');
  n := n + 1; failed := failed || pg_temp.drs_ok(position(rm[6]::text IN r) = 0,
    'another workspace''s room was answered (' || r || ')');
  r := pg_temp.drs_rooms(b_acct);
  n := n + 1; failed := failed || pg_temp.drs_ok(r = rm[6]::text || ':20:' || u_bown::text,
    'B''s room was not answered in B alone (' || r || ')');

  -- An open proposal hides its room; a second open one is refused.
  r := pg_temp.drs_propose(a_acct, rm[3], u_admin);
  n := n + 1; failed := failed || pg_temp.drs_ok(r ~ '^[0-9a-f-]{36}$', 'a room summary proposal was refused (' || r || ')');
  r := pg_temp.drs_propose(a_acct, rm[3], u_admin);
  n := n + 1; failed := failed || pg_temp.drs_ok(r LIKE 'ERROR 23505%agent_proposals_one_open_record%',
    'a second open proposal of the same action on a room was not refused by the index (' || r || ')');
  -- Two rejected ones. rm[4]: proposed 25 hours ago, rejected now (the
  -- window runs from the decision, so it is still hidden; keyed on the
  -- proposal's creation it would be answered). rm[5]: proposed 25 hours
  -- ago and decided 24 hours 30 minutes ago (its times moved back together).
  p1 := pg_temp.drs_propose(a_acct, rm[4], u_admin)::uuid;
  p2 := pg_temp.drs_propose(a_acct, rm[5], u_admin)::uuid;
  r := pg_temp.drs_try('authenticated', u_admin, format('SELECT public.agent_proposal_decide(%L, false)', p1))
       || ' / ' || pg_temp.drs_try('authenticated', u_admin, format('SELECT public.agent_proposal_decide(%L, false)', p2));
  n := n + 1; failed := failed || pg_temp.drs_ok(r = 'rejected / rejected', 'the assignee could not reject (' || r || ')');
  UPDATE agent_proposals SET created_at = now() - interval '25 hours', expires_at = now() + interval '1 day'
   WHERE id = p1;
  UPDATE agent_proposals SET created_at = now() - interval '25 hours', expires_at = now() + interval '1 day',
                             decided_at = now() - interval '24 hours 30 minutes'
   WHERE id = p2;
  r := pg_temp.drs_rooms(a_acct);
  n := n + 1; failed := failed || pg_temp.drs_ok(position(rm[3]::text IN r) = 0,
    'a room with an open proposal was answered (' || r || ')');
  n := n + 1; failed := failed || pg_temp.drs_ok(position(rm[4]::text IN r) = 0,
    'a room rejected under 24 hours ago (proposed 25 hours ago) was answered (' || r || ')');
  n := n + 1; failed := failed || pg_temp.drs_ok(position(rm[5]::text IN r) > 0,
    'a room rejected over 24 hours ago was not answered (' || r || ')');

  -- ---------- a summary note moves since ----------
  -- Another source does not count.
  r := pg_temp.drs_try('service_role', NULL, format('SELECT public.chat_post_system_message(%L, %L, %L::jsonb)::text',
         ch_at, 'Not a summary', jsonb_build_object('source', 'other', 'upto', now())::text));
  n := n + 1; failed := failed || pg_temp.drs_ok(r ~ '^[0-9a-f-]{36}$', 'the other system post was refused (' || r || ')');
  n := n + 1; failed := failed || pg_temp.drs_ok(
    agent_deal_room_summary_since(a_acct, rm[2]) = (SELECT opened_at FROM deal_rooms WHERE id = rm[2]),
    'a system post of another source moved since');
  r := pg_temp.drs_try('service_role', NULL, format('SELECT public.chat_post_system_message(%L, %L, %L::jsonb)::text',
         ch_at, 'Summary: the bank asked for a salary letter.',
         jsonb_build_object('source', 'deal_room_summary', 'upto', now())::text));
  n := n + 1; failed := failed || pg_temp.drs_ok(r ~ '^[0-9a-f-]{36}$', 'the summary post was refused (' || r || ')');
  n := n + 1; failed := failed || pg_temp.drs_ok(agent_deal_room_summary_since(a_acct, rm[2]) = now(),
    'since is not the summary''s upto');
  r := pg_temp.drs_rooms(a_acct);
  n := n + 1; failed := failed || pg_temp.drs_ok(position(rm[2]::text IN r) = 0,
    'a room summarised up to its newest message was answered again (' || r || ')');

  -- ---------- privacy ----------
  n := n + 1; failed := failed || pg_temp.drs_ok(EXISTS (
      SELECT 1 FROM privacy_extensions WHERE name = 'deal_room_summaries'
         AND export_fn = 'privacy_deal_room_summaries_export' AND erase_fn = 'privacy_deal_room_summaries_erase'),
    'the privacy extension is not registered');
  r := privacy_deal_room_summaries_export(a_acct, c[2])::text;
  n := n + 1; failed := failed || pg_temp.drs_ok(
    jsonb_array_length(r::jsonb) = 1 AND r::jsonb -> 0 ->> 'body' = 'Summary: the bank asked for a salary letter.',
    'the export does not list the customer''s summary note (' || r || ')');
  r := privacy_deal_room_summaries_erase(a_acct, c[2])::text;
  n := n + 1; failed := failed || pg_temp.drs_ok(r::jsonb -> 'counts' ->> 'deal_room_summaries' = '1',
    'the erase did not count one note (' || r || ')');
  n := n + 1; failed := failed || pg_temp.drs_ok(
    (SELECT count(*) FROM internal_messages WHERE channel_id = ch_at AND meta ->> 'source' = 'deal_room_summary'
        AND body = '[erased]' AND erased_at IS NOT NULL) = 1
    AND (SELECT count(*) FROM internal_messages WHERE channel_id = ch_at AND meta ->> 'source' = 'other'
            AND body = 'Not a summary' AND erased_at IS NULL) = 1,
    'the erase did not empty the summary note alone');
  n := n + 1; failed := failed || pg_temp.drs_ok(agent_deal_room_summary_since(a_acct, rm[2]) = now(),
    'the erase moved since back');
  r := privacy_deal_room_summaries_erase(a_acct, c[1])::text;
  n := n + 1; failed := failed || pg_temp.drs_ok(r::jsonb -> 'counts' ->> 'deal_room_summaries' = '0',
    'erasing another customer touched a summary note (' || r || ')');
  n := n + 1; failed := failed || pg_temp.drs_ok(
    NOT has_function_privilege('service_role', 'public.privacy_deal_room_summaries_erase(uuid, uuid)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.privacy_deal_room_summaries_export(uuid, uuid)', 'EXECUTE'),
    'a client may call the privacy functions');

  -- Undo every fixture; `failed` and `n` survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZT436', MESSAGE = 'verify-deal-room-summary-agent rollback';
  EXCEPTION WHEN SQLSTATE 'ZT436' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'deal room summary agent verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'deal room summary agent verification passed (% checks)', n;
END $verify$;
