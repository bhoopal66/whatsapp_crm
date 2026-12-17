-- Behavioural regression suite for migration 449 (who may see whom).
--
-- The product owner's rule (2026-12-17): an agent sees themselves, their
-- own team leader, the admins, HR and the coordinators, not the other
-- agents; a team leader those and their own team (a leaver of it too), not
-- the other leaders nor their people; HR, the coordinators, the admins and
-- whoever reviews all calls everybody; a bank guest is seen by the staff
-- and sees nobody. The saved rules of who messages whom decide it, so
-- whoever may be messaged is seen, but a rule never hides the admins, nor
-- a leader and their team from each other.
--
-- The tables that list people answer with those rows only, and anon with
-- none; whatsapp_channel_members stays whole, because which numbers nobody
-- holds is read from it. Team chat offers whom the caller sees, still names
-- whoever is beside them in a private channel or wrote in a channel they
-- read, and refuses to add anybody else. A call names everybody in it for
-- the others there. A channel can start with only its
-- admins writing. A new workspace starts with the recommended rules.
--
-- ONE statement, as verify-leaver-to-team-leader.sql: the fixtures (pv449-)
-- are rolled back by a sentinel exception. A writing call's effect is read
-- in a later statement.

DO $verify$
DECLARE
  u_own  UUID := '00000000-0000-4000-8000-000000449001';
  u_adm  UUID := '00000000-0000-4000-8000-000000449002';
  u_hr   UUID := '00000000-0000-4000-8000-000000449003';  -- an agent in HR
  u_co   UUID := '00000000-0000-4000-8000-000000449004';  -- an agent who coordinates a bank
  u_l1   UUID := '00000000-0000-4000-8000-000000449005';  -- leads team 1
  u_l2   UUID := '00000000-0000-4000-8000-000000449006';  -- leads team 2
  u_a1   UUID := '00000000-0000-4000-8000-000000449007';  -- team 1
  u_a2   UUID := '00000000-0000-4000-8000-000000449008';  -- team 1
  u_b1   UUID := '00000000-0000-4000-8000-000000449009';  -- team 2
  u_lone UUID := '00000000-0000-4000-8000-000000449010';  -- an agent without a team
  u_vw   UUID := '00000000-0000-4000-8000-000000449011';  -- a viewer
  u_gx   UUID := '00000000-0000-4000-8000-000000449012';  -- a bank's login
  u_gone UUID := '00000000-0000-4000-8000-000000449013';  -- team 1, deactivated
  u_rev  UUID := '00000000-0000-4000-8000-000000449014';  -- an agent who reviews all calls
  u_x    UUID := '00000000-0000-4000-8000-000000449015';  -- owner of workspace B
  everybody TEXT := 'a1,a2,adm,b1,co,gone,gx,hr,l1,l2,lone,own,rev,vw';
  seen   TEXT := 'SELECT pg_temp.pv_names(public.visible_people_ids())';
  people TEXT := 'SELECT string_agg(p.full_name || CASE WHEN p.listed THEN '''' ELSE ''?'' END || CASE WHEN p.presence_status IS NULL THEN '''' ELSE ''+'' END, '','' ORDER BY p.full_name) FROM public.chat_people(%L) p';
  make   TEXT := 'SELECT public.chat_create_channel(%L, %L, %L, NULL, %L::uuid[], %L)::text';
  isuuid TEXT := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  a      UUID;
  b      UUID;
  t1     UUID;
  t2     UUID;
  t3     UUID;
  ct     UUID;
  cv     UUID;
  w_co   UUID;
  conn   UUID;
  cl     UUID;
  ch_p   UUID;  -- private: a1, b1 and the guest, opened by the admin
  ch_t   UUID;  -- an announcement channel, admins write
  ch_o   UUID;  -- a team channel everybody writes in
  ch_d   UUID;
  room   UUID;
  m1     UUID;
  m2     UUID;
  m3     UUID;
  mt     UUID;
  ct2    UUID;  -- a customer of b1 whose chat a1 began
  tg     UUID;
  r      TEXT;
  x      RECORD;
  n      INT := 0;
  failed TEXT[] := '{}';
BEGIN
  BEGIN
  -- Run a statement as p_role signed in as p_uid: a SELECT's value,
  -- 'null', or 'ERROR <sqlstate>: <message> [hint]'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.pv_try(p_role text, p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text; h text;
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
        GET STACKED DIAGNOSTICS h = PG_EXCEPTION_HINT;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ERROR ' || SQLSTATE || ': ' || SQLERRM || ' [' || coalesce(h, '') || ']';
      END;
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.pv_is(p_got text, p_want text, p_name text)
    RETURNS text LANGUAGE sql AS $body$
      SELECT CASE WHEN p_got = p_want THEN NULL ELSE p_name || ' (' || coalesce(p_got, 'NULL') || ')' END
    $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.pv_like(p_got text, p_like text, p_name text)
    RETURNS text LANGUAGE sql AS $body$
      SELECT CASE WHEN p_got LIKE p_like THEN NULL ELSE p_name || ' (' || coalesce(p_got, 'NULL') || ')' END
    $body$
  $fn$;
  -- Names for ids, read past row-level security.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.pv_names(p_ids uuid[])
    RETURNS text LANGUAGE sql SECURITY DEFINER AS $body$
      SELECT string_agg(split_part(substr(u.email, 7), '@', 1), ',' ORDER BY u.email)
        FROM auth.users u WHERE u.id = ANY (p_ids)
    $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_own, 'pv449-own@example.invalid'), (u_adm, 'pv449-adm@example.invalid'), (u_hr, 'pv449-hr@example.invalid'),
    (u_co, 'pv449-co@example.invalid'), (u_l1, 'pv449-l1@example.invalid'), (u_l2, 'pv449-l2@example.invalid'),
    (u_a1, 'pv449-a1@example.invalid'), (u_a2, 'pv449-a2@example.invalid'), (u_b1, 'pv449-b1@example.invalid'),
    (u_lone, 'pv449-lone@example.invalid'), (u_vw, 'pv449-vw@example.invalid'), (u_gx, 'pv449-gx@example.invalid'),
    (u_gone, 'pv449-gone@example.invalid'), (u_rev, 'pv449-rev@example.invalid'), (u_x, 'pv449-x@example.invalid');
  INSERT INTO public.accounts (name, owner_user_id) VALUES ('pv449-a', u_own) RETURNING id INTO a;
  INSERT INTO public.accounts (name, owner_user_id) VALUES ('pv449-b', u_x) RETURNING id INTO b;
  UPDATE public.accounts SET internal_chat_enabled = true WHERE id IN (a, b);
  UPDATE public.profiles SET account_id = a, account_role = 'owner' WHERE user_id = u_own;
  UPDATE public.profiles SET account_id = a, account_role = 'admin' WHERE user_id = u_adm;
  UPDATE public.profiles SET account_id = a, account_role = 'team_leader' WHERE user_id IN (u_l1, u_l2);
  UPDATE public.profiles SET account_id = a, account_role = 'agent'
   WHERE user_id IN (u_hr, u_co, u_a1, u_a2, u_b1, u_lone, u_gone, u_rev);
  UPDATE public.profiles SET account_id = a, account_role = 'viewer' WHERE user_id = u_vw;
  UPDATE public.profiles SET account_id = a, account_role = 'bank_guest', bank_code = 'PV449' WHERE user_id = u_gx;
  UPDATE public.profiles SET account_id = b, account_role = 'owner' WHERE user_id = u_x;
  UPDATE public.profiles SET department = 'hr' WHERE user_id = u_hr;
  UPDATE public.profiles SET may_review_all_calls = true WHERE user_id = u_rev;
  UPDATE public.profiles p SET full_name = pg_temp.pv_names(ARRAY[p.user_id]) WHERE p.account_id IN (a, b);
  INSERT INTO public.case_banks (account_id, code, name) VALUES (a, 'PV449', 'PV449 Bank');
  INSERT INTO public.coordinator_banks (account_id, user_id, bank_code) VALUES (a, u_co, 'PV449');
  INSERT INTO public.teams (account_id, name, leader_user_id) VALUES (a, 'pv449-1', u_l1) RETURNING id INTO t1;
  INSERT INTO public.teams (account_id, name, leader_user_id) VALUES (a, 'pv449-2', u_l2) RETURNING id INTO t2;
  INSERT INTO public.teams (account_id, name) VALUES (a, 'pv449-3') RETURNING id INTO t3;
  INSERT INTO public.team_members (team_id, user_id, account_id) VALUES
    (t1, u_a1, a), (t1, u_a2, a), (t1, u_gone, a), (t2, u_b1, a);
  UPDATE public.profiles SET deactivated_at = now() WHERE user_id = u_gone;
  DELETE FROM public.team_members WHERE user_id = u_gone AND account_id = a;

  -- ---------- 1. the rule ----------
  -- A workspace whose admin saved no rule keeps everything open.
  DELETE FROM public.chat_dm_rules WHERE account_id IN (a, b);
  n := n + 1; failed := failed || pg_temp.pv_is(pg_temp.pv_try('authenticated', u_a1, seen), everybody, 'no rules: an agent sees everybody');

  PERFORM private.start_people_rules(a);
  PERFORM private.start_people_rules(a);
  SELECT count(*)::text INTO r FROM public.chat_dm_rules WHERE account_id = a;
  n := n + 1; failed := failed || pg_temp.pv_is(r, '6', 'the recommended rules, once');

  FOR x IN SELECT * FROM (VALUES
      (u_a1,   'a1,adm,co,gx,hr,l1,own',            'an agent'),
      (u_a2,   'a2,adm,co,gx,hr,l1,own',            'the agent beside them'),
      (u_b1,   'adm,b1,co,gx,hr,l2,own',            'an agent of the other team'),
      (u_lone, 'adm,co,gx,hr,lone,own',             'an agent without a team'),
      (u_l1,   'a1,a2,adm,co,gone,gx,hr,l1,own',    'a team leader, their leaver too'),
      (u_l2,   'adm,b1,co,gx,hr,l2,own',            'the other team leader'),
      (u_vw,   'adm,co,gx,hr,own,vw',               'a viewer'),
      (u_hr,   everybody,                           'HR'),
      (u_co,   everybody,                           'a coordinator'),
      (u_rev,  everybody,                           'a reviewer of all calls'),
      (u_adm,  everybody,                           'an admin'),
      (u_own,  everybody,                           'the owner'),
      (u_gx,   'null',                              'a bank guest'),
      (u_gone, 'null',                              'somebody deactivated'),
      (u_x,    'x',                                 'another workspace')) v(who, want, what)
  LOOP
    n := n + 1; failed := failed || pg_temp.pv_is(pg_temp.pv_try('authenticated', x.who, seen), x.want, x.what || ' sees');
  END LOOP;
  -- current_account_id() is NULL for a guest; asked for the workspace, themselves.
  n := n + 1; failed := failed || pg_temp.pv_is(pg_temp.pv_names(private.people_visible_to(a, u_gx)), 'gx', 'a guest sees themselves');

  -- Whoever may be messaged is seen.
  SELECT string_agg(p.full_name || '>' || q.full_name, ',' ORDER BY p.full_name, q.full_name) INTO r
    FROM public.profiles p JOIN public.profiles q ON q.account_id = a AND q.deactivated_at IS NULL AND q.user_id <> p.user_id
   WHERE p.account_id = a AND p.deactivated_at IS NULL AND p.account_role <> 'bank_guest' AND q.account_role <> 'bank_guest'
     AND public.chat_dm_pair_allowed(a, p.user_id, q.user_id)
     AND q.user_id <> ALL (private.people_visible_to(a, p.user_id));
  n := n + 1; failed := failed || pg_temp.pv_is(coalesce(r, 'none'), 'none', 'may be messaged, not seen');

  -- Rules that close everything hide neither the admins nor one's own leader.
  DELETE FROM public.chat_dm_rules WHERE account_id = a;
  INSERT INTO public.chat_dm_rules (account_id, class_a, class_b, scope) VALUES
    (a, 'agent', 'agent', 'none'), (a, 'agent', 'team_leader', 'none'), (a, 'agent', 'hr', 'none'),
    (a, 'agent', 'coordinator', 'none'), (a, 'admin', 'agent', 'none');
  n := n + 1; failed := failed || pg_temp.pv_is(pg_temp.pv_try('authenticated', u_a1, seen), 'a1,adm,gx,l1,own,vw', 'closed rules: an agent');
  n := n + 1; failed := failed || pg_temp.pv_is(pg_temp.pv_try('authenticated', u_adm, seen), everybody, 'closed rules: an admin');
  n := n + 1; failed := failed || pg_temp.pv_like(pg_temp.pv_try('authenticated', u_l1, seen), 'a1,a2,%', 'closed rules: a leader and their team');
  -- 'team' opens a class inside one team only.
  UPDATE public.chat_dm_rules SET scope = 'team' WHERE account_id = a AND class_a = 'agent' AND class_b = 'agent';
  n := n + 1; failed := failed || pg_temp.pv_is(pg_temp.pv_try('authenticated', u_a1, seen), 'a1,a2,adm,gx,l1,own,vw', 'agents of one team');
  DELETE FROM public.chat_dm_rules WHERE account_id = a;
  PERFORM private.start_people_rules(a);

  -- ---------- 2. the tables ----------
  INSERT INTO public.member_presence (user_id, account_id) SELECT p.user_id, a FROM public.profiles p WHERE p.account_id = a
  ON CONFLICT DO NOTHING;
  INSERT INTO public.whatsapp_config (user_id, account_id, provider, phone_number_id, access_token)
  VALUES (u_own, a, 'meta', 'pv449-co', 't') RETURNING id INTO w_co;
  UPDATE public.profiles SET may_connect_personal_whatsapp = true WHERE user_id IN (u_a1, u_a2);
  INSERT INTO public.whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_personal)
  VALUES (u_a1, a, 'openwa', 'pv449-a1', 't', true), (u_a2, a, 'openwa', 'pv449-a2', 't', true);
  INSERT INTO public.whatsapp_channel_members (config_id, user_id, account_id, direct) VALUES (w_co, u_a2, a, true);
  INSERT INTO public.assignment_chat_limits (account_id, user_id, max_open) VALUES (a, u_a1, 5), (a, u_a2, 6);
  INSERT INTO public.pbx_connections (account_id, label, edition, base_url)
  VALUES (a, 'pv449', 'cloud', 'https://pv449.example.invalid') RETURNING id INTO conn;
  INSERT INTO public.pbx_extensions (connection_id, extension, account_id, user_id) VALUES
    (conn, '101', a, u_a2), (conn, '102', a, u_l1), (conn, '103', a, NULL);
  INSERT INTO public.pbx_presence (connection_id, extension, account_id, user_id, presence) VALUES
    (conn, '101', a, u_a2, 'available'), (conn, '102', a, u_l1, 'available');

  FOR x IN SELECT * FROM (VALUES
      ('profiles', 'SELECT string_agg(full_name, '','' ORDER BY full_name) FROM public.profiles',
         'a1,adm,co,gx,hr,l1,own', 'a1,a2,adm,co,gone,gx,hr,l1,own', everybody),
      ('member_presence', 'SELECT pg_temp.pv_names(array_agg(user_id)) FROM public.member_presence WHERE user_id <> auth.uid()',
         'adm,co,gx,hr,l1,own', 'a1,a2,adm,co,gone,gx,hr,own', 'a1,a2,adm,b1,co,gone,gx,l1,l2,lone,own,rev,vw'),
      ('teams', 'SELECT string_agg(name, '','' ORDER BY name) FROM public.teams', 'pv449-1', 'pv449-1', 'pv449-1,pv449-2,pv449-3'),
      ('team_members', 'SELECT pg_temp.pv_names(array_agg(user_id)) FROM public.team_members', 'a1', 'a1,a2', 'a1,a2,b1'),
      ('pbx_extensions', 'SELECT string_agg(extension, '','' ORDER BY extension) FROM public.pbx_extensions', '102,103', '101,102,103', '101,102,103'),
      ('pbx_presence', 'SELECT string_agg(extension, '','' ORDER BY extension) FROM public.pbx_presence', '102', '101,102', '101,102'),
      ('whatsapp_config', 'SELECT string_agg(phone_number_id, '','' ORDER BY phone_number_id) FROM public.whatsapp_config',
         'pv449-a1,pv449-co', 'pv449-a1,pv449-a2,pv449-co', 'pv449-a1,pv449-a2,pv449-co'),
      ('assignment_chat_limits', 'SELECT string_agg(max_open::text, '','' ORDER BY max_open) FROM public.assignment_chat_limits', '5', '5,6', '5,6'),
      ('whatsapp_channel_members', 'SELECT pg_temp.pv_names(array_agg(user_id)) FROM public.whatsapp_channel_members', 'a2', 'a2', 'a2')
    ) v(tbl, q, agent, leader, hr)
  LOOP
    n := n + 3;
    failed := failed || pg_temp.pv_is(pg_temp.pv_try('authenticated', u_a1, x.q), x.agent, x.tbl || ', an agent');
    failed := failed || pg_temp.pv_is(pg_temp.pv_try('authenticated', u_l1, x.q), x.leader, x.tbl || ', a leader');
    failed := failed || pg_temp.pv_is(pg_temp.pv_try('authenticated', u_hr, x.q), x.hr, x.tbl || ', HR');
    n := n + 1;
    r := pg_temp.pv_try('anon', NULL, format('SELECT count(*)::text FROM public.%I', x.tbl));
    failed := failed || CASE WHEN r = '0' OR r LIKE 'ERROR 42501: permission denied for table%' THEN NULL ELSE x.tbl || ', anon (' || r || ')' END;
  END LOOP;
  n := n + 1; failed := failed || pg_temp.pv_is(
    pg_temp.pv_try('authenticated', u_x, 'SELECT count(*)::text FROM public.profiles WHERE full_name <> ''x'''), '0', 'another workspace reads a profile');

  -- Every policy that lists people asks the one rule, once per query.
  SELECT string_agg(p.tablename, ',' ORDER BY p.tablename) INTO r FROM pg_policies p
   WHERE p.schemaname = 'public' AND p.cmd = 'SELECT' AND p.roles = '{authenticated}'
     AND p.qual ~ '\( SELECT visible_(people|team)_ids\(\)';
  n := n + 1; failed := failed || pg_temp.pv_is(r,
    'assignment_chat_limits,member_presence,pbx_extensions,pbx_presence,profiles,team_members,teams,whatsapp_config', 'the policies');

  -- ---------- 3. team chat ----------
  r := pg_temp.pv_try('authenticated', u_adm, format(make, a, 'private', 'pv449-private', ARRAY[u_a1, u_b1, u_gx], 'everyone'));
  n := n + 1; failed := failed || CASE WHEN r ~ isuuid THEN NULL ELSE 'an admin opens a private channel (' || r || ')' END;
  ch_p := CASE WHEN r ~ isuuid THEN r::uuid END;
  r := pg_temp.pv_try('authenticated', u_adm, format(make, a, 'team', 'pv449-news', '{}', 'admins'));
  n := n + 1; failed := failed || CASE WHEN r ~ isuuid THEN NULL ELSE 'an admin opens an announcement channel (' || r || ')' END;
  ch_t := CASE WHEN r ~ isuuid THEN r::uuid END;
  r := pg_temp.pv_try('authenticated', u_adm, format('SELECT public.chat_create_channel(%L, ''team'', ''pv449-open'')::text', a));
  n := n + 1; failed := failed || CASE WHEN r ~ isuuid THEN NULL ELSE 'the old call opens a channel (' || r || ')' END;
  ch_o := CASE WHEN r ~ isuuid THEN r::uuid END;

  SELECT string_agg(c.name || ':' || c.posting || '/' || c.thread_replies || '/' || c.mention_everyone, ',' ORDER BY c.name) INTO r
    FROM public.chat_channels c WHERE c.account_id = a;
  n := n + 1; failed := failed || pg_temp.pv_is(r,
    'pv449-news:admins/admins/admins,pv449-open:everyone/everyone/everyone,pv449-private:everyone/everyone/everyone', 'who may write');
  n := n + 1; failed := failed || pg_temp.pv_like(
    pg_temp.pv_try('authenticated', u_a1, format('SELECT public.chat_post_message(%L, ''hello'')::text', ch_t)), 'ERROR 42501%', 'an agent wrote in the announcement channel');
  r := pg_temp.pv_try('authenticated', u_adm, format('SELECT public.chat_post_message(%L, ''hello'')::text', ch_t));
  n := n + 1; failed := failed || CASE WHEN r ~ isuuid THEN NULL ELSE 'an admin writes there (' || r || ')' END;
  n := n + 1; failed := failed || pg_temp.pv_like(
    pg_temp.pv_try('authenticated', u_adm, format(make, a, 'team', 'pv449-bad', '{}', 'nobody')), 'ERROR 22023%', 'an unknown posting rule');

  -- The names: a1 is beside b1 and the guest in the private channel, and a2 wrote in the open one.
  r := pg_temp.pv_try('authenticated', u_a1, format(people, a));
  n := n + 1; failed := failed || pg_temp.pv_is(r, 'a1+,adm+,b1?+,co+,gx+,hr+,l1+,own+', 'the chat names for an agent');
  r := pg_temp.pv_try('authenticated', u_a2, format('SELECT public.chat_post_message(%L, ''from a2'')::text', ch_o));
  n := n + 1; failed := failed || CASE WHEN r ~ isuuid THEN NULL ELSE 'an agent writes in an open channel (' || r || ')' END;
  n := n + 1; failed := failed || pg_temp.pv_is(
    pg_temp.pv_try('authenticated', u_a1, format(people, a)), 'a1+,a2?,adm+,b1?+,co+,gx+,hr+,l1+,own+', 'the chat names once a2 wrote');
  n := n + 1; failed := failed || pg_temp.pv_is(
    pg_temp.pv_try('authenticated', u_gx, format('SELECT string_agg(p.full_name || p.listed::text, '','' ORDER BY p.full_name) FROM public.chat_people(%L) p', a)),
    'a1true,admtrue,b1true,gxtrue', 'the chat names for a guest');

  -- Nobody is put in a channel by somebody who does not see them.
  FOR x IN SELECT * FROM (VALUES (u_l2, 'another leader'), (u_b1, 'another leader''s agent'), (u_lone, 'an agent without a team')) v(who, what)
  LOOP
    n := n + 2;
    failed := failed || pg_temp.pv_like(
      pg_temp.pv_try('authenticated', u_l1, format(make, a, 'private', 'pv449-no', ARRAY[u_a1, x.who], 'everyone')), 'ERROR 42501%[not_visible]', 'a leader opens a channel with ' || x.what);
    -- The call of the build before 449.
    failed := failed || pg_temp.pv_like(
      pg_temp.pv_try('authenticated', u_l1, format('SELECT public.chat_create_channel(%L, ''private'', ''pv449-no'', NULL, %L::uuid[])::text', a, ARRAY[x.who])),
      'ERROR 42501%[not_visible]', 'a leader opens a channel with ' || x.what || ', the old call');
  END LOOP;
  r := pg_temp.pv_try('authenticated', u_l1, format(make, a, 'private', 'pv449-team', ARRAY[u_a1, u_a2, u_hr], 'admins'));
  n := n + 1; failed := failed || CASE WHEN r ~ isuuid THEN NULL ELSE 'a leader opens a channel with their team (' || r || ')' END;
  UPDATE public.chat_channel_members SET role = 'admin' WHERE channel_id = ch_p AND user_id = u_a1;
  n := n + 1; failed := failed || pg_temp.pv_like(
    pg_temp.pv_try('authenticated', u_a1, format('SELECT public.chat_add_members(%L, %L::uuid[])::text', ch_p, ARRAY[u_a2])), 'ERROR 42501%[not_visible]', 'an agent adds an agent');
  -- b1 is in it already: no news to anybody.
  n := n + 1; failed := failed || pg_temp.pv_is(
    pg_temp.pv_try('authenticated', u_a1, format('SELECT public.chat_add_members(%L, %L::uuid[])::text', ch_p, ARRAY[u_b1, u_co])), '1', 'an agent adds a coordinator');

  -- A deal room, the same.
  INSERT INTO public.contacts (account_id, user_id, phone, name) VALUES (a, u_a1, '971500449001', 'pv449 customer') RETURNING id INTO ct;
  INSERT INTO public.chat_channels (account_id, kind, name, created_by) VALUES (a, 'deal_room', 'pv449-room', u_a1) RETURNING id INTO ch_d;
  INSERT INTO public.chat_channel_members (channel_id, user_id, role) VALUES (ch_d, u_a1, 'admin');
  INSERT INTO public.deal_rooms (account_id, channel_id, contact_id, whatsapp_config_id, wa_group_id, subject, status, created_by)
  VALUES (a, ch_d, ct, w_co, 'pv449-group', 'pv449', 'open', u_a1) RETURNING id INTO room;
  n := n + 1; failed := failed || pg_temp.pv_like(
    pg_temp.pv_try('authenticated', u_a1, format('SELECT public.deal_room_add_staff(%L, %L::uuid[])::text', room, ARRAY[u_l1, u_a2])), 'ERROR 42501%[not_visible]', 'an agent adds an agent to a deal room');
  n := n + 1; failed := failed || pg_temp.pv_is(
    pg_temp.pv_try('authenticated', u_a1, format('SELECT public.deal_room_add_staff(%L, %L::uuid[])::text', room, ARRAY[u_a1, u_l1])), '1', 'an agent adds their leader to a deal room');

  -- A shared chat's card and a shared call's name whom the reader sees.
  INSERT INTO public.conversations (account_id, user_id, contact_id, assigned_agent_id, channel_id)
  VALUES (a, u_a1, ct, u_a1, w_co) RETURNING id INTO cv;
  INSERT INTO public.internal_messages (channel_id, account_id, author_id, body) VALUES (ch_p, a, u_adm, 'c1') RETURNING id INTO m1;
  INSERT INTO public.internal_messages (channel_id, account_id, author_id, body) VALUES (ch_p, a, u_adm, 'c2') RETURNING id INTO m2;
  INSERT INTO public.internal_messages (channel_id, account_id, author_id, body) VALUES (ch_p, a, u_adm, 'c3') RETURNING id INTO m3;
  INSERT INTO public.shared_conversations (message_id, conversation_id, shared_by, snapshot) VALUES
    (m1, cv, u_adm, '{"owner": "a2", "contact_name": "c"}'), (m2, cv, u_adm, '{"owner": "l1", "contact_name": "c"}');
  INSERT INTO public.calls (account_id, pbx_call_id, direction, user_id, contact_id, status, started_at, remote_number)
  VALUES (a, 'pv449-1', 'inbound', u_a2, ct, 'answered', now(), '971500449001') RETURNING id INTO cl;
  INSERT INTO public.shared_calls (message_id, call_id, account_id, shared_by) VALUES (m3, cl, a, u_adm);
  FOR x IN SELECT * FROM (VALUES
      (u_a1, '-,l1', 'null', 'an agent'), (u_adm, 'a2,l1', 'a2', 'an admin')) v(who, owners, caller, what)
  LOOP
    n := n + 2;
    failed := failed || pg_temp.pv_is(pg_temp.pv_try('authenticated', x.who, format(
      'SELECT string_agg(coalesce(s.snapshot->>''owner'', ''-''), '','' ORDER BY s.snapshot->>''owner'' NULLS FIRST) FROM public.chat_shared_cards(%L::uuid[]) s WHERE s.can_open AND s.snapshot->>''contact_name'' = ''c''',
      ARRAY[m1, m2])), x.owners, 'the owner on a chat card, ' || x.what);
    failed := failed || pg_temp.pv_is(pg_temp.pv_try('authenticated', x.who, format(
      'SELECT s.agent_name FROM public.chat_shared_call_cards(%L::uuid[]) s WHERE s.can_open', ARRAY[m3])), x.caller, 'the name on a call card, ' || x.what);
  END LOOP;

  -- After a change of name the copy matches nobody: whoever sees everybody reads it on.
  UPDATE public.profiles SET full_name = 'a2 new' WHERE user_id = u_a2;
  INSERT INTO public.chat_channel_members (channel_id, user_id) VALUES (ch_p, u_l1);
  FOR x IN SELECT * FROM (VALUES (u_l1, '-', 'a leader'), (u_adm, 'a2', 'an admin')) v(who, owner, what)
  LOOP
    n := n + 1; failed := failed || pg_temp.pv_is(pg_temp.pv_try('authenticated', x.who, format(
      'SELECT coalesce(s.snapshot->>''owner'', ''-'') FROM public.chat_shared_cards(%L::uuid[]) s WHERE s.can_open', ARRAY[m1])), x.owner, 'the old name on a chat card, ' || x.what);
  END LOOP;
  UPDATE public.profiles SET full_name = 'a2' WHERE user_id = u_a2;

  -- ---------- 4. the other lists ----------
  n := n + 1; failed := failed || pg_temp.pv_is(
    pg_temp.pv_try('authenticated', u_a1, 'SELECT pg_temp.pv_names(array_agg(l.user_id)) FROM public.assignment_member_loads() l'), 'a1,adm,co,hr,l1,own', 'the open chats of an agent''s colleagues');
  n := n + 1; failed := failed || pg_temp.pv_is(
    pg_temp.pv_try('authenticated', u_l1, 'SELECT pg_temp.pv_names(array_agg(l.user_id)) FROM public.assignment_member_loads() l'), 'a1,a2,adm,co,hr,l1,own', 'the open chats of a leader''s team');
  r := pg_temp.pv_try('authenticated', u_a1, format('SELECT pg_temp.pv_names(array_agg(m.user_id)) FROM public.conversation_note_mention_candidates(%L) m', cv));
  n := n + 1; failed := failed || pg_temp.pv_is(r, 'adm,l1,own', 'who can be named in a chat note');

  -- A call names everybody who took a seat in it, and its host, for
  -- whoever sits in it now.
  INSERT INTO public.meetings (account_id, title, host_user_id, open_to_workspace) VALUES (a, 'pv449', u_l2, true) RETURNING id INTO mt;
  INSERT INTO public.meeting_participants (meeting_id, account_id, user_id, cf_session_id, left_at) VALUES
    (mt, a, u_a1, 'pv449-a1', NULL), (mt, a, u_b1, 'pv449-b1', NULL), (mt, a, u_a2, 'pv449-a2', now());
  FOR x IN SELECT * FROM (VALUES
      (u_a1, 'a1,a2,b1,l2', 'somebody in it'), (u_a2, 'null', 'somebody who left it'),
      (u_l1, 'null', 'somebody who did not join'), (u_x, 'null', 'another workspace')) v(who, want, what)
  LOOP
    n := n + 1; failed := failed || pg_temp.pv_is(pg_temp.pv_try('authenticated', x.who, format(
      'SELECT string_agg(p.full_name, '','' ORDER BY p.full_name) FROM public.meeting_people(%L) p', mt)), x.want, 'the names in a call for ' || x.what);
  END LOOP;

  -- A customer of another leader's agent whom this leader can open: the
  -- list names no owner, the task still goes to them.
  INSERT INTO public.chat_tags (account_id, name) VALUES (a, 'pv449 declined') RETURNING id INTO tg;
  INSERT INTO public.recycle_settings (account_id, days, chat_tag_ids) VALUES (a, 90, ARRAY[tg]);
  INSERT INTO public.contacts (account_id, user_id, phone, name) VALUES (a, u_b1, '971500449002', 'pv449 declined') RETURNING id INTO ct2;
  INSERT INTO public.conversations (account_id, user_id, contact_id, assigned_agent_id, channel_id, chat_tag_id, last_message_at)
  VALUES (a, u_a1, ct2, u_b1, w_co, tg, now() - interval '100 days');
  UPDATE public.conversations SET chat_tag_id = tg WHERE id = cv;
  n := n + 1; failed := failed || pg_temp.pv_is(
    pg_temp.pv_try('authenticated', u_l1, 'SELECT string_agg(coalesce(c.owner_name, ''-''), '','') FROM public.recycle_candidates() c'), '-', 'the owner of a declined customer, for another leader');
  n := n + 1; failed := failed || pg_temp.pv_is(
    pg_temp.pv_try('authenticated', u_adm, 'SELECT string_agg(coalesce(c.owner_name, ''-''), '','') FROM public.recycle_candidates() c'), 'b1', 'the same, for an admin');
  n := n + 1; failed := failed || pg_temp.pv_is(
    pg_temp.pv_try('authenticated', u_l1, format('SELECT t.created::text FROM public.recycle_create_tasks(ARRAY[%L]::uuid[]) t', ct2)), '1', 'a leader files a recycling task');
  SELECT pg_temp.pv_names(array_agg(t.assigned_to)) INTO r FROM public.tasks t WHERE t.contact_id = ct2;
  n := n + 1; failed := failed || pg_temp.pv_is(r, 'b1', 'who got the recycling task');
  n := n + 1; failed := failed || pg_temp.pv_is(
    pg_temp.pv_try('authenticated', u_lone, format('SELECT pg_temp.pv_names(ARRAY[public.recycle_task_holder(%L)])', ct2)), 'lone', 'the owner of a customer somebody cannot see');

  -- The tag report, for a leader the owner granted it.
  INSERT INTO public.report_access (account_id, user_id, report_key) VALUES (a, u_l1, 'chat_tags');
  FOR x IN SELECT * FROM (VALUES (u_l1, '-,a1', 'a leader'), (u_own, 'a1,b1', 'the owner')) v(who, want, what)
  LOOP
    n := n + 1; failed := failed || pg_temp.pv_is(pg_temp.pv_try('authenticated', x.who,
      'SELECT string_agg(coalesce(e->>''name'', ''-''), '','' ORDER BY e->>''name'' NULLS FIRST) FROM jsonb_array_elements(public.chat_tag_report(now() - interval ''1 day'', now())->''by_agent'') e'),
      x.want, 'the agents in the tag report, for ' || x.what);
  END LOOP;

  -- ---------- 5. a new workspace ----------
  r := pg_temp.pv_try('authenticated', u_adm, 'SELECT public.create_workspace(''pv449 new'', ''P449'')::text');
  n := n + 1; failed := failed || CASE WHEN r ~ isuuid THEN NULL ELSE 'a new workspace (' || r || ')' END;
  IF r ~ isuuid THEN
    SELECT string_agg(d.class_a || '/' || d.class_b || '/' || d.scope, ',' ORDER BY d.class_a, d.class_b) INTO r
      FROM public.chat_dm_rules d WHERE d.account_id = r::uuid;
    n := n + 1; failed := failed || pg_temp.pv_is(r,
      'agent/agent/none,agent/team_leader/team,agent/viewer/none,team_leader/team_leader/team,team_leader/viewer/team,viewer/viewer/none', 'its rules');
  END IF;

  -- ---------- 6. notes and grants ----------
  n := n + 1; failed := failed || CASE WHEN EXISTS (
    SELECT 1 FROM public.tasks t WHERE t.source = 'pbx' AND t.kind = 'missed_call' AND t.meta->>'spoke_user_id' IS NOT NULL
       AND t.note ~ '^Spoke at [0-9]{2}:[0-9]{2} [(]') THEN 'a missed-call note still names who spoke' END;
  SELECT string_agg(f.fn || ':' || f.who, ',' ORDER BY f.fn COLLATE "C", f.who) INTO r
    FROM (SELECT w.who, g.fn FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) w(who)
           CROSS JOIN unnest(ARRAY['private.people_visible_to(uuid,uuid)', 'private.start_people_rules(uuid)',
                                   'private.chat_assert_sees(text,uuid,uuid[])', 'public.visible_people_ids()', 'public.visible_team_ids()',
                                   'public.meeting_people(uuid)', 'public.recycle_task_holder(uuid)',
                                   'public.chat_people(uuid)', 'public.chat_create_channel(uuid,text,text,text,uuid[],text)',
                                   'public.chat_create_channel(uuid,text,text,text,uuid[])']) g(fn)) f
   WHERE has_function_privilege(f.who, f.fn, 'EXECUTE');
  n := n + 1; failed := failed || pg_temp.pv_is(r,
    'public.chat_create_channel(uuid,text,text,text,uuid[]):authenticated,public.chat_create_channel(uuid,text,text,text,uuid[],text):authenticated,'
    || 'public.chat_people(uuid):authenticated,public.meeting_people(uuid):authenticated,public.recycle_task_holder(uuid):authenticated,public.visible_people_ids():authenticated,public.visible_team_ids():authenticated', 'grants');

  -- Undo every fixture; failed and n survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZR449', MESSAGE = 'verify-people-visibility rollback';
  EXCEPTION WHEN SQLSTATE 'ZR449' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'People visibility verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'People visibility verification passed (% checks)', n;
END
$verify$;
