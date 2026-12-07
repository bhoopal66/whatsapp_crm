-- Behavioural regression suite for migration 404: a broadcast names the
-- person its first replies are assigned to.
--
-- Asserts: the column, its client grants (INSERT, never UPDATE) and the
-- function's grants; the row rule, as an admin through RLS (a live agent
-- of the account and NULL are accepted; a member of another account, a
-- viewer, a bank guest, a deactivated member and an id with no profile
-- are refused on INSERT, by a refusal that names the rule, which is how
-- the wizard knows it: isReplyAssigneeRefusal); no client can change the
-- person afterwards, and a broadcast whose person has since left can
-- still be updated; the function (an untouched chat and an engaged one
-- are assigned, and so is a chat still held by someone who has left; a
-- chat a live colleague holds, a personal one and another account's are
-- not; a broadcast without a person or of another account answers
-- no_assignee; a person deactivated since answers assignee_not_eligible).
--
-- ONE statement, rolled back by the sentinel at its end; `failed` and
-- `n` survive the rollback.

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000404001';
  u_admin  UUID := '00000000-0000-4000-8000-000000404002';
  u_agent  UUID := '00000000-0000-4000-8000-000000404101';
  u_holder UUID := '00000000-0000-4000-8000-000000404102';
  u_viewer UUID := '00000000-0000-4000-8000-000000404103';
  u_guest  UUID := '00000000-0000-4000-8000-000000404104';
  u_gone   UUID := '00000000-0000-4000-8000-000000404105';
  u_other  UUID := '00000000-0000-4000-8000-000000404201';
  a_acct   UUID;
  b_acct   UUID;
  bc_named UUID;
  bc_none  UUID;
  bc_b     UUID;
  bc_draft UUID;
  cv_new   UUID;
  cv_eng   UUID;
  cv_held  UUID;
  cv_gone  UUID;
  cv_view  UUID;
  cv_nopro UUID;
  cv_pers  UUID;
  cv_b     UUID;
  cv_late  UUID;
  ct       UUID;
  j        JSONB;
  r        TEXT;
  v_uuid   UUID;
  v_ts     TIMESTAMPTZ;
  n_given  INT;
  n        INT := 0;
  failed   TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.bra_try(p_role text, p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    BEGIN
      BEGIN
        PERFORM set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
        PERFORM set_config('request.jwt.claims',
          json_build_object('sub', p_uid, 'role', p_role)::text, true);
        EXECUTE format('SET LOCAL ROLE %I', p_role);
        EXECUTE p_sql;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ok';
      EXCEPTION WHEN OTHERS THEN
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ERROR ' || SQLSTATE || ': ' || SQLERRM;
      END;
    END $body$
  $fn$;

  EXECUTE $fn$
    CREATE FUNCTION pg_temp.bra_chat(p_acct uuid, p_owner uuid, p_phone text)
    RETURNS uuid LANGUAGE plpgsql AS $body$
    DECLARE v_ct uuid; v_cv uuid;
    BEGIN
      INSERT INTO contacts (account_id, user_id, phone, name)
      VALUES (p_acct, p_owner, p_phone, 'BRA404 ' || p_phone) RETURNING id INTO v_ct;
      INSERT INTO conversations (account_id, user_id, contact_id)
      VALUES (p_acct, p_owner, v_ct) RETURNING id INTO v_cv;
      RETURN v_cv;
    END $body$
  $fn$;

  INSERT INTO auth.users (id, email) VALUES
    (u_owner,  'bra404-owner@example.invalid'),
    (u_admin,  'bra404-admin@example.invalid'),
    (u_agent,  'bra404-agent@example.invalid'),
    (u_holder, 'bra404-holder@example.invalid'),
    (u_viewer, 'bra404-viewer@example.invalid'),
    (u_guest,  'bra404-guest@example.invalid'),
    (u_gone,   'bra404-gone@example.invalid'),
    (u_other,  'bra404-other@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_other;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision separate accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'admin' WHERE user_id = u_admin;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent'
   WHERE user_id IN (u_agent, u_holder, u_gone);
  UPDATE profiles SET account_id = a_acct, account_role = 'viewer' WHERE user_id = u_viewer;
  UPDATE profiles SET account_id = a_acct, account_role = 'bank_guest', bank_code = 'ADCB'
   WHERE user_id = u_guest;
  UPDATE profiles SET deactivated_at = now() WHERE user_id = u_gone;

  -- ---------- a. column, grants ----------
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'broadcasts'
                    AND column_name = 'reply_assignee_id' AND data_type = 'uuid') THEN
    failed := array_append(failed, 'a: broadcasts.reply_assignee_id missing'::text);
  END IF;
  n := n + 1;
  IF NOT has_column_privilege('authenticated', 'public.broadcasts', 'reply_assignee_id', 'INSERT') THEN
    failed := array_append(failed, 'a: authenticated lacks INSERT on reply_assignee_id'::text);
  END IF;
  -- The person is fixed once the broadcast exists: no client UPDATE.
  n := n + 1;
  IF has_column_privilege('authenticated', 'public.broadcasts', 'reply_assignee_id', 'UPDATE')
     OR has_column_privilege('anon', 'public.broadcasts', 'reply_assignee_id', 'INSERT')
     OR has_column_privilege('anon', 'public.broadcasts', 'reply_assignee_id', 'UPDATE') THEN
    failed := array_append(failed, 'a: reply_assignee_id is writable beyond authenticated INSERT'::text);
  END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM pg_policies
                  WHERE schemaname = 'public' AND tablename = 'broadcasts'
                    AND policyname = 'broadcasts_reply_assignee_insert'
                    AND permissive = 'RESTRICTIVE' AND cmd = 'INSERT') THEN
    failed := array_append(failed, 'a: broadcasts_reply_assignee_insert is not a RESTRICTIVE INSERT rule'::text);
  END IF;
  -- No rule on UPDATE reads the person (d. below is why).
  n := n + 1;
  IF EXISTS (SELECT 1 FROM pg_policies
              WHERE schemaname = 'public' AND tablename = 'broadcasts'
                AND cmd IN ('UPDATE', 'ALL')
                AND (qual ILIKE '%reply_assignee_id%' OR with_check ILIKE '%reply_assignee_id%')) THEN
    failed := array_append(failed, 'a: a rule on UPDATE reads reply_assignee_id'::text);
  END IF;
  n := n + 1;
  IF NOT has_function_privilege('service_role',
           'public.assignment_broadcast_reply_assign(uuid, uuid, uuid)', 'EXECUTE')
     OR has_function_privilege('anon',
           'public.assignment_broadcast_reply_assign(uuid, uuid, uuid)', 'EXECUTE')
     OR has_function_privilege('authenticated',
           'public.assignment_broadcast_reply_assign(uuid, uuid, uuid)', 'EXECUTE') THEN
    failed := array_append(failed, 'a: function grants are not service_role only'::text);
  END IF;

  -- ---------- b. the row rule, as an admin of A through RLS ----------
  r := pg_temp.bra_try('authenticated', u_admin, format(
    'INSERT INTO public.broadcasts (user_id, account_id, name, template_name, reply_assignee_id) VALUES (%L, %L, %L, %L, %L)',
    u_admin, a_acct, 'bra404 live', 't', u_agent));
  n := n + 1;
  IF r <> 'ok' THEN
    failed := array_append(failed, ('b: naming a live agent was refused: ' || r)::text);
  END IF;
  SELECT id INTO bc_named FROM broadcasts WHERE account_id = a_acct AND name = 'bra404 live';
  n := n + 1;
  IF (SELECT reply_assignee_id FROM broadcasts WHERE id = bc_named) IS DISTINCT FROM u_agent THEN
    failed := array_append(failed, 'b: the named person was not stored'::text);
  END IF;

  r := pg_temp.bra_try('authenticated', u_admin, format(
    'INSERT INTO public.broadcasts (user_id, account_id, name, template_name, reply_assignee_id) VALUES (%L, %L, %L, %L, NULL)',
    u_admin, a_acct, 'bra404 none', 't'));
  n := n + 1;
  IF r <> 'ok' THEN
    failed := array_append(failed, ('b: NULL was refused: ' || r)::text);
  END IF;
  SELECT id INTO bc_none FROM broadcasts WHERE account_id = a_acct AND name = 'bra404 none';

  -- Another account's member, a viewer, a bank guest, a deactivated
  -- member, an id with no profile. The refusal names the rule: the
  -- wizard tells it from the admin-only rule by that name.
  FOREACH v_uuid IN ARRAY ARRAY[u_other, u_viewer, u_guest, u_gone,
                                '00000000-0000-4000-8000-000000404999'::uuid] LOOP
    r := pg_temp.bra_try('authenticated', u_admin, format(
      'INSERT INTO public.broadcasts (user_id, account_id, name, template_name, reply_assignee_id) VALUES (%L, %L, %L, %L, %L)',
      u_admin, a_acct, 'bra404 wrong', 't', v_uuid));
    n := n + 1;
    IF r NOT LIKE 'ERROR 42501%' OR r NOT LIKE '%"broadcasts_reply_assignee_insert"%' THEN
      failed := array_append(failed, ('b: INSERT naming ' || v_uuid || ' was not refused by the rule: ' || r)::text);
    END IF;
  END LOOP;
  n := n + 1;
  IF EXISTS (SELECT 1 FROM broadcasts WHERE account_id = a_acct AND name = 'bra404 wrong') THEN
    failed := array_append(failed, 'b: a refused broadcast was stored'::text);
  END IF;

  -- A draft that names the live agent. No client can change the person
  -- afterwards, to anyone or to nobody: the column has no UPDATE grant.
  r := pg_temp.bra_try('authenticated', u_admin, format(
    'INSERT INTO public.broadcasts (user_id, account_id, name, template_name, status, reply_assignee_id) VALUES (%L, %L, %L, %L, %L, %L)',
    u_admin, a_acct, 'bra404 draft', 't', 'draft', u_agent));
  SELECT id INTO bc_draft FROM broadcasts WHERE account_id = a_acct AND name = 'bra404 draft';
  n := n + 1;
  IF r <> 'ok' OR bc_draft IS NULL THEN
    failed := array_append(failed, ('b: the draft fixture failed: ' || r)::text);
  END IF;
  r := pg_temp.bra_try('authenticated', u_admin, format(
    'UPDATE public.broadcasts SET reply_assignee_id = %L WHERE id = %L', u_holder, bc_draft));
  n := n + 1;
  IF r NOT LIKE 'ERROR 42501%' THEN
    failed := array_append(failed, ('b: a client changed the person: ' || r)::text);
  END IF;
  r := pg_temp.bra_try('authenticated', u_admin, format(
    'UPDATE public.broadcasts SET reply_assignee_id = NULL WHERE id = %L', bc_draft));
  n := n + 1;
  IF r NOT LIKE 'ERROR 42501%' THEN
    failed := array_append(failed, ('b: a client cleared the person: ' || r)::text);
  END IF;
  n := n + 1;
  IF (SELECT reply_assignee_id FROM broadcasts WHERE id = bc_draft) IS DISTINCT FROM u_agent THEN
    failed := array_append(failed, 'b: the person changed on a refused UPDATE'::text);
  END IF;

  -- Another account's campaign naming its own person (service side).
  INSERT INTO broadcasts (user_id, account_id, name, template_name, reply_assignee_id)
  VALUES (u_other, b_acct, 'bra404 b', 't', u_other) RETURNING id INTO bc_b;

  -- ---------- c. the function ----------
  cv_new  := pg_temp.bra_chat(a_acct, u_owner, '971500404001');
  cv_eng  := pg_temp.bra_chat(a_acct, u_owner, '971500404002');
  cv_held := pg_temp.bra_chat(a_acct, u_owner, '971500404003');
  cv_gone := pg_temp.bra_chat(a_acct, u_owner, '971500404007');
  cv_view := pg_temp.bra_chat(a_acct, u_owner, '971500404008');
  cv_nopro := pg_temp.bra_chat(a_acct, u_owner, '971500404009');
  cv_b    := pg_temp.bra_chat(b_acct, u_other, '971500404004');
  cv_late := pg_temp.bra_chat(a_acct, u_owner, '971500404005');
  INSERT INTO contacts (account_id, user_id, phone, name)
  VALUES (a_acct, u_owner, '971500404006', 'BRA404 personal') RETURNING id INTO ct;
  INSERT INTO conversations (account_id, user_id, contact_id, personal_owner_id)
  VALUES (a_acct, u_holder, ct, u_holder) RETURNING id INTO cv_pers;
  UPDATE conversations SET human_engaged_at = now() - interval '30 days' WHERE id = cv_eng;
  UPDATE conversations SET assigned_agent_id = u_holder WHERE id = cv_held;
  -- Still held by people who can no longer work a chat: a deactivated
  -- member, a viewer, and an id with no profile in this account.
  UPDATE conversations SET assigned_agent_id = u_gone WHERE id = cv_gone;
  UPDATE conversations SET assigned_agent_id = u_viewer WHERE id = cv_view;
  UPDATE conversations SET assigned_agent_id = u_other WHERE id = cv_nopro;

  -- An untouched unassigned chat.
  j := assignment_broadcast_reply_assign(a_acct, cv_new, bc_named);
  n := n + 1;
  IF j->>'reason' IS DISTINCT FROM 'assigned' OR (j->>'assigned_to')::uuid IS DISTINCT FROM u_agent THEN
    failed := array_append(failed, ('c: untouched chat: ' || j::text)::text);
  END IF;
  SELECT assigned_agent_id, human_engaged_at INTO v_uuid, v_ts FROM conversations WHERE id = cv_new;
  n := n + 1;
  IF v_uuid IS DISTINCT FROM u_agent OR v_ts IS NULL THEN
    failed := array_append(failed, ('c: untouched chat not given/stamped: ' || coalesce(v_uuid::text, 'null'))::text);
  END IF;

  -- Engaged but unassigned: assigned all the same (the deliberate difference).
  j := assignment_broadcast_reply_assign(a_acct, cv_eng, bc_named);
  n := n + 1;
  IF j->>'reason' IS DISTINCT FROM 'assigned' THEN
    failed := array_append(failed, ('c: engaged unassigned chat: ' || j::text)::text);
  END IF;
  SELECT assigned_agent_id INTO v_uuid FROM conversations WHERE id = cv_eng;
  n := n + 1;
  IF v_uuid IS DISTINCT FROM u_agent THEN
    failed := array_append(failed, 'c: engaged chat was not given to the person'::text);
  END IF;

  -- Held by a colleague who can still work it: never taken.
  j := assignment_broadcast_reply_assign(a_acct, cv_held, bc_named);
  n := n + 1;
  IF j->>'reason' IS DISTINCT FROM 'already_assigned' THEN
    failed := array_append(failed, ('c: held chat: ' || j::text)::text);
  END IF;
  SELECT assigned_agent_id INTO v_uuid FROM conversations WHERE id = cv_held;
  n := n + 1;
  IF v_uuid IS DISTINCT FROM u_holder THEN
    failed := array_append(failed, 'c: a held chat changed hands'::text);
  END IF;
  -- Held by the named person already: nothing to do.
  j := assignment_broadcast_reply_assign(a_acct, cv_new, bc_named);
  n := n + 1;
  IF j->>'reason' IS DISTINCT FROM 'already_assigned' THEN
    failed := array_append(failed, ('c: the person''s own chat: ' || j::text)::text);
  END IF;

  -- Still held by someone who has left (deactivated, a viewer now, no
  -- profile here): nobody would see the reply, so it is given.
  j := assignment_broadcast_reply_assign(a_acct, cv_gone, bc_named);
  n := n + 1;
  IF j->>'reason' IS DISTINCT FROM 'assigned' THEN
    failed := array_append(failed, ('c: chat of a deactivated holder: ' || j::text)::text);
  END IF;
  SELECT assigned_agent_id INTO v_uuid FROM conversations WHERE id = cv_gone;
  n := n + 1;
  IF v_uuid IS DISTINCT FROM u_agent THEN
    failed := array_append(failed, 'c: a deactivated holder''s chat was not given to the person'::text);
  END IF;
  -- The contact goes with its chat, as on every assignment (169).
  SELECT c.user_id INTO v_uuid FROM contacts c
    JOIN conversations v ON v.contact_id = c.id WHERE v.id = cv_gone;
  n := n + 1;
  IF v_uuid IS DISTINCT FROM u_agent THEN
    failed := array_append(failed, 'c: the contact did not follow its chat'::text);
  END IF;
  j := assignment_broadcast_reply_assign(a_acct, cv_view, bc_named);
  n := n + 1;
  IF j->>'reason' IS DISTINCT FROM 'assigned' THEN
    failed := array_append(failed, ('c: chat held by a viewer: ' || j::text)::text);
  END IF;
  j := assignment_broadcast_reply_assign(a_acct, cv_nopro, bc_named);
  n := n + 1;
  IF j->>'reason' IS DISTINCT FROM 'assigned' THEN
    failed := array_append(failed, ('c: chat held by an id with no profile here: ' || j::text)::text);
  END IF;
  SELECT count(*) INTO n_given FROM conversations
   WHERE id IN (cv_view, cv_nopro) AND assigned_agent_id = u_agent;
  n := n + 1;
  IF n_given <> 2 THEN
    failed := array_append(failed, 'c: a viewer''s or a stranger''s chat was not given to the person'::text);
  END IF;

  -- Personal chat.
  j := assignment_broadcast_reply_assign(a_acct, cv_pers, bc_named);
  n := n + 1;
  IF j->>'reason' IS DISTINCT FROM 'personal' THEN
    failed := array_append(failed, ('c: personal chat: ' || j::text)::text);
  END IF;
  SELECT assigned_agent_id INTO v_uuid FROM conversations WHERE id = cv_pers;
  n := n + 1;
  IF v_uuid IS NOT NULL THEN
    failed := array_append(failed, 'c: a personal chat was assigned'::text);
  END IF;

  -- No person; another account's campaign under this account's id.
  j := assignment_broadcast_reply_assign(a_acct, cv_late, bc_none);
  n := n + 1;
  IF j->>'reason' IS DISTINCT FROM 'no_assignee' THEN
    failed := array_append(failed, ('c: broadcast without a person: ' || j::text)::text);
  END IF;
  j := assignment_broadcast_reply_assign(a_acct, cv_late, bc_b);
  n := n + 1;
  IF j->>'reason' IS DISTINCT FROM 'no_assignee' THEN
    failed := array_append(failed, ('c: another account''s broadcast: ' || j::text)::text);
  END IF;

  -- A chat of another account.
  j := assignment_broadcast_reply_assign(a_acct, cv_b, bc_named);
  n := n + 1;
  IF j->>'reason' IS DISTINCT FROM 'not_found' THEN
    failed := array_append(failed, ('c: other account''s chat: ' || j::text)::text);
  END IF;
  SELECT assigned_agent_id INTO v_uuid FROM conversations WHERE id = cv_b;
  n := n + 1;
  IF v_uuid IS NOT NULL THEN
    failed := array_append(failed, 'c: another account''s chat was assigned'::text);
  END IF;

  -- The person was deactivated after the campaign was made.
  UPDATE profiles SET deactivated_at = now() WHERE user_id = u_agent;
  j := assignment_broadcast_reply_assign(a_acct, cv_late, bc_named);
  n := n + 1;
  IF j->>'reason' IS DISTINCT FROM 'assignee_not_eligible' THEN
    failed := array_append(failed, ('c: deactivated person: ' || j::text)::text);
  END IF;
  SELECT assigned_agent_id INTO v_uuid FROM conversations WHERE id = cv_late;
  n := n + 1;
  IF v_uuid IS NOT NULL THEN
    failed := array_append(failed, 'c: a chat went to a deactivated person'::text);
  END IF;

  -- Why there is no UPDATE rule: a broadcast whose person has since left
  -- can still be updated (a WITH CHECK would refuse every such update).
  r := pg_temp.bra_try('authenticated', u_admin, format(
    'UPDATE public.broadcasts SET name = %L WHERE id = %L', 'bra404 draft renamed', bc_draft));
  n := n + 1;
  IF r <> 'ok' THEN
    failed := array_append(failed, ('d: a broadcast whose person left could not be updated: ' || r)::text);
  END IF;
  n := n + 1;
  IF (SELECT name FROM broadcasts WHERE id = bc_draft) IS DISTINCT FROM 'bra404 draft renamed' THEN
    failed := array_append(failed, 'd: the update of a broadcast whose person left was not stored'::text);
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT404', MESSAGE = 'verify-broadcast-reply-assignee rollback';
  EXCEPTION WHEN SQLSTATE 'ZT404' THEN
    NULL;
  END;

  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'broadcast reply assignee verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'broadcast reply assignee verification passed (% checks)', n;
END
$verify$;
