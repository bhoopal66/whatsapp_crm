-- Behavioural regression suite for the To submit reminders (438).
--
-- Which cases: open ones of the workspace whose status reads To submit
-- however it is written, since submission_status_at, else the group's
-- start; never a closed case, an ended group, another status or another
-- workspace. Who: step 1 the live coordinators of the case's bank on
-- their coordinator number, else their personal one; step 2 the chosen
-- people, personal number first. The claim: switched on, on its days,
-- from its time until three hours later, as of that time, not for a
-- change saved after it; once per person, step and day; a person without
-- a number logged as skipped; again only when the last try sent nothing,
-- an hour later, three times a day, and never twice in one run; an
-- admin's Send now at any time, for that workspace alone. The banner for
-- owners and admins, coordinators, and nobody else. Settings read and
-- saved by owners and admins only. Grants.
--
-- ONE statement, as verify-staff-alerts.sql: the fixtures (ts438-) are
-- rolled back by a sentinel exception and the collected results
-- survive. A writing call's result is taken first and its effect read in
-- a later statement.

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000438001';
  u_admin UUID := '00000000-0000-4000-8000-000000438002';  -- an admin who also holds bank A1, as step 2
  u_c1    UUID := '00000000-0000-4000-8000-000000438003';  -- coordinator of A1 and A2, both numbers saved
  u_c2    UUID := '00000000-0000-4000-8000-000000438004';  -- coordinator of A2, no number
  u_agent UUID := '00000000-0000-4000-8000-000000438005';  -- holds no bank
  u_gone  UUID := '00000000-0000-4000-8000-000000438006';  -- coordinator of A1, deactivated
  u_guest UUID := '00000000-0000-4000-8000-000000438007';
  u_bown  UUID := '00000000-0000-4000-8000-000000438008';
  a_acct  UUID;
  b_acct  UUID;
  wa      UUID;
  wb      UUID;
  ca      UUID;
  cb      UUID;
  d       DATE;         -- a Wednesday
  t10     TIMESTAMPTZ;  -- 10:00 in Dubai on d
  j       JSONB;
  j2      JSONB;
  r       TEXT;
  n       INT := 0;
  failed  TEXT[] := '{}';
BEGIN
  BEGIN
  -- Run a statement as p_role signed in as p_uid: a SELECT's value,
  -- 'ok', or 'ERROR <sqlstate>: <message>'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ts_try(p_role text, p_uid uuid, p_sql text)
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
    CREATE FUNCTION pg_temp.ts_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  -- A group with a case: its status, how long ago it took it (NULL: no
  -- time stored), and how long ago the group started.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ts_case(p_acct uuid, p_contact uuid, p_channel uuid, p_agent uuid, p_bank text,
                                    p_company text, p_status text, p_since timestamptz, p_created timestamptz)
    RETURNS uuid LANGUAGE plpgsql AS $body$
    DECLARE g uuid;
    BEGIN
      INSERT INTO public.submission_groups (account_id, submission_ref, contact_id, channel_id, subject, customer_name,
                                            submission_status, submission_status_at, created_at)
      VALUES (p_acct, 'TS438-' || p_company, p_contact, p_channel, 'ts438', p_company, p_status, p_since, p_created)
      RETURNING id INTO g;
      INSERT INTO public.cases (account_id, group_id, agent_id, contact_id, bank_code, stage)
      VALUES (p_acct, g, p_agent, p_contact, p_bank, 'Submitted');
      RETURN g;
    END $body$
  $fn$;
  -- "person:step:cases" of a summary, or 'none'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ts_who(p jsonb)
    RETURNS text LANGUAGE sql AS $body$
      SELECT CASE WHEN p IS NULL THEN 'none'
                  ELSE (p->>'full_name') || ':' || (p->>'automation') || ':' ||
                       (SELECT string_agg(x->>'company', '+' ORDER BY ord) FROM jsonb_array_elements(p->'cases') WITH ORDINALITY AS e(x, ord))
             END
    $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'ts438-owner@example.invalid'), (u_admin, 'ts438-admin@example.invalid'),
    (u_c1, 'ts438-c1@example.invalid'), (u_c2, 'ts438-c2@example.invalid'),
    (u_agent, 'ts438-agent@example.invalid'), (u_gone, 'ts438-gone@example.invalid'),
    (u_guest, 'ts438-guest@example.invalid'), (u_bown, 'ts438-bown@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_bown;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision two accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_c1, u_agent, u_gone);
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id = u_c2;
  UPDATE profiles SET account_id = a_acct, account_role = 'admin' WHERE user_id = u_admin;
  UPDATE profiles SET account_id = a_acct, account_role = 'bank_guest', bank_code = 'A1' WHERE user_id = u_guest;
  UPDATE profiles SET full_name = substr(email, 7, strpos(email, '@') - 7) WHERE user_id IN
    (u_owner, u_admin, u_c1, u_c2, u_agent, u_gone, u_guest, u_bown);
  DELETE FROM team_activity_settings WHERE account_id IN (a_acct, b_acct);
  INSERT INTO case_banks (account_id, code, name) VALUES
    (a_acct, 'A1', 'Bank One'), (a_acct, 'A2', 'Bank Two'), (b_acct, 'A1', 'Bank One of B')
  ON CONFLICT DO NOTHING;
  INSERT INTO coordinator_banks (account_id, user_id, bank_code) VALUES
    (a_acct, u_c1, 'A1'), (a_acct, u_c1, 'A2'), (a_acct, u_c2, 'A2'),
    (a_acct, u_admin, 'A1'), (a_acct, u_gone, 'A1');
  UPDATE profiles SET deactivated_at = now() WHERE user_id = u_gone;
  INSERT INTO coordinator_phones (account_id, user_id, phone) VALUES
    (a_acct, u_c1, '971504380003'), (a_acct, u_admin, '971504380002');
  INSERT INTO member_whatsapp_numbers (account_id, user_id, phone) VALUES
    (a_acct, u_c1, '971554380003'), (a_acct, u_admin, '971554380002');
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'TS438-A', 'x', 'connected', true) RETURNING id INTO wa;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_bown, b_acct, 'whapi', 'TS438-B', 'x', 'connected', true) RETURNING id INTO wb;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_owner, '971500438001', 'ts438 a') RETURNING id INTO ca;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (b_acct, u_bown, '971500438002', 'ts438 b') RETURNING id INTO cb;

  -- d: the last Wednesday before today. Every case is as old as it is at
  -- 10:00 that day (at least one day older now, for the banner).
  d := (now() AT TIME ZONE 'Asia/Dubai')::date - 1;
  d := d - ((extract(isodow FROM d)::int + 4) % 7);
  t10 := (d + time '10:00') AT TIME ZONE 'Asia/Dubai';
  PERFORM pg_temp.ts_case(a_acct, ca, wa, u_agent, 'A1', 'Old', 'To submit', t10 - interval '12 days', t10 - interval '13 days');
  PERFORM pg_temp.ts_case(a_acct, ca, wa, u_agent, 'A2', 'Four', 'TO_SUBMIT', t10 - interval '4 days', t10 - interval '9 days');
  PERFORM pg_temp.ts_case(a_acct, ca, wa, u_agent, 'A1', 'NoTime', ' to  submit ', NULL, t10 - interval '25 hours');
  PERFORM pg_temp.ts_case(a_acct, ca, wa, u_agent, 'A1', 'Fresh', 'To Submit', t10 - interval '23 hours', t10 - interval '30 days');
  PERFORM pg_temp.ts_case(a_acct, ca, wa, u_agent, 'A1', 'Other', 'Submitted', t10 - interval '20 days', t10 - interval '20 days');
  PERFORM pg_temp.ts_case(a_acct, ca, wa, u_agent, 'A1', 'Ended', 'To Submit', t10 - interval '20 days', t10 - interval '20 days');
  PERFORM sg_end((SELECT id FROM submission_groups WHERE account_id = a_acct AND submission_ref = 'TS438-Ended'), 'test');
  PERFORM pg_temp.ts_case(b_acct, cb, wb, u_bown, 'A1', 'InB', 'To Submit', t10 - interval '20 days', t10 - interval '20 days');

  -- ---------- 1. the cases ----------
  SELECT string_agg(c.company || '/' || c.bank_name, ',' ORDER BY c.since) INTO r FROM private.to_submit_cases(a_acct) c;
  n := n + 1; failed := failed || pg_temp.ts_ok(r = 'Old/Bank One,Four/Bank Two,NoTime/Bank One,Fresh/Bank One',
    'the cases are not the open ones in To submit (' || coalesce(r, 'null') || ')');
  UPDATE cases SET closed_at = now(), outcome = 'Withdrawn', stage = 'Closed'
   WHERE group_id = (SELECT id FROM submission_groups WHERE account_id = a_acct AND submission_ref = 'TS438-Fresh');
  SELECT count(*)::text INTO r FROM private.to_submit_cases(a_acct) c WHERE c.company = 'Fresh';
  n := n + 1; failed := failed || pg_temp.ts_ok(r = '0', 'a closed case is still listed');

  -- ---------- 2. settings: who may, what is kept ----------
  r := pg_temp.ts_try('authenticated', u_admin, 'SELECT public.staff_alert_to_submit_get()::text');
  n := n + 1; failed := failed || pg_temp.ts_ok(r::jsonb->'settings' = 'null'::jsonb, 'settings before the first save (' || r || ')');
  r := pg_temp.ts_try('authenticated', u_c1, 'SELECT public.staff_alert_to_submit_get()::text');
  n := n + 1; failed := failed || pg_temp.ts_ok(r LIKE 'ERROR 42501%', 'an agent read the settings (' || r || ')');
  r := pg_temp.ts_try('authenticated', u_c2, format(
    'SELECT public.staff_alert_to_submit_save(true, ''10:00'', ''{3}'', 24::smallint, true, true, 3::smallint, ''{}'', 10::smallint, true)::text'));
  n := n + 1; failed := failed || pg_temp.ts_ok(r LIKE 'ERROR 42501%', 'a team leader saved the settings (' || r || ')');
  r := pg_temp.ts_try('authenticated', u_guest, 'SELECT public.staff_alert_to_submit_get()::text');
  n := n + 1; failed := failed || pg_temp.ts_ok(r LIKE 'ERROR 42501%', 'a bank guest read the settings (' || r || ')');
  r := pg_temp.ts_try('authenticated', u_admin, format(
    'SELECT public.staff_alert_to_submit_save(true, ''10:00'', ''{3,3,4}'', 24::smallint, true, true, 3::smallint, %L, 10::smallint, true)::text',
    ARRAY[u_admin, u_admin, u_gone, u_guest, u_bown]));
  SELECT to_jsonb(x) INTO j FROM staff_alert_to_submit x WHERE x.account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.ts_ok(
    j->'people_ids' = jsonb_build_array(u_admin) AND j->'days' = '[3, 4]' AND (j->>'updated_by')::uuid = u_admin,
    'a save kept people who do not work here, or a value twice (' || r || ' ' || coalesce(j::text, 'null') || ')');
  r := pg_temp.ts_try('authenticated', u_admin,
    'SELECT public.staff_alert_to_submit_save(true, ''10:00'', ''{}'', 24::smallint, true, true, 3::smallint, ''{}'', 10::smallint, true)::text');
  n := n + 1; failed := failed || pg_temp.ts_ok(r LIKE 'ERROR 23%', 'no days were accepted (' || r || ')');
  r := pg_temp.ts_try('authenticated', u_admin,
    'SELECT public.staff_alert_to_submit_save(true, ''10:00'', ''{3}'', 0::smallint, true, true, 3::smallint, ''{}'', 10::smallint, true)::text');
  n := n + 1; failed := failed || pg_temp.ts_ok(r LIKE 'ERROR 23%', '0 hours were accepted (' || r || ')');

  -- ---------- 3. the scheduled claim ----------
  -- Saved after the day's time: nothing until the next day it runs.
  UPDATE staff_alert_to_submit SET updated_at = t10 + interval '1 minute' WHERE account_id = a_acct;
  j := staff_alert_to_submit_claim(p_now => t10 + interval '5 minutes');
  n := n + 1; failed := failed || pg_temp.ts_ok(j IS NULL, 'a change saved after the time went out the same day (' || pg_temp.ts_who(j) || ')');
  UPDATE staff_alert_to_submit SET updated_at = t10 - interval '1 day' WHERE account_id = a_acct;
  j := staff_alert_to_submit_claim(p_now => t10 - interval '1 second');
  n := n + 1; failed := failed || pg_temp.ts_ok(j IS NULL, 'claimed before its time');
  j := staff_alert_to_submit_claim(p_now => t10 + interval '3 hours');
  n := n + 1; failed := failed || pg_temp.ts_ok(j IS NULL, 'claimed three hours late');
  j := staff_alert_to_submit_claim(p_now => t10 + interval '5 days');
  n := n + 1; failed := failed || pg_temp.ts_ok(j IS NULL, 'claimed on a day it does not run');
  UPDATE staff_alert_to_submit SET enabled = false WHERE account_id = a_acct;
  j := staff_alert_to_submit_claim(p_now => t10);
  j2 := staff_alert_to_submit_claim(a_acct, u_admin, t10);
  n := n + 1; failed := failed || pg_temp.ts_ok(j IS NULL AND j2 IS NULL, 'claimed while switched off');
  UPDATE staff_alert_to_submit SET enabled = true WHERE account_id = a_acct;

  -- One run: each person once. NoTime passed 24 hours at 09:00, Fresh is
  -- closed; u_c2 has no number; u_admin holds A1 but is an admin.
  r := '';
  FOR i IN 1..5 LOOP
    j := staff_alert_to_submit_claim(p_now => t10 + interval '1 minute');
    EXIT WHEN j IS NULL;
    r := r || pg_temp.ts_who(j) || '@' || (j->>'phone') || '/' || (j->>'over') || ' ';
  END LOOP;
  n := n + 1; failed := failed || pg_temp.ts_ok(
    r LIKE '%c1:to_submit_coordinators:Old+Four+NoTime@971504380003/24 %'
    AND r LIKE '%admin:to_submit_people:Old+Four@971554380002/3 %'
    AND r NOT LIKE '%c2:%' AND r NOT LIKE '%admin:to_submit_coordinators%' AND r NOT LIKE '%gone%'
    AND j IS NULL AND length(r) - length(replace(r, '@', '')) = 2,
    'the run did not hand each person one summary (' || r || ')');
  SELECT string_agg(p.full_name || ':' || s.automation || ':' || s.status || ':' || s.attempts || ':' || s.observed_count || ':' || coalesce(s.error, '-'), ' '
                    ORDER BY p.full_name) INTO r
    FROM staff_alert_sends s JOIN profiles p ON p.user_id = s.user_id AND p.account_id = s.account_id
   WHERE s.account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.ts_ok(
    r = 'admin:to_submit_people:sending:1:2:- c1:to_submit_coordinators:sending:1:3:- c2:to_submit_coordinators:skipped:0:1:no_number',
    'the log is not one row per person (' || coalesce(r, 'null') || ')');
  -- 415's queue does not hand them out.
  SELECT count(*)::text INTO r FROM staff_alert_claim_sends(20, t10 + interval '2 minutes') x WHERE x.account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.ts_ok(r = '0', 'the rules queue handed out a summary');

  -- ---------- 4. again only when nothing went out ----------
  PERFORM staff_alert_finish((SELECT id FROM staff_alert_sends WHERE account_id = a_acct AND user_id = u_c1), 'sent', 'x', 'm1', NULL);
  PERFORM staff_alert_finish((SELECT id FROM staff_alert_sends WHERE account_id = a_acct AND user_id = u_admin), 'failed', NULL, NULL, 'uncertain: x');
  j := staff_alert_to_submit_claim(p_now => t10 + interval '2 hours');
  j2 := staff_alert_to_submit_claim(a_acct, u_owner, t10 + interval '2 hours');
  n := n + 1; failed := failed || pg_temp.ts_ok(j IS NULL AND j2 IS NULL, 'a sent or uncertain summary was claimed again');
  UPDATE staff_alert_sends SET error = 'number_disconnected' WHERE account_id = a_acct AND user_id = u_admin;
  j := staff_alert_to_submit_claim(p_now => t10 + interval '30 minutes');
  n := n + 1; failed := failed || pg_temp.ts_ok(j IS NULL, 'tried again within the hour');
  j := staff_alert_to_submit_claim(p_now => t10 + interval '62 minutes');
  n := n + 1; failed := failed || pg_temp.ts_ok(pg_temp.ts_who(j) LIKE 'admin:%', 'not tried again after an hour (' || pg_temp.ts_who(j) || ')');
  PERFORM staff_alert_finish((j->>'send_id')::uuid, 'failed', NULL, NULL, 'gateway_refused: no');
  -- The same run does not get it back, an admin's neither.
  j := staff_alert_to_submit_claim(a_acct, u_owner, t10 + interval '62 minutes');
  n := n + 1; failed := failed || pg_temp.ts_ok(j IS NULL, 'a run got back the summary it had just tried');
  j := staff_alert_to_submit_claim(p_now => t10 + interval '125 minutes');
  n := n + 1; failed := failed || pg_temp.ts_ok(pg_temp.ts_who(j) LIKE 'admin:%', 'no third try');
  PERFORM staff_alert_finish((j->>'send_id')::uuid, 'skipped', NULL, NULL, 'number_daily_limit');
  UPDATE staff_alert_to_submit SET send_time = '11:00' WHERE account_id = a_acct;
  j := staff_alert_to_submit_claim(p_now => t10 + interval '230 minutes');
  n := n + 1; failed := failed || pg_temp.ts_ok(j IS NULL, 'a fourth try by the cron');
  UPDATE staff_alert_to_submit SET send_time = '10:00' WHERE account_id = a_acct;
  -- An admin's Send now is theirs to repeat, at any hour, and is named.
  j := staff_alert_to_submit_claim(a_acct, u_owner, t10 + interval '10 hours');
  n := n + 1; failed := failed || pg_temp.ts_ok(pg_temp.ts_who(j) LIKE 'admin:%'
    AND (SELECT requested_by FROM staff_alert_sends WHERE id = (j->>'send_id')::uuid) = u_owner, 'Send now did not try again (' || pg_temp.ts_who(j) || ')');
  -- A number saved meanwhile: u_c2 is reached the same day.
  INSERT INTO member_whatsapp_numbers (account_id, user_id, phone) VALUES (a_acct, u_c2, '971554380004');
  j := staff_alert_to_submit_claim(p_now => t10 + interval '70 minutes');
  n := n + 1; failed := failed || pg_temp.ts_ok(pg_temp.ts_who(j) = 'c2:to_submit_coordinators:Four' AND j->>'phone' = '971554380004',
    'a coordinator whose number came later was not reached (' || pg_temp.ts_who(j) || ')');
  -- Send now in B, which has no settings, and the next day's run.
  j := staff_alert_to_submit_claim(b_acct, u_bown, t10);
  n := n + 1; failed := failed || pg_temp.ts_ok(j IS NULL, 'a workspace without settings sent');
  j := staff_alert_to_submit_claim(p_now => t10 + interval '24 hours');
  n := n + 1; failed := failed || pg_temp.ts_ok(j IS NOT NULL, 'nothing on the next day');
  r := pg_temp.ts_try('service_role', NULL, format(
    'INSERT INTO public.staff_alert_sends (account_id, rule_name, user_id, local_date) VALUES (%L, ''x'', %L, current_date) RETURNING id::text', a_acct, u_c1));
  n := n + 1; failed := failed || pg_temp.ts_ok(r LIKE 'ERROR 42501%', 'the service role wrote the log itself (' || r || ')');

  -- ---------- 5. the banner ----------
  r := pg_temp.ts_try('authenticated', u_owner, 'SELECT public.to_submit_banner()::text');
  n := n + 1; failed := failed || pg_temp.ts_ok((r::jsonb->>'admin')::boolean AND r::jsonb->>'over' = '10'
    AND jsonb_array_length(r::jsonb->'cases') >= 1 AND r::jsonb->'cases'->0->>'company' = 'Old'
    AND r::jsonb->'cases'->0->>'bank' = 'Bank One'
    AND (r::jsonb->'cases'->0->>'id')::uuid = (SELECT c.id FROM cases c JOIN submission_groups g ON g.id = c.group_id WHERE g.submission_ref = 'TS438-Old' AND g.account_id = a_acct),
    'the owner''s banner (' || r || ')');
  r := pg_temp.ts_try('authenticated', u_c2, 'SELECT public.to_submit_banner()::text');
  n := n + 1; failed := failed || pg_temp.ts_ok(NOT (r::jsonb->>'admin')::boolean AND r::jsonb->>'over' = '24'
    AND jsonb_array_length(r::jsonb->'cases') = 1 AND r::jsonb->'cases'->0->>'company' = 'Four', 'a coordinator''s banner (' || r || ')');
  r := pg_temp.ts_try('authenticated', u_c1, 'SELECT jsonb_array_length(public.to_submit_banner()->''cases'')::text');
  n := n + 1; failed := failed || pg_temp.ts_ok(r = '3', 'a coordinator of two banks (' || r || ')');
  r := pg_temp.ts_try('authenticated', u_agent, 'SELECT public.to_submit_banner()::text');
  n := n + 1; failed := failed || pg_temp.ts_ok(r = 'null', 'an agent without a bank has a banner (' || r || ')');
  r := pg_temp.ts_try('authenticated', u_guest, 'SELECT public.to_submit_banner()::text');
  n := n + 1; failed := failed || pg_temp.ts_ok(r = 'null', 'a bank guest has a banner (' || r || ')');
  r := pg_temp.ts_try('authenticated', u_bown, 'SELECT public.to_submit_banner()::text');
  n := n + 1; failed := failed || pg_temp.ts_ok(r = 'null', 'another workspace has a banner (' || r || ')');
  UPDATE staff_alert_to_submit SET admin_banner = false, coordinator_banner = false WHERE account_id = a_acct;
  r := pg_temp.ts_try('authenticated', u_owner, 'SELECT public.to_submit_banner()::text')
    || pg_temp.ts_try('authenticated', u_c1, 'SELECT public.to_submit_banner()::text');
  n := n + 1; failed := failed || pg_temp.ts_ok(r = 'nullnull', 'a banner that is switched off (' || r || ')');

  -- The settings page: how many are over each limit, and who gets what.
  r := pg_temp.ts_try('authenticated', u_owner, 'SELECT public.staff_alert_to_submit_get()::text');
  n := n + 1; failed := failed || pg_temp.ts_ok((r::jsonb->'over'->>'coordinators')::int = 3
    AND jsonb_array_length(r::jsonb->'people') = 3 AND NOT (r::jsonb->'settings' ? 'account_id')
    AND r::jsonb->'people' @> '[{"full_name": "c1", "automation": "to_submit_coordinators", "has_number": true, "cases": 3}]',
    'the settings page''s figures (' || r || ')');

  -- ---------- 6. grants ----------
  n := n + 1; failed := failed || pg_temp.ts_ok(
    NOT has_table_privilege('authenticated', 'public.staff_alert_to_submit', 'SELECT, INSERT, UPDATE, DELETE')
    AND NOT has_table_privilege('service_role', 'public.staff_alert_to_submit', 'SELECT, INSERT, UPDATE, DELETE')
    AND (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = 'public.staff_alert_to_submit'::regclass),
    'grants: the settings table is open');
  n := n + 1; failed := failed || pg_temp.ts_ok(
    has_function_privilege('service_role', 'public.staff_alert_to_submit_claim(uuid,uuid,timestamptz)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.staff_alert_to_submit_claim(uuid,uuid,timestamptz)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.staff_alert_to_submit_claim(uuid,uuid,timestamptz)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.to_submit_banner()', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.staff_alert_to_submit_get()', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'private.to_submit_cases(uuid)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'private.to_submit_audience(public.staff_alert_to_submit,timestamptz)', 'EXECUTE'),
    'grants: a function is open to the wrong role');

  -- Undo every fixture; `failed` and `n` survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZT438', MESSAGE = 'verify-to-submit-alerts rollback';
  EXCEPTION WHEN SQLSTATE 'ZT438' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'To submit reminders verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'To submit reminders verification passed (% checks)', n;
END
$verify$;
