-- Behavioural regression suite for staff alerts (migration 415).
--
-- Rules: owners/admins of the active workspace read and write their
-- workspace's rules, nobody else; every CHECK and every trigger refusal
-- (channel, template, 51st rule); the trigger owns created_by,
-- updated_by and updated_at. Runs and sends: owners/admins read, no
-- client writes. The counting rules (calls as 397, messages, crm), the
-- audience filters, the timing of staff_alert_claim_due (days, the
-- check moment and its 60-minute grace, once per day, a rule saved
-- after the moment, the workspace zone), staff_alert_claim_sends,
-- staff_alert_finish, staff_alert_record_test and the grants. The
-- review fixes: CRM use is an 'online' heartbeat (last_online_at), no
-- pg_timezone_names scan, a send keeps its first claim's number, a
-- cascade keeps a rule's stamps (and a deleted login can go), one
-- failing rule does not stop claim_due, the retention indexes, the
-- count steps computed once (not once per person).
--
-- ONE statement on purpose, as verify-member-whatsapp-numbers.sql: the
-- fixtures are rolled back by a sentinel exception and the collected
-- results survive. A writing call's result is assigned first and its
-- effect read in a later statement. Every time is passed as p_now, on a
-- Wednesday D at least three days ahead (rules are saved "now", so a
-- check moment after now is not refused as "saved after the moment").

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000415001';
  u_admin  UUID := '00000000-0000-4000-8000-000000415002';
  u_agent  UUID := '00000000-0000-4000-8000-000000415003';
  u_guest  UUID := '00000000-0000-4000-8000-000000415004';
  u_bown   UUID := '00000000-0000-4000-8000-000000415005';
  u_badm   UUID := '00000000-0000-4000-8000-000000415006';
  p1 UUID := '00000000-0000-4000-8000-000000415011';  -- outbound, nobody answered
  p2 UUID := '00000000-0000-4000-8000-000000415012';  -- outbound, answered
  p3 UUID := '00000000-0000-4000-8000-000000415013';  -- inbound, answered
  p4 UUID := '00000000-0000-4000-8000-000000415014';  -- inbound, not answered
  p5 UUID := '00000000-0000-4000-8000-000000415015';  -- internal, answered it (peer)
  p6 UUID := '00000000-0000-4000-8000-000000415016';  -- internal, placed it
  p7 UUID := '00000000-0000-4000-8000-000000415017';  -- in answered_user_ids
  p8 UUID := '00000000-0000-4000-8000-000000415018';  -- calls outside the window
  m1 UUID := '00000000-0000-4000-8000-000000415021';  -- messages; opened the CRM today
  u_noext UUID := '00000000-0000-4000-8000-000000415031';  -- no phone extension
  u_nonum UUID := '00000000-0000-4000-8000-000000415032';  -- no personal number
  u_off   UUID := '00000000-0000-4000-8000-000000415033';  -- deactivated
  u_hr    UUID := '00000000-0000-4000-8000-000000415034';  -- department hr
  u_lead  UUID := '00000000-0000-4000-8000-000000415035';  -- team leader, team T1
  u_cr    UUID := '00000000-0000-4000-8000-000000415036';  -- a login that saved a rule, then deleted
  t1      UUID := '00000000-0000-4000-8000-000000415101';
  conn    UUID := '00000000-0000-4000-8000-000000415102';
  wc_ok   UUID := '00000000-0000-4000-8000-000000415103';
  wc_pers UUID := '00000000-0000-4000-8000-000000415104';
  wc_b    UUID := '00000000-0000-4000-8000-000000415105';
  tp_a    UUID := '00000000-0000-4000-8000-000000415106';
  tp_b    UUID := '00000000-0000-4000-8000-000000415107';
  wc_ok2  UUID := '00000000-0000-4000-8000-000000415111';  -- A's second company number
  ct      UUID := '00000000-0000-4000-8000-000000415108';
  cv_co   UUID := '00000000-0000-4000-8000-000000415109';
  cv_pers UUID := '00000000-0000-4000-8000-000000415110';
  r0_id   UUID := '00000000-0000-4000-8000-000000415201';  -- a disabled calls rule, defaults
  rt_id   UUID := '00000000-0000-4000-8000-000000415202';  -- the timing rule (A, Dubai)
  rb_id   UUID := '00000000-0000-4000-8000-000000415203';  -- B's rule (Kolkata)
  rx_id   UUID := '00000000-0000-4000-8000-000000415204';  -- written through RLS
  rf_id   UUID := '00000000-0000-4000-8000-000000415205';  -- its number and template deleted
  rc_id   UUID := '00000000-0000-4000-8000-000000415206';  -- its author's login deleted
  re_id   UUID := '00000000-0000-4000-8000-000000415207';  -- fails inside claim_due
  s_off  UUID := '00000000-0000-4000-8000-000000415301';
  s_del  UUID := '00000000-0000-4000-8000-000000415302';
  s_nm   UUID := '00000000-0000-4000-8000-000000415303';
  s_nn   UUID := '00000000-0000-4000-8000-000000415304';
  s_exp  UUID := '00000000-0000-4000-8000-000000415305';
  s_int  UUID := '00000000-0000-4000-8000-000000415306';
  s_frsh UUID := '00000000-0000-4000-8000-000000415307';
  s_late UUID := '00000000-0000-4000-8000-000000415308';
  s_r3   UUID := '00000000-0000-4000-8000-000000415309';
  s_f    UUID := '00000000-0000-4000-8000-000000415310';
  s_s    UUID := '00000000-0000-4000-8000-000000415311';
  s_old  UUID := '00000000-0000-4000-8000-000000415312';
  s_ok   UUID := '00000000-0000-4000-8000-000000415313';
  s_pin  UUID := '00000000-0000-4000-8000-000000415314';
  a_acct UUID;
  b_acct UUID;
  c_acct UUID;
  d      DATE;
  ts     TIMESTAMPTZ;
  r0     public.staff_alert_rules;
  rr     public.staff_alert_rules;
  q      TEXT;
  r      TEXT;
  x      TEXT;
  i      INT;
  n      INT := 0;
  failed TEXT[] := '{}';
BEGIN
  BEGIN
  -- Run a statement as p_role (NULL: as the current user) signed in as
  -- p_uid: a SELECT's value, 'ok', or 'ERROR <sqlstate> <hint>: <message>'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.sa_try(p_role text, p_uid uuid, p_sql text)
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
    CREATE FUNCTION pg_temp.sa_check(p_name text, p_role text, p_uid uuid, p_sql text, p_like text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text := pg_temp.sa_try(p_role, p_uid, p_sql);
    BEGIN
      RETURN CASE WHEN v LIKE p_like THEN NULL ELSE p_name || ' (' || v || ')' END;
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.sa_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  -- A Dubai wall-clock moment.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.sa_at(p_d date, p_t text)
    RETURNS timestamptz LANGUAGE sql AS $body$ SELECT (p_d + p_t::time) AT TIME ZONE 'Asia/Dubai' $body$
  $fn$;
  -- A person's count under a rule at p_now, or 'out' when the rule's
  -- "who" does not cover them.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.sa_obs(p_rule public.staff_alert_rules, p_now timestamptz, p_uid uuid)
    RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce((SELECT p.observed::text FROM private.staff_alert_people(p_rule, p_now, private.staff_alert_tz(p_rule.account_id)) p
                        WHERE p.user_id = p_uid), 'out')
    $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'sa415-owner@example.invalid'), (u_admin, 'sa415-admin@example.invalid'),
    (u_agent, 'sa415-agent@example.invalid'), (u_guest, 'sa415-guest@example.invalid'),
    (u_bown, 'sa415-bown@example.invalid'), (u_badm, 'sa415-badm@example.invalid'),
    (p1, 'sa415-p1@example.invalid'), (p2, 'sa415-p2@example.invalid'),
    (p3, 'sa415-p3@example.invalid'), (p4, 'sa415-p4@example.invalid'),
    (p5, 'sa415-p5@example.invalid'), (p6, 'sa415-p6@example.invalid'),
    (p7, 'sa415-p7@example.invalid'), (p8, 'sa415-p8@example.invalid'),
    (m1, 'sa415-m1@example.invalid'), (u_noext, 'sa415-noext@example.invalid'),
    (u_nonum, 'sa415-nonum@example.invalid'), (u_off, 'sa415-off@example.invalid'),
    (u_hr, 'sa415-hr@example.invalid'), (u_lead, 'sa415-lead@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_bown;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision two accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent', department = 'sales'
   WHERE user_id IN (u_agent, p1, p2, p3, p4, p5, p6, p7, p8, m1, u_noext, u_nonum, u_off, u_hr);
  UPDATE profiles SET account_id = a_acct, account_role = 'admin' WHERE user_id = u_admin;
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id = u_lead;
  UPDATE profiles SET account_id = a_acct, account_role = 'bank_guest', bank_code = 'ADCB' WHERE user_id = u_guest;
  UPDATE profiles SET account_id = b_acct, account_role = 'admin' WHERE user_id = u_badm;
  UPDATE profiles SET department = 'hr' WHERE user_id = u_hr;
  UPDATE profiles SET full_name = 'sa415 ' || substr(email, 7, strpos(email, '@') - 7)
   WHERE user_id IN (u_owner, u_admin, u_agent, u_guest, u_bown, u_badm, p1, p2, p3, p4, p5, p6,
                     p7, p8, m1, u_noext, u_nonum, u_off, u_hr, u_lead);
  -- A has no saved zone (Dubai); B keeps Kolkata (UTC+5:30).
  DELETE FROM team_activity_settings WHERE account_id IN (a_acct, b_acct);
  INSERT INTO team_activity_settings (account_id, timezone) VALUES (b_acct, 'Asia/Kolkata');

  INSERT INTO teams (id, account_id, name) VALUES (t1, a_acct, 'sa415 team');
  INSERT INTO team_members (team_id, user_id, account_id) VALUES (t1, p1, a_acct), (t1, u_lead, a_acct);
  INSERT INTO pbx_connections (id, account_id, label, edition, base_url)
  VALUES (conn, a_acct, 'sa415', 'cloud', 'https://sa415.example.invalid');
  INSERT INTO pbx_extensions (connection_id, extension, account_id, user_id)
  SELECT conn, '415' || g.k, a_acct, g.u
    FROM unnest(ARRAY[u_owner, u_admin, u_agent, p1, p2, p3, p4, p5, p6, p7, p8, m1, u_nonum, u_off, u_hr, u_lead])
         WITH ORDINALITY AS g(u, k);
  INSERT INTO member_whatsapp_numbers (account_id, user_id, phone)
  SELECT a_acct, g.u, '97150415' || lpad(g.k::text, 4, '0')
    FROM unnest(ARRAY[u_owner, u_admin, u_agent, p1, p2, p3, p4, p5, p6, p7, p8, m1, u_noext, u_off, u_hr, u_lead])
         WITH ORDINALITY AS g(u, k);
  INSERT INTO member_whatsapp_numbers (account_id, user_id, phone) VALUES (b_acct, u_badm, '971504150099');
  -- Deactivated only now: an extension is mapped to active staff only.
  UPDATE profiles SET deactivated_at = now() WHERE user_id = u_off;

  -- Only the shape matters here, not who may connect a personal number (190).
  ALTER TABLE whatsapp_config DISABLE TRIGGER whatsapp_config_personal_guard;
  INSERT INTO whatsapp_config (id, user_id, account_id, phone_number_id, access_token, is_personal, is_primary, provider) VALUES
    (wc_ok, u_owner, a_acct, 'sa415-ok', 'x', false, false, 'whapi'),
    (wc_pers, u_agent, a_acct, 'sa415-pers', 'x', true, false, 'openwa'),
    (wc_b, u_bown, b_acct, 'sa415-b', 'x', false, false, 'whapi');
  ALTER TABLE whatsapp_config ENABLE TRIGGER whatsapp_config_personal_guard;
  INSERT INTO message_templates (id, user_id, account_id, name, body_text) VALUES
    (tp_a, u_owner, a_acct, 'sa415_a', 'Hi {{1}}'),
    (tp_b, u_bown, b_acct, 'sa415_b', 'Hi {{1}}');

  -- D: a Wednesday at least three days ahead, Dubai calendar.
  d := (now() AT TIME ZONE 'Asia/Dubai')::date + 3;
  d := d + ((10 - extract(isodow FROM d)::int) % 7);

  -- Calls of A on D (window 00:00 → 10:35 Dubai) and around it.
  INSERT INTO calls (account_id, pbx_call_id, direction, user_id, peer_user_id, status, started_at, answered_at, meta) VALUES
    (a_acct, 'sa415-c1', 'outbound', p1, NULL, 'no_answer', pg_temp.sa_at(d, '08:00'), NULL, '{}'),
    (a_acct, 'sa415-c2', 'outbound', p2, NULL, 'answered', pg_temp.sa_at(d, '08:01'), pg_temp.sa_at(d, '08:02'), '{}'),
    (a_acct, 'sa415-c3', 'inbound', p3, NULL, 'answered', pg_temp.sa_at(d, '08:03'), pg_temp.sa_at(d, '08:04'), '{}'),
    (a_acct, 'sa415-c4', 'inbound', p4, NULL, 'no_answer', pg_temp.sa_at(d, '08:05'), NULL, '{}'),
    (a_acct, 'sa415-c5', 'internal', p6, p5, 'answered', pg_temp.sa_at(d, '08:06'), pg_temp.sa_at(d, '08:07'), '{}'),
    (a_acct, 'sa415-c6', 'inbound', NULL, NULL, 'answered', pg_temp.sa_at(d, '08:08'), pg_temp.sa_at(d, '08:09'),
       jsonb_build_object('answered_user_ids', jsonb_build_array(p7::text, 'not-a-uuid'))),
    (a_acct, 'sa415-c7', 'outbound', p8, NULL, 'answered', pg_temp.sa_at(d - 1, '23:00'), pg_temp.sa_at(d - 1, '23:01'), '{}'),
    (a_acct, 'sa415-c8', 'outbound', p8, NULL, 'answered', pg_temp.sa_at(d, '10:40'), pg_temp.sa_at(d, '10:41'), '{}'),
    -- For the preview, which counts from today's midnight until now.
    (a_acct, 'sa415-c9', 'outbound', p8, NULL, 'answered',
       (now() AT TIME ZONE 'Asia/Dubai')::date::timestamp AT TIME ZONE 'Asia/Dubai', NULL, '{}');

  -- Messages by m1: a company chat and a personal-number chat.
  INSERT INTO contacts (id, user_id, account_id, phone) VALUES (ct, u_owner, a_acct, '971504159999');
  INSERT INTO conversations (id, user_id, account_id, contact_id, personal_owner_id) VALUES
    (cv_co, u_owner, a_acct, ct, NULL),
    (cv_pers, m1, a_acct, ct, m1);
  INSERT INTO messages (conversation_id, sender_type, sender_id, status, created_at) VALUES
    (cv_co, 'agent', m1, 'sent', pg_temp.sa_at(d, '09:00')),
    (cv_co, 'agent', m1, 'failed', pg_temp.sa_at(d, '09:05')),
    (cv_co, 'customer', m1, 'delivered', pg_temp.sa_at(d, '09:10')),
    (cv_co, 'bot', m1, 'sent', pg_temp.sa_at(d, '09:15')),
    (cv_pers, 'agent', m1, 'sent', pg_temp.sa_at(d, '09:20')),
    (cv_co, 'agent', m1, 'sent', pg_temp.sa_at(d - 1, '22:00'));

  -- Opened the CRM: m1 on D, p2 the day before.
  -- p3 only left a tab open ('away' heartbeats keep last_seen_at fresh).
  -- The trigger stamps now(); D is days ahead, so set the stamps here.
  ALTER TABLE member_presence DISABLE TRIGGER member_presence_last_online;
  INSERT INTO member_presence (user_id, account_id, status, last_seen_at, last_online_at) VALUES
    (m1, a_acct, 'online', pg_temp.sa_at(d, '09:00'), pg_temp.sa_at(d, '09:00')),
    (p2, a_acct, 'online', pg_temp.sa_at(d - 1, '20:00'), pg_temp.sa_at(d - 1, '20:00')),
    (p3, a_acct, 'away', pg_temp.sa_at(d, '09:00'), NULL)
  ON CONFLICT (user_id, account_id) DO UPDATE
    SET status = EXCLUDED.status, last_seen_at = EXCLUDED.last_seen_at, last_online_at = EXCLUDED.last_online_at;
  ALTER TABLE member_presence ENABLE TRIGGER member_presence_last_online;

  INSERT INTO staff_alert_rules (id, account_id, name) VALUES (r0_id, a_acct, 'sa415 r0');
  INSERT INTO staff_alert_rules (id, account_id, name, enabled, user_ids)
  VALUES (rt_id, a_acct, 'sa415 timing', true, ARRAY[p4, p1, u_nonum]);
  INSERT INTO staff_alert_rules (id, account_id, name, enabled, kind, roles, require_extension)
  VALUES (rb_id, b_acct, 'sa415 kolkata', true, 'crm', '{admin}', false);
  SELECT * INTO r0 FROM staff_alert_rules WHERE id = r0_id;
  ts := pg_temp.sa_at(d, '10:35');

  -- ---------- 1. defaults agree with STAFF_ALERT_DEFAULTS ----------
  n := n + 1; failed := failed || pg_temp.sa_ok(
    NOT r0.enabled AND r0.kind = 'calls' AND r0.check_time = '10:30' AND r0.count_from = '00:00'
    AND r0.days = '{1,2,3,4,5,6}' AND r0.min_count = 1 AND r0.count_outgoing AND r0.count_internal
    AND r0.count_incoming AND r0.count_unanswered AND NOT r0.company_numbers_only
    AND r0.roles = '{viewer,agent,team_leader,admin,owner}' AND r0.team_ids = '{}' AND r0.departments = '{}'
    AND r0.user_ids = '{}' AND r0.exclude_user_ids = '{}' AND r0.require_extension AND NOT r0.only_if_seen_today
    AND r0.template_id IS NULL AND r0.template_params = '{}' AND r0.message_text = '' AND r0.channel_id IS NULL,
    'a new rule does not start from STAFF_ALERT_DEFAULTS');

  -- ---------- 2. counting: calls ----------
  q := concat_ws(',', pg_temp.sa_obs(r0, ts, p1), pg_temp.sa_obs(r0, ts, p2), pg_temp.sa_obs(r0, ts, p3),
    pg_temp.sa_obs(r0, ts, p4), pg_temp.sa_obs(r0, ts, p5), pg_temp.sa_obs(r0, ts, p6),
    pg_temp.sa_obs(r0, ts, p7), pg_temp.sa_obs(r0, ts, p8));
  n := n + 1; failed := failed || pg_temp.sa_ok(q = '1,1,1,0,1,1,1,0',
    format('calls p1..p8 (outbound unanswered, outbound answered, inbound answered, inbound unanswered, internal peer, internal caller, answered_user_ids, outside the window): %s', q));
  rr := r0; rr.count_unanswered := false;
  q := concat_ws(',', pg_temp.sa_obs(rr, ts, p1), pg_temp.sa_obs(rr, ts, p2), pg_temp.sa_obs(rr, ts, p3),
    pg_temp.sa_obs(rr, ts, p5), pg_temp.sa_obs(rr, ts, p6), pg_temp.sa_obs(rr, ts, p7));
  n := n + 1; failed := failed || pg_temp.sa_ok(q = '0,1,1,1,1,1',
    format('count_unanswered=false did not drop only the unanswered outbound call: %s', q));
  rr := r0; rr.count_outgoing := false;
  q := concat_ws(',', pg_temp.sa_obs(rr, ts, p1), pg_temp.sa_obs(rr, ts, p2), pg_temp.sa_obs(rr, ts, p3), pg_temp.sa_obs(rr, ts, p5));
  n := n + 1; failed := failed || pg_temp.sa_ok(q = '0,0,1,1', format('count_outgoing=false: %s', q));
  rr := r0; rr.count_internal := false;
  q := concat_ws(',', pg_temp.sa_obs(rr, ts, p2), pg_temp.sa_obs(rr, ts, p5), pg_temp.sa_obs(rr, ts, p6), pg_temp.sa_obs(rr, ts, p7));
  n := n + 1; failed := failed || pg_temp.sa_ok(q = '1,0,0,1', format('count_internal=false: %s', q));
  rr := r0; rr.count_incoming := false;
  q := concat_ws(',', pg_temp.sa_obs(rr, ts, p2), pg_temp.sa_obs(rr, ts, p3), pg_temp.sa_obs(rr, ts, p5), pg_temp.sa_obs(rr, ts, p7));
  n := n + 1; failed := failed || pg_temp.sa_ok(q = '1,0,1,0', format('count_incoming=false: %s', q));
  -- count_from moves the window's start: from 08:02 the 08:00 and 08:01 calls are out.
  rr := r0; rr.count_from := '08:02';
  q := concat_ws(',', pg_temp.sa_obs(rr, ts, p1), pg_temp.sa_obs(rr, ts, p2), pg_temp.sa_obs(rr, ts, p3));
  n := n + 1; failed := failed || pg_temp.sa_ok(q = '0,0,1', format('count_from did not start the window: %s', q));
  -- After 10:41 on D the 10:40 call counts.
  q := pg_temp.sa_obs(r0, pg_temp.sa_at(d, '10:41'), p8);
  n := n + 1; failed := failed || pg_temp.sa_ok(q = '1', format('a call before p_now did not count: %s', q));

  -- ---------- 3. counting: messages and crm ----------
  rr := r0; rr.kind := 'messages';
  q := pg_temp.sa_obs(rr, ts, m1);
  n := n + 1; failed := failed || pg_temp.sa_ok(q = '2',
    format('messages: agent messages in both chats, not failed/customer/bot/yesterday, should be 2: %s', q));
  rr.company_numbers_only := true;
  q := pg_temp.sa_obs(rr, ts, m1);
  n := n + 1; failed := failed || pg_temp.sa_ok(q = '1', format('messages: company_numbers_only kept the personal chat: %s', q));
  rr := r0; rr.kind := 'crm';
  q := concat_ws(',', pg_temp.sa_obs(rr, ts, m1), pg_temp.sa_obs(rr, ts, p2), pg_temp.sa_obs(rr, ts, p1));
  n := n + 1; failed := failed || pg_temp.sa_ok(q = '1,0,0', format('crm: seen today 1, yesterday 0, never 0: %s', q));

  -- ---------- 4. who ----------
  rr := r0; rr.kind := 'crm';
  q := concat_ws(',', pg_temp.sa_obs(rr, ts, u_owner), pg_temp.sa_obs(rr, ts, u_lead), pg_temp.sa_obs(rr, ts, u_noext),
    pg_temp.sa_obs(rr, ts, u_off), pg_temp.sa_obs(rr, ts, u_guest), pg_temp.sa_obs(rr, ts, u_badm));
  n := n + 1; failed := failed || pg_temp.sa_ok(q = '0,0,0,out,out,out',
    format('every role in, deactivated / bank guest / other workspace out: %s', q));
  rr.roles := '{agent}';
  q := concat_ws(',', pg_temp.sa_obs(rr, ts, u_owner), pg_temp.sa_obs(rr, ts, u_lead), pg_temp.sa_obs(rr, ts, p1));
  n := n + 1; failed := failed || pg_temp.sa_ok(q = 'out,out,0', format('roles filter: %s', q));
  rr := r0; rr.kind := 'crm'; rr.team_ids := ARRAY[t1];
  q := concat_ws(',', pg_temp.sa_obs(rr, ts, p1), pg_temp.sa_obs(rr, ts, u_lead), pg_temp.sa_obs(rr, ts, p2));
  n := n + 1; failed := failed || pg_temp.sa_ok(q = '0,0,out', format('team filter (no team = out): %s', q));
  rr := r0; rr.kind := 'crm'; rr.departments := '{hr}';
  q := concat_ws(',', pg_temp.sa_obs(rr, ts, u_hr), pg_temp.sa_obs(rr, ts, p1));
  n := n + 1; failed := failed || pg_temp.sa_ok(q = '0,out', format('department filter: %s', q));
  rr := r0; rr.kind := 'crm'; rr.user_ids := ARRAY[p3, u_off];
  q := concat_ws(',', pg_temp.sa_obs(rr, ts, p3), pg_temp.sa_obs(rr, ts, p1), pg_temp.sa_obs(rr, ts, u_off));
  n := n + 1; failed := failed || pg_temp.sa_ok(q = '0,out,out', format('user_ids filter: %s', q));
  rr.user_ids := ARRAY[p3, p1]; rr.exclude_user_ids := ARRAY[p1];
  q := concat_ws(',', pg_temp.sa_obs(rr, ts, p3), pg_temp.sa_obs(rr, ts, p1));
  n := n + 1; failed := failed || pg_temp.sa_ok(q = '0,out', format('exclude_user_ids: %s', q));
  -- require_extension applies to calls only.
  q := concat_ws(',', pg_temp.sa_obs(r0, ts, u_noext), pg_temp.sa_obs(r0, ts, u_nonum));
  n := n + 1; failed := failed || pg_temp.sa_ok(q = 'out,0', format('require_extension (calls): %s', q));
  rr := r0; rr.require_extension := false;
  q := pg_temp.sa_obs(rr, ts, u_noext);
  n := n + 1; failed := failed || pg_temp.sa_ok(q = '0', format('require_extension=false kept out a person with no extension: %s', q));
  rr := r0; rr.kind := 'messages';
  q := pg_temp.sa_obs(rr, ts, u_noext);
  n := n + 1; failed := failed || pg_temp.sa_ok(q = '0', format('require_extension applied to a messages rule: %s', q));
  rr.only_if_seen_today := true;
  q := concat_ws(',', pg_temp.sa_obs(rr, ts, m1), pg_temp.sa_obs(rr, ts, p2), pg_temp.sa_obs(rr, ts, p1));
  n := n + 1; failed := failed || pg_temp.sa_ok(q = '2,out,out', format('only_if_seen_today: %s', q));
  -- has_number
  q := (SELECT string_agg(p.has_number::text, ',' ORDER BY p.full_name)
          FROM private.staff_alert_people(r0, ts, 'Asia/Dubai') p WHERE p.user_id IN (p1, u_nonum));
  n := n + 1; failed := failed || pg_temp.sa_ok(q = 'false,true', format('has_number (nonum, p1): %s', q));

  -- ---------- 5. preview ----------
  x := (to_jsonb(r0) || jsonb_build_object('user_ids', jsonb_build_array(p8, u_nonum)))::text;
  q := 'SELECT string_agg(substr(full_name, 7) || '':'' || has_number || '':'' || observed || '':'' || matched, '','') FROM staff_alert_preview(%L::jsonb)';
  n := n + 1; failed := failed || pg_temp.sa_check('preview: matched first, has_number, observed',
    'authenticated', u_admin, format(q, x), 'nonum:false:0:true,p8:true:1:false');
  n := n + 1; failed := failed || pg_temp.sa_check('preview: the owner could not preview',
    'authenticated', u_owner, format(q, x), 'nonum:false:0:true,p8:true:1:false');
  n := n + 1; failed := failed || pg_temp.sa_check('preview: another workspace''s admin saw this workspace''s people',
    'authenticated', u_badm, format('SELECT count(*)::text FROM staff_alert_preview(%L::jsonb)', x), '0');
  n := n + 1; failed := failed || pg_temp.sa_check('preview: an agent could preview',
    'authenticated', u_agent, format(q, x), 'ERROR 42501 %');
  n := n + 1; failed := failed || pg_temp.sa_check('preview: a team leader could preview',
    'authenticated', u_lead, format(q, x), 'ERROR 42501 %');
  n := n + 1; failed := failed || pg_temp.sa_check('preview: a bank guest could preview',
    'authenticated', u_guest, format(q, x), 'ERROR 42501 %');
  n := n + 1; failed := failed || pg_temp.sa_check('preview: anon could preview',
    'anon', NULL, format(q, x), 'ERROR 42501 %');
  FOREACH r IN ARRAY ARRAY['{"min_count": 0}', '{"min_count": 501}', '{"kind": "crm", "min_count": 2}',
      '{"kind": "nope"}', '{"kind": null}', '{"count_from": "11:00"}', '{"roles": []}', '{"roles": ["bank_guest"]}',
      '{"departments": ["sales", null]}', '{"count_outgoing": false, "count_internal": false, "count_incoming": false}',
      '{"user_ids": null}', '{"require_extension": null}'] LOOP
    n := n + 1; failed := failed || pg_temp.sa_check(format('preview accepted %s', r),
      'authenticated', u_admin, format(q, (to_jsonb(r0) || r::jsonb)::text), 'ERROR 22023 invalid_rule:%');
  END LOOP;

  -- ---------- 6. CHECKs ----------
  q := 'INSERT INTO staff_alert_rules (account_id, name, %s) VALUES (%L, ''sa415 check'', %s)';
  FOR x, r, i IN SELECT t.what, format(q, t.col, a_acct, t.val), 0 FROM (VALUES
      ('kind', 'kind', '''email'''),
      ('window', 'count_from, check_time', '''10:30'', ''10:30'''),
      ('days', 'days', '''{}'''),
      ('days', 'days', '''{8}'''),
      ('days', 'days', '''{0}'''),
      ('days', 'days', '''{1,1}'''),
      ('days', 'days', '''{1,NULL}'''),
      ('min_count', 'min_count', '0'),
      ('min_count', 'min_count', '501'),
      ('min_count', 'kind, min_count', '''crm'', 2'),
      ('directions', 'count_outgoing, count_internal, count_incoming', 'false, false, false'),
      ('roles', 'roles', '''{}'''),
      ('roles', 'roles', '''{bank_guest}'''),
      ('roles', 'roles', '''{agent,NULL}'''),
      ('departments', 'departments', '''{finance}'''),
      ('departments', 'departments', '''{hr,NULL}'''),
      ('team_ids', 'team_ids', 'array_fill(gen_random_uuid(), ARRAY[201])'),
      ('team_ids', 'team_ids', 'ARRAY[NULL::uuid]'),
      ('user_ids', 'user_ids', 'array_fill(gen_random_uuid(), ARRAY[201])'),
      ('exclude_user_ids', 'exclude_user_ids', 'array_fill(gen_random_uuid(), ARRAY[201])'),
      ('template_params', 'template_params', '''{name,name,name,name,name,name,name,name,name,name,name}'''),
      ('template_params', 'template_params', '''{phone}'''),
      ('template_params', 'template_params', '''{name,NULL}'''),
      ('message_text', 'message_text', 'repeat(''x'', 1001)')
    ) AS t(what, col, val)
  LOOP
    n := n + 1; failed := failed || pg_temp.sa_check(format('the CHECK %s let through: %s', x, r),
      NULL, NULL, r, format('ERROR 23514 %%staff_alert_rules_%s_check%%', x));
  END LOOP;
  FOREACH r IN ARRAY ARRAY['''''', '''   ''', ''' padded''', 'repeat(''n'', 81)', 'NULL'] LOOP
    n := n + 1; failed := failed || pg_temp.sa_check(format('the name %s was accepted', r), NULL, NULL,
      format('INSERT INTO staff_alert_rules (account_id, name) VALUES (%L, %s)', a_acct, r),
      CASE WHEN r = 'NULL' THEN 'ERROR 23502 %' ELSE 'ERROR 23514 %staff_alert_rules_name_check%' END);
  END LOOP;
  n := n + 1; failed := failed || pg_temp.sa_check('the longest name, all days, 500 and 200 ids were refused', NULL, NULL,
    format('INSERT INTO staff_alert_rules (account_id, name, days, min_count, user_ids, template_params, message_text) VALUES (%L, repeat(''n'', 80), ''{7,1,2,3,4,5,6}'', 500, array_fill(gen_random_uuid(), ARRAY[200]), ''{name,first_name,count,minimum,time,since,date,rule}'', repeat(''x'', 1000))', a_acct),
    'ok');
  n := n + 1; failed := failed || pg_temp.sa_check('a send with an unknown status was accepted', NULL, NULL,
    format('INSERT INTO staff_alert_sends (account_id, rule_name, user_id, local_date, status) VALUES (%L, ''x'', %L, %L, ''done'')', a_acct, p1, d),
    'ERROR 23514 %staff_alert_sends_status_check%');
  n := n + 1; failed := failed || pg_temp.sa_check('a send with a 501-character error was accepted', NULL, NULL,
    format('INSERT INTO staff_alert_sends (account_id, rule_name, user_id, local_date, error) VALUES (%L, ''x'', %L, %L, repeat(''e'', 501))', a_acct, p1, d),
    'ERROR 23514 %staff_alert_sends_error_check%');
  n := n + 1; failed := failed || pg_temp.sa_check('a send with 4097 characters was accepted', NULL, NULL,
    format('INSERT INTO staff_alert_sends (account_id, rule_name, user_id, local_date, message_text) VALUES (%L, ''x'', %L, %L, repeat(''m'', 4097))', a_acct, p1, d),
    'ERROR 23514 %staff_alert_sends_message_text_check%');

  -- ---------- 7. trigger: channel, template ----------
  q := 'INSERT INTO staff_alert_rules (account_id, name, %s) VALUES (%L, ''sa415 trig'', %L)';
  n := n + 1; failed := failed || pg_temp.sa_check('a personal number was accepted as the sending number',
    'authenticated', u_admin, format(q, 'channel_id', a_acct, wc_pers), 'ERROR 22023 channel_unusable:%');
  n := n + 1; failed := failed || pg_temp.sa_check('another workspace''s number was accepted',
    'authenticated', u_admin, format(q, 'channel_id', a_acct, wc_b), 'ERROR 22023 channel_unusable:%');
  n := n + 1; failed := failed || pg_temp.sa_check('another workspace''s template was accepted',
    'authenticated', u_admin, format(q, 'template_id', a_acct, tp_b), 'ERROR 22023 template_unusable:%');
  n := n + 1; failed := failed || pg_temp.sa_check('a company number of the workspace was refused',
    'authenticated', u_admin, format(q, 'channel_id', a_acct, wc_ok), 'ok');
  n := n + 1; failed := failed || pg_temp.sa_check('a template of the workspace was refused',
    'authenticated', u_admin, format(q, 'template_id', a_acct, tp_a), 'ok');
  n := n + 1; failed := failed || pg_temp.sa_check('an update to a personal number was accepted',
    'authenticated', u_admin, format('UPDATE staff_alert_rules SET channel_id = %L WHERE id = %L', wc_pers, r0_id),
    'ERROR 22023 channel_unusable:%');

  -- ---------- 8. RLS and the trigger's own columns ----------
  n := n + 1; failed := failed || pg_temp.sa_check('an admin could not create a rule',
    'authenticated', u_admin,
    format('INSERT INTO staff_alert_rules (id, account_id, name, created_by, updated_by, created_at, updated_at) VALUES (%L, %L, ''sa415 rx'', %L, %L, ''2000-01-01'', ''2000-01-01'')',
      rx_id, a_acct, u_owner, u_owner), 'ok');
  n := n + 1; failed := failed || pg_temp.sa_check('insert: created_by/updated_by/created_at/updated_at not set by the trigger',
    NULL, NULL, format('SELECT (created_by = %L AND updated_by = %L AND created_at = now() AND updated_at = now())::text FROM staff_alert_rules WHERE id = %L',
      u_admin, u_admin, rx_id), 'true');
  n := n + 1; failed := failed || pg_temp.sa_check('the owner could not update a rule',
    'authenticated', u_owner,
    format('UPDATE staff_alert_rules SET name = ''sa415 rx2'', account_id = %L, created_by = %L, created_at = ''2000-01-01'', updated_at = ''2000-01-01'' WHERE id = %L',
      b_acct, u_owner, rx_id), 'ok');
  n := n + 1; failed := failed || pg_temp.sa_check('update: the trigger did not keep account/created_by/created_at or set updated_by/updated_at',
    NULL, NULL, format('SELECT (name = ''sa415 rx2'' AND account_id = %L AND created_by = %L AND updated_by = %L AND created_at = now() AND updated_at = now())::text FROM staff_alert_rules WHERE id = %L',
      a_acct, u_admin, u_owner, rx_id), 'true');
  n := n + 1; failed := failed || pg_temp.sa_check('an admin read another workspace''s rule',
    'authenticated', u_admin, 'SELECT count(*)::text FROM staff_alert_rules WHERE account_id <> current_account_id()', '0');
  n := n + 1; failed := failed || pg_temp.sa_check('an admin does not read the workspace''s rules',
    'authenticated', u_admin, format('SELECT count(*)::text FROM staff_alert_rules WHERE id IN (%L, %L, %L)', r0_id, rt_id, rx_id), '3');
  n := n + 1; failed := failed || pg_temp.sa_check('an admin updated another workspace''s rule',
    'authenticated', u_admin, format('WITH u AS (UPDATE staff_alert_rules SET name = ''hijack'' WHERE id = %L RETURNING 1) SELECT count(*)::text FROM u', rb_id), '0');
  n := n + 1; failed := failed || pg_temp.sa_check('an admin deleted another workspace''s rule',
    'authenticated', u_admin, format('WITH u AS (DELETE FROM staff_alert_rules WHERE id = %L RETURNING 1) SELECT count(*)::text FROM u', rb_id), '0');
  n := n + 1; failed := failed || pg_temp.sa_check('an admin created a rule in another workspace',
    'authenticated', u_admin, format('INSERT INTO staff_alert_rules (account_id, name) VALUES (%L, ''sa415 away'')', b_acct), 'ERROR 42501 %');
  FOREACH x IN ARRAY ARRAY[u_agent::text, u_lead::text, u_guest::text, u_off::text] LOOP
    n := n + 1; failed := failed || pg_temp.sa_check(format('%s read rules', x),
      'authenticated', x::uuid, 'SELECT count(*)::text FROM staff_alert_rules', '0');
    n := n + 1; failed := failed || pg_temp.sa_check(format('%s created a rule', x),
      'authenticated', x::uuid, format('INSERT INTO staff_alert_rules (account_id, name) VALUES (%L, ''sa415 no'')', a_acct), 'ERROR 42501 %');
    n := n + 1; failed := failed || pg_temp.sa_check(format('%s updated a rule', x),
      'authenticated', x::uuid, format('WITH u AS (UPDATE staff_alert_rules SET enabled = true WHERE id = %L RETURNING 1) SELECT count(*)::text FROM u', r0_id), '0');
    n := n + 1; failed := failed || pg_temp.sa_check(format('%s deleted a rule', x),
      'authenticated', x::uuid, format('WITH u AS (DELETE FROM staff_alert_rules WHERE id = %L RETURNING 1) SELECT count(*)::text FROM u', r0_id), '0');
  END LOOP;
  n := n + 1; failed := failed || pg_temp.sa_check('anon read rules',
    'anon', NULL, 'SELECT count(*)::text FROM staff_alert_rules', 'ERROR 42501 %');
  n := n + 1; failed := failed || pg_temp.sa_check('an admin could not delete a rule',
    'authenticated', u_admin, format('WITH u AS (DELETE FROM staff_alert_rules WHERE id = %L RETURNING 1) SELECT count(*)::text FROM u', rx_id), '1');
  FOREACH x IN ARRAY ARRAY['authenticated', 'service_role'] LOOP
    n := n + 1; failed := failed || pg_temp.sa_check(format('%s wrote a run', x), x, u_admin,
      format('INSERT INTO staff_alert_runs (rule_id, account_id, local_date) VALUES (%L, %L, %L)', r0_id, a_acct, d), 'ERROR 42501 %');
    n := n + 1; failed := failed || pg_temp.sa_check(format('%s wrote a send', x), x, u_admin,
      format('INSERT INTO staff_alert_sends (account_id, rule_name, user_id, local_date) VALUES (%L, ''x'', %L, %L)', a_acct, p1, d), 'ERROR 42501 %');
    n := n + 1; failed := failed || pg_temp.sa_check(format('%s updated sends', x), x, u_admin,
      'UPDATE staff_alert_sends SET status = ''sent''', 'ERROR 42501 %');
    n := n + 1; failed := failed || pg_temp.sa_check(format('%s deleted runs', x), x, u_admin,
      'DELETE FROM staff_alert_runs', 'ERROR 42501 %');
  END LOOP;
  n := n + 1; failed := failed || pg_temp.sa_ok(
    NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE tablename IN ('staff_alert_rules', 'staff_alert_runs', 'staff_alert_sends')),
    'a staff alert table is in a publication');

  -- ---------- 9. timing: staff_alert_claim_due ----------
  q := 'SELECT staff_alert_claim_due(%L)::text';
  -- B (Kolkata) checks at 10:30 Kolkata = 05:00 UTC; A (Dubai) at 06:30 UTC.
  n := n + 1; failed := failed || pg_temp.sa_check('Kolkata: five minutes after its check did not queue B''s admin only',
    'service_role', NULL, format(q, (d + time '10:35') AT TIME ZONE 'Asia/Kolkata'), '1');
  n := n + 1; failed := failed || pg_temp.sa_check('Kolkata: the queued send is not B''s admin',
    NULL, NULL, format('SELECT string_agg(user_id::text || '':'' || observed_count || '':'' || local_date, '','') FROM staff_alert_sends WHERE rule_id = %L', rb_id),
    u_badm::text || ':0:' || d::text);
  n := n + 1; failed := failed || pg_temp.sa_check('one minute before the check queued',
    'service_role', NULL, format(q, pg_temp.sa_at(d, '10:29')), '0');
  n := n + 1; failed := failed || pg_temp.sa_check('one minute before the check claimed the day',
    NULL, NULL, format('SELECT count(*)::text FROM staff_alert_runs WHERE rule_id = %L', rt_id), '0');
  n := n + 1; failed := failed || pg_temp.sa_check('five minutes after the check did not queue exactly p4 (p1 made 1 call = min_count; nonum has no number)',
    'service_role', NULL, format(q, ts), '1');
  n := n + 1; failed := failed || pg_temp.sa_check('the queued send is not p4''s snapshot',
    NULL, NULL, format('SELECT string_agg(user_id::text || '':'' || rule_name || '':'' || observed_count || '':'' || local_date || '':'' || status || '':'' || is_test || '':'' || attempts, '','') FROM staff_alert_sends WHERE rule_id = %L', rt_id),
    p4::text || ':sa415 timing:0:' || d::text || ':queued:false:0');
  n := n + 1; failed := failed || pg_temp.sa_check('the run did not record 1 matched',
    NULL, NULL, format('SELECT string_agg(local_date || '':'' || matched || '':'' || (ran_at = %L::timestamptz), '','') FROM staff_alert_runs WHERE rule_id = %L', ts, rt_id),
    d::text || ':1:true');
  n := n + 1; failed := failed || pg_temp.sa_check('a second call the same day queued again',
    'service_role', NULL, format(q, ts + interval '1 minute'), '0');
  n := n + 1; failed := failed || pg_temp.sa_check('61 minutes after the check queued',
    'service_role', NULL, format(q, pg_temp.sa_at(d + 1, '11:31')), '0');
  -- The next day p1 has made no call either.
  n := n + 1; failed := failed || pg_temp.sa_check('the next day ten minutes after the check did not queue p4 and p1',
    'service_role', NULL, format(q, pg_temp.sa_at(d + 1, '10:40')), '2');
  n := n + 1; failed := failed || pg_temp.sa_check('a day not in days (Sunday) queued',
    'service_role', NULL, format(q, pg_temp.sa_at(d + 4, '10:35')), '0');
  n := n + 1; failed := failed || pg_temp.sa_check('a day not in days claimed the day',
    NULL, NULL, format('SELECT count(*)::text FROM staff_alert_runs WHERE rule_id = %L AND local_date = %L', rt_id, d + 4), '0');
  -- Saved now, after D-14's check moment: that day does not run.
  n := n + 1; failed := failed || pg_temp.sa_check('a rule saved after the check moment ran that day',
    'service_role', NULL, format(q, pg_temp.sa_at(d - 14, '10:35')), '0');
  -- Retention: sends and runs older than 90 days go.
  INSERT INTO staff_alert_sends (id, account_id, rule_id, rule_name, user_id, local_date, status, created_at)
  VALUES (s_old, a_acct, r0_id, 'old', p2, d - 100, 'sent', pg_temp.sa_at(d - 100, '10:30'));
  INSERT INTO staff_alert_runs (rule_id, account_id, local_date, ran_at) VALUES (r0_id, a_acct, d - 100, pg_temp.sa_at(d - 100, '10:30'));
  r := pg_temp.sa_try('service_role', NULL, format(q, pg_temp.sa_at(d + 5, '01:00')));
  n := n + 1; failed := failed || pg_temp.sa_check('sends or runs older than 90 days were kept',
    NULL, NULL, format('SELECT ((SELECT count(*) FROM staff_alert_sends WHERE id = %L) + (SELECT count(*) FROM staff_alert_runs WHERE rule_id = %L))::text', s_old, r0_id), '0');
  n := n + 1; failed := failed || pg_temp.sa_check('retention deleted recent sends',
    NULL, NULL, format('SELECT count(*)::text FROM staff_alert_sends WHERE rule_id IN (%L, %L)', rt_id, rb_id), '4');

  -- ---------- 10. staff_alert_claim_sends ----------
  -- Queued now: B's admin (D 05:05 UTC), p4 on D and on D+1 (next_attempt_at D+1 10:40, not yet due).
  q := 'SELECT coalesce(string_agg(full_name || ''|'' || phone || ''|'' || observed_count || ''|'' || local_date || ''|'' || attempts || ''|'' || rule_name || ''|'' || kind || ''|'' || check_time || ''|'' || count_from || ''|'' || min_count || ''|'' || coalesce(channel_id::text, ''-'') || ''|'' || message_text || ''|'' || (account_id = %L)::text, '','' ORDER BY full_name), ''none'') FROM staff_alert_claim_sends(20, %L)';
  n := n + 1; failed := failed || pg_temp.sa_check('claim_sends did not hand out B''s admin and p4 with their phone and the rule''s fields',
    'service_role', NULL, format(q, a_acct, pg_temp.sa_at(d, '10:36')),
    'sa415 badm|971504150099|0|' || d::text || '|1|sa415 kolkata|crm|10:30:00|00:00:00|1|-||false,'
    || 'sa415 p4|971504150007|0|' || d::text || '|1|sa415 timing|calls|10:30:00|00:00:00|1|-||true');
  n := n + 1; failed := failed || pg_temp.sa_check('a claimed send is not sending with claimed_at and one attempt',
    NULL, NULL, format('SELECT string_agg(status || '':'' || attempts || '':'' || (claimed_at = %L::timestamptz), '','') FROM staff_alert_sends WHERE rule_id = %L AND local_date = %L',
      pg_temp.sa_at(d, '10:36'), rt_id, d), 'sending:1:true');
  n := n + 1; failed := failed || pg_temp.sa_check('a send was handed out twice',
    'service_role', NULL, format(q, a_acct, pg_temp.sa_at(d, '10:37')), 'none');

  ts := pg_temp.sa_at(d + 2, '10:40');
  UPDATE staff_alert_rules SET enabled = false WHERE id = r0_id;
  INSERT INTO staff_alert_sends (id, account_id, rule_id, rule_name, user_id, local_date, status, attempts, claimed_at, next_attempt_at, created_at) VALUES
    (s_off,  a_acct, r0_id, 'x', p1,      d + 2, 'queued',  0, NULL, ts - interval '5 minutes', ts - interval '5 minutes'),
    (s_del,  a_acct, NULL,  'x', p1,      d + 2, 'queued',  0, NULL, ts - interval '5 minutes', ts - interval '5 minutes'),
    (s_nm,   a_acct, rt_id, 'x', u_off,   d + 2, 'queued',  0, NULL, ts - interval '5 minutes', ts - interval '5 minutes'),
    (s_nn,   a_acct, rt_id, 'x', u_nonum, d + 2, 'queued',  0, NULL, ts - interval '5 minutes', ts - interval '5 minutes'),
    (s_exp,  a_acct, rt_id, 'x', p2,      d + 2, 'queued',  0, NULL, ts - interval '181 minutes', ts - interval '181 minutes'),
    (s_int,  a_acct, rt_id, 'x', p3,      d + 2, 'sending', 1, ts - interval '11 minutes', ts - interval '15 minutes', ts - interval '15 minutes'),
    (s_frsh, a_acct, rt_id, 'x', p5,      d + 2, 'sending', 1, ts - interval '9 minutes', ts - interval '15 minutes', ts - interval '15 minutes'),
    (s_late, a_acct, rt_id, 'x', p6,      d + 2, 'queued',  1, NULL, ts + interval '5 minutes', ts - interval '15 minutes'),
    (s_r3,   a_acct, rt_id, 'x', p7,      d + 2, 'sending', 3, ts - interval '1 minute', ts - interval '15 minutes', ts - interval '15 minutes'),
    (s_f,    a_acct, rt_id, 'x', p8,      d + 2, 'sending', 1, ts - interval '1 minute', ts - interval '15 minutes', ts - interval '15 minutes'),
    (s_s,    a_acct, rt_id, 'x', m1,      d + 2, 'sending', 1, ts - interval '1 minute', ts - interval '15 minutes', ts - interval '15 minutes'),
    (s_ok,   a_acct, rt_id, 'x', u_lead,  d + 2, 'sending', 1, ts - interval '1 minute', ts - interval '15 minutes', ts - interval '15 minutes');
  -- p4's D+1 send is due and still a member with a number; take it out of this round.
  UPDATE staff_alert_sends SET next_attempt_at = ts + interval '1 hour' WHERE rule_id = rt_id AND local_date = d + 1;
  n := n + 1; failed := failed || pg_temp.sa_check('claim_sends handed out a send it should have skipped',
    'service_role', NULL, format(q, a_acct, ts), 'none');
  n := n + 1; failed := failed || pg_temp.sa_check('claim_sends: rule_off / rule deleted / not_member / no_number / expired / interrupted / still sending / not yet due',
    NULL, NULL, format('SELECT string_agg(status || '':'' || coalesce(error, ''-''), '','' ORDER BY id) FROM staff_alert_sends WHERE id IN (%L, %L, %L, %L, %L, %L, %L, %L)',
      s_off, s_del, s_nm, s_nn, s_exp, s_int, s_frsh, s_late),
    'skipped:rule_off,skipped:rule_off,skipped:not_member,skipped:no_number,skipped:expired,failed:interrupted,sending:-,queued:-');
  -- p4's send claimed on D and never finished: interrupted, never resent.
  n := n + 1; failed := failed || pg_temp.sa_check('a send claimed long ago and never finished was not failed as interrupted',
    NULL, NULL, format('SELECT status || '':'' || error FROM staff_alert_sends WHERE rule_id = %L AND local_date = %L', rt_id, d),
    'failed:interrupted');

  -- ---------- 11. staff_alert_finish ----------
  q := 'SELECT coalesce(staff_alert_finish(%L, %L, %L, %L, %L, %L), ''null'')';
  x := s_ok::text;
  n := n + 1; failed := failed || pg_temp.sa_check('finish sent did not return sent',
    'service_role', NULL, format(q, x, 'sent', 'Hello lead', 'wamid.415', NULL, NULL), 'sent');
  n := n + 1; failed := failed || pg_temp.sa_check('finish sent did not record text, id and sent_at',
    NULL, NULL, format('SELECT status || '':'' || message_text || '':'' || provider_message_id || '':'' || (sent_at IS NOT NULL) || '':'' || coalesce(error, ''-'') FROM staff_alert_sends WHERE id = %L', x),
    'sent:Hello lead:wamid.415:true:-');
  n := n + 1; failed := failed || pg_temp.sa_check('a second finish was not a no-op returning the status',
    'service_role', NULL, format(q, x, 'failed', 'again', NULL, 'gateway_refused', NULL), 'sent');
  n := n + 1; failed := failed || pg_temp.sa_check('a second finish changed the row',
    NULL, NULL, format('SELECT status || '':'' || message_text || '':'' || coalesce(error, ''-'') FROM staff_alert_sends WHERE id = %L', x),
    'sent:Hello lead:-');
  n := n + 1; failed := failed || pg_temp.sa_check('finish retry under 3 attempts did not requeue',
    'service_role', NULL, format(q, s_frsh, 'retry', NULL, NULL, 'gateway_unavailable', ts + interval '3 minutes'), 'queued');
  n := n + 1; failed := failed || pg_temp.sa_check('a requeued send lacks next_attempt_at / claimed_at NULL / error',
    NULL, NULL, format('SELECT status || '':'' || (next_attempt_at = %L::timestamptz) || '':'' || (claimed_at IS NULL) || '':'' || error || '':'' || attempts FROM staff_alert_sends WHERE id = %L',
      ts + interval '3 minutes', s_frsh), 'queued:true:true:gateway_unavailable:1');
  n := n + 1; failed := failed || pg_temp.sa_check('finish retry at 3 attempts did not fail',
    'service_role', NULL, format(q, s_r3, 'retry', NULL, NULL, 'gateway_unavailable', NULL), 'failed');
  n := n + 1; failed := failed || pg_temp.sa_check('a send failed after 3 attempts lacks its error',
    NULL, NULL, format('SELECT status || '':'' || error FROM staff_alert_sends WHERE id = %L', s_r3), 'failed:gateway_unavailable');
  n := n + 1; failed := failed || pg_temp.sa_check('finish failed',
    'service_role', NULL, format(q, s_f, 'failed', 'Hi p8', NULL, 'gateway_refused: blocked', NULL), 'failed');
  n := n + 1; failed := failed || pg_temp.sa_check('finish skipped',
    'service_role', NULL, format(q, s_s, 'skipped', NULL, NULL, 'number_daily_limit', NULL), 'skipped');
  n := n + 1; failed := failed || pg_temp.sa_check('finish failed/skipped did not record text and error',
    NULL, NULL, format('SELECT string_agg(status || '':'' || coalesce(message_text, ''-'') || '':'' || error || '':'' || (sent_at IS NULL), '','' ORDER BY id) FROM staff_alert_sends WHERE id IN (%L, %L)', s_f, s_s),
    'failed:Hi p8:gateway_refused: blocked:true,skipped:-:number_daily_limit:true');
  n := n + 1; failed := failed || pg_temp.sa_check('finish on a queued send was not a no-op',
    'service_role', NULL, format(q, s_late, 'sent', 'x', NULL, NULL, NULL), 'queued');
  n := n + 1; failed := failed || pg_temp.sa_check('finish on an unknown send did not return NULL',
    'service_role', NULL, format(q, gen_random_uuid(), 'sent', 'x', NULL, NULL, NULL), 'null');
  n := n + 1; failed := failed || pg_temp.sa_check('finish accepted an unknown outcome',
    'service_role', NULL, format(q, s_late, 'done', NULL, NULL, NULL, NULL), 'ERROR 22023 %');

  -- ---------- 12. staff_alert_record_test ----------
  q := 'SELECT staff_alert_record_test(%L, %L, %L, %L, %L, %L, %L, %L)::text';
  x := pg_temp.sa_try('service_role', NULL, format(q, a_acct, u_admin, r0_id, 'sa415 r0', 'sent', 'Test text', 'wamid.t', NULL));
  n := n + 1; failed := failed || pg_temp.sa_check('record_test sent did not store a test row',
    NULL, NULL, format('SELECT account_id || '':'' || user_id || '':'' || requested_by || '':'' || rule_id || '':'' || rule_name || '':'' || status || '':'' || is_test || '':'' || attempts || '':'' || (sent_at IS NOT NULL) || '':'' || message_text || '':'' || provider_message_id || '':'' || (local_date = (now() AT TIME ZONE ''Asia/Dubai'')::date) FROM staff_alert_sends WHERE id::text = %L', x),
    format('%s:%s:%s:%s:sa415 r0:sent:true:1:true:Test text:wamid.t:true', a_acct, u_admin, u_admin, r0_id));
  x := pg_temp.sa_try('service_role', NULL, format(q, a_acct, u_admin, NULL, 'unsaved', 'failed', NULL, NULL, 'number_disconnected'));
  n := n + 1; failed := failed || pg_temp.sa_check('record_test failed for an unsaved rule',
    NULL, NULL, format('SELECT coalesce(rule_id::text, ''-'') || '':'' || status || '':'' || error || '':'' || (sent_at IS NULL) FROM staff_alert_sends WHERE id::text = %L', x),
    '-:failed:number_disconnected:true');
  n := n + 1; failed := failed || pg_temp.sa_check('record_test accepted status queued',
    'service_role', NULL, format(q, a_acct, u_admin, NULL, 'x', 'queued', NULL, NULL, NULL), 'ERROR 22023 %');
  n := n + 1; failed := failed || pg_temp.sa_check('record_test accepted another workspace''s rule',
    'service_role', NULL, format(q, a_acct, u_admin, rb_id, 'x', 'sent', NULL, NULL, NULL), 'ERROR 22023 %');

  -- ---------- 13. reading runs and sends ----------
  n := n + 1; failed := failed || pg_temp.sa_check('an admin does not read only the workspace''s sends',
    'authenticated', u_admin, format('SELECT (count(*) > 0 AND bool_and(account_id = %L))::text FROM staff_alert_sends', a_acct), 'true');
  n := n + 1; failed := failed || pg_temp.sa_check('an admin does not read only the workspace''s runs',
    'authenticated', u_admin, format('SELECT (count(*) > 0 AND bool_and(account_id = %L))::text FROM staff_alert_runs', a_acct), 'true');
  n := n + 1; failed := failed || pg_temp.sa_check('B''s admin does not read B''s send',
    'authenticated', u_badm, 'SELECT count(*)::text FROM staff_alert_sends', '1');
  FOREACH x IN ARRAY ARRAY[u_agent::text, u_lead::text, u_guest::text, p4::text] LOOP
    n := n + 1; failed := failed || pg_temp.sa_check(format('%s read sends or runs', x), 'authenticated', x::uuid,
      'SELECT ((SELECT count(*) FROM staff_alert_sends) + (SELECT count(*) FROM staff_alert_runs))::text', '0');
  END LOOP;

  -- ---------- 14. grants ----------
  FOREACH x IN ARRAY ARRAY['SELECT staff_alert_claim_due(now())::text',
      'SELECT count(*)::text FROM staff_alert_claim_sends(1, now())',
      format('SELECT staff_alert_finish(%L, ''sent'', NULL, NULL, NULL)', s_late),
      format('SELECT staff_alert_record_test(%L, %L, NULL, ''x'', ''sent'', NULL, NULL, NULL)::text', a_acct, u_admin)] LOOP
    n := n + 1; failed := failed || pg_temp.sa_check(format('an admin could run %s', x), 'authenticated', u_admin, x, 'ERROR 42501 %');
    n := n + 1; failed := failed || pg_temp.sa_check(format('anon could run %s', x), 'anon', NULL, x, 'ERROR 42501 %');
  END LOOP;
  n := n + 1; failed := failed || pg_temp.sa_ok(NOT EXISTS (
      SELECT 1 FROM pg_proc p CROSS JOIN unnest(ARRAY['anon', 'authenticated', 'service_role']) AS g(role)
       WHERE p.pronamespace = 'private'::regnamespace AND p.proname LIKE 'staff_alert%'
         AND has_function_privilege(g.role, p.oid, 'EXECUTE')),
    'a client role can execute a private staff_alert function');
  n := n + 1; failed := failed || pg_temp.sa_ok(NOT has_function_privilege('service_role', 'public.staff_alert_preview(jsonb)', 'EXECUTE')
      AND NOT has_function_privilege('anon', 'public.staff_alert_preview(jsonb)', 'EXECUTE'),
    'service_role or anon can execute staff_alert_preview');
  n := n + 1; failed := failed || pg_temp.sa_ok((SELECT count(*) FROM pg_proc p
      WHERE p.pronamespace IN ('public'::regnamespace, 'private'::regnamespace) AND p.proname LIKE 'staff_alert%'
        AND (p.proconfig IS NULL OR NOT p.proconfig @> ARRAY['search_path=""'])) = 0,
    'a staff_alert function does not pin search_path to empty');

  -- ---------- 15. at most 50 rules a workspace ----------
  FOR i IN 1..49 LOOP
    INSERT INTO staff_alert_rules (account_id, name) VALUES (b_acct, 'sa415 fill ' || i);
  END LOOP;
  n := n + 1; failed := failed || pg_temp.sa_check('a 51st rule was accepted',
    'authenticated', u_badm, format('INSERT INTO staff_alert_rules (account_id, name) VALUES (%L, ''sa415 51'')', b_acct),
    'ERROR 22023 too_many_rules:%');
  n := n + 1; failed := failed || pg_temp.sa_check('the 50 rules were not kept',
    NULL, NULL, format('SELECT count(*)::text FROM staff_alert_rules WHERE account_id = %L', b_acct), '50');

  -- ---------- 16. CRM use is an 'online' heartbeat, not an open tab ----------
  -- The trigger stamps last_online_at on 'online' and keeps it on 'away';
  -- whatever the writer passes is ignored.
  INSERT INTO member_presence (user_id, account_id, status, last_seen_at, last_online_at)
  VALUES (u_agent, a_acct, 'online', now(), '2000-01-01');
  n := n + 1; failed := failed || pg_temp.sa_check('an online heartbeat did not stamp last_online_at with now()',
    NULL, NULL, format('SELECT (last_online_at = now())::text FROM member_presence WHERE user_id = %L AND account_id = %L', u_agent, a_acct), 'true');
  UPDATE member_presence SET status = 'away', last_online_at = '2000-01-01'
   WHERE user_id = u_agent AND account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.sa_check('an away heartbeat did not keep last_online_at',
    NULL, NULL, format('SELECT (last_online_at = now())::text FROM member_presence WHERE user_id = %L AND account_id = %L', u_agent, a_acct), 'true');
  -- p3 only left a tab open on D: last_seen_at is fresh, last_online_at is not.
  rr := r0; rr.kind := 'crm';
  q := pg_temp.sa_obs(rr, pg_temp.sa_at(d, '10:35'), p3);
  n := n + 1; failed := failed || pg_temp.sa_ok(q = '0', format('crm: a tab left open counted as using the CRM: %s', q));
  rr := r0; rr.only_if_seen_today := true;
  q := pg_temp.sa_obs(rr, pg_temp.sa_at(d, '10:35'), p3);
  n := n + 1; failed := failed || pg_temp.sa_ok(q = 'out', format('only_if_seen_today: a tab left open counted as seen today: %s', q));

  -- ---------- 17. the zone is not looked up in pg_timezone_names ----------
  n := n + 1; failed := failed || pg_temp.sa_ok(NOT EXISTS (
      SELECT 1 FROM pg_proc p WHERE p.pronamespace = 'private'::regnamespace
         AND p.proname LIKE 'staff_alert%' AND p.prosrc ILIKE '%pg_timezone_names%'),
    'a private staff_alert function scans pg_timezone_names');

  -- ---------- 17b. the count steps run once, not once per person ----------
  -- Read once inside the per-person SELECT, an inlined CTE re-runs for
  -- every person (870 ms against 20 ms for 66 people, production copy).
  n := n + 1; failed := failed || pg_temp.sa_ok(EXISTS (
      SELECT 1 FROM pg_proc p WHERE p.pronamespace = 'private'::regnamespace
         AND p.proname = 'staff_alert_people'
         AND p.prosrc ~ 'call_counts AS MATERIALIZED \('
         AND p.prosrc ~ 'message_counts AS MATERIALIZED \('),
    'staff_alert_people: a count step is not MATERIALIZED (it would run once per person)');

  -- ---------- 18. a send keeps the number of its first claim ----------
  -- The older queued sends have expired by D+3, so only s_pin is due.
  ALTER TABLE whatsapp_config DISABLE TRIGGER whatsapp_config_personal_guard;
  INSERT INTO whatsapp_config (id, user_id, account_id, phone_number_id, access_token, is_personal, is_primary, provider)
  VALUES (wc_ok2, u_owner, a_acct, 'sa415-ok2', 'x', false, false, 'whapi');
  ALTER TABLE whatsapp_config ENABLE TRIGGER whatsapp_config_personal_guard;
  UPDATE staff_alert_rules SET channel_id = wc_ok WHERE id = rt_id;
  ts := pg_temp.sa_at(d + 3, '10:35');
  INSERT INTO staff_alert_sends (id, account_id, rule_id, rule_name, user_id, local_date, status, attempts, next_attempt_at, created_at)
  VALUES (s_pin, a_acct, rt_id, 'x', p4, d + 3, 'queued', 0, ts, ts);
  q := 'SELECT coalesce(string_agg(send_id || '':'' || coalesce(channel_id::text, ''-''), '',''), ''none'') FROM staff_alert_claim_sends(20, %L)';
  x := 'SELECT staff_alert_finish(%L, ''retry'', NULL, NULL, ''gateway_unavailable'', %L)';
  n := n + 1; failed := failed || pg_temp.sa_check('the first claim did not hand out the rule''s number',
    'service_role', NULL, format(q, ts + interval '1 minute'), s_pin::text || ':' || wc_ok::text);
  n := n + 1; failed := failed || pg_temp.sa_check('the first claim did not pin the number on the send',
    NULL, NULL, format('SELECT coalesce(channel_id::text, ''-'') FROM staff_alert_sends WHERE id = %L', s_pin), wc_ok::text);
  n := n + 1; failed := failed || pg_temp.sa_check('a retry after the first claim was not requeued',
    'service_role', NULL, format(x, s_pin, ts + interval '2 minutes'), 'queued');
  UPDATE staff_alert_rules SET channel_id = wc_ok2 WHERE id = rt_id;
  n := n + 1; failed := failed || pg_temp.sa_check('a retry went out through the number the rule was switched to',
    'service_role', NULL, format(q, ts + interval '3 minutes'), s_pin::text || ':' || wc_ok::text);
  n := n + 1; failed := failed || pg_temp.sa_check('a second retry was not requeued',
    'service_role', NULL, format(x, s_pin, ts + interval '4 minutes'), 'queued');
  DELETE FROM whatsapp_config WHERE id = wc_ok;
  n := n + 1; failed := failed || pg_temp.sa_check('a retry after its number was deleted did not hand out no number',
    'service_role', NULL, format(q, ts + interval '5 minutes'), s_pin::text || ':-');

  -- ---------- 19. a cascade keeps the rule's stamps ----------
  n := n + 1; failed := failed || pg_temp.sa_check('an admin could not save a rule with a number and a template',
    'authenticated', u_admin,
    format('INSERT INTO staff_alert_rules (id, account_id, name, channel_id, template_id) VALUES (%L, %L, ''sa415 cascade'', %L, %L)',
      rf_id, a_acct, wc_ok2, tp_a), 'ok');
  DELETE FROM whatsapp_config WHERE id = wc_ok2;
  DELETE FROM message_templates WHERE id = tp_a;
  n := n + 1; failed := failed || pg_temp.sa_check('deleting the rule''s number and template changed who saved it',
    NULL, NULL, format('SELECT (created_by = %L AND updated_by = %L AND channel_id IS NULL AND template_id IS NULL)::text FROM staff_alert_rules WHERE id = %L',
      u_admin, u_admin, rf_id), 'true');
  -- A deleted login that saved a rule: its by-columns become NULL.
  INSERT INTO auth.users (id, email) VALUES (u_cr, 'sa415-creator@example.invalid');
  -- Its own provisioned workspace goes first (accounts.owner_user_id).
  SELECT account_id INTO c_acct FROM profiles WHERE user_id = u_cr;
  UPDATE profiles SET account_id = a_acct, account_role = 'admin' WHERE user_id = u_cr;
  DELETE FROM accounts WHERE id = c_acct;
  n := n + 1; failed := failed || pg_temp.sa_check('a second admin could not save a rule',
    'authenticated', u_cr, format('INSERT INTO staff_alert_rules (id, account_id, name) VALUES (%L, %L, ''sa415 author'')', rc_id, a_acct), 'ok');
  n := n + 1; failed := failed || pg_temp.sa_check('deleting the login that saved a rule failed',
    NULL, NULL, format('DELETE FROM auth.users WHERE id = %L', u_cr), 'ok');
  n := n + 1; failed := failed || pg_temp.sa_check('a deleted login stayed as the rule''s created_by/updated_by',
    NULL, NULL, format('SELECT (created_by IS NULL AND updated_by IS NULL)::text FROM staff_alert_rules WHERE id = %L', rc_id), 'true');

  -- ---------- 20. one failing rule does not stop the others ----------
  INSERT INTO staff_alert_rules (id, account_id, name, enabled) VALUES (re_id, a_acct, 'sa415 fails', true);
  EXECUTE $fn$
    CREATE FUNCTION public.sa415_test_raise() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN RAISE EXCEPTION 'sa415 test failure' USING ERRCODE = 'ZT416'; END $body$
  $fn$;
  EXECUTE format('CREATE TRIGGER sa415_test_raise BEFORE INSERT ON public.staff_alert_runs FOR EACH ROW WHEN (NEW.rule_id = %L::uuid) EXECUTE FUNCTION public.sa415_test_raise()', re_id);
  -- D+5 is a Monday; p4 and p1 have made no call.
  n := n + 1; failed := failed || pg_temp.sa_check('one failing rule stopped claim_due',
    'service_role', NULL, format('SELECT staff_alert_claim_due(%L)::text', pg_temp.sa_at(d + 5, '10:35')), '2');
  n := n + 1; failed := failed || pg_temp.sa_check('the other rule did not run beside a failing one',
    NULL, NULL, format('SELECT string_agg(rule_id || '':'' || matched, '','') FROM staff_alert_runs WHERE rule_id IN (%L, %L) AND local_date = %L', rt_id, re_id, d + 5),
    rt_id::text || ':2');
  DROP TRIGGER sa415_test_raise ON public.staff_alert_runs;
  DROP FUNCTION public.sa415_test_raise();

  -- ---------- 21. the retention deletes use an index ----------
  PERFORM set_config('enable_seqscan', 'off', true);
  q := '';
  FOR x IN EXECUTE format('EXPLAIN DELETE FROM public.staff_alert_sends s WHERE s.created_at < %L::timestamptz', ts) LOOP
    q := q || x || ' ';
  END LOOP;
  n := n + 1; failed := failed || pg_temp.sa_ok(q LIKE '%staff_alert_sends_created_idx%',
    format('the sends retention does not use staff_alert_sends_created_idx: %s', q));
  q := '';
  FOR x IN EXECUTE format('EXPLAIN DELETE FROM public.staff_alert_runs u WHERE u.ran_at < %L::timestamptz', ts) LOOP
    q := q || x || ' ';
  END LOOP;
  n := n + 1; failed := failed || pg_temp.sa_ok(q LIKE '%staff_alert_runs_ran_idx%',
    format('the runs retention does not use staff_alert_runs_ran_idx: %s', q));
  PERFORM set_config('enable_seqscan', 'on', true);

  -- Undo every fixture; `failed` and `n` survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZT415', MESSAGE = 'verify-staff-alerts rollback';
  EXCEPTION WHEN SQLSTATE 'ZT415' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'staff alerts verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'staff alerts verification passed (% checks)', n;
END
$verify$;
