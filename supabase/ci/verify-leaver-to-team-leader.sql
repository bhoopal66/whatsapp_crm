-- Behavioural regression suite for migration 446 (a leaver's team leader
-- takes over).
--
-- The last team is remembered however somebody leaves it: a deactivation,
-- a removal, an edit, the team being deleted (never an older team then);
-- deleting a login or a workspace still works.
-- Their leader is whoever leads that team now, else who led it then, only
-- with a live login and never themselves. The cases of an agent without a
-- live staff login stay their leader's in every list and check (case_role,
-- the case list, the bank workspaces, overdue tasks, the submission
-- group) and for the agents that ask a leader about a case, nobody
-- else's, and a live agent's follow their own team alone.
-- The Returned to RO banner shows them to that leader with the agent's
-- name, and the settings card counts them for them. Who takes over the
-- chats is an owner's or admin's question, and the answer is somebody
-- member_handover accepts, for every pair of departments.
--
-- ONE statement, as verify-returned-cases-banner.sql: the fixtures
-- (tl446-) are rolled back by a sentinel exception. A writing call's
-- effect is read in a later statement.

DO $verify$
DECLARE
  u_own  UUID := '00000000-0000-4000-8000-000000446001';
  u_adm  UUID := '00000000-0000-4000-8000-000000446002';
  u_l1   UUID := '00000000-0000-4000-8000-000000446003';  -- leads team 1, one case of their own
  u_l2   UUID := '00000000-0000-4000-8000-000000446004';  -- leads team 2
  u_x    UUID := '00000000-0000-4000-8000-000000446005';  -- team 1, deactivated
  u_rm   UUID := '00000000-0000-4000-8000-000000446006';  -- team 1, removed
  u_vw   UUID := '00000000-0000-4000-8000-000000446007';  -- team 1, off it, a viewer now
  u_mv   UUID := '00000000-0000-4000-8000-000000446008';  -- team 1, moved to team 2
  u_off  UUID := '00000000-0000-4000-8000-000000446009';  -- team 1, off it, still an agent
  u_in   UUID := '00000000-0000-4000-8000-000000446010';  -- stays in team 1
  u_lone UUID := '00000000-0000-4000-8000-000000446011';  -- never had a team, deactivated
  u_t3   UUID := '00000000-0000-4000-8000-000000446012';  -- team 3, which is deleted
  u_del  UUID := '00000000-0000-4000-8000-000000446013';  -- team 2, their login is deleted
  u_b    UUID := '00000000-0000-4000-8000-000000446014';  -- owner of workspace B
  u_bag  UUID := '00000000-0000-4000-8000-000000446015';  -- in a team of B
  a      UUID;
  b      UUID;
  t1     UUID;
  t2     UUID;
  t3     UUID;
  tb     UUID;
  ws     UUID;
  ct     UUID;
  ch     UUID;
  r      TEXT;
  r2     TEXT;
  x      RECORD;
  n      INT := 0;
  failed TEXT[] := '{}';
BEGIN
  BEGIN
  -- Run a statement as p_role signed in as p_uid: a SELECT's value,
  -- 'null', or 'ERROR <sqlstate>: <message>'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.tl_try(p_role text, p_uid uuid, p_sql text)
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
    CREATE FUNCTION pg_temp.tl_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  -- The name a fixture person has: their email's, without the prefix.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.tl_name(p uuid)
    RETURNS text LANGUAGE sql AS $body$ SELECT split_part(substr(email, 7), '@', 1) FROM auth.users WHERE id = p $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.tl_case(p_acct uuid, p_agent uuid, p_since interval)
    RETURNS void LANGUAGE plpgsql AS $body$
    DECLARE g uuid; ct uuid; ch uuid; c uuid; nm text := pg_temp.tl_name(p_agent);
    BEGIN
      SELECT id INTO ct FROM public.contacts WHERE account_id = p_acct AND name = 'tl446';
      SELECT id INTO ch FROM public.whatsapp_config WHERE account_id = p_acct AND phone_number_id LIKE 'TL446-%';
      INSERT INTO public.submission_groups (account_id, submission_ref, contact_id, channel_id, subject, customer_name,
                                            submission_status, submission_status_at, created_at)
      VALUES (p_acct, 'TL446-' || nm, ct, ch, 'tl446', 'of ' || nm, 'Returned to RO', now() - p_since, now() - interval '40 days')
      RETURNING id INTO g;
      INSERT INTO public.cases (account_id, group_id, agent_id, contact_id, bank_code, stage)
      VALUES (p_acct, g, p_agent, ct, 'T1', 'Submitted') RETURNING id INTO c;
      INSERT INTO public.case_tasks (account_id, case_id, template_key, title, owner_id, due_at)
      VALUES (p_acct, c, 'tl446', 'tl446 ' || nm, p_agent, now() - interval '1 day');
    END $body$
  $fn$;
  -- Whose cases a person reads as their team leader, by each of the ways
  -- there is. They must all say the same.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.tl_led(p_acct uuid, p_user uuid, p_how text)
    RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce(string_agg(nm, ',' ORDER BY nm), 'none') FROM (
        SELECT pg_temp.tl_name(c.agent_id) AS nm FROM public.cases c
         WHERE c.account_id = p_acct AND c.agent_id <> p_user AND CASE p_how
           WHEN 'role' THEN public.case_role(c.id, p_user) = 'team_lead'
           WHEN 'list' THEN c.id IN (SELECT i.case_id FROM public.case_inbox(p_user, p_acct, '{}'::jsonb, now(), 50, NULL) i)
           WHEN 'bank' THEN c.agent_id = ANY ((SELECT v.team_agents FROM public.bank_ws_viewer(p_acct, p_user) v)::uuid[])
           WHEN 'task' THEN c.id IN (SELECT o.case_id FROM public.case_task_overdue(p_user, p_acct, now()) o)
           WHEN 'group' THEN public.sg_leads_group_agent(c.group_id, p_user) END) s
    $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_own, 'tl446-own@example.invalid'), (u_adm, 'tl446-adm@example.invalid'), (u_l1, 'tl446-l1@example.invalid'),
    (u_l2, 'tl446-l2@example.invalid'), (u_x, 'tl446-x@example.invalid'), (u_rm, 'tl446-rm@example.invalid'),
    (u_vw, 'tl446-vw@example.invalid'), (u_mv, 'tl446-mv@example.invalid'), (u_off, 'tl446-off@example.invalid'),
    (u_in, 'tl446-in@example.invalid'), (u_lone, 'tl446-lone@example.invalid'), (u_t3, 'tl446-t3@example.invalid'),
    (u_del, 'tl446-del@example.invalid'), (u_b, 'tl446-b@example.invalid'), (u_bag, 'tl446-bag@example.invalid');
  INSERT INTO public.accounts (name, owner_user_id) VALUES ('tl446-a', u_own) RETURNING id INTO a;
  INSERT INTO public.accounts (name, owner_user_id) VALUES ('tl446-b', u_b) RETURNING id INTO b;
  UPDATE public.profiles SET account_id = a, account_role = 'owner' WHERE user_id = u_own;
  UPDATE public.profiles SET account_id = a, account_role = 'admin' WHERE user_id = u_adm;
  UPDATE public.profiles SET account_id = a, account_role = 'team_leader' WHERE user_id IN (u_l1, u_l2);
  UPDATE public.profiles SET account_id = a, account_role = 'agent'
   WHERE user_id IN (u_x, u_rm, u_vw, u_mv, u_off, u_in, u_lone, u_t3, u_del);
  UPDATE public.profiles SET account_id = b, account_role = 'owner' WHERE user_id = u_b;
  UPDATE public.profiles SET account_id = b, account_role = 'agent' WHERE user_id = u_bag;
  UPDATE public.profiles p SET full_name = pg_temp.tl_name(p.user_id) WHERE p.account_id IN (a, b);
  INSERT INTO public.teams (account_id, name, leader_user_id) VALUES (a, 'tl446-1', u_l1) RETURNING id INTO t1;
  INSERT INTO public.teams (account_id, name, leader_user_id) VALUES (a, 'tl446-2', u_l2) RETURNING id INTO t2;
  INSERT INTO public.teams (account_id, name, leader_user_id) VALUES (a, 'tl446-3', u_l1) RETURNING id INTO t3;
  INSERT INTO public.teams (account_id, name, leader_user_id) VALUES (b, 'tl446-b', u_b) RETURNING id INTO tb;
  INSERT INTO public.team_members (team_id, user_id, account_id) VALUES
    (t1, u_x, a), (t1, u_rm, a), (t1, u_vw, a), (t1, u_mv, a), (t1, u_off, a), (t1, u_in, a), (t2, u_del, a), (t3, u_t3, a),
    (tb, u_bag, b);
  INSERT INTO public.case_banks (account_id, code, name) VALUES (a, 'T1', 'Bank One') ON CONFLICT DO NOTHING;
  INSERT INTO public.whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_own, a, 'whapi', 'TL446-A', 'x', 'connected', true) RETURNING id INTO ch;
  INSERT INTO public.contacts (account_id, user_id, phone, name) VALUES (a, u_own, '971500446001', 'tl446') RETURNING id INTO ct;
  PERFORM pg_temp.tl_case(a, u_x, interval '9 days');
  PERFORM pg_temp.tl_case(a, u_rm, interval '8 days');
  PERFORM pg_temp.tl_case(a, u_vw, interval '7 days');
  PERFORM pg_temp.tl_case(a, u_mv, interval '6 days');
  PERFORM pg_temp.tl_case(a, u_off, interval '5 days');
  PERFORM pg_temp.tl_case(a, u_in, interval '4 days');
  PERFORM pg_temp.tl_case(a, u_lone, interval '3 days');
  PERFORM pg_temp.tl_case(a, u_l1, interval '2 days');

  -- ---------- 1. before anybody leaves ----------
  n := n + 1; failed := failed || pg_temp.tl_ok((SELECT count(*) FROM public.member_last_teams WHERE account_id = a) = 0,
    'a team was remembered before anybody left one');
  r := pg_temp.tl_led(a, u_l1, 'role');
  n := n + 1; failed := failed || pg_temp.tl_ok(r = 'in,mv,off,rm,vw,x', 'the leader''s team before (' || r || ')');

  -- ---------- 2. every way out of a team is remembered ----------
  r := pg_temp.tl_try('authenticated', u_adm, format('SELECT public.set_member_active(%L, false)', u_x));
  r2 := pg_temp.tl_try('authenticated', u_adm, format('SELECT public.remove_account_member(%L)', u_rm));
  n := n + 1; failed := failed || pg_temp.tl_ok(r NOT LIKE 'ERROR%' AND r2 NOT LIKE 'ERROR%',
    'somebody could not be deactivated or removed (' || r || ', ' || r2 || ')');
  r := pg_temp.tl_try('authenticated', u_adm, format('SELECT public.set_team_members(%L, %L::uuid[])', t1, ARRAY[u_in]));
  r2 := pg_temp.tl_try('authenticated', u_adm, format('SELECT public.set_team_members(%L, %L::uuid[])', t2, ARRAY[u_mv, u_del]));
  n := n + 1; failed := failed || pg_temp.tl_ok(r NOT LIKE 'ERROR%' AND r2 NOT LIKE 'ERROR%',
    'a team could not be edited (' || r || ', ' || r2 || ')');
  UPDATE public.profiles SET account_role = 'viewer' WHERE user_id = u_vw;
  UPDATE public.profiles SET deactivated_at = now() WHERE user_id = u_lone;
  SELECT string_agg(pg_temp.tl_name(l.user_id), ',' ORDER BY pg_temp.tl_name(l.user_id)) INTO r
    FROM public.member_last_teams l WHERE l.account_id = a AND l.team_id = t1 AND l.leader_user_id = u_l1;
  n := n + 1; failed := failed || pg_temp.tl_ok(r = 'mv,off,rm,vw,x'
    AND (SELECT count(*) FROM public.member_last_teams WHERE account_id = a) = 5, 'who left team 1 (' || coalesce(r, 'nobody') || ')');

  -- ---------- 3. whose cases a leader has ----------
  FOREACH r2 IN ARRAY ARRAY['role', 'list', 'bank', 'task', 'group'] LOOP
    r := pg_temp.tl_led(a, u_l1, r2);
    n := n + 1; failed := failed || pg_temp.tl_ok(r = 'in,rm,vw,x', 'the old leader''s cases by ' || r2 || ' (' || r || ')');
    r := pg_temp.tl_led(a, u_l2, r2);
    n := n + 1; failed := failed || pg_temp.tl_ok(r = 'mv', 'the other leader''s cases by ' || r2 || ' (' || r || ')');
  END LOOP;
  -- Whom the case agents ask, and who checks a change: the same leader.
  FOREACH r2 IN ARRAY ARRAY['private.cwa_leader_of(c.account_id, c.agent_id)', 'public.change_check_checker(c.id, NULL)'] LOOP
    EXECUTE format($q$SELECT string_agg(pg_temp.tl_name(c.agent_id) || ':' || coalesce(pg_temp.tl_name(%s), '-'), ','
                                        ORDER BY pg_temp.tl_name(c.agent_id)) FROM public.cases c WHERE c.account_id = $1$q$, r2) INTO r USING a;
    n := n + 1; failed := failed || pg_temp.tl_ok(r = 'in:l1,l1:-,lone:-,mv:l2,off:-,rm:l1,vw:l1,x:l1', r2 || ' (' || r || ')');
  END LOOP;
  r := pg_temp.tl_try('service_role', NULL, format('SELECT public.change_check_checker((SELECT id FROM public.cases WHERE account_id = %L AND agent_id = %L), NULL)', a, u_x));
  n := n + 1; failed := failed || pg_temp.tl_ok(r = u_l1::text, 'the app asks who checks a change (' || r || ')');
  SELECT string_agg(split_part(g.submission_ref, '-', 2), ',' ORDER BY g.submission_ref) INTO r
    FROM public.cases c JOIN public.submission_groups g ON g.id = c.group_id
   WHERE c.account_id = a AND pg_temp.tl_try('authenticated', u_l1, format('SELECT count(*) FROM public.cases WHERE id = %L', c.id)) = '1';
  n := n + 1; failed := failed || pg_temp.tl_ok(r = 'in,l1,rm,vw,x', 'what the old leader reads of the table (' || r || ')');
  INSERT INTO public.bank_workspaces (account_id, bank_code, created_by) VALUES (a, 'T1', u_own) RETURNING id INTO ws;
  r := (public.bank_ws_summary(ws, u_adm) #>> '{members,team_leads}') || ' ' || (public.bank_ws_summary(ws, u_l2) ->> 'my_role');
  n := n + 1; failed := failed || pg_temp.tl_ok(r = '1 team_lead', 'team leaders counted in the bank workspace (' || coalesce(r, 'null') || ')');
  -- With team 2 out of it, only a leaver's case makes leader 1 a member.
  UPDATE public.cases SET closed_at = now(), outcome = 'Withdrawn', stage = 'Closed'
   WHERE account_id = a AND agent_id IN (u_in, u_l1);
  r := (public.bank_ws_summary(ws, u_adm) #>> '{members,team_leads}') || ' ' || (public.bank_ws_summary(ws, u_l1) ->> 'my_role');
  n := n + 1; failed := failed || pg_temp.tl_ok(r = '2 team_lead', 'the old leader in the bank workspace (' || coalesce(r, 'null') || ')');
  UPDATE public.cases SET closed_at = NULL, outcome = NULL, stage = 'Submitted' WHERE account_id = a AND agent_id IN (u_in, u_l1);

  -- ---------- 4. the banner and its settings card ----------
  INSERT INTO public.staff_alert_returned (account_id, enabled) VALUES (a, true)
  ON CONFLICT (account_id) DO UPDATE SET enabled = true;
  FOR x IN SELECT * FROM (VALUES (u_l1, 'of x/x,of rm/rm,of vw/vw,of l1/-'), (u_l2, 'null'), (u_in, 'of in/-'),
                                 (u_off, 'of off/-'), (u_mv, 'of mv/-'), (u_own, 'null')) AS v(who, wants) LOOP
    r := pg_temp.tl_try('authenticated', x.who, $q$
      SELECT string_agg((e->>'company') || '/' || coalesce(e->>'agent', '-'), ',' ORDER BY ord)
        FROM jsonb_array_elements(public.returned_cases_banner()->'cases') WITH ORDINALITY AS c(e, ord)$q$);
    n := n + 1; failed := failed || pg_temp.tl_ok(r = x.wants, 'the banner of ' || pg_temp.tl_name(x.who) || ' (' || r || ')');
  END LOOP;
  r := pg_temp.tl_try('authenticated', u_adm, $q$
    SELECT string_agg((e->>'full_name') || ':' || (e->>'cases'), ',' ORDER BY e->>'full_name')
           || ' unseen ' || max(g.j->>'unseen')
      FROM (SELECT public.staff_alert_returned_get() AS j) g, jsonb_array_elements(g.j->'people') e$q$);
  n := n + 1; failed := failed || pg_temp.tl_ok(r = 'in:1,l1:4,mv:1,off:1 unseen 1', 'the settings card (' || r || ')');
  r := pg_temp.tl_try('service_role', NULL, format('SELECT public.case_reassign((SELECT id FROM public.cases WHERE account_id = %L AND agent_id = %L), %L, %L, %L)::text',
                                                   a, u_rm, u_l1, 'agent', u_in));
  SELECT count(*)::text INTO r2 FROM public.cases c WHERE c.account_id = a AND c.agent_id = u_in;
  n := n + 1; failed := failed || pg_temp.tl_ok(r2 = '2', 'the old leader could not hand such a case to their team (' || r || ')');

  -- ---------- 5. who the leader is ----------
  r := private.member_leader(a, u_x)::text;
  n := n + 1; failed := failed || pg_temp.tl_ok(r = u_l1::text, 'the leader of the last team');
  UPDATE public.teams SET leader_user_id = u_l2 WHERE id = t1;
  n := n + 1; failed := failed || pg_temp.tl_ok(private.member_leader(a, u_x) = u_l2, 'the one who leads that team now');
  UPDATE public.teams SET leader_user_id = NULL WHERE id = t1;
  n := n + 1; failed := failed || pg_temp.tl_ok(private.member_leader(a, u_x) = u_l1, 'nobody leads it now: the one who did then');
  UPDATE public.teams SET leader_user_id = u_l2 WHERE id = t1;
  UPDATE public.profiles SET account_role = 'agent' WHERE user_id = u_l2;
  n := n + 1; failed := failed || pg_temp.tl_ok(private.member_leader(a, u_x) = u_l1, 'a leader who became an agent was taken');
  UPDATE public.profiles SET account_role = 'team_leader' WHERE user_id = u_l2;
  UPDATE public.profiles SET deactivated_at = now() WHERE user_id = u_l1;
  UPDATE public.teams SET leader_user_id = NULL WHERE id = t1;
  n := n + 1; failed := failed || pg_temp.tl_ok(private.member_leader(a, u_x) IS NULL, 'a deactivated leader was taken');
  UPDATE public.profiles SET deactivated_at = NULL WHERE user_id = u_l1;
  UPDATE public.teams SET leader_user_id = u_l1 WHERE id = t1;
  n := n + 1; failed := failed || pg_temp.tl_ok(private.member_leader(a, u_mv) = u_l2 AND private.member_leader(a, u_in) = u_l1
    AND private.member_leader(a, u_lone) IS NULL AND private.member_leader(b, u_x) IS NULL, 'the leader of a team they are in, nobody, or of another workspace');
  INSERT INTO public.team_members (team_id, user_id, account_id) VALUES (t1, u_l1, a);
  n := n + 1; failed := failed || pg_temp.tl_ok(private.member_leader(a, u_l1) IS NULL, 'somebody is their own leader');
  r := public.case_role((SELECT id FROM public.cases WHERE account_id = a AND agent_id = u_l1), u_l1);
  n := n + 1; failed := failed || pg_temp.tl_ok(r = 'team_lead', 'a leader with a case of their own, in their own team (' || coalesce(r, 'null') || ')');
  DELETE FROM public.team_members WHERE user_id = u_l1;

  -- ---------- 6. who takes over the chats and customers ----------
  FOR x IN SELECT * FROM (VALUES
    (u_adm, u_x, u_l1::text, 'the old leader'), (u_own, u_in, u_l1::text, 'the leader of a live member'),
    (u_adm, u_mv, u_l2::text, 'the leader of the new team'), (u_adm, u_lone, 'null', 'somebody without a team'),
    (u_adm, u_l2, 'null', 'a team leader'), (u_l1, u_x, 'ERROR 42501%', 'asked by a team leader'),
    (u_in, u_x, 'ERROR 42501%', 'asked by an agent'), (u_x, u_in, 'ERROR 42501%', 'asked by a deactivated person'),
    (u_adm, u_bag, 'ERROR 42501%', 'about another workspace''s person'), (u_b, u_x, 'ERROR 42501%', 'asked from another workspace'),
    (u_adm, u_rm, 'ERROR%', 'about somebody removed')) AS v(caller, who, wants, label) LOOP
    r := pg_temp.tl_try('authenticated', x.caller, format('SELECT public.member_handover_leader(%L)', x.who));
    n := n + 1; failed := failed || pg_temp.tl_ok(r LIKE x.wants, 'who takes over, ' || x.label || ' (' || r || ')');
  END LOOP;
  -- It names somebody exactly when member_handover accepts them.
  FOR x IN SELECT d1.d AS d_from, d2.d AS d_to, rl.role
             FROM unnest(ARRAY['sales', 'hr', 'it', 'accounts']) d1(d), unnest(ARRAY['sales', 'hr', 'it', 'accounts']) d2(d),
                  unnest(ARRAY['team_leader', 'admin']) rl(role) LOOP
    UPDATE public.profiles SET department = x.d_from WHERE user_id = u_x;
    UPDATE public.profiles SET department = x.d_to, account_role = x.role::public.account_role_enum WHERE user_id = u_l1;
    r := pg_temp.tl_try('authenticated', u_own, format('SELECT public.member_handover_leader(%L)', u_x));
    r2 := pg_temp.tl_try('authenticated', u_own, format('SELECT public.member_handover(%L, %L, %L)', u_x, u_l1, '{chats,contacts}'));
    n := n + 1; failed := failed || pg_temp.tl_ok((r = u_l1::text) = (r2 NOT LIKE 'ERROR%') AND (r = 'null') = (r2 LIKE 'ERROR 22023%'),
      format('from %s to a %s in %s: %s, but the hand-over says %s', x.d_from, x.role, x.d_to, r, r2));
  END LOOP;
  UPDATE public.profiles SET department = 'sales' WHERE user_id IN (u_x, u_l1);
  UPDATE public.profiles SET account_role = 'team_leader' WHERE user_id = u_l1;
  INSERT INTO public.conversations (user_id, account_id, contact_id, assigned_agent_id) VALUES (u_own, a, ct, u_x);
  r := pg_temp.tl_try('authenticated', u_adm, format('SELECT public.member_handover(%L, public.member_handover_leader(%L), %L)', u_x, u_x, '{chats,contacts}'));
  SELECT pg_temp.tl_name(c.assigned_agent_id) || ',' || pg_temp.tl_name(k.user_id) INTO r2
    FROM public.conversations c JOIN public.contacts k ON k.id = c.contact_id WHERE c.account_id = a AND c.contact_id = ct;
  n := n + 1; failed := failed || pg_temp.tl_ok(r2 = 'l1,l1', 'the chat and its customer went to ' || coalesce(r2, 'nobody') || ' (' || r || ')');

  -- ---------- 7. deleting a team, a login or a workspace ----------
  -- Deactivating the leader above emptied the teams they led.
  UPDATE public.teams SET leader_user_id = u_l1 WHERE id = t3;
  DELETE FROM public.team_members WHERE user_id = u_t3;
  UPDATE public.teams SET leader_user_id = NULL WHERE id = t3;
  DELETE FROM public.teams WHERE id = t3;
  n := n + 1; failed := failed || pg_temp.tl_ok(private.member_leader(a, u_t3) = u_l1, 'a team nobody led any more was deleted: who led it when they left');
  UPDATE public.teams SET leader_user_id = u_adm WHERE id = t1;
  DELETE FROM public.teams WHERE id = t1;
  n := n + 1; failed := failed || pg_temp.tl_ok(private.member_leader(a, u_x) = u_adm, 'the team they had left was deleted: who led it at the end');
  DELETE FROM public.accounts WHERE owner_user_id = u_del;
  DELETE FROM auth.users WHERE id = u_del;
  n := n + 1; failed := failed || pg_temp.tl_ok(NOT EXISTS (SELECT 1 FROM public.member_last_teams WHERE user_id = u_del),
    'a deleted login was remembered');
  -- They left team 1 first, so a row of its leader is there.
  DELETE FROM public.teams WHERE id = t2;
  n := n + 1; failed := failed || pg_temp.tl_ok(private.member_leader(a, u_mv) = u_l2, 'their second team was deleted: not who led the first');
  DELETE FROM public.accounts WHERE id = b;
  n := n + 1; failed := failed || pg_temp.tl_ok(NOT EXISTS (SELECT 1 FROM public.member_last_teams WHERE account_id = b), 'a deleted workspace left a row');

  -- ---------- 8. one definition, and grants ----------
  SELECT string_agg(p.proname, ',') INTO r FROM pg_proc p
   WHERE p.pronamespace IN ('public'::regnamespace, 'private'::regnamespace)
     AND p.proname IN ('case_role', 'case_inbox', 'case_task_overdue', 'bank_ws_viewer', 'bank_ws_summary', 'sg_leads_group_agent',
                       'cwa_leader_of', 'agent_bank_pack_cases', 'change_check_checker')
     AND (p.prosrc ~ '\mteam_members\M' OR p.prosrc !~ 'private\.(case_agent_leaders|leads_case_agent)');
  n := n + 1; failed := failed || pg_temp.tl_ok(r IS NULL, 'asks who leads the agent in a way of its own: ' || coalesce(r, ''));
  n := n + 1; failed := failed || pg_temp.tl_ok(
    (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = 'public.member_last_teams'::regclass)
    AND NOT EXISTS (SELECT 1 FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) g(who)
                     WHERE has_table_privilege(g.who, 'public.member_last_teams', 'SELECT, INSERT, UPDATE, DELETE')
                        OR has_table_privilege(g.who, 'private.case_agent_leaders', 'SELECT')
                        OR has_function_privilege(g.who, 'private.member_leader(uuid,uuid)', 'EXECUTE')
                        OR has_function_privilege(g.who, 'private.leads_case_agent(uuid,uuid,uuid)', 'EXECUTE')
                        OR has_function_privilege(g.who, 'private.case_banner_viewer(uuid,uuid)', 'EXECUTE')
                        OR has_function_privilege(g.who, 'private.team_members_remember()', 'EXECUTE')
                        OR has_function_privilege(g.who, 'private.teams_remember()', 'EXECUTE')),
    'grants: the remembered teams are open');
  n := n + 1; failed := failed || pg_temp.tl_ok(has_function_privilege('authenticated', 'public.member_handover_leader(uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.member_handover_leader(uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.returned_cases_banner()', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.staff_alert_returned_get()', 'EXECUTE'), 'grants: a function is open to the wrong role');

  -- Undo every fixture; failed and n survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZR446', MESSAGE = 'verify-leaver-to-team-leader rollback';
  EXCEPTION WHEN SQLSTATE 'ZR446' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'Leaver to team leader verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'Leaver to team leader verification passed (% checks)', n;
END
$verify$;
