-- Behavioural regression suite for members' personal WhatsApp numbers
-- (migration 414).
--
-- Only an owner / admin of the active workspace sets a number, for any
-- member of it (their own included, any role, deactivated too), through
-- set_member_whatsapp_number(); 5-25 digits only (the RPC and the
-- table's CHECK both refuse anything else); a blank or NULL number
-- clears it; a second call replaces it and names its writer. Owners and
-- admins read every row of the workspace, any other member only their
-- own; no client writes the table. The number goes when the person's
-- profile is deleted or moved to another workspace.
--
-- ONE statement on purpose, as verify-coordinator-phones.sql: the
-- fixtures are rolled back by a sentinel exception and the collected
-- results survive. A writing call's result is assigned first and its
-- effect read in a later statement.

DO $verify$
DECLARE
  u_owner    UUID := '00000000-0000-4000-8000-000000414001';
  u_admin    UUID := '00000000-0000-4000-8000-000000414002';
  u_agent    UUID := '00000000-0000-4000-8000-000000414003';
  u_lead     UUID := '00000000-0000-4000-8000-000000414004';
  u_viewer   UUID := '00000000-0000-4000-8000-000000414005';
  u_offadmin UUID := '00000000-0000-4000-8000-000000414006';  -- deactivated admin
  u_away     UUID := '00000000-0000-4000-8000-000000414007';  -- owner of another workspace
  u_awayadm  UUID := '00000000-0000-4000-8000-000000414008';  -- admin of that other workspace
  u_offagent UUID := '00000000-0000-4000-8000-000000414009';  -- deactivated agent
  u_leaver   UUID := '00000000-0000-4000-8000-000000414010';  -- profile deleted
  u_mover    UUID := '00000000-0000-4000-8000-000000414011';  -- profile moved away
  u_stayer   UUID := '00000000-0000-4000-8000-000000414012';  -- profile renamed
  u_guest    UUID := '00000000-0000-4000-8000-000000414013';  -- a partner bank's guest
  a_acct     UUID;
  b_acct     UUID;
  q_phone    TEXT;
  q_set      TEXT;
  q_clear    TEXT;
  blank      TEXT;
  bad        TEXT;
  others     TEXT;
  r          TEXT;
  n          INT := 0;
  failed     TEXT[] := '{}';
BEGIN
  BEGIN
  -- Run a statement as p_role (NULL: as the current user) signed in as
  -- p_uid: a SELECT's value, 'ok', or 'ERROR <sqlstate> <hint>: <message>'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.mwn_try(p_role text, p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text; h text;
    BEGIN
      BEGIN
        IF p_role IS NOT NULL THEN
          PERFORM set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
          PERFORM set_config('request.jwt.claims',
            json_build_object('sub', p_uid, 'role', p_role)::text, true);
          EXECUTE format('SET LOCAL ROLE %I', p_role);
        END IF;
        IF p_sql ILIKE 'select%' OR p_sql ILIKE 'with%' THEN
          EXECUTE p_sql INTO v;
        ELSE
          EXECUTE p_sql;
        END IF;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN coalesce(v, 'ok');
      EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS h = PG_EXCEPTION_HINT;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ERROR ' || SQLSTATE || ' ' || coalesce(nullif(h, ''), '-') || ': ' || SQLERRM;
      END;
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.mwn_check(p_name text, p_role text, p_uid uuid, p_sql text, p_like text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text := pg_temp.mwn_try(p_role, p_uid, p_sql);
    BEGIN
      RETURN CASE WHEN v LIKE p_like THEN NULL ELSE p_name || ' (' || v || ')' END;
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.mwn_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner,    'mwn414-owner@example.invalid'),
    (u_admin,    'mwn414-admin@example.invalid'),
    (u_agent,    'mwn414-agent@example.invalid'),
    (u_lead,     'mwn414-lead@example.invalid'),
    (u_viewer,   'mwn414-viewer@example.invalid'),
    (u_offadmin, 'mwn414-offadmin@example.invalid'),
    (u_away,     'mwn414-away@example.invalid'),
    (u_awayadm,  'mwn414-awayadm@example.invalid'),
    (u_offagent, 'mwn414-offagent@example.invalid'),
    (u_leaver,   'mwn414-leaver@example.invalid'),
    (u_mover,    'mwn414-mover@example.invalid'),
    (u_stayer,   'mwn414-stayer@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_away;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision two accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'admin' WHERE user_id IN (u_admin, u_offadmin);
  UPDATE profiles SET account_id = a_acct, account_role = 'agent'
   WHERE user_id IN (u_agent, u_offagent, u_leaver, u_mover, u_stayer);
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id = u_lead;
  UPDATE profiles SET account_id = a_acct, account_role = 'viewer' WHERE user_id = u_viewer;
  UPDATE profiles SET account_id = b_acct, account_role = 'admin' WHERE user_id = u_awayadm;
  UPDATE profiles SET deactivated_at = now() WHERE user_id IN (u_offadmin, u_offagent);
  -- u_owner and u_away keep the owner role their sign-up gave them.

  q_phone := 'SELECT coalesce(string_agg(phone, '','' ORDER BY phone), ''none'') FROM member_whatsapp_numbers WHERE user_id = %L';
  q_set   := 'SELECT coalesce(set_member_whatsapp_number(%L, %L), ''null'')';
  q_clear := 'SELECT coalesce(set_member_whatsapp_number(%L, %s), ''null'')';

  -- ---------- 1. refused callers ----------
  n := n + 1; failed := failed || pg_temp.mwn_check('an agent could set a number',
    'authenticated', u_agent, format(q_set, u_agent, '971504140001'), 'ERROR 42501 %');
  n := n + 1; failed := failed || pg_temp.mwn_check('a team leader could set a number',
    'authenticated', u_lead, format(q_set, u_agent, '971504140001'), 'ERROR 42501 %');
  n := n + 1; failed := failed || pg_temp.mwn_check('a viewer could set a number',
    'authenticated', u_viewer, format(q_set, u_viewer, '971504140001'), 'ERROR 42501 %');
  n := n + 1; failed := failed || pg_temp.mwn_check('a deactivated admin could set a number',
    'authenticated', u_offadmin, format(q_set, u_agent, '971504140001'), 'ERROR 42501 %');
  n := n + 1; failed := failed || pg_temp.mwn_check('anon could call set_member_whatsapp_number',
    'anon', NULL, format(q_set, u_agent, '971504140001'), 'ERROR 42501 %');
  n := n + 1; failed := failed || pg_temp.mwn_check('another workspace''s admin could set this workspace''s member''s number',
    'authenticated', u_awayadm, format(q_set, u_agent, '971504140001'), 'ERROR 22023 not_a_member:%');
  n := n + 1; failed := failed || pg_temp.mwn_check('a refused call stored a number',
    NULL, NULL, format('SELECT count(*)::text FROM member_whatsapp_numbers WHERE account_id IN (%L, %L)', a_acct, b_acct), '0');

  -- ---------- 2. refused input ----------
  FOREACH bad IN ARRAY ARRAY['+971501234567', '97150 1234', '1234', repeat('9', 26), 'abc12345'] LOOP
    n := n + 1; failed := failed || pg_temp.mwn_check(format('the number %L was accepted', bad),
      'authenticated', u_owner, format(q_set, u_agent, bad), 'ERROR 22023 invalid_phone:%');
  END LOOP;
  n := n + 1; failed := failed || pg_temp.mwn_check('a NULL person was accepted',
    'authenticated', u_owner, 'SELECT set_member_whatsapp_number(NULL, ''971504140001'')', 'ERROR 22023 %');
  n := n + 1; failed := failed || pg_temp.mwn_check('a refused number was stored',
    NULL, NULL, format('SELECT count(*)::text FROM member_whatsapp_numbers WHERE account_id = %L', a_acct), '0');

  -- ---------- 3. set: owner and admin, anyone, any role ----------
  r := pg_temp.mwn_try('authenticated', u_owner, format(q_set, u_agent, '971504140003'));
  n := n + 1; failed := failed || pg_temp.mwn_ok(r = '971504140003', format('the owner could not set an agent''s number (%s)', r));
  r := pg_temp.mwn_try('authenticated', u_owner, format(q_set, u_owner, '971504140001'));
  n := n + 1; failed := failed || pg_temp.mwn_ok(r = '971504140001', format('the owner could not set their own number (%s)', r));
  r := pg_temp.mwn_try('authenticated', u_owner, format(q_set, u_admin, '971504140002'));
  n := n + 1; failed := failed || pg_temp.mwn_ok(r = '971504140002', format('the owner could not set an admin''s number (%s)', r));
  r := pg_temp.mwn_try('authenticated', u_admin, format(q_set, u_admin, '971504140022'));
  n := n + 1; failed := failed || pg_temp.mwn_ok(r = '971504140022', format('an admin could not set their own number (%s)', r));
  r := pg_temp.mwn_try('authenticated', u_admin, format(q_set, u_owner, '971504140011'));
  n := n + 1; failed := failed || pg_temp.mwn_ok(r = '971504140011', format('an admin could not set the owner''s number (%s)', r));
  r := pg_temp.mwn_try('authenticated', u_admin, format(q_set, u_lead, '971504140004'));
  n := n + 1; failed := failed || pg_temp.mwn_ok(r = '971504140004', format('an admin could not set a team leader''s number (%s)', r));
  r := pg_temp.mwn_try('authenticated', u_admin, format(q_set, u_viewer, '971504140005'));
  n := n + 1; failed := failed || pg_temp.mwn_ok(r = '971504140005', format('an admin could not set a viewer''s number (%s)', r));
  r := pg_temp.mwn_try('authenticated', u_admin, format(q_set, u_offagent, '971504140009'));
  n := n + 1; failed := failed || pg_temp.mwn_ok(r = '971504140009', format('an admin could not set a deactivated member''s number (%s)', r));
  -- The bounds: 5 and 25 digits are numbers.
  r := pg_temp.mwn_try('authenticated', u_owner, format(q_set, u_leaver, '12345'));
  n := n + 1; failed := failed || pg_temp.mwn_ok(r = '12345', format('a 5-digit number was refused (%s)', r));
  r := pg_temp.mwn_try('authenticated', u_owner, format(q_set, u_mover, repeat('8', 25)));
  n := n + 1; failed := failed || pg_temp.mwn_ok(r = repeat('8', 25), format('a 25-digit number was refused (%s)', r));
  r := pg_temp.mwn_try('authenticated', u_owner, format(q_set, u_stayer, '971504140012'));
  n := n + 1; failed := failed || pg_temp.mwn_ok(r = '971504140012', format('fixture: stayer number (%s)', r));
  -- The other workspace's own number, for its reads below.
  r := pg_temp.mwn_try('authenticated', u_away, format(q_set, u_awayadm, '971504140008'));
  n := n + 1; failed := failed || pg_temp.mwn_ok(r = '971504140008', format('another workspace''s owner could not set their admin''s number (%s)', r));

  n := n + 1; failed := failed || pg_temp.mwn_check('the owner''s own number was not stored',
    NULL, NULL, format(q_phone, u_owner), '971504140011');
  n := n + 1; failed := failed || pg_temp.mwn_check('the deactivated member''s number was not stored',
    NULL, NULL, format(q_phone, u_offagent), '971504140009');

  -- ---------- 4. replace ----------
  n := n + 1; failed := failed || pg_temp.mwn_check('the first writer is not recorded',
    NULL, NULL, format('SELECT updated_by::text FROM member_whatsapp_numbers WHERE user_id = %L', u_agent), u_owner::text);
  r := pg_temp.mwn_try('authenticated', u_admin, format(q_set, u_agent, '971504140033'));
  n := n + 1; failed := failed || pg_temp.mwn_ok(r = '971504140033', format('an admin could not replace a number (%s)', r));
  n := n + 1; failed := failed || pg_temp.mwn_check('replacing did not leave one row with the new number',
    NULL, NULL, format(q_phone, u_agent), '971504140033');
  n := n + 1; failed := failed || pg_temp.mwn_check('the replacing writer is not recorded',
    NULL, NULL, format('SELECT updated_by::text FROM member_whatsapp_numbers WHERE user_id = %L', u_agent), u_admin::text);

  -- ---------- 5. blank clears ----------
  FOREACH blank IN ARRAY ARRAY['NULL', '''''', '''   ''', 'E'' \t\n'''] LOOP
    r := pg_temp.mwn_try('authenticated', u_admin, format(q_set, u_viewer, '971504140055'));
    n := n + 1; failed := failed || pg_temp.mwn_ok(r = '971504140055', format('fixture: number before clearing with %s (%s)', blank, r));
    r := pg_temp.mwn_try('authenticated', u_admin, format(q_clear, u_viewer, blank));
    n := n + 1; failed := failed || pg_temp.mwn_ok(r = 'null', format('%s did not return NULL (%s)', blank, r));
    n := n + 1; failed := failed || pg_temp.mwn_check(format('%s did not clear the number', blank),
      NULL, NULL, format(q_phone, u_viewer), 'none');
  END LOOP;

  -- ---------- 6. who reads ----------
  -- Rows now in this workspace: owner, admin, agent, lead, offagent,
  -- leaver, mover, stayer (8); the viewer's was cleared.
  n := n + 1; failed := failed || pg_temp.mwn_check('fixture: this workspace does not hold 8 numbers',
    NULL, NULL, format('SELECT count(*)::text FROM member_whatsapp_numbers WHERE account_id = %L', a_acct), '8');
  n := n + 1; failed := failed || pg_temp.mwn_check('the owner does not read every number of the workspace',
    'authenticated', u_owner, 'SELECT count(*)::text FROM member_whatsapp_numbers', '8');
  n := n + 1; failed := failed || pg_temp.mwn_check('an admin does not read every number of the workspace',
    'authenticated', u_admin, 'SELECT count(*)::text FROM member_whatsapp_numbers', '8');
  n := n + 1; failed := failed || pg_temp.mwn_check('an agent does not read only their own number',
    'authenticated', u_agent, 'SELECT count(*)::text || '':'' || string_agg(user_id::text, '','') FROM member_whatsapp_numbers',
    '1:' || u_agent::text);
  n := n + 1; failed := failed || pg_temp.mwn_check('a team leader does not read only their own number',
    'authenticated', u_lead, 'SELECT count(*)::text || '':'' || string_agg(user_id::text, '','') FROM member_whatsapp_numbers',
    '1:' || u_lead::text);
  n := n + 1; failed := failed || pg_temp.mwn_check('a viewer with no number reads a number',
    'authenticated', u_viewer, 'SELECT count(*)::text FROM member_whatsapp_numbers', '0');
  n := n + 1; failed := failed || pg_temp.mwn_check('a deactivated admin reads a number',
    'authenticated', u_offadmin, 'SELECT count(*)::text FROM member_whatsapp_numbers', '0');
  n := n + 1; failed := failed || pg_temp.mwn_check('another workspace''s owner reads this workspace''s numbers',
    'authenticated', u_away, format('SELECT count(*)::text FROM member_whatsapp_numbers WHERE account_id = %L', a_acct), '0');
  n := n + 1; failed := failed || pg_temp.mwn_check('another workspace''s owner does not read their own workspace''s number',
    'authenticated', u_away, 'SELECT count(*)::text FROM member_whatsapp_numbers', '1');
  n := n + 1; failed := failed || pg_temp.mwn_check('anon could read the numbers',
    'anon', NULL, 'SELECT count(*)::text FROM member_whatsapp_numbers', 'ERROR 42501 %');

  -- ---------- 6b. two workspaces, and a bank guest ----------
  -- The agent is also an admin of the other workspace, not the active one:
  -- the active workspace decides, so they still read only their own number
  -- and cannot set any (a per-row "admin of any workspace" rule would fail).
  INSERT INTO profiles (user_id, full_name, email, account_id, account_role, is_active)
  VALUES (u_agent, 'MWN agent, admin elsewhere', 'mwn414-agent@example.invalid', b_acct, 'admin', false);
  n := n + 1; failed := failed || pg_temp.mwn_check('an agent who is admin of an inactive workspace reads more than their own number',
    'authenticated', u_agent, 'SELECT count(*)::text || '':'' || string_agg(user_id::text, '','') FROM member_whatsapp_numbers',
    '1:' || u_agent::text);
  n := n + 1; failed := failed || pg_temp.mwn_check('an agent who is admin of an inactive workspace could set a number there',
    'authenticated', u_agent, format(q_set, u_awayadm, '971504140030'), 'ERROR 42501 %');
  -- A partner bank's guest has no active workspace: an admin may record
  -- their number, but the guest reads nothing (not even their own) and
  -- sets nothing.
  INSERT INTO auth.users (id, email) VALUES (u_guest, 'mwn414-guest@example.invalid') ON CONFLICT DO NOTHING;
  UPDATE profiles SET account_id = a_acct, account_role = 'bank_guest', bank_code = 'ADCB' WHERE user_id = u_guest;
  r := pg_temp.mwn_try('authenticated', u_admin, format(q_set, u_guest, '971504140031'));
  n := n + 1; failed := failed || pg_temp.mwn_ok(r = '971504140031', format('an admin could not record a bank guest''s number (%s)', r));
  n := n + 1; failed := failed || pg_temp.mwn_check('a bank guest reads a number',
    'authenticated', u_guest, 'SELECT count(*)::text FROM member_whatsapp_numbers', '0');
  n := n + 1; failed := failed || pg_temp.mwn_check('a bank guest could set a number',
    'authenticated', u_guest, format(q_set, u_guest, '971504140032'), 'ERROR 42501 %');
  n := n + 1; failed := failed || pg_temp.mwn_check('the bank guest''s refused call changed their number',
    NULL, NULL, format(q_phone, u_guest), '971504140031');

  -- ---------- 7. no client writes ----------
  n := n + 1; failed := failed || pg_temp.mwn_check('the owner could insert a number directly',
    'authenticated', u_owner, format('INSERT INTO member_whatsapp_numbers (account_id, user_id, phone) VALUES (%L, %L, ''971504140099'')',
      a_acct, u_viewer), 'ERROR 42501 %');
  n := n + 1; failed := failed || pg_temp.mwn_check('the owner could update a number directly',
    'authenticated', u_owner, format('UPDATE member_whatsapp_numbers SET phone = ''971504140099'' WHERE user_id = %L', u_agent),
    'ERROR 42501 %');
  n := n + 1; failed := failed || pg_temp.mwn_check('the owner could delete a number directly',
    'authenticated', u_owner, format('DELETE FROM member_whatsapp_numbers WHERE user_id = %L', u_agent), 'ERROR 42501 %');
  n := n + 1; failed := failed || pg_temp.mwn_check('an agent could update their own number directly',
    'authenticated', u_agent, format('UPDATE member_whatsapp_numbers SET phone = ''971504140099'' WHERE user_id = %L', u_agent),
    'ERROR 42501 %');
  n := n + 1; failed := failed || pg_temp.mwn_check('a direct write changed a number',
    NULL, NULL, format(q_phone, u_agent), '971504140033');

  -- ---------- 8. leaving the workspace ----------
  -- Every number but the three leaving tests', as one string: unchanged
  -- by the profile changes below.
  others := format('SELECT string_agg(user_id::text || ''='' || phone, '','' ORDER BY user_id) FROM member_whatsapp_numbers WHERE user_id NOT IN (%L, %L, %L)',
    u_leaver, u_mover, u_stayer);
  r := pg_temp.mwn_try(NULL, NULL, others);
  DELETE FROM profiles WHERE user_id = u_leaver AND account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.mwn_check('deleting the profile kept the number',
    NULL, NULL, format(q_phone, u_leaver), 'none');
  UPDATE profiles SET account_id = b_acct WHERE user_id = u_mover AND account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.mwn_check('moving the profile to another workspace kept the number',
    NULL, NULL, format(q_phone, u_mover), 'none');
  UPDATE profiles SET full_name = 'mwn414 renamed' WHERE user_id = u_stayer AND account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.mwn_check('renaming the profile dropped the number',
    NULL, NULL, format(q_phone, u_stayer), '971504140012');
  UPDATE profiles SET account_id = a_acct WHERE user_id = u_stayer AND account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.mwn_check('setting the profile''s workspace to itself dropped the number',
    NULL, NULL, format(q_phone, u_stayer), '971504140012');
  n := n + 1; failed := failed || pg_temp.mwn_check('a colleague''s number changed when someone left',
    NULL, NULL, others, r);

  -- ---------- 9. the CHECK ----------
  n := n + 1; failed := failed || pg_temp.mwn_check('the table accepted a non-digit number',
    NULL, NULL, format('INSERT INTO member_whatsapp_numbers (account_id, user_id, phone) VALUES (%L, %L, ''abc'')',
      a_acct, u_viewer), 'ERROR 23514 %member_whatsapp_numbers_phone_check%');

  -- Undo every fixture; `failed` and `n` survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZT414', MESSAGE = 'verify-member-whatsapp-numbers rollback';
  EXCEPTION WHEN SQLSTATE 'ZT414' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'member WhatsApp numbers verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'member WhatsApp numbers verification passed (% checks)', n;
END
$verify$;
