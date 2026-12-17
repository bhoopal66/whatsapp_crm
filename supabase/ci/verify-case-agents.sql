-- Behavioural regression suite for the case agents (431).
--
-- Switches: agent_keys() and agent_settings_agent_check list the same
-- agents; a missing row is on and an unknown key is off
-- (agent_enabled); agent_set_enabled lets an owner or admin of the
-- ACTIVE workspace switch an agent off and on, never another
-- workspace's row, and refuses a team leader, an agent, a bank guest,
-- anon, an unknown key and a NULL flag; no client writes the table;
-- members of the workspace read its rows, a bank guest and another
-- workspace read none. case_task_create_titled (service role only)
-- creates an open task with its own title as a case writer, owned by
-- the case's agent (by the actor once the agent is deactivated) and
-- logged, and refuses someone who cannot write the
-- case, a bad title, an infinite due date, a closed case and a case with
-- a withdrawal request in a live state (a settled one does not refuse).
-- case_live_withdrawals (434, service role only) answers a case of the
-- given workspace while its withdrawal request is live, and 429's table
-- stays closed to the service role; the service role can read every
-- table the agents' runner reads directly (runner.test.ts compares the
-- list with runner.ts).
-- agent_sla_risk_timers (service role only) answers a running timer of
-- the given workspace with time left under the share of its budget, and
-- not one with more time left, a stopped one, another workspace's, or a
-- share outside (0, 1). agent_proposals_one_open refuses a second open
-- proposal of the same action on a case (23505) and lets a settled one
-- be proposed again.
--
-- ONE statement, as verify-agent-work.sql: the fixtures (ca431-) are
-- rolled back by a sentinel exception and the collected results
-- survive. A writing call's result is taken first and its effect read in
-- a later statement.

DO $verify$
DECLARE
  u_aown   UUID := '00000000-0000-4000-8000-000000431001';
  u_aadm   UUID := '00000000-0000-4000-8000-000000431002';
  u_alead  UUID := '00000000-0000-4000-8000-000000431003';
  u_amk    UUID := '00000000-0000-4000-8000-000000431004';
  u_aoth   UUID := '00000000-0000-4000-8000-000000431005';
  u_aguest UUID := '00000000-0000-4000-8000-000000431006';
  u_bown   UUID := '00000000-0000-4000-8000-000000431007';
  a_acct   UUID;
  b_acct   UUID;
  w1       UUID;
  ct       UUID;
  grp      UUID;
  k        UUID;
  t1       UUID;
  t2       UUID;
  w2       UUID;
  p1       UUID;
  r        TEXT;
  t        TEXT;
  n        INT := 0;
  failed   TEXT[] := '{}';
BEGIN
  BEGIN
  -- Run a statement as p_role (NULL: as the current user) signed in as
  -- p_uid: a SELECT's value, 'ok', or 'ERROR <sqlstate>: <message>'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ca_try(p_role text, p_uid uuid, p_sql text)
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
    CREATE FUNCTION pg_temp.ca_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_aown, 'ca431-aown@example.invalid'), (u_aadm, 'ca431-aadm@example.invalid'),
    (u_alead, 'ca431-alead@example.invalid'), (u_amk, 'ca431-amk@example.invalid'),
    (u_aoth, 'ca431-aoth@example.invalid'), (u_aguest, 'ca431-aguest@example.invalid'),
    (u_bown, 'ca431-bown@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_aown;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_bown;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision two accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'admin' WHERE user_id = u_aadm;
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id = u_alead;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_amk, u_aoth);
  UPDATE profiles SET account_id = a_acct, account_role = 'bank_guest', bank_code = 'ENBD' WHERE user_id = u_aguest;
  DELETE FROM public.agent_settings WHERE account_id IN (a_acct, b_acct);
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_aown, a_acct, 'whapi', 'CA431-A1', 'x', 'connected', true) RETURNING id INTO w1;
  INSERT INTO contacts (account_id, user_id, phone, name)
  VALUES (a_acct, u_amk, '971500431001', 'CA431 1') RETURNING id INTO ct;
  SET CONSTRAINTS ALL IMMEDIATE;
  grp := (SELECT x.group_id FROM sg_open(a_acct, 'CA431-1', ct, w1, 'case 1', NULL,
            jsonb_build_array(jsonb_build_object('user_id', u_amk, 'label', 'agent')), NULL) x);
  k := (SELECT x.case_id FROM case_open(grp, 'ENBD', NULL, 'Card', NULL, NULL) x);
  IF k IS NULL OR NOT EXISTS (SELECT 1 FROM cases WHERE id = k AND agent_id = u_amk) THEN
    RAISE EXCEPTION 'fixture: the case was not opened with the maker as its agent';
  END IF;

  -- ---------- 1. the keys, twice ----------
  r := array_to_string(agent_keys(), ',');
  -- 433, 436 and 452 add theirs (the stack is replayed whole before this runs).
  n := n + 1; failed := failed || pg_temp.ca_ok(r = 'bank_pack,deal_room_summary,flow_failures,meeting_tasks,missing_docs,sla_risk',
    'agent_keys() is not the expected list: ' || r);
  n := n + 1; failed := failed || pg_temp.ca_ok(
    (SELECT array_agg(m[1] ORDER BY o)
       FROM regexp_matches(
              (SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c
                WHERE c.conname = 'agent_settings_agent_check'
                  AND c.conrelid = 'public.agent_settings'::regclass),
              '''([a-z_]+)''', 'g') WITH ORDINALITY AS x(m, o)) = agent_keys(),
    'agent_settings_agent_check does not list agent_keys()');

  -- ---------- 2. a missing row is on, an unknown key off ----------
  n := n + 1; failed := failed || pg_temp.ca_ok(
    agent_enabled(a_acct, 'missing_docs') AND agent_enabled(a_acct, 'sla_risk')
    AND NOT agent_enabled(a_acct, 'no_such_agent') AND NOT agent_enabled(a_acct, NULL),
    'with no row an agent is not on, or an unknown key is on');

  -- ---------- 3. switching: who, and where ----------
  r := pg_temp.ca_try('authenticated', u_aadm, 'SELECT public.agent_set_enabled(''missing_docs'', false)');
  n := n + 1; failed := failed || pg_temp.ca_ok(r::jsonb ->> 'enabled' = 'false', 'admin of A could not switch off (' || r || ')');
  n := n + 1; failed := failed || pg_temp.ca_ok(
    NOT agent_enabled(a_acct, 'missing_docs')
    AND agent_enabled(b_acct, 'missing_docs')
    AND agent_enabled(a_acct, 'sla_risk')
    AND (SELECT set_by FROM agent_settings WHERE account_id = a_acct AND agent = 'missing_docs') = u_aadm,
    'after switching off: the switch, another workspace, another agent or set_by is wrong');
  r := pg_temp.ca_try('authenticated', u_aown, 'SELECT public.agent_set_enabled(''missing_docs'', true)');
  n := n + 1; failed := failed || pg_temp.ca_ok(r::jsonb ->> 'enabled' = 'true', 'owner of A could not switch on (' || r || ')');
  n := n + 1; failed := failed || pg_temp.ca_ok(agent_enabled(a_acct, 'missing_docs'), 'switching on did not take');
  r := pg_temp.ca_try('authenticated', u_amk, 'SELECT public.agent_set_enabled(''sla_risk'', false)');
  n := n + 1; failed := failed || pg_temp.ca_ok(r LIKE 'ERROR 42501%AGENT_SETTING_ROLE%', 'an agent of A switched (' || r || ')');
  r := pg_temp.ca_try('authenticated', u_alead, 'SELECT public.agent_set_enabled(''sla_risk'', false)');
  n := n + 1; failed := failed || pg_temp.ca_ok(r LIKE 'ERROR 42501%AGENT_SETTING_ROLE%', 'a team leader of A switched (' || r || ')');
  r := pg_temp.ca_try('authenticated', u_aguest, 'SELECT public.agent_set_enabled(''sla_risk'', false)');
  n := n + 1; failed := failed || pg_temp.ca_ok(r LIKE 'ERROR 42501%', 'a bank guest switched (' || r || ')');
  r := pg_temp.ca_try('anon', NULL, 'SELECT public.agent_set_enabled(''sla_risk'', false)');
  n := n + 1; failed := failed || pg_temp.ca_ok(r LIKE 'ERROR 42501%', 'anon switched (' || r || ')');
  r := pg_temp.ca_try('authenticated', u_aadm, 'SELECT public.agent_set_enabled(''no_such_agent'', false)');
  n := n + 1; failed := failed || pg_temp.ca_ok(r LIKE 'ERROR 22023%AGENT_SETTING_INVALID%', 'an unknown key was taken (' || r || ')');
  r := pg_temp.ca_try('authenticated', u_aadm, 'SELECT public.agent_set_enabled(''sla_risk'', NULL)');
  n := n + 1; failed := failed || pg_temp.ca_ok(r LIKE 'ERROR 22023%', 'a NULL flag was taken (' || r || ')');
  n := n + 1; failed := failed || pg_temp.ca_ok(agent_enabled(a_acct, 'sla_risk'), 'a refused call moved the switch');
  -- The owner of B writes B's row, never A's.
  r := pg_temp.ca_try('authenticated', u_bown, 'SELECT public.agent_set_enabled(''sla_risk'', false)');
  n := n + 1; failed := failed || pg_temp.ca_ok(r::jsonb ->> 'enabled' = 'false', 'owner of B could not switch off (' || r || ')');
  n := n + 1; failed := failed || pg_temp.ca_ok(
    NOT agent_enabled(b_acct, 'sla_risk') AND agent_enabled(a_acct, 'sla_risk'),
    'the owner of B reached A, or B''s switch did not move');
  r := pg_temp.ca_try('authenticated', u_aadm, format(
    'INSERT INTO public.agent_settings (account_id, agent, enabled) VALUES (%L, ''sla_risk'', false)', a_acct));
  n := n + 1; failed := failed || pg_temp.ca_ok(r LIKE 'ERROR 42501%', 'a direct INSERT by an admin was not refused (' || r || ')');

  -- Who reads the switches.
  r := pg_temp.ca_try('authenticated', u_amk, format(
    'SELECT count(*)::text FROM public.agent_settings WHERE account_id = %L', a_acct));
  n := n + 1; failed := failed || pg_temp.ca_ok(r = '1', 'an agent of A cannot read A''s switches (' || r || ')');
  r := pg_temp.ca_try('authenticated', u_aguest, 'SELECT count(*)::text FROM public.agent_settings');
  n := n + 1; failed := failed || pg_temp.ca_ok(r = '0', 'a bank guest reads switches (' || r || ')');
  r := pg_temp.ca_try('authenticated', u_bown, format(
    'SELECT count(*)::text FROM public.agent_settings WHERE account_id = %L', a_acct));
  n := n + 1; failed := failed || pg_temp.ca_ok(r = '0', 'a member of B reads A''s switches (' || r || ')');

  -- ---------- 4. a task with its own title ----------
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT public.case_task_create_titled(%L, %L, ''Collect Passport copy'', %L::timestamptz)',
    k, u_amk, now() + interval '1 day'));
  n := n + 1; failed := failed || pg_temp.ca_ok(r ~ '^[0-9a-f-]{36}$', 'the service role could not create a titled task (' || r || ')');
  t1 := CASE WHEN r ~ '^[0-9a-f-]{36}$' THEN r::uuid END;
  n := n + 1; failed := failed || pg_temp.ca_ok(
    (SELECT t.title = 'Collect Passport copy' AND t.template_key = 'agent_task' AND t.status = 'open'
            AND t.owner_id = u_amk AND t.created_by = u_amk AND t.account_id = a_acct
            AND t.due_at > now()
       FROM case_tasks t WHERE t.id = t1),
    'the titled task is not open, owned by the case agent and created by the actor');
  n := n + 1; failed := failed || pg_temp.ca_ok(
    (SELECT count(*) = 1 AND bool_and(l.to_status = 'open' AND l.from_status IS NULL AND l.actor_id = u_amk)
       FROM case_task_status_log l WHERE l.task_id = t1),
    'the titled task''s creation was not logged once');
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT public.case_task_create_titled(%L, %L, ''Call the bank'')', k, u_amk));
  n := n + 1; failed := failed || pg_temp.ca_ok(r ~ '^[0-9a-f-]{36}$', 'a task without a due date was refused (' || r || ')');
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT public.case_task_create_titled(%L, %L, ''Call the bank'')', k, u_aoth));
  n := n + 1; failed := failed || pg_temp.ca_ok(r LIKE 'ERROR 42501%', 'someone who cannot write the case made a task (' || r || ')');
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT public.case_task_create_titled(%L, %L, ''x'')', gen_random_uuid(), u_amk));
  n := n + 1; failed := failed || pg_temp.ca_ok(r LIKE 'ERROR P0002%', 'a task on no case was not refused (' || r || ')');
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT public.case_task_create_titled(%L, %L, '''')', k, u_amk));
  n := n + 1; failed := failed || pg_temp.ca_ok(r LIKE 'ERROR 23514%', 'an empty title was taken (' || r || ')');
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT public.case_task_create_titled(%L, %L, '' padded'')', k, u_amk));
  n := n + 1; failed := failed || pg_temp.ca_ok(r LIKE 'ERROR 23514%', 'an untrimmed title was taken (' || r || ')');
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT public.case_task_create_titled(%L, %L, %L)', k, u_amk, repeat('x', 121)));
  n := n + 1; failed := failed || pg_temp.ca_ok(r LIKE 'ERROR 23514%', 'a 121-character title was taken (' || r || ')');
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT public.case_task_create_titled(%L, %L, %L)', k, u_amk, repeat('x', 120)));
  n := n + 1; failed := failed || pg_temp.ca_ok(r ~ '^[0-9a-f-]{36}$', 'a 120-character title was refused (' || r || ')');
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT public.case_task_create_titled(%L, %L, %L)', k, u_amk, E'two\nlines'));
  n := n + 1; failed := failed || pg_temp.ca_ok(r LIKE 'ERROR 23514%', 'a two-line title was taken (' || r || ')');
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT public.case_task_create_titled(%L, %L, ''x'', ''infinity''::timestamptz)', k, u_amk));
  n := n + 1; failed := failed || pg_temp.ca_ok(r LIKE 'ERROR 23514%', 'an infinite due date was taken (' || r || ')');
  r := pg_temp.ca_try('authenticated', u_amk, format(
    'SELECT public.case_task_create_titled(%L, %L, ''x'')', k, u_amk));
  n := n + 1; failed := failed || pg_temp.ca_ok(r LIKE 'ERROR 42501%', 'a signed-in person called case_task_create_titled (' || r || ')');
  n := n + 1; failed := failed || pg_temp.ca_ok(
    (SELECT count(*) FROM case_tasks WHERE case_id = k AND template_key = 'agent_task') = 3,
    'a refused call left a task behind');

  -- A withdrawal request in a live state: no new task; a settled one: fine.
  INSERT INTO case_withdrawal_requests (account_id, case_id, state, reason, requested_by)
  VALUES (a_acct, k, 'feedback', 'the customer withdraws', u_amk) RETURNING id INTO w2;
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT public.case_task_create_titled(%L, %L, ''During a withdrawal'')', k, u_amk));
  n := n + 1; failed := failed || pg_temp.ca_ok(r LIKE 'ERROR 23514%WITHDRAWAL_LIVE%',
    'a task was made on a case with a live withdrawal request (' || r || ')');
  -- 434: how the agents and the case Assistant learn of it.
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT string_agg(x.account_id || '' '' || x.case_id || '' '' || x.state, '','')
       FROM public.case_live_withdrawals(%L, ARRAY[%L]::uuid[]) x', a_acct, k));
  n := n + 1; failed := failed || pg_temp.ca_ok(r = a_acct || ' ' || k || ' feedback',
    'a live withdrawal request was not answered to the service role (' || r || ')');
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT (SELECT count(*) FROM public.case_live_withdrawals(%1$L, ARRAY[%2$L]::uuid[]))
          + (SELECT count(*) FROM public.case_live_withdrawals(%3$L, ARRAY[%1$L]::uuid[]))
          + (SELECT count(*) FROM public.case_live_withdrawals(%3$L, ''{}''))', b_acct, k, a_acct));
  n := n + 1; failed := failed || pg_temp.ca_ok(r = '0',
    'a withdrawal request was answered for another workspace or another case (' || r || ')');
  FOREACH t IN ARRAY ARRAY['authenticated', 'anon'] LOOP
    r := pg_temp.ca_try(t, u_aadm, format(
      'SELECT count(*)::text FROM public.case_live_withdrawals(%L, ARRAY[%L]::uuid[])', a_acct, k));
    n := n + 1; failed := failed || pg_temp.ca_ok(r LIKE 'ERROR 42501%',
      t || ' called case_live_withdrawals (' || r || ')');
  END LOOP;
  r := pg_temp.ca_try('service_role', NULL, 'SELECT count(*)::text FROM public.case_withdrawal_requests');
  n := n + 1; failed := failed || pg_temp.ca_ok(r LIKE 'ERROR 42501%',
    'the service role read case_withdrawal_requests directly (429 closes it) (' || r || ')');
  UPDATE case_withdrawal_requests SET state = 'cancelled' WHERE id = w2;
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT count(*)::text FROM public.case_live_withdrawals(%L, ARRAY[%L]::uuid[])', a_acct, k));
  n := n + 1; failed := failed || pg_temp.ca_ok(r = '0',
    'a cancelled withdrawal request still counts as live (' || r || ')');
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT public.case_task_create_titled(%L, %L, ''After a withdrawal'')', k, u_amk));
  n := n + 1; failed := failed || pg_temp.ca_ok(r ~ '^[0-9a-f-]{36}$',
    'a cancelled withdrawal request still refused a task (' || r || ')');
  -- The task stays: case_task_status_log keeps its history (append-only).

  -- ---------- 4b. one open proposal per action ----------
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT public.agent_proposal_create(%L, ''missing_docs'', ''case_task_create'', %L::jsonb, %L, ''case'', %L, %L, ''Docs are missing'', %L)',
    a_acct, jsonb_build_object('caseId', k, 'title', 'Collect Passport copy'), repeat('a', 64), k, k, u_amk));
  n := n + 1; failed := failed || pg_temp.ca_ok(r ~ '^[0-9a-f-]{36}$', 'the first proposal of an action was refused (' || r || ')');
  p1 := CASE WHEN r ~ '^[0-9a-f-]{36}$' THEN r::uuid END;
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT public.agent_proposal_create(%L, ''missing_docs'', ''case_task_create'', %L::jsonb, %L, ''case'', %L, %L, ''Docs are missing'', %L)',
    a_acct, jsonb_build_object('caseId', k, 'title', 'Collect Passport copy'), repeat('a', 64), k, k, u_amk));
  n := n + 1; failed := failed || pg_temp.ca_ok(r LIKE 'ERROR 23505%agent_proposals_one_open%',
    'a second open proposal of the same action was taken (' || r || ')');
  -- Another agent, another action, another workspace's hash: not the same.
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT public.agent_proposal_create(%L, ''sla_risk'', ''case_task_create'', %L::jsonb, %L, ''case'', %L, %L, ''Docs are missing'', %L)',
    a_acct, jsonb_build_object('caseId', k, 'title', 'Collect Passport copy'), repeat('a', 64), k, k, u_amk));
  n := n + 1; failed := failed || pg_temp.ca_ok(r ~ '^[0-9a-f-]{36}$', 'another agent''s proposal of the same action was refused (' || r || ')');
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT public.agent_proposal_create(%L, ''missing_docs'', ''case_task_create'', %L::jsonb, %L, ''case'', %L, %L, ''Docs are missing'', %L)',
    a_acct, jsonb_build_object('caseId', k, 'title', 'Collect Salary letter'), repeat('b', 64), k, k, u_amk));
  n := n + 1; failed := failed || pg_temp.ca_ok(r ~ '^[0-9a-f-]{36}$', 'another action of the same agent was refused (' || r || ')');
  -- A settled proposal no longer holds the action.
  UPDATE agent_proposals SET status = 'expired' WHERE id = p1;
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT public.agent_proposal_create(%L, ''missing_docs'', ''case_task_create'', %L::jsonb, %L, ''case'', %L, %L, ''Docs are missing'', %L)',
    a_acct, jsonb_build_object('caseId', k, 'title', 'Collect Passport copy'), repeat('a', 64), k, k, u_amk));
  n := n + 1; failed := failed || pg_temp.ca_ok(r ~ '^[0-9a-f-]{36}$', 'an action could not be proposed again after the first expired (' || r || ')');

  -- ---------- 5. SLA timers at risk ----------
  DELETE FROM case_sla_timers WHERE case_id = k;
  -- 100 hours of budget, 20 left: at risk under a quarter.
  INSERT INTO case_sla_timers (case_id, account_id, timer, stage, started_at, due_soon_at, due_at, stopped_at, state)
  VALUES (k, a_acct, 'customer_reply', 'Submitted', now() - interval '80 hours', now() - interval '1 hour',
          now() + interval '20 hours', NULL, 'due_soon'),
  -- 40 hours of budget, 30 left: not yet.
         (k, a_acct, 'bank_response', 'Submitted', now() - interval '10 hours', now() + interval '20 hours',
          now() + interval '30 hours', NULL, 'on_track'),
  -- Stopped: never.
         (k, a_acct, 'document_chase', 'Submitted', now() - interval '99 hours', now() - interval '2 hours',
          now() + interval '1 hour', now() - interval '1 hour', NULL);
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT string_agg(x.timer, '','') FROM public.agent_sla_risk_timers(%L, now(), 0.25, 500) x WHERE x.case_id = %L', a_acct, k));
  n := n + 1; failed := failed || pg_temp.ca_ok(r = 'customer_reply', 'the timers at risk are not just customer_reply (' || r || ')');
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT string_agg(x.timer, '','' ORDER BY x.timer) FROM public.agent_sla_risk_timers(%L, now(), 0.8, 500) x WHERE x.case_id = %L', a_acct, k));
  n := n + 1; failed := failed || pg_temp.ca_ok(r = 'bank_response,customer_reply', 'a wider share did not take both running timers (' || r || ')');
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT string_agg(x.timer, '','') FROM public.agent_sla_risk_timers(%L, now() + interval ''21 hours'', 0.25, 500) x WHERE x.case_id = %L', a_acct, k));
  -- customer_reply is out by then; bank_response has 9 of its 40 hours left.
  n := n + 1; failed := failed || pg_temp.ca_ok(r = 'bank_response', 'a timer already out was answered, or one at risk was not (' || r || ')');
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT (SELECT count(*) FROM public.agent_sla_risk_timers(%1$L, now(), 0, 500))
          + (SELECT count(*) FROM public.agent_sla_risk_timers(%1$L, now(), 1, 500))
          + (SELECT count(*) FROM public.agent_sla_risk_timers(%1$L, NULL, 0.25, 500))', a_acct));
  n := n + 1; failed := failed || pg_temp.ca_ok(r = '0', 'a share outside (0, 1) or no clock answered rows (' || r || ')');
  -- Another workspace's call never answers this workspace's timers.
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT count(*)::text FROM public.agent_sla_risk_timers(%L, now(), 0.8, 500)', b_acct));
  n := n + 1; failed := failed || pg_temp.ca_ok(r = '0', 'a workspace was answered another one''s timers (' || r || ')');
  -- The limit applies to the one workspace.
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT count(*)::text FROM public.agent_sla_risk_timers(%L, now(), 0.8, 1)', a_acct));
  n := n + 1; failed := failed || pg_temp.ca_ok(r = '1', 'the limit did not cap the workspace''s timers (' || r || ')');
  r := pg_temp.ca_try('authenticated', u_aadm, format('SELECT count(*)::text FROM public.agent_sla_risk_timers(%L, now(), 0.25, 500)', a_acct));
  n := n + 1; failed := failed || pg_temp.ca_ok(r LIKE 'ERROR 42501%', 'a signed-in person read the timers at risk (' || r || ')');

  -- ---------- 6. grants ----------
  n := n + 1; failed := failed || pg_temp.ca_ok(
    has_function_privilege('authenticated', 'public.agent_set_enabled(text, boolean)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.agent_set_enabled(text, boolean)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.agent_enabled(uuid, text)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.agent_enabled(uuid, text)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated',
      'public.case_task_create_titled(uuid, uuid, text, timestamptz, timestamptz)', 'EXECUTE')
    AND NOT has_function_privilege('anon',
      'public.case_task_create_titled(uuid, uuid, text, timestamptz, timestamptz)', 'EXECUTE')
    AND has_function_privilege('service_role',
      'public.case_task_create_titled(uuid, uuid, text, timestamptz, timestamptz)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.agent_sla_risk_timers(uuid, timestamptz, numeric, integer)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.agent_sla_risk_timers(uuid, timestamptz, numeric, integer)', 'EXECUTE')
    AND NOT has_table_privilege('authenticated', 'public.agent_settings', 'INSERT')
    AND NOT has_table_privilege('authenticated', 'public.agent_settings', 'UPDATE')
    AND NOT has_table_privilege('anon', 'public.agent_settings', 'SELECT')
    AND (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.agent_settings'::regclass),
    'grants: a client may write the switches or call a service-role function, anon may read, or RLS is off');

  -- ---------- 6a. what an agent run reads directly ----------
  -- As the service role, one row at most. A table it may not read stops
  -- the agent that needs it, in a real database only.
  FOREACH t IN ARRAY ARRAY['accounts', 'agent_proposals', 'case_doc_requirements',
    'case_document_files', 'case_documents', 'case_tasks', 'cases',
    'change_check_findings', 'deal_rooms', 'flows', 'notetaker_sessions',
    'profiles', 'tasks'] LOOP
    r := pg_temp.ca_try('service_role', NULL, format(
      'SELECT count(*)::text FROM (SELECT 1 FROM public.%I LIMIT 1) x', t));
    n := n + 1; failed := failed || pg_temp.ca_ok(r IN ('0', '1'),
      'the service role cannot read ' || t || ' (' || r || ')');
  END LOOP;

  -- ---------- 6b. the case's agent left: the actor owns the task ----------
  -- An agent deactivated after a proposal was made cannot write the case
  -- any more; the proposal went to the coordinator, and the person who
  -- approves it (here an admin) owns the task. Before 7, which then acts
  -- as the admin.
  r := pg_temp.ca_try(NULL, NULL, format(
    'UPDATE profiles SET deactivated_at = now() WHERE user_id = %L AND account_id = %L', u_amk, a_acct));
  n := n + 1; failed := failed || pg_temp.ca_ok(r = 'ok', 'the case agent could not be deactivated (' || r || ')');
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT public.case_task_create_titled(%L, %L, ''After the agent left'')', k, u_aadm));
  n := n + 1; failed := failed || pg_temp.ca_ok(r ~ '^[0-9a-f-]{36}$',
    'a task on a case whose agent left was refused (' || r || ')');
  t2 := CASE WHEN r ~ '^[0-9a-f-]{36}$' THEN r::uuid END;
  n := n + 1; failed := failed || pg_temp.ca_ok(
    coalesce((SELECT t.owner_id = u_aadm AND t.created_by = u_aadm FROM case_tasks t WHERE t.id = t2), false),
    'the task on a case whose agent left is not the approver''s');

  -- ---------- 7. a closed case takes no new task ----------
  -- Last: it closes the case. (Rolled back with every fixture.) The case's
  -- agent left in 6b, so the admin acts.
  r := pg_temp.ca_try(NULL, NULL, format(
    'UPDATE cases SET stage = ''Closed'', closed_at = now() WHERE id = %L', k));
  n := n + 1; failed := failed || pg_temp.ca_ok(r = 'ok', 'the fixture case could not be closed (' || r || ')');
  r := pg_temp.ca_try('service_role', NULL, format(
    'SELECT public.case_task_create_titled(%L, %L, ''On a closed case'')', k, u_aadm));
  n := n + 1; failed := failed || pg_temp.ca_ok(r LIKE 'ERROR 23514%CASE_CLOSED%', 'a task was made on a closed case (' || r || ')');

  -- Undo every fixture; `failed` and `n` survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZT431', MESSAGE = 'verify-case-agents rollback';
  EXCEPTION WHEN SQLSTATE 'ZT431' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'case agents verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'case agents verification passed (% checks)', n;
END
$verify$;
