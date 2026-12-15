-- Behavioural regression suite for the deal room summary agent (436).
--
-- Switches: agent_keys() lists deal_room_summary and
-- agent_settings_agent_check takes it; a missing row is on.
-- agent_deal_room_summary_since and agent_deal_room_summary_rooms are the
-- service role's only (a signed-in person is refused). A room's `since`
-- is its opening, then the `upto` of the newest system post in its Team
-- notes whose meta source is deal_room_summary (another source does not
-- count). The rooms answer: a room under SUMMARY_MIN_MESSAGES (20) new
-- group messages is not answered (a system line is not a message), one
-- at it is, with its channel admin as the assignee; a closed room is
-- not. While the channel has no live admin of at least agent, the
-- customer's owner is asked, only if they can open the room (a member of
-- its channel, or a workspace owner/admin), else nobody. A room with an
-- open deal_room_summary proposal (proposed, approved, running) is
-- hidden; one rejected under 24 hours ago is hidden (even if it was
-- proposed 25 hours ago: the window runs from the decision), one
-- rejected over 24 hours ago is not; a failed one waits from its
-- failure, and an approval that never ran from its expiry, not from the
-- approval; another workspace's room never is answered. The index
-- agent_proposals_one_open_record refuses a second open proposal of the
-- same action on a record with no case. A bank guest of the room reads
-- its group messages and no summary. 436's privacy extension is
-- registered, exports the summary notes of the customer's own rooms (a
-- participant's export gets none) and empties them on erasure, a
-- participant's too (another customer's room untouched, `since` kept),
-- with every forwarded copy, the history of a deleted one, and the bells
-- and queued pushes that quote them, and nothing else; 222's whole erase
-- runs it. Deleting a customer empties the summaries of their closed
-- room the same way, though the room itself is gone.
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
  u_guest  UUID := '00000000-0000-4000-8000-000000435005';
  consent  TEXT := '{"text_version": "drs436-v1", "method": "verbal",
                     "consent_text": "The customer agreed to a WhatsApp group with the partner."}';
  a_acct   UUID;
  b_acct   UUID;
  wa       UUID;
  wb       UUID;
  c        UUID[] := '{}';
  rm       UUID[] := '{}';
  ch_at    UUID;
  ch3      UUID;
  ch5      UUID;
  pv       UUID;
  dm       UUID;
  p1       UUID;
  p2       UUID;
  p3       UUID;
  note     UUID;
  gone     UUID;
  keep     UUID;
  f1       UUID;
  f2       UUID;
  f3       UUID;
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
  -- Whom a room's summary would be proposed to: '-' when not answered.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.drs_who(p_account uuid, p_room uuid)
    RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce((SELECT x.assignee::text FROM public.agent_deal_room_summary_rooms(p_account, now(), 20, 100) x
                        WHERE x.room_id = p_room), '-')
    $body$
  $fn$;
  -- A summary note posted as the app does, up to now.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.drs_note(p_channel uuid, p_body text)
    RETURNS text LANGUAGE sql AS $body$
      SELECT pg_temp.drs_try('service_role', NULL, format('SELECT public.chat_post_system_message(%L, %L, %L::jsonb)::text',
        p_channel, p_body, jsonb_build_object('source', 'deal_room_summary', 'upto', now())::text))
    $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.drs_forward(p_by uuid, p_message uuid, p_channel uuid)
    RETURNS text LANGUAGE sql AS $body$
      SELECT pg_temp.drs_try('authenticated', p_by, format(
        'SELECT public.chat_forward_message(%L, %L, ''[]''::jsonb, %L)::text', p_message, p_channel, gen_random_uuid()))
    $body$
  $fn$;
  -- What is left of some messages, wherever their words are kept.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.drs_left(p_ids uuid[])
    RETURNS text LANGUAGE sql AS $body$
      SELECT concat_ws(' ',
        'live=' || (SELECT count(*) FROM public.internal_messages WHERE id = ANY (p_ids) AND erased_at IS NULL),
        'words=' || (SELECT count(*) FROM public.internal_messages WHERE id = ANY (p_ids) AND body LIKE '%Summary:%'),
        'edits=' || (SELECT count(*) FROM public.internal_message_edits WHERE message_id = ANY (p_ids)),
        'notices=' || (SELECT count(*) FROM public.chat_notifications WHERE message_id = ANY (p_ids)),
        'bells=' || (SELECT count(*) FROM public.notifications WHERE meta ->> 'message_id' = ANY (p_ids::text[])),
        'pushes=' || (SELECT count(*) FROM public.push_outbox WHERE message_id = ANY (p_ids)))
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
    (u_agent, 'drs436-agent@example.invalid'), (u_bown, 'drs436-bown@example.invalid'),
    (u_guest, 'drs436-guest@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_bown;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision two accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'admin' WHERE user_id = u_admin;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id = u_agent;
  UPDATE profiles SET account_id = a_acct, account_role = 'bank_guest', bank_code = 'ADCB' WHERE user_id = u_guest;
  INSERT INTO bank_guest_policies (account_id, bank_code, guests_allowed, dsa_checked_by, dsa_checked_at)
  VALUES (a_acct, 'ADCB', true, u_owner, now());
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
  SELECT channel_id INTO ch3 FROM deal_rooms WHERE id = rm[3];
  SELECT channel_id INTO ch5 FROM deal_rooms WHERE id = rm[5];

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

  -- A closed room is not answered. A system line is not a message; the
  -- 20th message is.
  UPDATE deal_rooms SET status = 'closed', closed_at = now() WHERE id = rm[2];
  r := pg_temp.drs_who(a_acct, rm[2]);
  n := n + 1; failed := failed || pg_temp.drs_ok(r = '-', 'a closed room was answered (' || r || ')');
  UPDATE deal_rooms SET status = 'open', closed_at = NULL WHERE id = rm[2];
  r := pg_temp.drs_try('service_role', NULL, format(
         'SELECT public.deal_room_record_message(%L, %L, ''out'', ''system'', p_body => %L)::text',
         a_acct, 'drs436-g1@g.us', 'Someone joined'));
  n := n + 1; failed := failed || pg_temp.drs_ok(r ~ '^[0-9a-f-]{36}$' AND pg_temp.drs_who(a_acct, rm[1]) = '-',
    'a system line counted as a message (' || r || ')');
  r := pg_temp.drs_try('service_role', NULL, format(
         'SELECT public.deal_room_record_message(%L, %L, ''in'', ''text'', %L, %L, %L)::text',
         a_acct, 'drs436-g1@g.us', 'wamid.drs436-g1-20', '971500435001', 'Message 20'));
  n := n + 1; failed := failed || pg_temp.drs_ok(r ~ '^[0-9a-f-]{36}$' AND pg_temp.drs_who(a_acct, rm[1]) = u_admin::text,
    'the 20th message did not bring the room in (' || r || ')');

  -- ---------- who is asked ----------
  -- rm[2]: the only admin of its channel is u_admin; its customer is
  -- u_agent's, whom 088 made a member of the channel with the room.
  UPDATE profiles SET account_role = 'viewer' WHERE user_id = u_admin;
  r := pg_temp.drs_who(a_acct, rm[2]);
  n := n + 1; failed := failed || pg_temp.drs_ok(r = u_agent::text,
    'with a viewer for its only admin, the customer''s owner was not asked (' || r || ')');
  UPDATE profiles SET account_role = 'admin', deactivated_at = now() WHERE user_id = u_admin;
  r := pg_temp.drs_who(a_acct, rm[2]);
  n := n + 1; failed := failed || pg_temp.drs_ok(r = u_agent::text,
    'with its only admin deactivated, the customer''s owner was not asked (' || r || ')');
  r := pg_temp.drs_try('authenticated', u_agent, format(
         'SELECT concat_ws('' '', public.deal_room_access(%L), public.deal_room_can_manage(%L))', rm[2], rm[2]));
  n := n + 1; failed := failed || pg_temp.drs_ok(r = 'staff t', 'the one asked cannot run the summary (' || r || ')');
  -- Out of the channel (as a customer's new owner is), they still count
  -- as a manager (088) but cannot open the room, so nobody is asked.
  DELETE FROM chat_channel_members WHERE channel_id = ch_at AND user_id = u_agent;
  r := pg_temp.drs_try('authenticated', u_agent, format(
         'SELECT concat_ws('' '', coalesce(public.deal_room_access(%L), ''none''), public.deal_room_can_manage(%L))', rm[2], rm[2]));
  n := n + 1; failed := failed || pg_temp.drs_ok(r = 'none t', 'fixture: the owner out of the channel (' || r || ')');
  r := pg_temp.drs_who(a_acct, rm[2]);
  n := n + 1; failed := failed || pg_temp.drs_ok(r = '-', 'a room was proposed to ' || r || ', who cannot open it');
  -- A workspace owner/admin opens every room.
  UPDATE contacts SET user_id = u_owner WHERE id = c[2];
  r := pg_temp.drs_who(a_acct, rm[2]);
  n := n + 1; failed := failed || pg_temp.drs_ok(r = u_owner::text,
    'the customer''s owner, the workspace''s owner, was not asked (' || r || ')');
  UPDATE contacts SET user_id = u_agent WHERE id = c[2];
  UPDATE profiles SET deactivated_at = NULL WHERE user_id = u_admin;
  r := pg_temp.drs_who(a_acct, rm[2]);
  n := n + 1; failed := failed || pg_temp.drs_ok(r = u_admin::text, 'the channel''s admin is not asked again (' || r || ')');

  -- An open proposal hides its room; a second open one is refused.
  r := pg_temp.drs_propose(a_acct, rm[3], u_admin);
  n := n + 1; failed := failed || pg_temp.drs_ok(r ~ '^[0-9a-f-]{36}$', 'a room summary proposal was refused (' || r || ')');
  p3 := r::uuid;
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

  -- rm[3]'s through its other states: approved and running hide it, and a
  -- failure for 24 hours from the failure (it was approved 2 days ago).
  r := pg_temp.drs_try('authenticated', u_admin, format('SELECT public.agent_proposal_decide(%L, true)', p3))
       || ' ' || pg_temp.drs_who(a_acct, rm[3]);
  n := n + 1; failed := failed || pg_temp.drs_ok(r = 'approved -', 'an approved proposal did not hide its room (' || r || ')');
  r := pg_temp.drs_try('service_role', NULL, format('SELECT public.agent_proposal_claim(%L)::text', p3));
  r := r || ' ' || pg_temp.drs_who(a_acct, rm[3]);
  n := n + 1; failed := failed || pg_temp.drs_ok(r = 'true -', 'a running proposal did not hide its room (' || r || ')');
  r := pg_temp.drs_try('service_role', NULL, format(
         'SELECT public.agent_proposal_mark(%L, ''failed'', ''AI_FAILED'', NULL, NULL)', p3));
  UPDATE agent_proposals SET created_at = now() - interval '3 days', decided_at = now() - interval '2 days',
                             executed_at = now() - interval '23 hours', expires_at = now() + interval '1 day'
   WHERE id = p3;
  r := r || ' ' || pg_temp.drs_who(a_acct, rm[3]);
  n := n + 1; failed := failed || pg_temp.drs_ok(r = 'failed -', 'a room whose summary failed 23 hours ago was answered (' || r || ')');
  UPDATE agent_proposals SET executed_at = now() - interval '25 hours' WHERE id = p3;
  r := pg_temp.drs_who(a_acct, rm[3]);
  n := n + 1; failed := failed || pg_temp.drs_ok(r = u_admin::text,
    'a room whose summary failed 25 hours ago was not answered (' || r || ')');
  -- Approved 6 days ago, never run, past its time an hour ago: 24 hours
  -- from its expiry, not from the approval.
  p3 := pg_temp.drs_propose(a_acct, rm[3], u_admin)::uuid;
  r := pg_temp.drs_try('authenticated', u_admin, format('SELECT public.agent_proposal_decide(%L, true)', p3));
  UPDATE agent_proposals SET created_at = now() - interval '7 days 1 hour', decided_at = now() - interval '6 days',
                             expires_at = now() - interval '1 hour'
   WHERE id = p3;
  r := r || ' ' || pg_temp.drs_try('service_role', NULL, 'SELECT public.agent_proposal_expire()::text');
  r := r || ' ' || pg_temp.drs_who(a_acct, rm[3]);
  n := n + 1; failed := failed || pg_temp.drs_ok(r = 'approved 1 -',
    'a room whose approved proposal expired an hour ago was answered (' || r || ')');
  UPDATE agent_proposals SET created_at = now() - interval '8 days', expires_at = now() - interval '25 hours' WHERE id = p3;
  r := pg_temp.drs_who(a_acct, rm[3]);
  n := n + 1; failed := failed || pg_temp.drs_ok(r = u_admin::text,
    'a room whose proposal expired 25 hours ago was not answered (' || r || ')');

  -- ---------- a summary note moves since ----------
  -- Another source does not count.
  r := pg_temp.drs_try('service_role', NULL, format('SELECT public.chat_post_system_message(%L, %L, %L::jsonb)::text',
         ch_at, 'Not a summary', jsonb_build_object('source', 'other', 'upto', now())::text));
  n := n + 1; failed := failed || pg_temp.drs_ok(r ~ '^[0-9a-f-]{36}$', 'the other system post was refused (' || r || ')');
  n := n + 1; failed := failed || pg_temp.drs_ok(
    agent_deal_room_summary_since(a_acct, rm[2]) = (SELECT opened_at FROM deal_rooms WHERE id = rm[2]),
    'a system post of another source moved since');
  r := pg_temp.drs_note(ch_at, 'Summary: the bank asked for a salary letter.');
  n := n + 1; failed := failed || pg_temp.drs_ok(r ~ '^[0-9a-f-]{36}$', 'the summary post was refused (' || r || ')');
  note := r::uuid;
  n := n + 1; failed := failed || pg_temp.drs_ok(agent_deal_room_summary_since(a_acct, rm[2]) = now(),
    'since is not the summary''s upto');
  r := pg_temp.drs_rooms(a_acct);
  n := n + 1; failed := failed || pg_temp.drs_ok(position(rm[2]::text IN r) = 0,
    'a room summarised up to its newest message was answered again (' || r || ')');

  -- ---------- a bank guest ----------
  -- In the room and its channel as a guest: the group's messages, none of
  -- Team notes. Staff read both.
  INSERT INTO deal_room_participants (room_id, account_id, display_name, phone, role, bank_code, status)
  VALUES (rm[2], a_acct, 'DRS436 officer', '971500435021', 'bank_guest', 'ADCB', 'joined');
  INSERT INTO chat_channel_members (channel_id, user_id, role) VALUES (ch_at, u_guest, 'guest');
  hash := format('SELECT concat_ws('' '', public.deal_room_access(%1$L),
                    (SELECT count(*) FROM public.group_messages WHERE room_id = %1$L),
                    (SELECT count(*) FROM public.internal_messages WHERE channel_id = %2$L AND body LIKE ''Summary:%%''),
                    (SELECT count(*) FROM public.internal_messages WHERE channel_id = %2$L) > 1)', rm[2], ch_at);
  r := pg_temp.drs_try('authenticated', u_guest, hash);
  n := n + 1; failed := failed || pg_temp.drs_ok(r = 'guest 20 0 f', 'a bank guest of the room reads Team notes (' || r || ')');
  r := pg_temp.drs_try('authenticated', u_admin, hash);
  n := n + 1; failed := failed || pg_temp.drs_ok(r = 'supervisor 20 1 t', 'an admin does not read the summary (' || r || ')');

  -- ---------- privacy ----------
  -- Where a summary's words can be besides its note: `gone`, a summary an
  -- admin deleted (the edit history keeps the words); f1, the note
  -- forwarded to a private channel; f2, that copy forwarded to a direct
  -- message (a bell and a push quote it); f3, a copy its sender deleted.
  -- `keep`: a person's own edited message, which stays as it is.
  pv := pg_temp.drs_try('authenticated', u_admin, format(
          'SELECT public.chat_create_channel(%L, ''private'', ''DRS436 private'', NULL, %L::uuid[])::text', a_acct, ARRAY[u_agent]))::uuid;
  dm := pg_temp.drs_try('authenticated', u_admin, format(
          'SELECT public.chat_open_dm(%L, %L::uuid[])::text', a_acct, ARRAY[u_agent]))::uuid;
  gone := pg_temp.drs_note(ch_at, 'Summary: the customer asked for more time.')::uuid;
  r := pg_temp.drs_try('authenticated', u_admin, format('SELECT public.chat_delete_message(%L, ''Not needed'')::text', gone));
  f1 := pg_temp.drs_forward(u_admin, note, pv)::uuid;
  f2 := pg_temp.drs_forward(u_agent, f1, dm)::uuid;
  f3 := pg_temp.drs_forward(u_admin, note, pv)::uuid;
  r := r || ' ' || pg_temp.drs_try('authenticated', u_admin, format('SELECT public.chat_delete_message(%L)::text', f3));
  keep := pg_temp.drs_try('authenticated', u_admin, format('SELECT public.chat_post_message(%L, ''Thanks'')::text', pv))::uuid;
  r := r || ' ' || pg_temp.drs_try('authenticated', u_admin, format('SELECT ''edited'' FROM public.chat_edit_message(%L, ''Thank you'')', keep));
  INSERT INTO push_outbox (user_id, account_id, kind, title, body, url, channel_id, message_id)
  VALUES (u_admin, a_acct, 'chat_message', 'DRS436', 'Summary: the bank', '/chat', dm, f2);
  n := n + 1; failed := failed || pg_temp.drs_ok(r = '{} {} edited', 'fixture: a delete or an edit was refused (' || r || ')');
  r := pg_temp.drs_left(ARRAY[note, gone, f1, f2, f3]);
  n := n + 1; failed := failed || pg_temp.drs_ok(r = 'live=5 words=3 edits=2 notices=1 bells=1 pushes=1',
    'fixture: the summary''s words are not where the erase has to look (' || r || ')');
  n := n + 1; failed := failed || pg_temp.drs_ok(EXISTS (
      SELECT 1 FROM privacy_extensions WHERE name = 'deal_room_summaries'
         AND export_fn = 'privacy_deal_room_summaries_export' AND erase_fn = 'privacy_deal_room_summaries_erase'),
    'the privacy extension is not registered');
  r := privacy_deal_room_summaries_export(a_acct, c[2])::text;
  n := n + 1; failed := failed || pg_temp.drs_ok(
    jsonb_array_length(r::jsonb) = 1 AND r::jsonb -> 0 ->> 'body' = 'Summary: the bank asked for a salary letter.',
    'the export does not list the customer''s summary note (' || r || ')');
  r := privacy_deal_room_summaries_erase(a_acct, c[2])::text;
  n := n + 1; failed := failed || pg_temp.drs_ok(
    r::jsonb = '{"counts": {"deal_room_summaries": 2, "deal_room_summary_copies": 3}, "objects": []}',
    'the erase did not count two notes and three copies (' || r || ')');
  r := pg_temp.drs_left(ARRAY[note, gone, f1, f2, f3]);
  n := n + 1; failed := failed || pg_temp.drs_ok(r = 'live=0 words=0 edits=0 notices=0 bells=0 pushes=0',
    'the erase left a summary''s words somewhere (' || r || ')');
  n := n + 1; failed := failed || pg_temp.drs_ok(
    (SELECT body FROM internal_messages WHERE id = keep AND erased_at IS NULL) = 'Thank you'
    AND (SELECT string_agg(previous_body, ',') FROM internal_message_edits WHERE message_id = keep) = 'Thanks',
    'the erase touched a person''s own message');
  r := privacy_deal_room_summaries_export(a_acct, c[2])::text;
  n := n + 1; failed := failed || pg_temp.drs_ok(r = '[]', 'the export still lists an erased note (' || r || ')');
  n := n + 1; failed := failed || pg_temp.drs_ok(
    (SELECT count(*) FROM internal_messages WHERE channel_id = ch_at AND meta ->> 'source' = 'deal_room_summary'
        AND body = '[erased]' AND erased_at IS NOT NULL) = 2
    AND (SELECT count(*) FROM internal_messages WHERE channel_id = ch_at AND meta ->> 'source' = 'other'
            AND body = 'Not a summary' AND erased_at IS NULL) = 1,
    'the erase did not empty the summary note alone');
  n := n + 1; failed := failed || pg_temp.drs_ok(agent_deal_room_summary_since(a_acct, rm[2]) = now(),
    'the erase moved since back');
  r := privacy_deal_room_summaries_erase(a_acct, c[1])::text;
  n := n + 1; failed := failed || pg_temp.drs_ok(r::jsonb -> 'counts' ->> 'deal_room_summaries' = '0',
    'erasing another customer touched a summary note (' || r || ')');

  -- Another customer (c[1]) as a participant of rm[5]: its summary is not
  -- in their export (it is about c[5]), and their erase empties it.
  note := pg_temp.drs_note(ch5, 'Summary: the partner sent the plans.')::uuid;
  INSERT INTO deal_room_participants (room_id, account_id, contact_id, display_name, phone, role, status)
  VALUES (rm[5], a_acct, c[1], 'DRS436 partner', '971500435022', 'partner', 'joined');
  r := privacy_deal_room_summaries_export(a_acct, c[1])::text || ' '
       || jsonb_array_length(privacy_deal_room_summaries_export(a_acct, c[5]))::text;
  n := n + 1; failed := failed || pg_temp.drs_ok(r = '[] 1',
    'a participant''s export lists the room''s summary, or its own customer''s does not (' || r || ')');
  r := privacy_deal_room_summaries_erase(a_acct, c[1])::text;
  r := r::jsonb -> 'counts' ->> 'deal_room_summaries' || ' ' || pg_temp.drs_left(ARRAY[note]);
  n := n + 1; failed := failed || pg_temp.drs_ok(r = '1 live=0 words=0 edits=0 notices=0 bells=0 pushes=0',
    'a participant''s erase did not empty the room''s summary (' || r || ')');

  -- 222's whole erase runs it, copies and history too.
  note := pg_temp.drs_note(ch3, 'Summary: the customer sent the payslips.')::uuid;
  f1 := pg_temp.drs_forward(u_admin, note, pv)::uuid;
  r := pg_temp.drs_try('authenticated', u_admin, format('SELECT public.chat_delete_message(%L)::text', f1));
  r := r || ' ' || pg_temp.drs_left(ARRAY[note, f1]);
  n := n + 1; failed := failed || pg_temp.drs_ok(r = '{} live=2 words=1 edits=1 notices=0 bells=0 pushes=0',
    'fixture: rm[3]''s summary and its deleted copy (' || r || ')');
  r := privacy_subject_erase(u_owner, a_acct, c[3], false, 'ERASE ' || c[3])::text;
  n := n + 1; failed := failed || pg_temp.drs_ok(
    r::jsonb -> 'counts' ->> 'deal_room_summaries' = '1' AND r::jsonb -> 'counts' ->> 'deal_room_summary_copies' = '1',
    'the customer''s erase did not empty the summary and its copy (' || r || ')');
  r := pg_temp.drs_left(ARRAY[note, f1]);
  n := n + 1; failed := failed || pg_temp.drs_ok(r = 'live=0 words=0 edits=0 notices=0 bells=0 pushes=0',
    'the customer''s erase left a summary''s words somewhere (' || r || ')');

  -- Deleting a customer (as a person does; their room must be closed)
  -- deletes the room and not its channel: the summaries go all the same.
  SELECT channel_id INTO ch5 FROM deal_rooms WHERE id = rm[4];
  note := pg_temp.drs_note(ch5, 'Summary: the bank declined.')::uuid;
  f1 := pg_temp.drs_forward(u_admin, note, pv)::uuid;
  gone := pg_temp.drs_note(ch5, 'Summary: sent to the wrong room.')::uuid;
  r := pg_temp.drs_try('authenticated', u_admin, format('SELECT public.chat_delete_message(%L, ''Not needed'')::text', gone));
  UPDATE deal_rooms SET status = 'closed', closed_at = now() WHERE id = rm[4];
  -- Its participants first: a foreign key of a row made in this same
  -- transaction is checked again at every change of the row, and on a
  -- restored copy the cascades run in another order, with the consent or
  -- the room gone before the participant. Rows of an earlier transaction
  -- have no such check.
  DELETE FROM deal_room_participants WHERE room_id = rm[4];
  r := r || ' ' || pg_temp.drs_try('authenticated', u_owner, format('DELETE FROM public.contacts WHERE id = %L', c[4]));
  r := r || ' rooms=' || (SELECT count(*) FROM deal_rooms WHERE id = rm[4])
         || ' notes=' || (SELECT count(*) FROM internal_messages WHERE id IN (note, gone));
  n := n + 1; failed := failed || pg_temp.drs_ok(r = '{} ok rooms=0 notes=2', 'fixture: the customer was not deleted (' || r || ')');
  r := pg_temp.drs_left(ARRAY[note, f1, gone]);
  n := n + 1; failed := failed || pg_temp.drs_ok(r = 'live=0 words=0 edits=0 notices=0 bells=0 pushes=0',
    'deleting a customer left a summary''s words somewhere (' || r || ')');
  n := n + 1; failed := failed || pg_temp.drs_ok(
    NOT has_function_privilege('service_role', 'public.privacy_deal_room_summaries_erase(uuid, uuid)', 'EXECUTE')
    AND NOT has_function_privilege('service_role', 'public.privacy_deal_room_summaries_empty(uuid, uuid[])', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.privacy_deal_room_summaries_empty(uuid, uuid[])', 'EXECUTE')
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
