-- Behavioural regression suite for the chats behind the To submit
-- summaries (442).
--
-- The claim: each case with its id, number and contact, a link to the
-- group for a person who can read it, to the chat for one who can only
-- see that, to the case for anyone else, and the step's own wording.
-- After a summary went out: one line per chat (company and personal),
-- case and day, a second person joins it, a repeat changes nothing, a row
-- that is not sent writes nothing, another workspace never gets a line,
-- and the chat itself does not change. A line is read by whoever sees the
-- chat. The reminders of a group by day. The wording: admins only, with
-- {cases}, back to the built-in one on blank, updated_at left alone.
-- Grants.
--
-- ONE statement, as verify-to-submit-alerts.sql: the fixtures
-- (tosubmit-chats-) are rolled back by a sentinel exception and the
-- collected results survive. A writing call's result is taken first and
-- its effect read in a later statement.

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000442001';
  u_coord UUID := '00000000-0000-4000-8000-000000442002';  -- holds bank A1: reads its groups
  u_chat  UUID := '00000000-0000-4000-8000-000000442003';  -- chosen; the customer's chat is theirs
  u_none  UUID := '00000000-0000-4000-8000-000000442004';  -- chosen; sees neither
  u_pers  UUID := '00000000-0000-4000-8000-000000442005';  -- a personal chat with the customer
  u_bown  UUID := '00000000-0000-4000-8000-000000442006';
  a_acct  UUID;
  b_acct  UUID;
  wa      UUID;
  wb      UUID;
  ct_a    UUID;
  ct_p    UUID;
  ct_b    UUID;
  v_co    UUID;  -- the customer's company chat
  v_pe    UUID;  -- and the personal one
  k_group UUID;
  k_plain UUID;
  k_b     UUID;
  g_group UUID;
  s_coord UUID;
  s_chat  UUID;
  s_none  UUID;
  s_old   UUID;
  v_named JSONB;
  v_since TIMESTAMPTZ := now() - interval '5 days';
  v_day   DATE;
  j       JSONB;
  claims  JSONB := '{}';
  before  TEXT;
  r       TEXT;
  i1      INT;
  i2      INT;
  n       INT := 0;
  failed  TEXT[] := '{}';
BEGIN
  BEGIN
  -- Run a statement as p_role signed in as p_uid: a SELECT's value,
  -- 'ok', or 'ERROR <sqlstate> <hint>: <message>'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.tc_try(p_role text, p_uid uuid, p_sql text)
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
        RETURN 'ERROR ' || SQLSTATE || ' ' || h || ': ' || SQLERRM;
      END;
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.tc_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  -- A group with a case To submit since p_since; returns the case.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.tc_case(p_acct uuid, p_contact uuid, p_channel uuid, p_agent uuid,
                                    p_company text, p_since timestamptz)
    RETURNS uuid LANGUAGE plpgsql AS $body$
    DECLARE g uuid; k uuid;
    BEGIN
      INSERT INTO public.submission_groups (account_id, submission_ref, contact_id, channel_id, subject, customer_name,
                                            submission_status, submission_status_at, created_at)
      VALUES (p_acct, 'TC442-' || p_company, p_contact, p_channel, 'tc442', p_company, 'To submit', p_since, p_since)
      RETURNING id INTO g;
      INSERT INTO public.cases (account_id, group_id, agent_id, contact_id, bank_code, stage)
      VALUES (p_acct, g, p_agent, p_contact, 'A1', 'Submitted') RETURNING id INTO k;
      RETURN k;
    END $body$
  $fn$;
  -- "company:contact:open" of each case of a claim, in its order.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.tc_open(p jsonb)
    RETURNS text LANGUAGE sql AS $body$
      SELECT string_agg((x->>'company') || ':' || coalesce(x->>'contact', '-') || ':' || (x->>'open'), ' ' ORDER BY ord)
        FROM jsonb_array_elements(p->'cases') WITH ORDINALITY AS e(x, ord)
    $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'tosubmit-chats-owner@example.invalid'), (u_coord, 'tosubmit-chats-coord@example.invalid'),
    (u_chat, 'tosubmit-chats-chat@example.invalid'), (u_none, 'tosubmit-chats-none@example.invalid'),
    (u_pers, 'tosubmit-chats-pers@example.invalid'), (u_bown, 'tosubmit-chats-bown@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_bown;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision two accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_coord, u_chat, u_none, u_pers);
  DELETE FROM team_activity_settings WHERE account_id IN (a_acct, b_acct);
  INSERT INTO case_banks (account_id, code, name) VALUES (a_acct, 'A1', 'Bank One'), (b_acct, 'A1', 'Bank One of B')
  ON CONFLICT DO NOTHING;
  INSERT INTO coordinator_banks (account_id, user_id, bank_code) VALUES (a_acct, u_coord, 'A1');
  INSERT INTO member_whatsapp_numbers (account_id, user_id, phone) VALUES
    (a_acct, u_coord, '971554420002'), (a_acct, u_chat, '971554420003'), (a_acct, u_none, '971554420004');
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'TC442-A', 'x', 'connected', true) RETURNING id INTO wa;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_bown, b_acct, 'whapi', 'TC442-B', 'x', 'connected', true) RETURNING id INTO wb;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_owner, '971500442001', 'Sara') RETURNING id INTO ct_a;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_owner, '971500442002', ' plain ') RETURNING id INTO ct_p;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (b_acct, u_bown, '971500442003', 'In B') RETURNING id INTO ct_b;
  INSERT INTO conversations (account_id, user_id, contact_id, assigned_agent_id)
  VALUES (a_acct, u_owner, ct_a, u_chat) RETURNING id INTO v_co;
  INSERT INTO conversations (account_id, user_id, contact_id, personal_owner_id)
  VALUES (a_acct, u_pers, ct_a, u_pers) RETURNING id INTO v_pe;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (b_acct, u_bown, ct_b);
  k_group := pg_temp.tc_case(a_acct, ct_a, wa, u_owner, 'Grouped', v_since);
  k_plain := pg_temp.tc_case(a_acct, ct_p, wa, u_owner, 'Plain', v_since + interval '1 hour');
  k_b := pg_temp.tc_case(b_acct, ct_b, wb, u_bown, 'InB', v_since);
  SELECT group_id INTO g_group FROM cases WHERE id = k_group;
  UPDATE submission_groups SET wa_create_claim = gen_random_uuid(), wa_create_claimed_until = now() + interval '1 minute'
   WHERE id = g_group;
  UPDATE submission_groups SET wa_group_id = '120363000000442001@g.us', wa_create_claim = NULL, wa_create_claimed_until = NULL
   WHERE id = g_group;

  -- ---------- 1. the wording ----------
  r := pg_temp.tc_try('authenticated', u_coord, $q$SELECT public.staff_alert_to_submit_text_save('to_submit_people', 'x {cases}')$q$);
  n := n + 1; failed := failed || pg_temp.tc_ok(r LIKE 'ERROR 42501%',
    'an agent saved the wording (' || r || ')');
  r := pg_temp.tc_try('authenticated', u_owner, $q$SELECT public.staff_alert_to_submit_text_save('people', 'x {cases}')$q$);
  n := n + 1; failed := failed || pg_temp.tc_ok(r LIKE 'ERROR 22023 bad_step%',
    'a bad step was accepted (' || r || ')');
  r := pg_temp.tc_try('authenticated', u_owner, $q$SELECT public.staff_alert_to_submit_text_save('to_submit_people', 'no list')$q$);
  n := n + 1; failed := failed || pg_temp.tc_ok(r LIKE 'ERROR 22023 bad_text%',
    'a text without {cases} was accepted (' || r || ')');
  r := pg_temp.tc_try('authenticated', u_owner, $q$SELECT public.staff_alert_to_submit_text_save('to_submit_people', '{cases}' || repeat('x', 1994))$q$);
  n := n + 1; failed := failed || pg_temp.tc_ok(r LIKE 'ERROR 22023 bad_text%',
    '2001 characters were accepted (' || left(r, 80) || ')');
  r := pg_temp.tc_try('authenticated', u_owner, $q$SELECT public.staff_alert_to_submit_text_save('to_submit_people', E'\n  \n  Hi\n\n{cases}\n\n')$q$);
  SELECT to_jsonb(x) INTO j FROM staff_alert_to_submit x WHERE x.account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.tc_ok(j->>'people_text' = E'  Hi\n\n{cases}' AND j->'coordinator_text' = 'null' AND j->'enabled' = 'false',
    'the first wording did not make a switched-off row (' || r || ' ' || coalesce(j::text, 'null') || ')');
  UPDATE staff_alert_to_submit SET enabled = true, people_ids = ARRAY[u_chat, u_none], updated_at = now() - interval '9 days'
   WHERE account_id = a_acct;
  r := pg_temp.tc_try('authenticated', u_owner, $q$SELECT public.staff_alert_to_submit_text_save('to_submit_coordinators', 'C {cases}')$q$);
  r := pg_temp.tc_try('authenticated', u_owner, 'SELECT public.staff_alert_to_submit_get()::text');
  n := n + 1; failed := failed || pg_temp.tc_ok(r::jsonb->'settings'->>'coordinator_text' = 'C {cases}' AND r::jsonb->'settings' ? 'people_text',
    'the settings do not carry the wording (' || r || ')');
  r := pg_temp.tc_try('authenticated', u_owner, $q$SELECT public.staff_alert_to_submit_text_save('to_submit_coordinators', E' \n ')$q$);
  SELECT to_jsonb(x) INTO j FROM staff_alert_to_submit x WHERE x.account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.tc_ok(j->'coordinator_text' = 'null' AND j->>'people_text' LIKE '%{cases}',
    'a blank text did not bring back the built-in wording of its step (' || j::text || ')');
  n := n + 1; failed := failed || pg_temp.tc_ok((j->>'updated_at')::timestamptz = now() - interval '9 days',
    'saving the wording changed updated_at');

  -- ---------- 2. the claim ----------
  FOR i IN 1..4 LOOP
    j := staff_alert_to_submit_claim(a_acct, u_owner, now());
    EXIT WHEN j IS NULL;
    claims := claims || jsonb_build_object(j->>'phone', j);
  END LOOP;
  SELECT string_agg(key, ' ' ORDER BY key) INTO r FROM jsonb_object_keys(claims) AS key;
  n := n + 1; failed := failed || pg_temp.tc_ok(r = '971554420002 971554420003 971554420004',
    'the claims are not one per person (' || coalesce(r, 'null') || ')');
  r := pg_temp.tc_open(claims->'971554420002');
  n := n + 1; failed := failed || pg_temp.tc_ok(r = 'Grouped:Sara:group Plain:-:case',
    'links of a person who reads the groups (' || coalesce(r, 'null') || ')');
  r := pg_temp.tc_open(claims->'971554420003');
  n := n + 1; failed := failed || pg_temp.tc_ok(r = 'Grouped:Sara:chat Plain:-:case',
    'links of a person who sees only the chat (' || coalesce(r, 'null') || ')');
  r := pg_temp.tc_open(claims->'971554420004');
  n := n + 1; failed := failed || pg_temp.tc_ok(r = 'Grouped:Sara:case Plain:-:case',
    'links of a person who sees neither (' || coalesce(r, 'null') || ')');
  j := claims->'971554420003'->'cases'->0;
  n := n + 1; failed := failed || pg_temp.tc_ok(j->>'id' = k_group::text AND j->>'ref' = (SELECT ref_number FROM cases WHERE id = k_group) AND j->>'ref' LIKE 'SUB-%'
    AND j->>'bank' = 'Bank One' AND (j->>'since')::timestamptz = v_since,
    'a case lost its id, number, bank or time (' || j::text || ')');
  n := n + 1; failed := failed || pg_temp.tc_ok(claims->'971554420003'->>'text' = E'  Hi\n\n{cases}' AND claims->'971554420002'->'text' = 'null',
    'the claim does not carry the step''s own wording');

  -- ---------- 3. after it went out ----------
  s_coord := (claims->'971554420002'->>'send_id')::uuid;
  s_chat := (claims->'971554420003'->>'send_id')::uuid;
  s_none := (claims->'971554420004'->>'send_id')::uuid;
  SELECT local_date INTO v_day FROM staff_alert_sends WHERE id = s_chat;
  -- With a case of another workspace, one that is gone, and a name that
  -- must not be kept.
  v_named := jsonb_build_array(
    jsonb_build_object('id', k_group, 'since', v_since, 'company', 'Grouped'),
    jsonb_build_object('id', k_plain, 'since', v_since),
    jsonb_build_object('id', k_b, 'since', v_since),
    jsonb_build_object('id', gen_random_uuid(), 'since', v_since));
  -- now() stands still in here: an old time, so a bump would show.
  ALTER TABLE conversations DISABLE TRIGGER USER;
  UPDATE conversations SET updated_at = now() - interval '1 day' WHERE account_id IN (a_acct, b_acct);
  ALTER TABLE conversations ENABLE TRIGGER USER;
  SELECT string_agg(to_jsonb(v)::text, ' ' ORDER BY v.id) INTO before FROM conversations v WHERE v.account_id IN (a_acct, b_acct);

  i1 := staff_alert_to_submit_sent(s_chat, v_named);
  SELECT count(*) INTO i2 FROM conversation_events WHERE kind = 'to_submit_reminder' AND account_id IN (a_acct, b_acct);
  n := n + 1; failed := failed || pg_temp.tc_ok(i1 = 0 AND i2 = 0 AND (SELECT cases IS NULL FROM staff_alert_sends WHERE id = s_chat),
    'a summary that did not go out wrote a line');
  PERFORM staff_alert_finish(s_coord, 'sent', 'x', 'm1', NULL);
  PERFORM staff_alert_finish(s_chat, 'sent', 'x', 'm2', NULL);
  PERFORM staff_alert_finish(s_none, 'failed', NULL, NULL, 'uncertain');
  i1 := staff_alert_to_submit_sent(s_none, v_named);
  n := n + 1; failed := failed || pg_temp.tc_ok(i1 = 0,
    'a failed summary wrote a line');
  i1 := staff_alert_to_submit_sent(s_chat, v_named);
  SELECT count(*) INTO i2 FROM conversation_events WHERE kind = 'to_submit_reminder' AND conversation_id IN (v_co, v_pe);
  n := n + 1; failed := failed || pg_temp.tc_ok(i1 = 2 AND i2 = 2,
    format('not one line in each chat of the customer (%s, %s)', i1, i2));
  SELECT count(*) INTO i2 FROM conversation_events WHERE kind = 'to_submit_reminder' AND account_id = b_acct;
  n := n + 1; failed := failed || pg_temp.tc_ok(i2 = 0,
    'another workspace got a line');
  SELECT to_jsonb(e) INTO j FROM conversation_events e WHERE e.conversation_id = v_co AND e.kind = 'to_submit_reminder';
  n := n + 1; failed := failed || pg_temp.tc_ok(j->'actor_user_id' = 'null' AND j->'details' = jsonb_build_object(
      'case_id', k_group, 'ref', (SELECT ref_number FROM cases WHERE id = k_group), 'bank', 'Bank One',
      'since', v_since, 'day', v_day, 'people', jsonb_build_array(u_chat)),
    'the line says something else (' || coalesce(j::text, 'null') || ')');
  SELECT cases INTO j FROM staff_alert_sends WHERE id = s_chat;
  n := n + 1; failed := failed || pg_temp.tc_ok(jsonb_array_length(j) = 4 AND j->0 = jsonb_build_object('id', k_group, 'since', v_since),
    'the log does not keep ids and times only (' || coalesce(j::text, 'null') || ')');

  -- A second person joins the line; a repeat of either changes nothing.
  i1 := staff_alert_to_submit_sent(s_coord, v_named);
  i1 := staff_alert_to_submit_sent(s_coord, v_named);
  i2 := staff_alert_to_submit_sent(s_chat, v_named);
  SELECT string_agg((e.details->'people')::text, ' ') INTO r
    FROM conversation_events e WHERE e.kind = 'to_submit_reminder' AND e.account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.tc_ok(i1 = 2 AND i2 = 2 AND r = jsonb_build_array(u_chat, u_coord)::text || ' ' || jsonb_build_array(u_chat, u_coord)::text,
    'a second person did not join the line once (' || coalesce(r, 'null') || ')');
  SELECT string_agg(to_jsonb(v)::text, ' ' ORDER BY v.id) INTO r FROM conversations v WHERE v.account_id IN (a_acct, b_acct);
  n := n + 1; failed := failed || pg_temp.tc_ok(r = before,
    'a line changed its chat');

  -- ---------- 4. who reads the line ----------
  before := 'SELECT count(*)::text FROM public.conversation_events WHERE kind = ''to_submit_reminder''';
  r := pg_temp.tc_try('authenticated', u_chat, before);
  n := n + 1; failed := failed || pg_temp.tc_ok(r = '1',
    'a person who sees the company chat does not read its line alone (' || r || ')');
  r := pg_temp.tc_try('authenticated', u_pers, before);
  n := n + 1; failed := failed || pg_temp.tc_ok(r = '1',
    'the owner of the personal chat does not read its line alone (' || r || ')');
  r := pg_temp.tc_try('authenticated', u_none, before);
  n := n + 1; failed := failed || pg_temp.tc_ok(r = '0',
    'a person who sees neither chat reads a line (' || r || ')');
  r := pg_temp.tc_try('authenticated', u_bown, before);
  n := n + 1; failed := failed || pg_temp.tc_ok(r = '0',
    'another workspace reads a line (' || r || ')');

  -- ---------- 5. the reminders of a group, by day ----------
  INSERT INTO staff_alert_sends (account_id, automation, rule_name, user_id, local_date, status, sent_at)
  VALUES (a_acct, 'to_submit_people', 'x', u_none, v_day - 1, 'sent', now() - interval '1 day') RETURNING id INTO s_old;
  i1 := staff_alert_to_submit_sent(s_old, jsonb_build_array(jsonb_build_object('id', k_group, 'since', v_since)));
  UPDATE staff_alert_sends SET sent_at = now() - interval '2 minutes' WHERE id = s_coord;
  UPDATE staff_alert_sends SET sent_at = now() - interval '1 minute' WHERE id = s_chat;
  SELECT jsonb_agg(to_jsonb(x)) INTO j FROM to_submit_reminders(a_acct, g_group) x;
  n := n + 1; failed := failed || pg_temp.tc_ok(jsonb_array_length(j) = 2
    AND j->0 = jsonb_build_object('day', v_day - 1, 'at', now() - interval '1 day', 'since', v_since, 'people', jsonb_build_array(u_none))
    AND j->1 = jsonb_build_object('day', v_day, 'at', now() - interval '2 minutes', 'since', v_since, 'people', jsonb_build_array(u_coord, u_chat)),
    'the reminders are not one row per day, oldest first (' || coalesce(j::text, 'null') || ')');
  SELECT count(*) INTO i2 FROM to_submit_reminders(b_acct, g_group);
  n := n + 1; failed := failed || pg_temp.tc_ok(i2 = 0,
    'another workspace reads the reminders of a group');

  -- ---------- 6. grants ----------
  SELECT string_agg(f || '/' || who, ' ') INTO r
    FROM unnest(ARRAY['public.staff_alert_to_submit_claim(uuid,uuid,timestamptz)',
                      'public.staff_alert_to_submit_sent(uuid,jsonb)',
                      'public.to_submit_reminders(uuid,uuid)']) f,
         unnest(ARRAY['anon', 'authenticated', 'service_role']) who
   WHERE has_function_privilege(who, f, 'EXECUTE') <> (who = 'service_role');
  n := n + 1; failed := failed || pg_temp.tc_ok(r IS NULL,
    'grants: ' || coalesce(r, ''));
  n := n + 1; failed := failed || pg_temp.tc_ok(has_function_privilege('authenticated', 'public.staff_alert_to_submit_text_save(text,text)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.staff_alert_to_submit_text_save(text,text)', 'EXECUTE')
    AND NOT has_function_privilege('service_role', 'public.staff_alert_to_submit_text_save(text,text)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'private.to_submit_case_links(jsonb,uuid)', 'EXECUTE')
    AND NOT has_function_privilege('service_role', 'private.to_submit_case_links(jsonb,uuid)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'private.to_submit_audience(public.staff_alert_to_submit,timestamptz)', 'EXECUTE'),
    'grants: the wording or a private function is open to the wrong role');

  -- A customer's data export never names the staff who were reminded.
  n := n + 1; failed := failed || pg_temp.tc_ok(
    public.privacy_strip('{"id": 1, "details": {"day": "2026-12-16", "people": ["x"]}}'::jsonb)
      = '{"id": 1, "details": {"day": "2026-12-16"}}'::jsonb
    AND public.privacy_strip('{"id": 1, "details": null}'::jsonb) = '{"id": 1, "details": null}'::jsonb,
    'export: the reminded staff are in it');

  -- Undo every fixture; `failed` and `n` survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZT442', MESSAGE = 'verify-to-submit-chats rollback';
  EXCEPTION WHEN SQLSTATE 'ZT442' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'To submit chats verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'To submit chats verification passed (% checks)', n;
END
$verify$;
