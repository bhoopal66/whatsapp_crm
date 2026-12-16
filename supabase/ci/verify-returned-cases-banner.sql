-- Behavioural regression suite for the Returned to RO banner (444).
--
-- Which cases: the caller's own open ones of their active workspace whose
-- status reads Returned to RO however it is written; never somebody
-- else's, a closed case, an ended group, another status or another
-- workspace. Nothing while it is switched off, for a person without such
-- a case or for a bank guest. The settings are read and saved by owners
-- and admins only. Grants.
--
-- ONE statement, as verify-to-submit-alerts.sql: the fixtures (rc444-)
-- are rolled back by a sentinel exception and the collected results
-- survive. A writing call's result is taken first and its effect read in
-- a later statement.

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000444001';
  u_admin UUID := '00000000-0000-4000-8000-000000444002';
  u_lead  UUID := '00000000-0000-4000-8000-000000444003';  -- one case of their own
  u_agent UUID := '00000000-0000-4000-8000-000000444004';  -- three, one with no time
  u_none  UUID := '00000000-0000-4000-8000-000000444005';
  u_gone  UUID := '00000000-0000-4000-8000-000000444006';  -- deactivated, one case
  u_guest UUID := '00000000-0000-4000-8000-000000444007';
  u_bown  UUID := '00000000-0000-4000-8000-000000444008';
  a_acct  UUID;
  b_acct  UUID;
  j       JSONB;
  r       TEXT;
  n       INT := 0;
  failed  TEXT[] := '{}';
BEGIN
  BEGIN
  -- Run a statement as p_role signed in as p_uid: a SELECT's value,
  -- 'null', or 'ERROR <sqlstate>: <message>'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.rc_try(p_role text, p_uid uuid, p_sql text)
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
    CREATE FUNCTION pg_temp.rc_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  -- The companies a banner names, in its order, or what else it answered.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.rc_names(p text)
    RETURNS text LANGUAGE sql AS $body$
      SELECT CASE WHEN p = 'null' OR p LIKE 'ERROR%' THEN p
                  ELSE (SELECT string_agg(x->>'company', ',' ORDER BY ord)
                          FROM jsonb_array_elements(p::jsonb->'cases') WITH ORDINALITY AS e(x, ord)) END
    $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.rc_case(p_acct uuid, p_agent uuid, p_bank text, p_company text, p_status text,
                                    p_since timestamptz)
    RETURNS uuid LANGUAGE plpgsql AS $body$
    DECLARE g uuid; ct uuid; ch uuid;
    BEGIN
      SELECT id INTO ct FROM public.contacts WHERE account_id = p_acct AND name = 'rc444';
      SELECT id INTO ch FROM public.whatsapp_config WHERE account_id = p_acct AND phone_number_id LIKE 'RC444-%';
      INSERT INTO public.submission_groups (account_id, submission_ref, contact_id, channel_id, subject, customer_name,
                                            submission_status, submission_status_at, created_at)
      VALUES (p_acct, 'RC444-' || p_company, ct, ch, 'rc444', p_company, p_status, p_since, now() - interval '40 days')
      RETURNING id INTO g;
      INSERT INTO public.cases (account_id, group_id, agent_id, contact_id, bank_code, stage)
      VALUES (p_acct, g, p_agent, ct, p_bank, 'Submitted');
      RETURN g;
    END $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'rc444-owner@example.invalid'), (u_admin, 'rc444-admin@example.invalid'),
    (u_lead, 'rc444-lead@example.invalid'), (u_agent, 'rc444-agent@example.invalid'),
    (u_none, 'rc444-none@example.invalid'), (u_gone, 'rc444-gone@example.invalid'),
    (u_guest, 'rc444-guest@example.invalid'), (u_bown, 'rc444-bown@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_bown;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision two accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_agent, u_none, u_gone);
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id = u_lead;
  UPDATE profiles SET account_id = a_acct, account_role = 'admin' WHERE user_id = u_admin;
  UPDATE profiles SET account_id = a_acct, account_role = 'bank_guest', bank_code = 'A1' WHERE user_id = u_guest;
  UPDATE profiles SET full_name = substr(email, 7, strpos(email, '@') - 7) WHERE user_id IN
    (u_owner, u_admin, u_lead, u_agent, u_none, u_gone, u_guest, u_bown);
  INSERT INTO case_banks (account_id, code, name) VALUES (a_acct, 'A1', 'Bank One'), (b_acct, 'A1', 'Bank One of B')
  ON CONFLICT DO NOTHING;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary) VALUES
    (u_owner, a_acct, 'whapi', 'RC444-A', 'x', 'connected', true),
    (u_bown, b_acct, 'whapi', 'RC444-B', 'x', 'connected', true);
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES
    (a_acct, u_owner, '971500444001', 'rc444'), (b_acct, u_bown, '971500444002', 'rc444');

  PERFORM pg_temp.rc_case(a_acct, u_agent, 'A1', 'Four', 'Returned to RO', now() - interval '4 days');
  PERFORM pg_temp.rc_case(a_acct, u_agent, NULL, 'Nine', ' returned_to  ro ', now() - interval '9 days');
  PERFORM pg_temp.rc_case(a_acct, u_agent, 'A1', 'NoTime', 'RETURNED TO RO', NULL);
  PERFORM pg_temp.rc_case(a_acct, u_agent, 'A1', 'Other', 'Bank Review', now() - interval '9 days');
  PERFORM pg_temp.rc_case(a_acct, u_agent, 'A1', 'Ended', 'Returned to RO', now() - interval '9 days');
  PERFORM sg_end((SELECT id FROM submission_groups WHERE account_id = a_acct AND submission_ref = 'RC444-Ended'), 'test');
  PERFORM pg_temp.rc_case(a_acct, u_agent, 'A1', 'Closed', 'Returned to RO', now() - interval '9 days');
  UPDATE cases SET closed_at = now(), outcome = 'Withdrawn', stage = 'Closed'
   WHERE group_id = (SELECT id FROM submission_groups WHERE account_id = a_acct AND submission_ref = 'RC444-Closed');
  PERFORM pg_temp.rc_case(a_acct, u_lead, 'A1', 'Leads', 'Returned to RO', now() - interval '1 hour');
  PERFORM pg_temp.rc_case(a_acct, u_gone, 'A1', 'Gones', 'Returned to RO', now() - interval '2 days');
  UPDATE profiles SET deactivated_at = now() WHERE user_id = u_gone;
  PERFORM pg_temp.rc_case(b_acct, u_bown, 'A1', 'InB', 'Returned to RO', now() - interval '2 days');
  -- The agent's case in a workspace that is not their active one, and one of a guest's.
  PERFORM pg_temp.rc_case(b_acct, u_agent, 'A1', 'AgentsInB', 'Returned to RO', now() - interval '3 days');
  PERFORM pg_temp.rc_case(a_acct, u_guest, 'A1', 'Guests', 'Returned to RO', now() - interval '3 days');

  -- ---------- 1. switched off ----------
  r := pg_temp.rc_try('authenticated', u_agent, 'SELECT public.returned_cases_banner()::text');
  n := n + 1; failed := failed || pg_temp.rc_ok(r = 'null', 'a banner before it was ever switched on (' || r || ')');

  -- ---------- 2. the settings: owners and admins ----------
  FOREACH j IN ARRAY ARRAY[to_jsonb(u_agent), to_jsonb(u_lead), to_jsonb(u_guest)] LOOP
    r := pg_temp.rc_try('authenticated', (j #>> '{}')::uuid, 'SELECT public.staff_alert_returned_get()::text');
    n := n + 1; failed := failed || pg_temp.rc_ok(r LIKE 'ERROR 42501%', 'the settings were read by the wrong person (' || r || ')');
    r := pg_temp.rc_try('authenticated', (j #>> '{}')::uuid, 'SELECT public.staff_alert_returned_save(p_enabled => true)::text');
    n := n + 1; failed := failed || pg_temp.rc_ok(r LIKE 'ERROR 42501%', 'the settings were saved by the wrong person (' || r || ')');
  END LOOP;
  r := pg_temp.rc_try('authenticated', u_admin, 'SELECT public.staff_alert_returned_get()::text');
  n := n + 1; failed := failed || pg_temp.rc_ok(
    r::jsonb - 'people' = '{"enabled": false, "banner_text": null, "unseen": 2}'::jsonb
    AND (SELECT string_agg((x->>'full_name') || ':' || (x->>'cases'), ',' ORDER BY ord)
           FROM jsonb_array_elements(r::jsonb->'people') WITH ORDINALITY AS e(x, ord)) = 'agent:3,lead:1',
    'the settings before the first save (' || r || ')');
  r := pg_temp.rc_try('authenticated', u_admin, 'SELECT public.staff_alert_returned_save(p_enabled => true)::text');
  SELECT to_jsonb(x) - 'updated_at' INTO j FROM staff_alert_returned x WHERE x.account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.rc_ok(j = jsonb_build_object('account_id', a_acct, 'enabled', true,
    'banner_text', NULL, 'updated_by', u_admin), 'an admin could not switch it on (' || r || ', ' || coalesce(j::text, 'null') || ')');

  -- ---------- 3. the banner ----------
  r := pg_temp.rc_try('authenticated', u_agent, 'SELECT public.returned_cases_banner()::text');
  n := n + 1; failed := failed || pg_temp.rc_ok(pg_temp.rc_names(r) = 'NoTime,Nine,Four', 'an agent''s own cases (' || r || ')');
  n := n + 1; failed := failed || pg_temp.rc_ok(
    r::jsonb->'text' = 'null'::jsonb AND r::jsonb->'cases'->0->'since' = 'null'::jsonb
    AND r::jsonb->'cases'->1->>'bank' = '' AND r::jsonb->'cases'->2->>'bank' = 'Bank One'
    AND (r::jsonb->'cases'->2->>'since')::timestamptz = now() - interval '4 days'
    AND (r::jsonb->'cases'->2->>'id')::uuid = (SELECT c.id FROM cases c JOIN submission_groups g ON g.id = c.group_id
                                                WHERE g.account_id = a_acct AND g.submission_ref = 'RC444-Four'),
    'what it says of a case (' || r || ')');
  r := pg_temp.rc_names(pg_temp.rc_try('authenticated', u_lead, 'SELECT public.returned_cases_banner()::text'));
  n := n + 1; failed := failed || pg_temp.rc_ok(r = 'Leads', 'a team leader''s own case only (' || r || ')');
  r := concat_ws(',', pg_temp.rc_try('authenticated', u_owner, 'SELECT public.returned_cases_banner()::text'),
                 pg_temp.rc_try('authenticated', u_none, 'SELECT public.returned_cases_banner()::text'),
                 pg_temp.rc_try('authenticated', u_guest, 'SELECT public.returned_cases_banner()::text'),
                 pg_temp.rc_try('authenticated', u_bown, 'SELECT public.returned_cases_banner()::text'));
  n := n + 1; failed := failed || pg_temp.rc_ok(r = 'null,null,null,null',
    'a banner for somebody without such a case, a guest or another workspace (' || r || ')');

  -- ---------- 4. the words ----------
  r := pg_temp.rc_try('authenticated', u_owner, 'SELECT public.staff_alert_returned_save(p_banner_text => E''  Please act on {count} \n'')::text');
  r := pg_temp.rc_try('authenticated', u_lead, 'SELECT public.returned_cases_banner()->>''text''');
  n := n + 1; failed := failed || pg_temp.rc_ok(r = 'Please act on {count}', 'the workspace''s own words, still switched on (' || r || ')');
  r := pg_temp.rc_try('authenticated', u_owner, format('SELECT public.staff_alert_returned_save(p_banner_text => %L)::text', repeat('x', 301)));
  n := n + 1; failed := failed || pg_temp.rc_ok(r LIKE 'ERROR 23514%', 'words that are too long were saved (' || r || ')');
  r := pg_temp.rc_try('authenticated', u_admin, 'SELECT public.staff_alert_returned_save(p_enabled => false)::text');
  r := pg_temp.rc_try('authenticated', u_agent, 'SELECT public.returned_cases_banner()::text');
  n := n + 1; failed := failed || pg_temp.rc_ok(r = 'null', 'a banner after it was switched off (' || r || ')');
  SELECT x.enabled || '/' || coalesce(x.banner_text, 'none') INTO r FROM staff_alert_returned x WHERE x.account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.rc_ok(r = 'false/Please act on {count}', 'the switch changed the words (' || r || ')');
  r := pg_temp.rc_try('authenticated', u_owner, 'SELECT public.staff_alert_returned_save(p_banner_text => E'' \n '')::text');
  SELECT x.enabled || '/' || coalesce(x.banner_text, 'none') INTO r FROM staff_alert_returned x WHERE x.account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.rc_ok(r = 'false/none', 'blank words are not the built-in ones again (' || r || ')');
  SELECT count(*)::text INTO r FROM staff_alert_returned x WHERE x.account_id = b_acct;
  n := n + 1; failed := failed || pg_temp.rc_ok(r = '0', 'another workspace''s settings were written');

  -- ---------- 5. grants ----------
  n := n + 1; failed := failed || pg_temp.rc_ok(
    NOT has_table_privilege('authenticated', 'public.staff_alert_returned', 'SELECT, INSERT, UPDATE, DELETE')
    AND NOT has_table_privilege('service_role', 'public.staff_alert_returned', 'SELECT, INSERT, UPDATE, DELETE')
    AND (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = 'public.staff_alert_returned'::regclass),
    'grants: the settings table is open');
  n := n + 1; failed := failed || pg_temp.rc_ok(
    NOT has_function_privilege('anon', 'public.returned_cases_banner()', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.staff_alert_returned_get()', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.staff_alert_returned_save(boolean,text)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'private.returned_cases(uuid)', 'EXECUTE'),
    'grants: a function is open to the wrong role');

  -- Undo every fixture; `failed` and `n` survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZR444', MESSAGE = 'verify-returned-cases-banner rollback';
  EXCEPTION WHEN SQLSTATE 'ZR444' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'Returned to RO banner verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'Returned to RO banner verification passed (% checks)', n;
END
$verify$;
