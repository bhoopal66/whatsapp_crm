-- verify-automation-number.sql — migration 443, by role. Everything is
-- rolled back. Fixture prefix: autonum-.
--
-- What a number for automatic messages may be, one per workspace, hidden
-- from every session and read by the server, nobody's to use (admins
-- included), never the default, routed or allocated, and what the browser
-- may read of it.

DO $verify$
DECLARE
  u_own UUID := '00000000-0000-4000-8000-000000443001';
  u_adm UUID := '00000000-0000-4000-8000-000000443002';
  u_lead UUID := '00000000-0000-4000-8000-000000443003';
  u_age UUID := '00000000-0000-4000-8000-000000443004';
  u_two UUID := '00000000-0000-4000-8000-000000443005';
  acct UUID; other UUID; team UUID; w UUID; wa UUID; wb UUID;
  ct UUID; cv UUID;
  r TEXT; cnt INT := 0; u UUID;
  failed TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.autonum_try(p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text; h text;
    BEGIN
      BEGIN
        IF p_uid IS NOT NULL THEN
          PERFORM set_config('request.jwt.claim.sub', p_uid::text, true);
          PERFORM set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
          SET LOCAL ROLE authenticated;
        ELSE
          SET LOCAL ROLE service_role;
        END IF;
        EXECUTE p_sql INTO v;
        RESET ROLE;
      EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS h = PG_EXCEPTION_HINT;
        RESET ROLE; v := SQLSTATE || coalesce(' ' || nullif(h, ''), '');
      END;
      PERFORM set_config('request.jwt.claim.sub', '', true);
      PERFORM set_config('request.jwt.claims', '', true);
      RETURN coalesce(v, 'null');
    END $body$
  $fn$;

  INSERT INTO auth.users (id, email) VALUES
    (u_own, 'autonum-own@example.invalid'), (u_adm, 'autonum-adm@example.invalid'),
    (u_lead, 'autonum-lead@example.invalid'), (u_age, 'autonum-age@example.invalid'),
    (u_two, 'autonum-two@example.invalid');
  SELECT id INTO acct FROM accounts WHERE owner_user_id = u_own;
  SELECT id INTO other FROM accounts WHERE owner_user_id = u_two;
  UPDATE profiles SET account_id = acct, account_role = 'admin' WHERE user_id = u_adm;
  UPDATE profiles SET account_id = acct, account_role = 'team_leader' WHERE user_id = u_lead;
  UPDATE profiles SET account_id = acct, account_role = 'agent' WHERE user_id = u_age;
  INSERT INTO teams (account_id, name) VALUES (acct, 'autonum-t') RETURNING id INTO team;
  INSERT INTO whatsapp_config (user_id, account_id, phone_number_id, access_token, provider, is_primary)
  VALUES (u_own, acct, 'autonum-w', 'x', 'openwa', true) RETURNING id INTO w;

  -- What it may be. (190 asks first whether the person may have their own.)
  UPDATE profiles SET may_connect_personal_whatsapp = true WHERE user_id IN (u_two, u_age);
  FOREACH r IN ARRAY ARRAY[
    '''whapi'', false, false, true',    -- not OpenWA
    '''openwa'', true, false, true',    -- the default number
    '''openwa'', false, true, true',    -- somebody's own
    '''openwa'', false, false, false'   -- open to everybody
  ] LOOP
    cnt := cnt + 1;
    r := r || ' -> ' || pg_temp.autonum_try(NULL, format(
      'INSERT INTO whatsapp_config (user_id, account_id, phone_number_id, access_token, automation_only,
         provider, is_primary, is_personal, access_restricted)
       VALUES (%L, %L, ''autonum-bad'', ''x'', true, %s) RETURNING id::text', u_two, other, r));
    IF r NOT LIKE '% -> 23514%' THEN failed := array_append(failed, 'allowed: ' || r); END IF;
  END LOOP;
  cnt := cnt + 1;
  r := pg_temp.autonum_try(NULL, format('UPDATE whatsapp_config SET automation_fallback = true WHERE id = %L RETURNING id::text', w));
  IF r <> '23514' THEN failed := array_append(failed, 'fallback on an ordinary number: ' || r); END IF;

  INSERT INTO whatsapp_config (user_id, account_id, phone_number_id, access_token, provider, is_primary,
                               access_restricted, automation_only, label)
  VALUES (u_adm, acct, 'autonum-a', 'x', 'openwa', false, true, true, 'autonum')
  RETURNING id INTO wa;
  cnt := cnt + 1;
  r := pg_temp.autonum_try(NULL, format(
    'INSERT INTO whatsapp_config (user_id, account_id, phone_number_id, access_token, provider, is_primary,
       access_restricted, automation_only) VALUES (%L, %L, ''autonum-a2'', ''x'', ''openwa'', false, true, true)
     RETURNING id::text', u_own, acct));
  IF r <> '23505' THEN failed := array_append(failed, 'a second one in the workspace: ' || r); END IF;
  INSERT INTO whatsapp_config (user_id, account_id, phone_number_id, access_token, provider, is_primary,
                               access_restricted, automation_only)
  VALUES (u_two, other, 'autonum-b', 'x', 'openwa', false, true, true) RETURNING id INTO wb;

  -- No session sees it; the ordinary number stays.
  FOREACH u IN ARRAY ARRAY[u_own, u_adm, u_lead, u_age] LOOP
    cnt := cnt + 1;
    r := pg_temp.autonum_try(u, format(
      'SELECT string_agg(id::text || automation_only::text, '','') FROM whatsapp_config WHERE account_id = %L', acct));
    IF r <> w::text || 'false' THEN failed := array_append(failed, 'numbers of ' || u || ': ' || r); END IF;
  END LOOP;
  cnt := cnt + 1;
  r := pg_temp.autonum_try(NULL, format(
    'SELECT count(*)::text FROM whatsapp_config WHERE account_id = %L AND automation_only AND NOT automation_fallback', acct));
  IF r <> '1' THEN failed := array_append(failed, 'the server reads it: ' || r); END IF;
  cnt := cnt + 1;
  IF NOT has_column_privilege('authenticated', 'public.whatsapp_config', 'automation_fallback', 'SELECT')
     OR NOT has_column_privilege('authenticated', 'public.whatsapp_config', 'automation_only', 'SELECT') THEN
    failed := array_append(failed, 'column grants');
  END IF;

  -- Nobody may use it, owners and admins included; the ordinary number
  -- stays everybody's.
  FOREACH u IN ARRAY ARRAY[u_own, u_adm, u_lead, u_age] LOOP
    cnt := cnt + 1;
    r := pg_temp.autonum_try(u, format('SELECT can_use_channel(%L,%L)::text || can_use_channel(%L,%L)::text', acct, wa, acct, w));
    IF r <> 'falsetrue' THEN failed := array_append(failed, u || ' may use it: ' || r); END IF;
  END LOOP;

  -- So no chat is moved to it: an admin moves one to the ordinary number only.
  INSERT INTO contacts (account_id, user_id, phone, name)
  VALUES (acct, u_adm, '971500443001', 'autonum-c') RETURNING id INTO ct;
  INSERT INTO conversations (account_id, user_id, contact_id)
  VALUES (acct, u_adm, ct) RETURNING id INTO cv;
  cnt := cnt + 1;
  r := pg_temp.autonum_try(u_adm, format('SELECT set_conversation_send_channel(%L,%L)::text', cv, wa));
  IF r <> '42501' THEN failed := array_append(failed, 'a chat moved to it: ' || r); END IF;
  cnt := cnt + 1;
  r := pg_temp.autonum_try(u_adm, format('SELECT (set_conversation_send_channel(%L,%L) IS NOT NULL)::text', cv, w));
  IF r <> 'true' THEN failed := array_append(failed, 'a chat moved to the ordinary number: ' || r); END IF;

  -- Never routed, allocated, opened to everybody or made the default.
  cnt := cnt + 1;
  r := pg_temp.autonum_try(NULL, format(
    'INSERT INTO whatsapp_routes (account_id, surface, config_id) VALUES (%L, ''api'', %L) RETURNING surface', acct, wa));
  IF r <> '22023 AUTOMATION_NUMBER' THEN failed := array_append(failed, 'routed: ' || r); END IF;
  cnt := cnt + 1;
  r := pg_temp.autonum_try(u_adm, format('SELECT set_channel_access(%L, ARRAY[%L]::uuid[], NULL)::text', wa, u_age));
  IF r <> '22023 AUTOMATION_NUMBER' THEN failed := array_append(failed, 'allocated to a person: ' || r); END IF;
  cnt := cnt + 1;
  r := pg_temp.autonum_try(u_adm, format('SELECT set_channel_access(%L, NULL, ARRAY[%L]::uuid[])::text', wa, team));
  IF r <> '22023 AUTOMATION_NUMBER' THEN failed := array_append(failed, 'allocated to a team: ' || r); END IF;
  cnt := cnt + 1;
  r := pg_temp.autonum_try(u_adm, format('SELECT set_channel_access(%L, ''{}'', ''{}'')::text', wa));
  IF r <> '23514' THEN failed := array_append(failed, 'opened to everybody: ' || r); END IF;
  cnt := cnt + 1;
  r := pg_temp.autonum_try(u_adm, format('SELECT set_primary_channel(%L)::text', wa));
  IF r <> '23514' THEN failed := array_append(failed, 'made the default: ' || r); END IF;
  -- A personal number keeps its own refusal (190).
  INSERT INTO whatsapp_config (user_id, account_id, phone_number_id, access_token, provider, is_primary, is_personal)
  VALUES (u_age, acct, 'autonum-p', 'x', 'openwa', false, true) RETURNING id INTO wb;
  cnt := cnt + 1;
  r := pg_temp.autonum_try(NULL, format(
    'INSERT INTO whatsapp_routes (account_id, surface, config_id) VALUES (%L, ''api'', %L) RETURNING surface', acct, wb));
  IF r <> '22023 PERSONAL_NUMBER' THEN failed := array_append(failed, 'personal number routed: ' || r); END IF;

  RAISE EXCEPTION 'autonum_done';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'autonum_done' THEN RAISE; END IF;
  END;
  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-automation-number: % of % failed: %', cardinality(failed), cnt, array_to_string(failed, '; ');
  END IF;
  IF cnt < 24 THEN RAISE EXCEPTION 'verify-automation-number: only % checks ran', cnt; END IF;
  RAISE NOTICE 'verify-automation-number: % checks passed', cnt;
END
$verify$;
