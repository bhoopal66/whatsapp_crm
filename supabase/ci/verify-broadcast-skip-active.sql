-- Behavioural regression suite for migration 408: a broadcast skips
-- numbers with an active chat or an open account application.
--
-- Asserts: the wizard's set answer (broadcast_busy_contacts, as an admin
-- of the active workspace) for 90 and 180 days; that an agent and anon
-- are refused it; that a period outside 1..365, or NULL, raises in both
-- functions, as does a NULL account or contact; THE COMPARISON that
-- holds the two functions to one rule: for every fixture contact and
-- both periods, the delivery's per-recipient answer
-- (broadcast_contact_busy) is not NULL exactly when the contact is in
-- the set answer, with the reasons ('open_case' before 'active_chat')
-- and nothing across workspaces; the grants (the per-recipient function
-- is service_role only; the column is INSERT-only for clients); that
-- both functions are owned by a role row-level security does not apply
-- to (cases FORCEs its policies: any other owner is shown no case on
-- the service role's call and answers "not busy"); the column's CHECK.
--
-- Fixtures in workspace A: c1 a chat with a message now; c2 a chat last
-- active 100 days ago; c3 no chat, an open case; c4 a chat 200 days old
-- and a CLOSED case; c5 an active chat and an open case; c6 a chat with
-- no message at all (last_message_at NULL). In workspace B: c7 an active
-- chat and an open case.
--
-- ONE statement, rolled back by the sentinel at its end; `failed` and
-- `n` survive the rollback.

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000408001';
  u_admin UUID := '00000000-0000-4000-8000-000000408002';
  u_agent UUID := '00000000-0000-4000-8000-000000408101';
  u_other UUID := '00000000-0000-4000-8000-000000408201';
  a_acct  UUID;
  b_acct  UUID;
  c1 UUID; c2 UUID; c3 UUID; c4 UUID; c5 UUID; c6 UUID; c7 UUID;
  bc      UUID;
  r       TEXT;
  s90     UUID[];
  s180    UUID[];
  v_set   UUID[];
  v_c     UUID;
  v_d     INT;
  v_args  TEXT;
  n       INT := 0;
  failed  TEXT[] := '{}';
BEGIN
  BEGIN
  -- Runs p_sql as p_role (impersonating p_uid) and returns its one value
  -- as text, or 'ERROR <sqlstate>: <message>'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.bsa_as(p_role text, p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v_out text;
    BEGIN
      BEGIN
        PERFORM set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
        PERFORM set_config('request.jwt.claims',
          json_build_object('sub', p_uid, 'role', p_role)::text, true);
        EXECUTE format('SET LOCAL ROLE %I', p_role);
        EXECUTE p_sql INTO v_out;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN v_out;
      EXCEPTION WHEN OTHERS THEN
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ERROR ' || SQLSTATE || ': ' || SQLERRM;
      END;
    END $body$
  $fn$;

  -- A contact, and a chat whose last message is p_age ago (NULL age = a
  -- chat with no message; p_chat false = no chat at all).
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.bsa_contact(p_acct uuid, p_owner uuid, p_phone text,
                                        p_chat boolean, p_age interval)
    RETURNS uuid LANGUAGE plpgsql AS $body$
    DECLARE v_ct uuid; v_cv uuid;
    BEGIN
      INSERT INTO contacts (account_id, user_id, phone, name)
      VALUES (p_acct, p_owner, p_phone, 'BSA408 ' || p_phone) RETURNING id INTO v_ct;
      IF p_chat THEN
        INSERT INTO conversations (account_id, user_id, contact_id)
        VALUES (p_acct, p_owner, v_ct) RETURNING id INTO v_cv;
        UPDATE conversations SET last_message_at = now() - p_age WHERE id = v_cv;
      END IF;
      RETURN v_ct;
    END $body$
  $fn$;

  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'bsa408-owner@example.invalid'),
    (u_admin, 'bsa408-admin@example.invalid'),
    (u_agent, 'bsa408-agent@example.invalid'),
    (u_other, 'bsa408-other@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_other;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision separate accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'admin' WHERE user_id = u_admin;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id = u_agent;

  c1 := pg_temp.bsa_contact(a_acct, u_owner, '971500408001', true, interval '0');
  c2 := pg_temp.bsa_contact(a_acct, u_owner, '971500408002', true, interval '100 days');
  c3 := pg_temp.bsa_contact(a_acct, u_owner, '971500408003', false, NULL);
  c4 := pg_temp.bsa_contact(a_acct, u_owner, '971500408004', true, interval '200 days');
  c5 := pg_temp.bsa_contact(a_acct, u_owner, '971500408005', true, interval '1 day');
  c6 := pg_temp.bsa_contact(a_acct, u_owner, '971500408006', true, NULL);
  c7 := pg_temp.bsa_contact(b_acct, u_other, '971500408007', true, interval '0');
  INSERT INTO cases (account_id, contact_id, agent_id, stage) VALUES
    (a_acct, c3, u_agent, 'Interested'),
    (a_acct, c5, u_agent, 'Interested'),
    (b_acct, c7, u_other, 'Interested');
  INSERT INTO cases (account_id, contact_id, agent_id, stage, closed_at)
  VALUES (a_acct, c4, u_agent, 'Closed', now());

  n := n + 1;
  IF (SELECT count(*) FROM conversations WHERE contact_id = c6 AND last_message_at IS NULL) <> 1 THEN
    failed := array_append(failed, 'fixture: c6''s chat has a last message'::text);
  END IF;

  -- ---------- a. the set answer, as A's admin ----------
  r := pg_temp.bsa_as('authenticated', u_admin, 'SELECT public.broadcast_busy_contacts(90)::text');
  n := n + 1;
  IF r IS NULL OR r LIKE 'ERROR%' THEN
    failed := array_append(failed, ('a: the admin was refused (90): ' || coalesce(r, 'NULL'))::text);
  ELSE
    s90 := r::uuid[];
    IF (SELECT array_agg(x ORDER BY x) FROM unnest(s90) x)
       IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(ARRAY[c1, c3, c5]) x) THEN
      failed := array_append(failed, ('a: 90 days is not exactly {c1, c3, c5}: ' || r)::text);
    END IF;
  END IF;
  r := pg_temp.bsa_as('authenticated', u_admin, 'SELECT public.broadcast_busy_contacts(180)::text');
  n := n + 1;
  IF r IS NULL OR r LIKE 'ERROR%' THEN
    failed := array_append(failed, ('a: the admin was refused (180): ' || coalesce(r, 'NULL'))::text);
  ELSE
    s180 := r::uuid[];
    IF (SELECT array_agg(x ORDER BY x) FROM unnest(s180) x)
       IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(ARRAY[c1, c2, c3, c5]) x) THEN
      failed := array_append(failed, ('a: 180 days is not exactly {c1, c2, c3, c5}: ' || r)::text);
    END IF;
  END IF;
  -- Nobody busy is an empty array, never NULL: a fresh login owns a
  -- workspace of its own with no contacts in it.
  INSERT INTO auth.users (id, email)
  VALUES ('00000000-0000-4000-8000-000000408301', 'bsa408-empty@example.invalid')
  ON CONFLICT DO NOTHING;
  r := pg_temp.bsa_as('authenticated', '00000000-0000-4000-8000-000000408301',
                      'SELECT public.broadcast_busy_contacts(90)::text');
  n := n + 1;
  IF r IS DISTINCT FROM '{}' THEN
    failed := array_append(failed, ('a: an empty workspace did not answer {}: ' || coalesce(r, 'NULL'))::text);
  END IF;

  -- ---------- b. who may ask ----------
  r := pg_temp.bsa_as('authenticated', u_agent, 'SELECT public.broadcast_busy_contacts(90)::text');
  n := n + 1;
  IF r IS NULL OR r NOT LIKE 'ERROR 42501%' THEN
    failed := array_append(failed, ('b: an agent was not refused: ' || coalesce(r, 'NULL'))::text);
  END IF;
  r := pg_temp.bsa_as('anon', NULL, 'SELECT public.broadcast_busy_contacts(90)::text');
  n := n + 1;
  IF r IS NULL OR r NOT LIKE 'ERROR 42501%' THEN
    failed := array_append(failed, ('b: anon was not refused: ' || coalesce(r, 'NULL'))::text);
  END IF;

  -- ---------- c. a wrong period or a missing argument raises ----------
  FOREACH v_args IN ARRAY ARRAY['0', '366', 'NULL'] LOOP
    r := pg_temp.bsa_as('authenticated', u_admin,
                        format('SELECT public.broadcast_busy_contacts(%s)::text', v_args));
    n := n + 1;
    IF r IS NULL OR r NOT LIKE 'ERROR 22023%' THEN
      failed := array_append(failed, ('c: broadcast_busy_contacts(' || v_args || ') did not raise: '
                                      || coalesce(r, 'NULL'))::text);
    END IF;
  END LOOP;
  FOREACH v_args IN ARRAY ARRAY[
      format('%L, %L, 0', a_acct, c1), format('%L, %L, 366', a_acct, c1),
      format('%L, %L, NULL', a_acct, c1), format('NULL, %L, 90', c1),
      format('%L, NULL, 90', a_acct)] LOOP
    r := pg_temp.bsa_as('service_role', NULL,
                        format('SELECT coalesce(public.broadcast_contact_busy(%s), %L)', v_args, 'not busy'));
    n := n + 1;
    IF r IS NULL OR r NOT LIKE 'ERROR 22023%' THEN
      failed := array_append(failed, ('c: broadcast_contact_busy(' || v_args || ') did not raise: '
                                      || coalesce(r, 'NULL'))::text);
    END IF;
  END LOOP;

  -- ---------- d. the two functions give one answer ----------
  FOREACH v_d IN ARRAY ARRAY[90, 180] LOOP
    v_set := CASE v_d WHEN 90 THEN s90 ELSE s180 END;
    FOREACH v_c IN ARRAY ARRAY[c1, c2, c3, c4, c5, c6, c7] LOOP
      n := n + 1;
      IF (public.broadcast_contact_busy(a_acct, v_c, v_d) IS NOT NULL)
         IS DISTINCT FROM (v_c = ANY (coalesce(v_set, '{}'))) THEN
        failed := array_append(failed, format(
          'd: %s days, contact %s: broadcast_contact_busy says %s, broadcast_busy_contacts says %s',
          v_d, v_c, coalesce(public.broadcast_contact_busy(a_acct, v_c, v_d), 'not busy'),
          CASE WHEN v_c = ANY (coalesce(v_set, '{}')) THEN 'busy' ELSE 'not busy' END));
      END IF;
    END LOOP;
  END LOOP;
  n := n + 1;
  IF public.broadcast_contact_busy(a_acct, c1, 90) IS DISTINCT FROM 'active_chat' THEN
    failed := array_append(failed, 'd: c1 is not active_chat'::text);
  END IF;
  n := n + 1;
  IF public.broadcast_contact_busy(a_acct, c3, 90) IS DISTINCT FROM 'open_case' THEN
    failed := array_append(failed, 'd: c3 is not open_case'::text);
  END IF;
  -- Both hold: the open case is the reason given.
  n := n + 1;
  IF public.broadcast_contact_busy(a_acct, c5, 90) IS DISTINCT FROM 'open_case' THEN
    failed := array_append(failed, 'd: c5 is not open_case'::text);
  END IF;
  -- Another workspace's contact is never busy here, though it is in B.
  n := n + 1;
  IF public.broadcast_contact_busy(a_acct, c7, 90) IS NOT NULL THEN
    failed := array_append(failed, 'd: B''s contact is busy in A'::text);
  END IF;
  n := n + 1;
  IF public.broadcast_contact_busy(b_acct, c7, 90) IS DISTINCT FROM 'open_case' THEN
    failed := array_append(failed, 'd: B''s contact is not busy in B'::text);
  END IF;
  -- The service role, as the delivery calls it.
  r := pg_temp.bsa_as('service_role', NULL,
                      format('SELECT public.broadcast_contact_busy(%L, %L, 90)', a_acct, c1));
  n := n + 1;
  IF r IS DISTINCT FROM 'active_chat' THEN
    failed := array_append(failed, ('d: the service role''s call: ' || coalesce(r, 'NULL'))::text);
  END IF;

  -- ---------- e. grants and owners ----------
  -- Both functions run as their owner. cases FORCEs row-level security
  -- (122), so an owner that does not bypass it sees no case when the
  -- service role calls: 408 refuses to be applied by one.
  FOREACH r IN ARRAY ARRAY['public.broadcast_busy_contacts(integer)',
                           'public.broadcast_contact_busy(uuid, uuid, integer)'] LOOP
    n := n + 1;
    IF NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc p
           JOIN pg_catalog.pg_roles o ON o.oid = p.proowner
          WHERE p.oid = r::regprocedure
            AND p.prosecdef
            AND (o.rolsuper OR o.rolbypassrls)) THEN
      failed := array_append(failed, ('e: ' || r || ' does not run as an owner that bypasses row-level security')::text);
    END IF;
  END LOOP;
  n := n + 1;
  IF has_function_privilege('anon', 'public.broadcast_contact_busy(uuid, uuid, integer)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.broadcast_contact_busy(uuid, uuid, integer)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.broadcast_contact_busy(uuid, uuid, integer)', 'EXECUTE') THEN
    failed := array_append(failed, 'e: broadcast_contact_busy is not service_role only'::text);
  END IF;
  n := n + 1;
  IF has_function_privilege('anon', 'public.broadcast_busy_contacts(integer)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.broadcast_busy_contacts(integer)', 'EXECUTE') THEN
    failed := array_append(failed, 'e: broadcast_busy_contacts grants are wrong'::text);
  END IF;
  n := n + 1;
  IF NOT has_column_privilege('authenticated', 'public.broadcasts', 'skip_active_days', 'INSERT')
     OR has_column_privilege('authenticated', 'public.broadcasts', 'skip_active_days', 'UPDATE')
     OR has_column_privilege('anon', 'public.broadcasts', 'skip_active_days', 'INSERT')
     OR has_column_privilege('anon', 'public.broadcasts', 'skip_active_days', 'UPDATE') THEN
    failed := array_append(failed, 'e: skip_active_days is not INSERT-only for authenticated'::text);
  END IF;
  -- The same through RLS: the admin sets the rule on create, and cannot
  -- change it afterwards.
  r := pg_temp.bsa_as('authenticated', u_admin, format(
    'INSERT INTO public.broadcasts (user_id, account_id, name, template_name, skip_active_days) '
    'VALUES (%L, %L, %L, %L, 90) RETURNING %L', u_admin, a_acct, 'bsa408 wizard', 't', 'ok'));
  n := n + 1;
  IF r IS DISTINCT FROM 'ok' THEN
    failed := array_append(failed, ('e: the admin could not create a broadcast with the rule: ' || coalesce(r, 'NULL'))::text);
  END IF;
  SELECT id INTO bc FROM broadcasts WHERE account_id = a_acct AND name = 'bsa408 wizard';
  r := pg_temp.bsa_as('authenticated', u_admin, format(
    'UPDATE public.broadcasts SET skip_active_days = 30 WHERE id = %L RETURNING %L', bc, 'ok'));
  n := n + 1;
  IF r IS NULL OR r NOT LIKE 'ERROR 42501%' THEN
    failed := array_append(failed, ('e: a client changed the rule: ' || coalesce(r, 'NULL'))::text);
  END IF;
  n := n + 1;
  IF (SELECT skip_active_days FROM broadcasts WHERE id = bc) IS DISTINCT FROM 90 THEN
    failed := array_append(failed, 'e: the rule was not stored, or changed'::text);
  END IF;

  -- ---------- f. the CHECK ----------
  FOREACH v_args IN ARRAY ARRAY['0', '366'] LOOP
    BEGIN
      EXECUTE format('INSERT INTO broadcasts (user_id, account_id, name, template_name, skip_active_days) '
                     'VALUES (%L, %L, %L, %L, %s)', u_admin, a_acct, 'bsa408 check', 't', v_args);
      r := 'ok';
    EXCEPTION WHEN check_violation THEN
      r := 'refused';
    END;
    n := n + 1;
    IF r <> 'refused' THEN
      failed := array_append(failed, ('f: the CHECK accepted ' || v_args)::text);
    END IF;
  END LOOP;
  FOREACH v_args IN ARRAY ARRAY['NULL', '1', '365'] LOOP
    BEGIN
      EXECUTE format('INSERT INTO broadcasts (user_id, account_id, name, template_name, skip_active_days) '
                     'VALUES (%L, %L, %L, %L, %s)', u_admin, a_acct, 'bsa408 check', 't', v_args);
      r := 'ok';
    EXCEPTION WHEN OTHERS THEN
      r := SQLSTATE || ': ' || SQLERRM;
    END;
    n := n + 1;
    IF r <> 'ok' THEN
      failed := array_append(failed, ('f: the CHECK refused ' || v_args || ': ' || r)::text);
    END IF;
  END LOOP;

  RAISE EXCEPTION USING ERRCODE = 'ZT408', MESSAGE = 'verify-broadcast-skip-active rollback';
  EXCEPTION WHEN SQLSTATE 'ZT408' THEN
    NULL;
  END;

  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'broadcast skip-active verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'broadcast skip-active verification passed (% checks)', n;
END
$verify$;
