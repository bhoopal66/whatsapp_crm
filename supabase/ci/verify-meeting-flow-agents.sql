-- Behavioural regression suite for the meeting follow-up and failed flow
-- agents (452).
--
-- Switches: agent_keys() lists meeting_tasks and flow_failures and
-- agent_settings_agent_check takes them; a missing row is on, and an
-- owner switches each off and on, in their workspace only.
--
-- agent_meeting_task_items (service role only) answers one row per action
-- item of a note taker session of the workspace whose notes are ready,
-- that ended in the last 7 days and was sent by a live staff member of at
-- least agent (the assignee): the items counted as notes-format.ts reads
-- them (an object with a task that is not blank), only the first 10, and
-- not an index a meeting_tasks proposal ever named (a rejected one too;
-- another session's or another agent's proposal does not count). Not a
-- session ended 8 days ago, one with notes not ready, one with no items,
-- one sent by a viewer or a deactivated member, nor another workspace's.
--
-- agent_flow_failure_flows (service role only) answers an active flow of
-- the workspace with at least p_min failed runs ended in the last 7 days,
-- after the newest creation, decision or run of its flow_failures
-- proposals, and none open: `since` the first of them to the
-- millisecond, the count, and the flow's author while a live
-- owner/admin, else the lowest-id live owner/admin. Not a draft
-- flow, one whose failures are older, one under the minimum, nor another
-- workspace's. The limit caps an answer, and no clock answers nothing.
--
-- ONE statement, as verify-bank-pack-agent.sql: the fixtures (mf452-) are
-- rolled back by a sentinel exception and the collected results survive.
-- A writing call's result is taken first and its effect read in a later
-- statement.

DO $verify$
DECLARE
  u_admin  UUID := '00000000-0000-4000-8000-000000452000';  -- the lowest id: an admin of A
  u_owner  UUID := '00000000-0000-4000-8000-000000452001';
  u_agent  UUID := '00000000-0000-4000-8000-000000452002';
  u_viewer UUID := '00000000-0000-4000-8000-000000452003';
  u_gone   UUID := '00000000-0000-4000-8000-000000452004';  -- an agent, deactivated
  u_bown   UUID := '00000000-0000-4000-8000-000000452005';
  items3   JSONB := '{"summary": "s", "action_items": [
                       {"task": "Send the offer", "owner": null, "due": null},
                       {"task": "   ", "owner": null, "due": null},
                       "not an item",
                       {"task": "Call the bank", "owner": "Sara", "due": "2026-12-20"},
                       {"task": "Book the valuation", "owner": null, "due": null}]}';
  items12  JSONB;
  a_acct   UUID;
  b_acct   UUID;
  s1 UUID; s2 UUID; s3 UUID; s4 UUID; s5 UUID; s6 UUID; s7 UUID; sb UUID;
  f1 UUID; f2 UUID; f3 UUID; f4 UUID; f5 UUID; fb UUID;
  t_old    TIMESTAMPTZ := now() - interval '2 days' - interval '0.123456 seconds';
  t_new    TIMESTAMPTZ := now() - interval '12 hours';
  p1       UUID;
  r        TEXT;
  n        INT := 0;
  failed   TEXT[] := '{}';
BEGIN
  BEGIN
  -- Run a statement as p_role (NULL: as the current user) signed in as
  -- p_uid: a SELECT's value, 'ok', or 'ERROR <sqlstate>: <message>'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.mf_try(p_role text, p_uid uuid, p_sql text)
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
    CREATE FUNCTION pg_temp.mf_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  -- The items agent_meeting_task_items answers for a workspace, as
  -- "<session>:<index>" sorted.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.mf_items(p_account uuid, p_limit int DEFAULT 500)
    RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce(string_agg(x.session_id::text || ':' || x.item_index, ',' ORDER BY x.session_id::text, x.item_index), '')
        FROM public.agent_meeting_task_items(p_account, now(), p_limit) x
    $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.mf_want(p_session uuid, p_idx int[])
    RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce(string_agg(p_session::text || ':' || i, ',' ORDER BY i), '') FROM unnest(p_idx) i
    $body$
  $fn$;
  -- The flows agent_flow_failure_flows answers for a workspace, sorted.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.mf_flows(p_account uuid, p_min int DEFAULT 1, p_limit int DEFAULT 500)
    RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce(string_agg(x.flow_id::text, ',' ORDER BY x.flow_id::text), '')
        FROM public.agent_flow_failure_flows(p_account, now(), p_min, p_limit) x
    $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.mf_ids(p_ids uuid[])
    RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce(string_agg(x::text, ',' ORDER BY x::text), '') FROM unnest(p_ids) x
    $body$
  $fn$;
  -- A proposal of p_agent on a record with no case, as the agents make
  -- one (service role); its id.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.mf_propose(p_acct uuid, p_agent text, p_tool text, p_args jsonb,
      p_concept text, p_record uuid, p_assignee uuid)
    RETURNS text LANGUAGE sql AS $body$
      SELECT pg_temp.mf_try('service_role', NULL, format(
        'SELECT public.agent_proposal_create(%L, %L, %L, %L::jsonb, %L, %L, %L, NULL, %L, %L)::text',
        p_acct, p_agent, p_tool, p_args::text,
        encode(sha256(convert_to('mf452:' || p_record::text || p_args::text, 'UTF8')), 'hex'),
        p_concept, p_record, 'A proposal of the verify file', p_assignee))
    $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_admin, 'mf452-admin@example.invalid'), (u_owner, 'mf452-owner@example.invalid'),
    (u_agent, 'mf452-agent@example.invalid'), (u_viewer, 'mf452-viewer@example.invalid'),
    (u_gone, 'mf452-gone@example.invalid'), (u_bown, 'mf452-bown@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_bown;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision two accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'admin' WHERE user_id = u_admin;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_agent, u_gone);
  UPDATE profiles SET account_id = a_acct, account_role = 'viewer' WHERE user_id = u_viewer;
  UPDATE profiles SET deactivated_at = now() WHERE user_id = u_gone;
  DELETE FROM public.agent_settings WHERE account_id IN (a_acct, b_acct);

  SELECT jsonb_build_object('summary', 's', 'action_items',
           jsonb_agg(jsonb_build_object('task', 'Item ' || i, 'owner', NULL, 'due', NULL) ORDER BY i))
    INTO items12 FROM generate_series(1, 12) i;

  INSERT INTO notetaker_sessions (account_id, requested_by, native_meeting_id, status, notes, notes_status, ended_at)
  VALUES (a_acct, u_agent, 'abc-defg-hij', 'completed', items3, 'ready', now() - interval '1 day')
  RETURNING id INTO s1;
  -- Ended 8 days ago.
  INSERT INTO notetaker_sessions (account_id, requested_by, native_meeting_id, status, notes, notes_status, ended_at)
  VALUES (a_acct, u_agent, 'abc-defg-hij', 'completed', items3, 'ready', now() - interval '8 days')
  RETURNING id INTO s2;
  -- Notes not ready yet.
  INSERT INTO notetaker_sessions (account_id, requested_by, native_meeting_id, status, notes, notes_status, ended_at)
  VALUES (a_acct, u_agent, 'abc-defg-hij', 'completed', items3, 'pending', now() - interval '1 day')
  RETURNING id INTO s3;
  -- Sent by a viewer, and by a deactivated agent.
  INSERT INTO notetaker_sessions (account_id, requested_by, native_meeting_id, status, notes, notes_status, ended_at)
  VALUES (a_acct, u_viewer, 'abc-defg-hij', 'completed', items3, 'ready', now() - interval '1 day')
  RETURNING id INTO s4;
  INSERT INTO notetaker_sessions (account_id, requested_by, native_meeting_id, status, notes, notes_status, ended_at)
  VALUES (a_acct, u_gone, 'abc-defg-hij', 'completed', items3, 'ready', now() - interval '1 day')
  RETURNING id INTO s5;
  -- Twelve items, by the owner.
  INSERT INTO notetaker_sessions (account_id, requested_by, native_meeting_id, status, notes, notes_status, ended_at)
  VALUES (a_acct, u_owner, 'abc-defg-hij', 'completed', items12, 'ready', now() - interval '2 days')
  RETURNING id INTO s6;
  -- Notes with no action item.
  INSERT INTO notetaker_sessions (account_id, requested_by, native_meeting_id, status, notes, notes_status, ended_at)
  VALUES (a_acct, u_agent, 'abc-defg-hij', 'completed', '{"summary": "s", "action_items": []}', 'ready',
          now() - interval '1 day')
  RETURNING id INTO s7;
  INSERT INTO notetaker_sessions (account_id, requested_by, native_meeting_id, status, notes, notes_status, ended_at)
  VALUES (b_acct, u_bown, 'abc-defg-hij', 'completed', items3, 'ready', now() - interval '1 day')
  RETURNING id INTO sb;

  INSERT INTO flows (account_id, user_id, name, status, trigger_type)
  VALUES (a_acct, u_agent, 'MF452 active', 'active', 'manual') RETURNING id INTO f1;
  INSERT INTO flows (account_id, user_id, name, status, trigger_type)
  VALUES (a_acct, u_agent, 'MF452 draft', 'draft', 'manual') RETURNING id INTO f2;
  INSERT INTO flows (account_id, user_id, name, status, trigger_type)
  VALUES (a_acct, u_agent, 'MF452 old failures', 'active', 'manual') RETURNING id INTO f3;
  INSERT INTO flows (account_id, user_id, name, status, trigger_type)
  VALUES (a_acct, u_gone, 'MF452 author gone', 'active', 'manual') RETURNING id INTO f4;
  INSERT INTO flows (account_id, user_id, name, status, trigger_type)
  VALUES (a_acct, u_viewer, 'MF452 author a viewer', 'active', 'manual') RETURNING id INTO f5;
  INSERT INTO flows (account_id, user_id, name, status, trigger_type)
  VALUES (b_acct, u_bown, 'MF452 B', 'active', 'manual') RETURNING id INTO fb;
  INSERT INTO flow_runs (flow_id, user_id, account_id, status, current_node_key, started_at, ended_at, end_reason)
  VALUES (f1, u_agent, a_acct, 'failed', 'ask', t_old - interval '1 minute', t_old, 'error'),
         (f1, u_agent, a_acct, 'failed', 'ask', t_new - interval '1 minute', t_new, 'error'),
         (f1, u_agent, a_acct, 'completed', 'end', t_new - interval '1 minute', t_new, NULL),
         (f2, u_agent, a_acct, 'failed', 'ask', t_new - interval '1 minute', t_new, 'error'),
         (f3, u_agent, a_acct, 'failed', 'ask', now() - interval '8 days', now() - interval '8 days', 'error'),
         (f4, u_gone, a_acct, 'failed', 'ask', t_new - interval '1 minute', t_new, 'error'),
         (f5, u_viewer, a_acct, 'failed', 'ask', t_new - interval '1 minute', t_new, 'error'),
         (fb, u_bown, b_acct, 'failed', 'ask', t_new - interval '1 minute', t_new, 'error');

  -- ---------- 1. the switches ----------
  n := n + 1; failed := failed || pg_temp.mf_ok(
    'meeting_tasks' = ANY (agent_keys()) AND 'flow_failures' = ANY (agent_keys()),
    'agent_keys() does not list meeting_tasks and flow_failures');
  n := n + 1; failed := failed || pg_temp.mf_ok(
    agent_enabled(a_acct, 'meeting_tasks') AND agent_enabled(a_acct, 'flow_failures'),
    'with no row the two agents are not on');
  r := pg_temp.mf_try('authenticated', u_owner, 'SELECT public.agent_set_enabled(''meeting_tasks'', false)');
  n := n + 1; failed := failed || pg_temp.mf_ok(r::jsonb ->> 'enabled' = 'false',
    'the owner could not switch meeting_tasks off (' || r || ')');
  r := pg_temp.mf_try('authenticated', u_owner, 'SELECT public.agent_set_enabled(''flow_failures'', false)');
  n := n + 1; failed := failed || pg_temp.mf_ok(r::jsonb ->> 'enabled' = 'false',
    'the owner could not switch flow_failures off (' || r || ')');
  n := n + 1; failed := failed || pg_temp.mf_ok(
    NOT agent_enabled(a_acct, 'meeting_tasks') AND NOT agent_enabled(a_acct, 'flow_failures')
    AND agent_enabled(b_acct, 'meeting_tasks') AND agent_enabled(b_acct, 'flow_failures'),
    'switching off did not take, or reached another workspace');
  r := pg_temp.mf_try('authenticated', u_owner, 'SELECT public.agent_set_enabled(''meeting_tasks'', true)');
  n := n + 1; failed := failed || pg_temp.mf_ok(r::jsonb ->> 'enabled' = 'true',
    'the owner could not switch meeting_tasks on (' || r || ')');
  r := pg_temp.mf_try('authenticated', u_owner, 'SELECT public.agent_set_enabled(''flow_failures'', true)');
  n := n + 1; failed := failed || pg_temp.mf_ok(r::jsonb ->> 'enabled' = 'true',
    'the owner could not switch flow_failures on (' || r || ')');

  -- ---------- 2. the meeting items ----------
  -- s1: its three items (a blank task and a string are no items), s6:
  -- the first ten of twelve; nothing else of A.
  r := pg_temp.mf_items(a_acct);
  n := n + 1; failed := failed || pg_temp.mf_ok(
    r = (SELECT string_agg(x, ',' ORDER BY x) FROM unnest(ARRAY[
           pg_temp.mf_want(s1, ARRAY[0, 1, 2]),
           pg_temp.mf_want(s6, ARRAY[0, 1, 2, 3, 4, 5, 6, 7, 8, 9])]) x),
    'workspace A was not answered s1''s 3 items and s6''s first 10 (' || r || ')');
  n := n + 1; failed := failed || pg_temp.mf_ok(
    (SELECT bool_and(x.item_count = 3 AND x.assignee = u_agent AND x.account_id = a_acct
                     AND x.ended_at = (SELECT ended_at FROM notetaker_sessions WHERE id = s1))
       FROM agent_meeting_task_items(a_acct, now(), 500) x WHERE x.session_id = s1),
    's1''s rows do not carry its count, its sender and its end');
  n := n + 1; failed := failed || pg_temp.mf_ok(
    (SELECT bool_and(x.item_count = 12 AND x.assignee = u_owner)
       FROM agent_meeting_task_items(a_acct, now(), 500) x WHERE x.session_id = s6),
    's6''s rows do not count its 12 items for its sender');
  r := pg_temp.mf_items(b_acct);
  n := n + 1; failed := failed || pg_temp.mf_ok(r = pg_temp.mf_want(sb, ARRAY[0, 1, 2]),
    'workspace B was not answered just its own session (' || r || ')');
  -- Oldest meeting first, and the limit caps the answer.
  n := n + 1; failed := failed || pg_temp.mf_ok(
    (SELECT string_agg(x.session_id::text || ':' || x.item_index, ',' ORDER BY x.item_index)
       FROM agent_meeting_task_items(a_acct, now(), 2) x) = pg_temp.mf_want(s6, ARRAY[0, 1]),
    'the limit did not take the oldest meeting''s first items');
  r := pg_temp.mf_try(NULL, NULL, format(
    'SELECT count(*)::text FROM public.agent_meeting_task_items(%L, NULL, 500)', a_acct));
  n := n + 1; failed := failed || pg_temp.mf_ok(r = '0', 'no clock still answered items (' || r || ')');

  -- A proposal on s1's item 1, rejected: never asked again. Another
  -- agent's proposal on its item 2 does not count.
  r := pg_temp.mf_propose(a_acct, 'meeting_tasks', 'meeting_action_task',
         jsonb_build_object('sessionId', s1, 'itemIndex', 1), 'notetaker_session', s1, u_agent);
  n := n + 1; failed := failed || pg_temp.mf_ok(r ~ '^[0-9a-f-]{36}$', 'a meeting proposal was refused (' || r || ')');
  p1 := CASE WHEN r ~ '^[0-9a-f-]{36}$' THEN r::uuid END;
  r := pg_temp.mf_propose(a_acct, 'deal_room_summary', 'meeting_action_task',
         jsonb_build_object('sessionId', s1, 'itemIndex', 2), 'notetaker_session', s1, u_agent);
  n := n + 1; failed := failed || pg_temp.mf_ok(r ~ '^[0-9a-f-]{36}$', 'another agent''s proposal was refused (' || r || ')');
  r := pg_temp.mf_items(a_acct);
  n := n + 1; failed := failed || pg_temp.mf_ok(position(pg_temp.mf_want(s1, ARRAY[0]) || ',' || pg_temp.mf_want(s1, ARRAY[2]) IN r) > 0
                                              AND position(pg_temp.mf_want(s1, ARRAY[1]) IN r) = 0,
    'an open proposal on s1''s item 1 did not hide just that item (' || r || ')');
  UPDATE agent_proposals SET status = 'rejected', decided_at = now(), decided_by = u_agent WHERE id = p1;
  r := pg_temp.mf_items(a_acct);
  n := n + 1; failed := failed || pg_temp.mf_ok(position(pg_temp.mf_want(s1, ARRAY[1]) IN r) = 0
                                              AND position(pg_temp.mf_want(s1, ARRAY[2]) IN r) > 0,
    'a rejected item was asked again, or another agent''s proposal hid one (' || r || ')');
  -- The sender is deactivated: nobody is asked about s1.
  UPDATE profiles SET deactivated_at = now() WHERE user_id = u_agent;
  r := pg_temp.mf_items(a_acct);
  n := n + 1; failed := failed || pg_temp.mf_ok(r = pg_temp.mf_want(s6, ARRAY[0, 1, 2, 3, 4, 5, 6, 7, 8, 9]),
    'a session of a deactivated sender was answered (' || r || ')');
  UPDATE profiles SET deactivated_at = NULL WHERE user_id = u_agent;

  -- ---------- 3. the failed flows ----------
  r := pg_temp.mf_flows(a_acct);
  n := n + 1; failed := failed || pg_temp.mf_ok(r = pg_temp.mf_ids(ARRAY[f1, f4, f5]),
    'workspace A was not answered f1, f4 and f5 (' || r || ')');
  n := n + 1; failed := failed || pg_temp.mf_ok(
    (SELECT x.failed_runs = 2 AND x.assignee = u_admin AND x.account_id = a_acct
            AND x.since = date_trunc('milliseconds', t_old)
       FROM agent_flow_failure_flows(a_acct, now(), 1, 500) x WHERE x.flow_id = f1),
    'f1 is not its 2 failures since the first, to the millisecond, for the admin (its author is an agent)');
  -- An author who is an owner/admin keeps the flow; one demoted to agent
  -- (flows are admin-only) does not.
  UPDATE profiles SET account_role = 'admin' WHERE user_id = u_agent;
  n := n + 1; failed := failed || pg_temp.mf_ok(
    (SELECT x.assignee = u_agent FROM agent_flow_failure_flows(a_acct, now(), 1, 500) x WHERE x.flow_id = f1),
    'an admin author did not keep their flow');
  UPDATE profiles SET account_role = 'agent' WHERE user_id = u_agent;
  n := n + 1; failed := failed || pg_temp.mf_ok(
    (SELECT x.assignee = u_admin FROM agent_flow_failure_flows(a_acct, now(), 1, 500) x WHERE x.flow_id = f1),
    'an author demoted to agent still got their flow');
  -- An author who is gone, or a viewer: the lowest-id live owner/admin.
  n := n + 1; failed := failed || pg_temp.mf_ok(
    (SELECT bool_and(x.assignee = u_admin) FROM agent_flow_failure_flows(a_acct, now(), 1, 500) x
      WHERE x.flow_id IN (f4, f5)),
    'f4 and f5 are not the lowest-id admin''s');
  UPDATE profiles SET deactivated_at = now() WHERE user_id = u_admin;
  n := n + 1; failed := failed || pg_temp.mf_ok(
    (SELECT bool_and(x.assignee = u_owner) FROM agent_flow_failure_flows(a_acct, now(), 1, 500) x
      WHERE x.flow_id IN (f1, f4, f5)),
    'with the admin deactivated f1, f4 and f5 are not the owner''s');
  UPDATE profiles SET deactivated_at = NULL WHERE user_id = u_admin;
  r := pg_temp.mf_flows(b_acct);
  n := n + 1; failed := failed || pg_temp.mf_ok(r = fb::text,
    'workspace B was not answered just its own flow (' || r || ')');
  r := pg_temp.mf_flows(a_acct, 2);
  n := n + 1; failed := failed || pg_temp.mf_ok(r = f1::text,
    'at a minimum of 2 only f1 should be answered (' || r || ')');
  n := n + 1; failed := failed || pg_temp.mf_ok(
    (SELECT x.flow_id FROM agent_flow_failure_flows(a_acct, now(), 1, 1) x) = f1,
    'the limit did not take the oldest failure first');
  r := pg_temp.mf_try(NULL, NULL, format(
    'SELECT count(*)::text FROM public.agent_flow_failure_flows(%L, NULL, 1, 500)', a_acct));
  n := n + 1; failed := failed || pg_temp.mf_ok(r = '0', 'no clock still answered flows (' || r || ')');

  -- An open proposal hides the flow; decided, only the failures after it
  -- count; one made after every failure leaves none.
  r := pg_temp.mf_propose(a_acct, 'flow_failures', 'flow_failure_task',
         jsonb_build_object('flowId', f1, 'since', to_char(date_trunc('milliseconds', t_old) AT TIME ZONE 'UTC',
                                                           'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
         'flow', f1, u_agent);
  n := n + 1; failed := failed || pg_temp.mf_ok(r ~ '^[0-9a-f-]{36}$', 'a flow proposal was refused (' || r || ')');
  p1 := CASE WHEN r ~ '^[0-9a-f-]{36}$' THEN r::uuid END;
  r := pg_temp.mf_flows(a_acct);
  n := n + 1; failed := failed || pg_temp.mf_ok(r = pg_temp.mf_ids(ARRAY[f4, f5]),
    'an open flow_failures proposal did not hide f1 (' || r || ')');
  -- Decided now: the failure at t_new ended between the proposal's
  -- creation (a day ago) and its decision, so the task counted it and it
  -- is not proposed again.
  UPDATE agent_proposals SET status = 'rejected', decided_at = now(), decided_by = u_agent,
         created_at = now() - interval '1 day', expires_at = now() + interval '1 day'
   WHERE id = p1;
  r := pg_temp.mf_flows(a_acct);
  n := n + 1; failed := failed || pg_temp.mf_ok(r = pg_temp.mf_ids(ARRAY[f4, f5]),
    'a failure between a proposal''s creation and its decision was counted again (' || r || ')');
  -- Decided after the later failure: still nothing new.
  UPDATE agent_proposals SET decided_at = now() - interval '6 hours' WHERE id = p1;
  r := pg_temp.mf_flows(a_acct);
  n := n + 1; failed := failed || pg_temp.mf_ok(r = pg_temp.mf_ids(ARRAY[f4, f5]),
    'f1 was answered with no failure since its decision (' || r || ')');
  -- A failure after the decision counts, and only it.
  INSERT INTO flow_runs (flow_id, user_id, account_id, status, current_node_key, started_at, ended_at, end_reason)
  VALUES (f1, u_agent, a_acct, 'failed', 'ask', now() - interval '2 hours', now() - interval '1 hour', 'error');
  n := n + 1; failed := failed || pg_temp.mf_ok(
    (SELECT x.failed_runs = 1 AND x.since = date_trunc('milliseconds', now() - interval '1 hour')
       FROM agent_flow_failure_flows(a_acct, now(), 1, 500) x WHERE x.flow_id = f1),
    'a failure after the decision was not counted alone');
  -- Approved and run after that failure (executed_at later): it was in
  -- that task's count, so nothing new again.
  UPDATE agent_proposals SET status = 'executed', executed_at = now() - interval '30 minutes' WHERE id = p1;
  r := pg_temp.mf_flows(a_acct);
  n := n + 1; failed := failed || pg_temp.mf_ok(r = pg_temp.mf_ids(ARRAY[f4, f5]),
    'a failure before the proposal ran was counted again (' || r || ')');

  -- ---------- 4. grants ----------
  r := pg_temp.mf_try('authenticated', u_owner, format(
    'SELECT count(*)::text FROM public.agent_meeting_task_items(%L, now(), 500)', a_acct));
  n := n + 1; failed := failed || pg_temp.mf_ok(r LIKE 'ERROR 42501%', 'a signed-in person read the meeting items (' || r || ')');
  r := pg_temp.mf_try('authenticated', u_owner, format(
    'SELECT count(*)::text FROM public.agent_flow_failure_flows(%L, now(), 1, 500)', a_acct));
  n := n + 1; failed := failed || pg_temp.mf_ok(r LIKE 'ERROR 42501%', 'a signed-in person read the failed flows (' || r || ')');
  r := pg_temp.mf_try('service_role', NULL, format(
    'SELECT count(*)::text FROM public.agent_meeting_task_items(%L, now(), 500)', a_acct));
  n := n + 1; failed := failed || pg_temp.mf_ok(r ~ '^[1-9][0-9]*$', 'the service role could not read the meeting items (' || r || ')');
  r := pg_temp.mf_try('service_role', NULL, format(
    'SELECT count(*)::text FROM public.agent_flow_failure_flows(%L, now(), 1, 500)', a_acct));
  n := n + 1; failed := failed || pg_temp.mf_ok(r ~ '^[1-9][0-9]*$', 'the service role could not read the failed flows (' || r || ')');
  n := n + 1; failed := failed || pg_temp.mf_ok(
    NOT has_function_privilege('anon', 'public.agent_meeting_task_items(uuid, timestamptz, integer)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.agent_meeting_task_items(uuid, timestamptz, integer)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.agent_meeting_task_items(uuid, timestamptz, integer)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.agent_flow_failure_flows(uuid, timestamptz, integer, integer)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.agent_flow_failure_flows(uuid, timestamptz, integer, integer)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.agent_flow_failure_flows(uuid, timestamptz, integer, integer)', 'EXECUTE'),
    'grants: the two functions are not service-role only');
  -- What proposals.ts reads for these agents, as the service role.
  FOREACH r IN ARRAY ARRAY['notetaker_sessions', 'flows', 'profiles'] LOOP
    n := n + 1; failed := failed || pg_temp.mf_ok(
      pg_temp.mf_try('service_role', NULL, format(
        'SELECT count(*)::text FROM (SELECT 1 FROM public.%I LIMIT 1) x', r)) IN ('0', '1'),
      'the service role cannot read ' || r);
  END LOOP;

  -- Undo every fixture; `failed` and `n` survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZT452', MESSAGE = 'verify-meeting-flow-agents rollback';
  EXCEPTION WHEN SQLSTATE 'ZT452' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'meeting and flow agents verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'meeting and flow agents verification passed (% checks)', n;
END
$verify$;
