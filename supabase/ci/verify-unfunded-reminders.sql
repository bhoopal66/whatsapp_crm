-- Behavioural regression suite for the reminders of approved cases that
-- are not funded (451).
--
-- Both switches off by default; only owners and admins of the active
-- workspace read or save them; nobody reads the tables. Staff: one bell
-- and one log row per person every two days from the second calendar day,
-- on send days, in the three hours after the send time, WhatsApp retried
-- without a second bell. Customer: one message a week, group or company
-- chat, the maximum, the shared daily cap, the hand-off, the sweep. The
-- case page: who may stop, and which stop counts.
--
-- ONE statement, as verify-to-submit-alerts.sql: the fixtures (uf451-) are
-- rolled back by a sentinel exception and the collected results survive.
-- A writing call's result is taken first and its effect read in a later
-- statement. Day 0 is a Monday six weeks back: a stop made now() counts
-- for an approval of that day.

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000451001';
  u_admin UUID := '00000000-0000-4000-8000-000000451002';
  u_lead  UUID := '00000000-0000-4000-8000-000000451003';  -- leads the leaver; no number
  u_ag    UUID := '00000000-0000-4000-8000-000000451004';  -- has a number
  u_nonum UUID := '00000000-0000-4000-8000-000000451005';  -- none; sorts first
  u_gone  UUID := '00000000-0000-4000-8000-000000451006';
  u_view  UUID := '00000000-0000-4000-8000-000000451007';
  u_guest UUID := '00000000-0000-4000-8000-000000451008';
  u_bown  UUID := '00000000-0000-4000-8000-000000451009';
  mon     DATE := (date_trunc('week', now() AT TIME ZONE 'Asia/Dubai'))::date - 42;
  a_acct  UUID; b_acct UUID; t1 UUID;
  w_ok    UUID; w_own UUID; wb UUID;
  k_grp   UUID; k_chat UUID; k_none UUID; k_loan UUID; k_out UUID; k_dnc UUID; k_stop UUID; k_lost UUID;
  k_shut  UUID; k_fund UUID; k_sub UUID; k_b UUID; k_p1 UUID; k_p2 UUID; k_cap UUID;
  c_chat  UUID; c_out UUID; c_cap UUID; c_p UUID;
  v_good  UUID;
  j JSONB; j2 JSONB; r TEXT; r2 TEXT; b BOOLEAN; i1 INT; i2 INT; x RECORD;
  save_q  TEXT := 'SELECT public.staff_alert_unfunded_save(%L, %L, ''10:00'', ''{1,2,3,4,5,6}'', 2::smallint, 7::smallint, 8::smallint, %L, %L)';
  n INT := 0;
  failed TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.uf_try(p_role text, p_uid uuid, p_sql text)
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
    CREATE FUNCTION pg_temp.uf_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  -- Day p_day (0 the Monday) at p_time in Dubai.
  EXECUTE format($fn$
    CREATE FUNCTION pg_temp.uf_at(p_day int, p_time time)
    RETURNS timestamptz LANGUAGE sql AS $body$ SELECT ((%L::date + p_day) + p_time) AT TIME ZONE 'Asia/Dubai' $body$
  $fn$, mon);
  -- A contact with a group and a case at p_stage, approved at p_since.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.uf_case(p_acct uuid, p_channel uuid, p_agent uuid, p_name text, p_bank text,
                                    p_since timestamptz, p_stage text DEFAULT 'Approved',
                                    p_product text DEFAULT 'Bank account', p_contact uuid DEFAULT NULL)
    RETURNS uuid LANGUAGE plpgsql AS $body$
    DECLARE g uuid; k uuid; ct uuid := p_contact;
    BEGIN
      IF ct IS NULL THEN
        INSERT INTO public.contacts (account_id, user_id, phone, name)
        VALUES (p_acct, p_agent, '9715451' || lpad((SELECT count(*) FROM public.contacts WHERE account_id = p_acct)::text, 5, '0'), 'Person ' || p_name)
        RETURNING id INTO ct;
      END IF;
      -- 456: the reminders go only while Compass's word is Approved UF.
      INSERT INTO public.submission_groups (account_id, submission_ref, contact_id, channel_id, subject, customer_name, submission_status)
      VALUES (p_acct, 'UF451-' || p_name, ct, p_channel, 'uf451', p_name, 'Approved UF') RETURNING id INTO g;
      INSERT INTO public.cases (account_id, group_id, agent_id, contact_id, bank_code, product, stage, closed_at, outcome)
      VALUES (p_acct, g, p_agent, ct, p_bank, p_product, p_stage,
              CASE WHEN p_stage IN ('Funded', 'Withdrawn') THEN now() END,
              CASE p_stage WHEN 'Withdrawn' THEN 'Withdrawn' WHEN 'Funded' THEN 'Approved' END)
      RETURNING id INTO k;
      INSERT INTO public.case_stage_history (case_id, account_id, from_stage, to_stage, actor_role, changed_at)
      VALUES (k, p_acct, 'Submitted', 'Approved', 'system', p_since);
      RETURN k;
    END $body$
  $fn$;
  -- The claim for p_case at p_now; the claims before it are finished as
  -- held. NULL when the run hands it out to nobody.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.uf_next(p_case uuid, p_now timestamptz)
    RETURNS jsonb LANGUAGE plpgsql AS $body$
    DECLARE q jsonb;
    BEGIN
      FOR i IN 1..30 LOOP
        q := public.case_funding_claim(p_now);
        IF q IS NULL OR q->>'case_id' = p_case::text THEN RETURN q; END IF;
        PERFORM public.case_funding_finish((q->>'id')::uuid, p_now, 'held', 'verify', NULL);
      END LOOP;
      RAISE EXCEPTION 'uf_next: the claim never ends';
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.uf_row(p_id text)
    RETURNS text LANGUAGE sql AS $body$
      SELECT x.status || ':' || coalesce(x.reason, '-') || ':' || x.attempts
        FROM public.case_funding_messages x WHERE x.id = p_id::uuid
    $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'uf451-owner@example.invalid'), (u_admin, 'uf451-admin@example.invalid'),
    (u_lead, 'uf451-lead@example.invalid'), (u_ag, 'uf451-ag@example.invalid'),
    (u_nonum, 'uf451-aaa@example.invalid'), (u_gone, 'uf451-gone@example.invalid'),
    (u_view, 'uf451-view@example.invalid'), (u_guest, 'uf451-guest@example.invalid'),
    (u_bown, 'uf451-bown@example.invalid');
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_bown;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision two accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_ag, u_nonum, u_gone);
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id = u_lead;
  UPDATE profiles SET account_id = a_acct, account_role = 'admin' WHERE user_id = u_admin;
  UPDATE profiles SET account_id = a_acct, account_role = 'viewer' WHERE user_id = u_view;
  INSERT INTO case_banks (account_id, code, name) VALUES
    (a_acct, 'U1', 'Mashreq'), (a_acct, 'U2', 'Wio Bank'), (b_acct, 'U1', 'Mashreq') ON CONFLICT DO NOTHING;
  UPDATE profiles SET account_id = a_acct, account_role = 'bank_guest', bank_code = 'U1' WHERE user_id = u_guest;
  UPDATE profiles p SET full_name = substr(u.email, 7, strpos(u.email, '@') - 7)
    FROM auth.users u WHERE u.id = p.user_id AND u.email LIKE 'uf451-%';
  INSERT INTO teams (account_id, name, leader_user_id) VALUES (a_acct, 'uf451', u_lead) RETURNING id INTO t1;
  INSERT INTO team_members (team_id, user_id, account_id) VALUES (t1, u_gone, a_acct), (t1, u_ag, a_acct);
  INSERT INTO member_whatsapp_numbers (account_id, user_id, phone) VALUES (a_acct, u_ag, '971554510004');
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'UF451-A', 'x', 'connected', true) RETURNING id INTO w_ok;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'openwa', 'UF451-P', 'x', 'connected', false) RETURNING id INTO w_own;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_bown, b_acct, 'whapi', 'UF451-B', 'x', 'connected', true) RETURNING id INTO wb;

  k_grp  := pg_temp.uf_case(a_acct, w_ok, u_ag, 'Grouped', 'U1', pg_temp.uf_at(0, '20:00'));
  k_chat := pg_temp.uf_case(a_acct, w_ok, u_ag, 'Chatted', 'U1', pg_temp.uf_at(0, '21:00'));
  k_none := pg_temp.uf_case(a_acct, w_ok, u_ag, 'Silent', 'U2', pg_temp.uf_at(0, '22:00'));
  k_loan := pg_temp.uf_case(a_acct, w_ok, u_nonum, 'Loaned', 'U2', pg_temp.uf_at(0, '22:10'), 'Approved', 'Business Loan');
  k_dnc  := pg_temp.uf_case(a_acct, w_ok, u_nonum, 'Nocontact', 'U1', pg_temp.uf_at(0, '22:20'));
  k_out  := pg_temp.uf_case(a_acct, w_ok, u_gone, 'Optedout', 'U1', pg_temp.uf_at(0, '23:30'));
  k_stop := pg_temp.uf_case(a_acct, w_ok, u_ag, 'Stopped', 'U1', pg_temp.uf_at(0, '08:00'));
  k_shut := pg_temp.uf_case(a_acct, w_ok, u_ag, 'Closed', 'U1', pg_temp.uf_at(0, '08:00'), 'Withdrawn');
  k_fund := pg_temp.uf_case(a_acct, w_ok, u_ag, 'Funded', 'U1', pg_temp.uf_at(0, '08:00'), 'Funded');
  k_sub  := pg_temp.uf_case(a_acct, w_ok, u_ag, 'Submitted', 'U1', pg_temp.uf_at(0, '08:00'), 'Submitted');
  k_b    := pg_temp.uf_case(b_acct, wb, u_bown, 'InB', 'U1', pg_temp.uf_at(0, '08:00'));
  SELECT contact_id INTO c_chat FROM cases WHERE id = k_chat;
  SELECT contact_id INTO c_out FROM cases WHERE id = k_out;
  UPDATE profiles SET deactivated_at = now() WHERE user_id = u_gone;
  UPDATE contacts SET opted_out_at = now() WHERE id = c_out;
  UPDATE contacts SET do_not_contact_at = now() WHERE id = (SELECT contact_id FROM cases WHERE id = k_dnc);
  -- A company chat for everybody but k_none; k_chat's customer also has a
  -- newer chat with the agent's own number.
  INSERT INTO conversations (account_id, user_id, contact_id, channel_id)
  SELECT a_acct, u_owner, c.contact_id, w_ok FROM cases c WHERE c.id IN (k_loan, k_dnc, k_out, k_stop);
  INSERT INTO conversations (account_id, user_id, contact_id, channel_id, last_message_at)
  VALUES (a_acct, u_owner, c_chat, w_ok, now() - interval '5 days') RETURNING id INTO v_good;
  INSERT INTO conversations (account_id, user_id, contact_id, personal_owner_id, last_message_at)
  VALUES (a_acct, u_ag, c_chat, u_ag, now());
  UPDATE submission_groups SET wa_create_claim = gen_random_uuid(), wa_create_claimed_until = now() + interval '1 minute'
   WHERE id = (SELECT group_id FROM cases WHERE id = k_grp);
  UPDATE submission_groups SET wa_group_id = '120363000000451001@g.us', wa_create_claim = NULL, wa_create_claimed_until = NULL
   WHERE id = (SELECT group_id FROM cases WHERE id = k_grp);
  UPDATE submission_groups SET customer_membership = 'joined' WHERE id = (SELECT group_id FROM cases WHERE id = k_grp);
  -- Nobody else's settings take part.
  UPDATE staff_alert_unfunded SET staff_on = false, customer_on = false;

  -- ---------- 1. defaults, who may read and save, grants ----------
  j := staff_alert_unfunded_claim(pg_temp.uf_at(2, '10:00'));
  j2 := case_funding_claim(pg_temp.uf_at(7, '10:00'));
  n := n + 1; failed := failed || pg_temp.uf_ok(j IS NULL AND j2 IS NULL, 'defaults: claimed without a row');
  FOR x IN SELECT * FROM (VALUES ('authenticated', u_ag, 'agent'), ('authenticated', u_lead, 'leader'), ('authenticated', u_view, 'viewer'),
                                 ('authenticated', u_guest, 'guest'), ('anon', NULL::uuid, 'anon'), ('service_role', NULL, 'service')) v(role, uid, label) LOOP
    r := pg_temp.uf_try(x.role, x.uid, 'SELECT public.staff_alert_unfunded_get()::text');
    r2 := pg_temp.uf_try(x.role, x.uid, format(save_q, true, true, NULL, NULL));
    n := n + 1; failed := failed || pg_temp.uf_ok(r LIKE 'ERROR 42501%' AND r2 LIKE 'ERROR 42501%', 'settings: open to ' || x.label || ' (' || r || ', ' || r2 || ')');
    r := pg_temp.uf_try(x.role, x.uid, $q$SELECT public.staff_alert_unfunded_text_save('customer', 'x')$q$);
    n := n + 1; failed := failed || pg_temp.uf_ok(r LIKE 'ERROR 42501%', 'settings: the wording is open to ' || x.label || ' (' || r || ')');
  END LOOP;
  r := pg_temp.uf_try('authenticated', u_bown, 'SELECT public.staff_alert_unfunded_get()::text');
  n := n + 1; failed := failed || pg_temp.uf_ok(jsonb_path_query_array(r::jsonb, '$.customers[*].company') = '["InB"]', 'settings: another workspace''s admin sees other cases (' || r || ')');
  r := pg_temp.uf_try('authenticated', u_admin, $q$SELECT public.staff_alert_unfunded_text_save('staff', E'\n Own\n{cases}\n')$q$);
  SELECT to_jsonb(s) INTO j FROM staff_alert_unfunded s WHERE s.account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.uf_ok(j @> '{"staff_on": false, "customer_on": false, "send_time": "10:00:00", "days": [1,2,3,4,5,6], "staff_every_days": 2, "customer_every_days": 7, "customer_max": 8, "customer_text": null, "template_name": null}'
    AND j->>'staff_text' = E' Own\n{cases}', 'defaults: the first wording made ' || coalesce(j::text, 'nothing') || ' ' || r);
  UPDATE staff_alert_unfunded SET updated_at = pg_temp.uf_at(0, '00:00') WHERE account_id = a_acct;
  j := staff_alert_unfunded_claim(pg_temp.uf_at(2, '10:00'));
  j2 := case_funding_claim(pg_temp.uf_at(7, '10:00'));
  n := n + 1; failed := failed || pg_temp.uf_ok(j IS NULL AND j2 IS NULL, 'defaults: claimed while switched off');
  r := pg_temp.uf_try('authenticated', u_admin, $q$SELECT public.staff_alert_unfunded_text_save('staff', 'no list')$q$);
  r2 := pg_temp.uf_try('authenticated', u_admin, $q$SELECT public.staff_alert_unfunded_text_save('people', 'x')$q$);
  n := n + 1; failed := failed || pg_temp.uf_ok(r LIKE 'ERROR 22023 bad_text%' AND r2 LIKE 'ERROR 22023 bad_which%', 'settings: a bad text was saved (' || r || ', ' || r2 || ')');
  r := pg_temp.uf_try('authenticated', u_admin, $q$SELECT public.staff_alert_unfunded_text_save('customer', 'Dear')$q$);
  SELECT to_jsonb(s) INTO j FROM staff_alert_unfunded s WHERE s.account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.uf_ok(j->>'customer_text' = 'Dear' AND j->>'staff_text' IS NOT NULL
    AND (j->>'updated_at')::timestamptz = pg_temp.uf_at(0, '00:00'), 'settings: the wording moved updated_at or the other text');
  r := pg_temp.uf_try('authenticated', u_admin, format(save_q, true, false, '  ', 'en'));
  SELECT to_jsonb(s) INTO j FROM staff_alert_unfunded s WHERE s.account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.uf_ok(j @> '{"staff_on": true, "customer_on": false, "template_name": null, "template_language": null, "customer_text": "Dear"}'
    AND (j->>'updated_at')::timestamptz = now() AND j->>'updated_by' = u_admin::text, 'settings: a save stored ' || j::text || ' ' || r);
  -- One change leaves the rest: an old page never turns a switch back on.
  r := pg_temp.uf_try('authenticated', u_admin, format(save_q, true, true, 'fund', 'en'));
  r := pg_temp.uf_try('authenticated', u_admin, $q$SELECT public.staff_alert_unfunded_save(p_customer_on => false)$q$);
  r2 := pg_temp.uf_try('authenticated', u_admin, $q$SELECT public.staff_alert_unfunded_save(p_days => '{1,2}')$q$);
  SELECT to_jsonb(s) INTO j FROM staff_alert_unfunded s WHERE s.account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.uf_ok(j @> '{"staff_on": true, "customer_on": false, "days": [1,2], "send_time": "10:00:00", "staff_every_days": 2, "customer_max": 8, "template_name": "fund", "template_language": "en"}',
    'settings: saving one of them changed another: ' || j::text || ' ' || r || ' ' || r2);
  r := pg_temp.uf_try('authenticated', u_admin, $q$SELECT public.staff_alert_unfunded_save(p_days => '{1,2,3,4,5,6}', p_template_name => '', p_template_language => '')$q$);
  SELECT to_jsonb(s) INTO j FROM staff_alert_unfunded s WHERE s.account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.uf_ok(j @> '{"staff_on": true, "customer_on": false, "template_name": null, "template_language": null}', 'settings: no template: ' || j::text || ' ' || r);
  SELECT string_agg(t || '/' || who, ' ') INTO r
    FROM unnest(ARRAY['staff_alert_unfunded', 'case_funding_messages', 'case_funding_stops']) t, unnest(ARRAY['anon', 'authenticated', 'service_role']) who
   WHERE has_table_privilege(who, 'public.' || t, 'SELECT, INSERT, UPDATE, DELETE')
      OR NOT (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = ('public.' || t)::regclass);
  n := n + 1; failed := failed || pg_temp.uf_ok(r IS NULL, 'grants: tables open: ' || coalesce(r, ''));
  SELECT string_agg(p.oid::regprocedure::text || '/' || who, ' ') INTO r
    FROM pg_proc p, unnest(ARRAY['anon', 'authenticated', 'service_role']) who
   WHERE (p.proname IN ('unfunded_cases', 'unfunded_people', 'unfunded_send_day', 'automated_sends_today', 'staff_alert_unfunded_claim', 'staff_alert_unfunded_get',
                        'staff_alert_unfunded_save', 'staff_alert_unfunded_text_save', 'funding_reminders', 'funding_reminders_stop')
          OR p.proname LIKE 'case\_funding\_%')
     AND has_function_privilege(who, p.oid, 'EXECUTE') <> (CASE
           WHEN p.proname IN ('staff_alert_unfunded_claim', 'case_funding_claim', 'case_funding_handoff', 'case_funding_finish') THEN who = 'service_role'
           WHEN p.pronamespace = 'private'::regnamespace OR p.proname = 'automated_sends_today' THEN false
           ELSE who = 'authenticated' END);
  n := n + 1; failed := failed || pg_temp.uf_ok(r IS NULL, 'grants: functions: ' || coalesce(r, ''));

  -- ---------- 2. staff: when, who, the bell ----------
  INSERT INTO case_funding_stops (case_id, account_id) VALUES (k_stop, a_acct);
  UPDATE staff_alert_unfunded SET updated_at = pg_temp.uf_at(2, '10:30') WHERE account_id = a_acct;
  j := staff_alert_unfunded_claim(pg_temp.uf_at(2, '11:00'));
  n := n + 1; failed := failed || pg_temp.uf_ok(j IS NULL, 'staff: reminded on a day whose settings changed after the send time');
  UPDATE staff_alert_unfunded SET updated_at = pg_temp.uf_at(0, '00:00') WHERE account_id = a_acct;
  j := staff_alert_unfunded_claim(pg_temp.uf_at(1, '10:00'));
  n := n + 1; failed := failed || pg_temp.uf_ok(j IS NULL AND NOT EXISTS (SELECT 1 FROM staff_alert_sends WHERE account_id = a_acct), 'staff: reminded on the first day');
  j := staff_alert_unfunded_claim(pg_temp.uf_at(2, '09:59'));
  j2 := staff_alert_unfunded_claim(pg_temp.uf_at(2, '13:00'));
  n := n + 1; failed := failed || pg_temp.uf_ok(j IS NULL AND j2 IS NULL, 'staff: reminded outside the three hours');
  j := staff_alert_unfunded_claim(pg_temp.uf_at(2, '10:00'));
  j2 := staff_alert_unfunded_claim(pg_temp.uf_at(2, '10:00'));
  n := n + 1; failed := failed || pg_temp.uf_ok(j->>'phone' = '971554510004' AND j->>'automation' = 'unfunded_people' AND j->>'every' = '2'
    AND j->>'full_name' = 'ag' AND j->>'text' = E' Own\n{cases}' AND j->>'account_id' = a_acct::text AND j2 IS NULL,
    'staff: not one claim, for the person with a number (' || coalesce(j::text, 'null') || ')');
  SELECT string_agg(concat_ws('/', e->>'company', e->>'bank', e->>'contact', e->>'open', (e->>'ref') LIKE 'SUB-%'), ' ' ORDER BY ord) INTO r
    FROM jsonb_array_elements(j->'cases') WITH ORDINALITY q(e, ord);
  n := n + 1; failed := failed || pg_temp.uf_ok(r LIKE 'Grouped/Mashreq/Person Grouped/%/t Chatted/Mashreq/Person Chatted/chat/t Silent/Wio Bank/Person Silent/case/t'
    AND j->'cases' = private.to_submit_case_links(jsonb_build_array(
      jsonb_build_object('id', k_grp, 'company', 'Grouped', 'bank', 'Mashreq', 'since', pg_temp.uf_at(0, '20:00')),
      jsonb_build_object('id', k_chat, 'company', 'Chatted', 'bank', 'Mashreq', 'since', pg_temp.uf_at(0, '21:00')),
      jsonb_build_object('id', k_none, 'company', 'Silent', 'bank', 'Wio Bank', 'since', pg_temp.uf_at(0, '22:00'))), u_ag),
    'staff: the cases or their links (stopped, closed, funded and submitted ones stay out): ' || coalesce(r, 'null'));
  SELECT string_agg(p.full_name || ':' || s.status || ':' || s.attempts || ':' || s.observed_count || ':' || coalesce(s.error, '-'), ' ' ORDER BY p.full_name) INTO r
    FROM staff_alert_sends s JOIN profiles p ON p.user_id = s.user_id AND p.account_id = s.account_id WHERE s.account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.uf_ok(r = 'aaa:skipped:0:2:bell_only ag:sending:1:3:- lead:skipped:0:1:bell_only',
    'staff: the log is not one row per person, the leaver''s case with the leader (' || coalesce(r, 'null') || ')');
  SELECT string_agg(p.full_name || '|' || t.type || '|' || t.title || '|' || t.body || '|' || t.meta::text || '|' || push_bell_url(t), E'\n' ORDER BY p.full_name) INTO r
    FROM notifications t JOIN profiles p ON p.user_id = t.user_id AND p.account_id = t.account_id WHERE t.account_id = a_acct AND t.type = 'case_not_funded';
  n := n + 1; failed := failed || pg_temp.uf_ok(r = concat_ws(E'\n',
    'aaa|case_not_funded|2 approved cases are not funded yet|Mashreq 1, Wio Bank 1. Follow up with the customers.|{"cases": 2}|/cases?stage=Approved',
    'ag|case_not_funded|3 approved cases are not funded yet|Mashreq 2, Wio Bank 1. Follow up with the customers.|{"cases": 3}|/cases?stage=Approved',
    'lead|case_not_funded|Approved, not funded yet|Mashreq, 2 days since the approval. Follow up with the customer.|{"cases": 1, "case_id": "' || k_out || '"}|/cases/' || k_out),
    'bell: one per person, its words, meta and address, no customer: ' || coalesce(r, 'null'));

  -- A retry an hour later, no second bell, no fourth try.
  PERFORM staff_alert_finish((j->>'send_id')::uuid, 'failed', NULL, NULL, 'number_disconnected');
  j2 := staff_alert_unfunded_claim(pg_temp.uf_at(2, '10:30'));
  n := n + 1; failed := failed || pg_temp.uf_ok(j2 IS NULL, 'staff: tried again within the hour');
  j2 := staff_alert_unfunded_claim(pg_temp.uf_at(2, '11:01'));
  PERFORM staff_alert_finish((j->>'send_id')::uuid, 'failed', NULL, NULL, 'number_disconnected');
  j2 := jsonb_build_array(j2->'send_id', staff_alert_unfunded_claim(pg_temp.uf_at(2, '12:02'))->'send_id');
  PERFORM staff_alert_finish((j->>'send_id')::uuid, 'failed', NULL, NULL, 'number_disconnected');
  SELECT count(*) INTO i1 FROM notifications WHERE account_id = a_acct AND type = 'case_not_funded';
  n := n + 1; failed := failed || pg_temp.uf_ok(j2 = jsonb_build_array(j->'send_id', j->'send_id'), 'staff: not tried again after an hour (' || j2::text || ')');
  n := n + 1; failed := failed || pg_temp.uf_ok(i1 = 3, 'bell: a retry rang it again (' || i1 || ')');
  UPDATE staff_alert_unfunded SET send_time = '12:00' WHERE account_id = a_acct;
  j2 := staff_alert_unfunded_claim(pg_temp.uf_at(2, '13:30'));
  n := n + 1; failed := failed || pg_temp.uf_ok(j2 IS NULL, 'staff: a fourth try');
  UPDATE staff_alert_unfunded SET send_time = '10:00' WHERE account_id = a_acct;

  -- Every second day; Sunday (day 6) is no send day.
  r := '';
  FOR i IN 3..10 LOOP
    j := staff_alert_unfunded_claim(pg_temp.uf_at(i, '10:00'));
    IF j IS NOT NULL THEN
      r := r || ' ' || i;
      PERFORM staff_alert_finish((j->>'send_id')::uuid, 'sent', 'x', 'm', NULL);
    END IF;
  END LOOP;
  SELECT count(*) INTO i1 FROM notifications WHERE account_id = a_acct AND type = 'case_not_funded';
  n := n + 1; failed := failed || pg_temp.uf_ok(r = ' 4 7 9' AND i1 = 12, format('staff: reminded on days%s with %s bells, not every second day and past Sunday', r, i1));

  -- ---------- 3. the customer: when and where ----------
  UPDATE staff_alert_unfunded SET staff_on = false, customer_on = true, days = '{1,2,3,4,5,6,7}', template_name = 'fund', template_language = 'en' WHERE account_id = a_acct;
  j := case_funding_claim(pg_temp.uf_at(6, '10:00'));
  j2 := case_funding_claim(pg_temp.uf_at(7, '09:59'));
  n := n + 1; failed := failed || pg_temp.uf_ok(j IS NULL AND j2 IS NULL, 'customer: written to before the 7th day or the send time');
  j := case_funding_claim(pg_temp.uf_at(7, '10:00'));
  n := n + 1; failed := failed || pg_temp.uf_ok((j - 'id') = jsonb_build_object('attempt', 1, 'claimed_at', pg_temp.uf_at(7, '10:00'), 'account_id', a_acct,
      'case_id', k_grp, 'ref', (SELECT ref_number FROM cases WHERE id = k_grp), 'route', 'group', 'group_id', (SELECT group_id FROM cases WHERE id = k_grp),
      'conversation_id', NULL, 'contact_id', (SELECT contact_id FROM cases WHERE id = k_grp), 'contact_name', 'Person Grouped', 'company', 'Grouped',
      'bank', 'Mashreq', 'product', 'Bank account', 'text', 'Dear', 'template_name', 'fund', 'template_language', 'en'), 'customer: the first claim, in the group: ' || coalesce(j::text, 'null'));
  j2 := case_funding_claim(pg_temp.uf_at(7, '10:00'));
  n := n + 1; failed := failed || pg_temp.uf_ok(j2->>'case_id' = k_chat::text AND j2->>'route' = 'chat' AND j2->>'conversation_id' = v_good::text,
    'customer: not the newest company chat on a number that may send (' || coalesce(j2::text, 'null') || ')');
  n := n + 1; failed := failed || pg_temp.uf_ok(case_funding_claim(pg_temp.uf_at(7, '10:00')) IS NULL, 'customer: a loan, opted out, do not contact, stopped or chatless case was claimed');
  UPDATE conversations SET channel_id = w_own WHERE id = v_good;
  ALTER TABLE whatsapp_config DISABLE TRIGGER USER;
  UPDATE whatsapp_config SET is_personal = true WHERE id = w_own;
  SELECT u.blocked INTO r FROM private.unfunded_cases(a_acct) u WHERE u.case_id = k_chat;
  UPDATE whatsapp_config SET is_personal = false, automation_only = true, access_restricted = true WHERE id = w_own;
  SELECT u.blocked INTO r2 FROM private.unfunded_cases(a_acct) u WHERE u.case_id = k_chat;
  ALTER TABLE whatsapp_config ENABLE TRIGGER USER;
  n := n + 1; failed := failed || pg_temp.uf_ok(r = 'no_chat' AND r2 = 'no_chat', 'customer: a chat on a personal number or the one for automatic messages counts ('
    || coalesce(r, 'null') || ', ' || coalesce(r2, 'null') || ')');
  UPDATE submission_groups SET customer_membership = 'absent' WHERE id = (SELECT group_id FROM cases WHERE id = k_grp);
  SELECT u.blocked INTO r FROM private.unfunded_cases(a_acct) u WHERE u.case_id = k_grp;
  UPDATE submission_groups SET customer_membership = 'joined' WHERE id = (SELECT group_id FROM cases WHERE id = k_grp);
  n := n + 1; failed := failed || pg_temp.uf_ok(r = 'no_chat', 'customer: a group they are not in counts (' || coalesce(r, 'null') || ')');
  UPDATE conversations SET channel_id = w_ok WHERE id = v_good;

  b := case_funding_handoff((j->>'id')::uuid, pg_temp.uf_at(7, '10:00'));
  PERFORM case_funding_finish((j->>'id')::uuid, pg_temp.uf_at(7, '09:00'), 'failed', 'not mine', NULL);
  r := pg_temp.uf_row(j->>'id');
  n := n + 1; failed := failed || pg_temp.uf_ok(b AND r = 'sending:-:1', 'customer: the hand-off, or a finish by somebody without the claim (' || r || ')');
  PERFORM case_funding_finish((j->>'id')::uuid, pg_temp.uf_at(7, '10:00'), 'sent', NULL, 'group');
  PERFORM case_funding_finish((j2->>'id')::uuid, pg_temp.uf_at(7, '10:00'), 'failed', 'x', NULL);
  PERFORM case_funding_finish((j->>'id')::uuid, pg_temp.uf_at(7, '10:00'), 'held', 'late', NULL);
  r := pg_temp.uf_row(j->>'id');
  n := n + 1; failed := failed || pg_temp.uf_ok(r = 'sent:-:1', 'customer: a finished row was changed (' || r || ')');
  r := '';
  FOR i IN 8..14 LOOP
    LOOP
      j := case_funding_claim(pg_temp.uf_at(i, '10:00'));
      EXIT WHEN j IS NULL;
      r := r || ' ' || i || (j->>'company');
      PERFORM case_funding_finish((j->>'id')::uuid, pg_temp.uf_at(i, '10:00'), CASE WHEN j->>'case_id' = k_grp::text THEN 'sent' ELSE 'held' END, 'awaiting_template', NULL);
    END LOOP;
  END LOOP;
  n := n + 1; failed := failed || pg_temp.uf_ok(r = ' 14Grouped 14Chatted', 'customer: not a week after the last one, sent or failed (' || r || ')');

  -- Held: an hour later, three times a day, and again the next day.
  j := case_funding_claim(pg_temp.uf_at(14, '10:30'));
  r := coalesce(j->>'company', '-');
  FOR i IN 1..2 LOOP
    j := case_funding_claim(pg_temp.uf_at(14, '10:01') + make_interval(hours => i));
    r := r || ' ' || coalesce(j->>'attempt', '-');
    PERFORM case_funding_finish((j->>'id')::uuid, (j->>'claimed_at')::timestamptz, 'held', 'awaiting_template', NULL);
  END LOOP;
  UPDATE staff_alert_unfunded SET send_time = '12:00' WHERE account_id = a_acct;
  j := case_funding_claim(pg_temp.uf_at(14, '13:30'));
  UPDATE staff_alert_unfunded SET send_time = '10:00' WHERE account_id = a_acct;
  j2 := case_funding_claim(pg_temp.uf_at(15, '10:00'));
  n := n + 1; failed := failed || pg_temp.uf_ok(r = '- 2 3' AND j IS NULL AND j2->>'case_id' = k_chat::text AND j2->>'attempt' = '1',
    'customer: a held message: ' || r || ', then ' || coalesce(j::text, 'null') || ', next day ' || coalesce(j2::text, 'null'));

  -- ---------- 4. the hand-off and the sweep ----------
  UPDATE contacts SET opted_out_at = now() WHERE id = c_chat;
  b := case_funding_handoff((j2->>'id')::uuid, pg_temp.uf_at(15, '10:00'));
  r := pg_temp.uf_row(j2->>'id');
  n := n + 1; failed := failed || pg_temp.uf_ok(b = false AND r = 'held:case_changed:1', 'hand-off: after an opt-out (' || r || ')');
  UPDATE contacts SET opted_out_at = NULL WHERE id = c_chat;
  j := case_funding_claim(pg_temp.uf_at(16, '10:00'));
  r2 := pg_temp.uf_try('authenticated', u_ag, format('SELECT public.funding_reminders_stop(%L, true)', k_chat));
  b := case_funding_handoff((j->>'id')::uuid, pg_temp.uf_at(16, '10:00'));
  r := pg_temp.uf_row(j->>'id');
  n := n + 1; failed := failed || pg_temp.uf_ok(b = false AND r = 'held:case_changed:1', 'hand-off: after a stop (' || coalesce(r, 'null') || ', ' || r2 || ')');
  r2 := pg_temp.uf_try('authenticated', u_ag, format('SELECT public.funding_reminders_stop(%L, false)', k_chat));
  j := case_funding_claim(pg_temp.uf_at(17, '10:00'));
  UPDATE cases SET stage = 'Withdrawn', closed_at = now(), outcome = 'Withdrawn' WHERE id = k_chat;
  b := case_funding_handoff((j->>'id')::uuid, pg_temp.uf_at(17, '10:00'));
  r := pg_temp.uf_row(j->>'id');
  n := n + 1; failed := failed || pg_temp.uf_ok(b = false AND r = 'held:case_changed:1', 'hand-off: after the case closed (' || coalesce(r, 'null') || ', ' || r2 || ')');
  UPDATE cases SET stage = 'Approved', closed_at = NULL, outcome = NULL WHERE id = k_chat;
  -- Between the claim and the gateway: the switch, another way to reach
  -- the customer, another customer.
  FOR i IN 1..3 LOOP
    j := case_funding_claim(pg_temp.uf_at(17, '11:01') + make_interval(mins => i));
    EXIT WHEN j IS NULL;
    IF i = 1 THEN UPDATE staff_alert_unfunded SET customer_on = false WHERE account_id = a_acct;
    ELSIF i = 2 THEN UPDATE case_funding_messages SET route = 'group' WHERE id = (j->>'id')::uuid;
    ELSE UPDATE case_funding_messages SET contact_id = c_out WHERE id = (j->>'id')::uuid;
    END IF;
    b := case_funding_handoff((j->>'id')::uuid, (j->>'claimed_at')::timestamptz);
    r := pg_temp.uf_row(j->>'id');
    n := n + 1; failed := failed || pg_temp.uf_ok(b = false AND r LIKE 'held:case\_changed:%',
      'hand-off: after ' || (ARRAY['the switch went off', 'the way to the customer changed', 'the customer changed'])[i] || ' (' || coalesce(r, 'null') || ')');
    UPDATE staff_alert_unfunded SET customer_on = true WHERE account_id = a_acct;
    DELETE FROM case_funding_messages WHERE id = (j->>'id')::uuid;
  END LOOP;
  n := n + 1; failed := failed || pg_temp.uf_ok(j IS NOT NULL, 'hand-off: the changes between were not all tried');

  j := case_funding_claim(pg_temp.uf_at(18, '10:00'));
  b := case_funding_handoff((j->>'id')::uuid, pg_temp.uf_at(18, '10:00'));
  j2 := case_funding_claim(pg_temp.uf_at(18, '10:11'));
  r := pg_temp.uf_row(j->>'id');
  j2 := coalesce(j2, case_funding_claim(pg_temp.uf_at(18, '11:30')), case_funding_claim(pg_temp.uf_at(19, '10:00')));
  n := n + 1; failed := failed || pg_temp.uf_ok(b AND r = 'unconfirmed:interrupted:1' AND j2 IS NULL, 'sweep: handed over, then ' || coalesce(r, 'null') || ', claimed again ' || coalesce(j2::text, 'null'));
  PERFORM case_funding_finish((j->>'id')::uuid, pg_temp.uf_at(18, '10:00'), 'failed', 'x', NULL);
  r := pg_temp.uf_row(j->>'id');
  PERFORM case_funding_finish((j->>'id')::uuid, pg_temp.uf_at(18, '10:00'), 'sent', NULL, 'text');
  r2 := pg_temp.uf_row(j->>'id');
  n := n + 1; failed := failed || pg_temp.uf_ok(r = 'unconfirmed:interrupted:1' AND r2 = 'sent:-:1', 'sweep: only a late sent corrects it (' || r || ', ' || r2 || ')');
  j := pg_temp.uf_next(k_chat, pg_temp.uf_at(25, '10:00'));
  j2 := pg_temp.uf_next(k_chat, pg_temp.uf_at(25, '10:11'));
  r := pg_temp.uf_row(j->>'id');
  j2 := coalesce(j2, pg_temp.uf_next(k_chat, pg_temp.uf_at(25, '11:01')));
  n := n + 1; failed := failed || pg_temp.uf_ok(r = 'held:interrupted:1' AND j2->>'attempt' = '2' AND j2->>'id' = j->>'id', 'sweep: not handed over, then ' || coalesce(r, 'null') || ', ' || coalesce(j2::text, 'null'));
  PERFORM case_funding_finish((j2->>'id')::uuid, pg_temp.uf_at(25, '11:01'), 'sent', NULL, 'text');

  -- ---------- 5. the maximum, one a day per customer, the shared cap ----------
  UPDATE staff_alert_unfunded SET customer_max = 2 WHERE account_id = a_acct;
  j := pg_temp.uf_next(k_grp, pg_temp.uf_at(35, '10:00'));
  r := pg_temp.uf_try('authenticated', u_owner, 'SELECT public.staff_alert_unfunded_get()::text');
  SELECT e INTO j2 FROM jsonb_array_elements(r::jsonb->'customers') e WHERE e->>'case_id' = k_grp::text;
  n := n + 1; failed := failed || pg_temp.uf_ok(j IS NULL AND j2->>'blocked' = 'max_reached' AND j2->>'sent' = '2', 'maximum: a third message, or the page (' || coalesce(j2::text, r) || ')');
  UPDATE staff_alert_unfunded SET customer_max = 8 WHERE account_id = a_acct;
  j := pg_temp.uf_next(k_grp, pg_temp.uf_at(36, '10:00'));
  n := n + 1; failed := failed || pg_temp.uf_ok(j IS NOT NULL, 'maximum: below it nothing is sent');
  PERFORM case_funding_finish((j->>'id')::uuid, pg_temp.uf_at(36, '10:00'), 'sent', NULL, 'group');

  k_p1 := pg_temp.uf_case(a_acct, w_ok, u_ag, 'PairOne', 'U1', pg_temp.uf_at(0, '05:00'));
  SELECT contact_id INTO c_p FROM cases WHERE id = k_p1;
  k_p2 := pg_temp.uf_case(a_acct, w_ok, u_ag, 'PairTwo', 'U2', pg_temp.uf_at(0, '06:00'), 'Approved', 'Bank account', c_p);
  k_cap := pg_temp.uf_case(a_acct, w_ok, u_ag, 'Capped', 'U1', pg_temp.uf_at(0, '07:00'));
  SELECT contact_id INTO c_cap FROM cases WHERE id = k_cap;
  INSERT INTO conversations (account_id, user_id, contact_id, channel_id) VALUES (a_acct, u_owner, c_p, w_ok), (a_acct, u_owner, c_cap, w_ok);
  j := pg_temp.uf_next(k_p1, pg_temp.uf_at(37, '10:00'));
  j2 := pg_temp.uf_next(k_p2, pg_temp.uf_at(37, '10:00'));
  n := n + 1; failed := failed || pg_temp.uf_ok(j IS NOT NULL AND j2 IS NULL, 'one a day: a second case of the customer was written about the same day');
  PERFORM case_funding_finish((j->>'id')::uuid, pg_temp.uf_at(37, '10:00'), 'sent', NULL, 'text');
  j2 := pg_temp.uf_next(k_p2, pg_temp.uf_at(38, '10:00'));
  n := n + 1; failed := failed || pg_temp.uf_ok(j2 IS NOT NULL, 'one a day: the second case did not get its turn the next day');
  INSERT INTO case_csat_requests (account_id, case_id, trigger, contact_id, stage, status, claimed_at)
  SELECT a_acct, q.k, q.t, c_cap, 'Approved', 'sent', pg_temp.uf_at(39, '08:00')
    FROM (VALUES (k_shut, 'submitted'), (k_shut, 'approved'), (k_fund, 'submitted')) q(k, t)
  ON CONFLICT (case_id, trigger) DO UPDATE SET contact_id = excluded.contact_id, status = 'sent', claimed_at = excluded.claimed_at, sent_at = NULL;
  i1 := automated_sends_today(a_acct, c_cap, pg_temp.uf_at(39, '10:00'), 'Asia/Dubai');
  j := pg_temp.uf_next(k_cap, pg_temp.uf_at(39, '10:00'));
  n := n + 1; failed := failed || pg_temp.uf_ok(i1 = 3 AND j IS NULL, format('daily cap: %s other messages that day and still claimed', i1));
  UPDATE case_csat_requests SET status = 'cancelled' WHERE case_id = k_fund AND contact_id = c_cap;
  i1 := automated_sends_today(a_acct, c_cap, pg_temp.uf_at(39, '10:00'), 'Asia/Dubai');
  j := pg_temp.uf_next(k_cap, pg_temp.uf_at(39, '10:00'));
  i2 := automated_sends_today(a_acct, c_cap, pg_temp.uf_at(39, '10:00'), 'Asia/Dubai');
  n := n + 1; failed := failed || pg_temp.uf_ok(i1 = 2 AND j IS NOT NULL AND i2 = 3, format('daily cap: %s before, %s after this message', i1, i2));
  PERFORM case_funding_finish((j->>'id')::uuid, pg_temp.uf_at(39, '10:00'), 'failed', 'x', NULL);
  i1 := automated_sends_today(a_acct, c_cap, pg_temp.uf_at(39, '10:00'), 'Asia/Dubai');
  i2 := automated_sends_today(a_acct, c_cap, pg_temp.uf_at(40, '10:00'), 'Asia/Dubai');
  n := n + 1; failed := failed || pg_temp.uf_ok(i1 = 2 AND i2 = 0, format('daily cap: a failed one counts (%s), or another day''s (%s)', i1, i2));

  -- ---------- 6. the settings page ----------
  UPDATE profiles SET deactivated_at = now() WHERE user_id = u_nonum;  -- no team: nobody
  r := pg_temp.uf_try('authenticated', u_owner, 'SELECT public.staff_alert_unfunded_get()::text');
  j := r::jsonb;
  SELECT string_agg(concat_ws(':', e->>'full_name', e->>'has_number', e->>'cases'), ' ' ORDER BY ord) INTO r FROM jsonb_array_elements(j->'people') WITH ORDINALITY q(e, ord);
  n := n + 1; failed := failed || pg_temp.uf_ok(r = 'ag:true:6 lead:false:1' AND j->>'unseen' = '2', 'page: people ' || coalesce(r, 'null') || ', unseen ' || coalesce(j->>'unseen', 'null'));
  SELECT string_agg(concat_ws(':', e->>'company', coalesce(e->>'route', '-'), coalesce(e->>'blocked', '-'), e->>'sent'), ' ' ORDER BY ord) INTO r FROM jsonb_array_elements(j->'customers') WITH ORDINALITY q(e, ord);
  n := n + 1; failed := failed || pg_temp.uf_ok(r = 'PairOne:chat:-:1 PairTwo:chat:-:0 Capped:chat:-:0 Stopped:chat:stopped:0 Grouped:group:-:3 Chatted:chat:-:2 Silent:-:no_chat:0 '
    || 'Loaned:chat:loan:0 Nocontact:chat:do_not_contact:0 Optedout:chat:opted_out:0', 'page: customers ' || coalesce(r, 'null'));
  SELECT e->'last' INTO j2 FROM jsonb_array_elements(j->'customers') e WHERE e->>'company' = 'Capped';
  n := n + 1; failed := failed || pg_temp.uf_ok(j2 = jsonb_build_object('date', mon + 39, 'status', 'failed', 'reason', 'x') AND j->'customers'->9->'last' = 'null'
    AND (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(j->'settings') k) = ARRAY['customer_every_days','customer_max','customer_on','customer_text','days','send_time',
         'staff_every_days','staff_on','staff_text','template_language','template_name'], 'page: the last message or the settings'' keys (' || coalesce(j2::text, 'null') || ')');

  -- ---------- 7. the case page ----------
  r := pg_temp.uf_try('authenticated', u_ag, format('SELECT public.funding_reminders(%L)::text', k_grp));
  n := n + 1; failed := failed || pg_temp.uf_ok(r::jsonb = jsonb_build_object('stopped_at', NULL, 'can_change', true, 'staff_on', false, 'has_person', true,
    'customer_on', true, 'blocked', NULL, 'sent', 3, 'last', mon + 36), 'case: what its agent reads (' || r || ')');
  FOR x IN SELECT * FROM (VALUES (u_ag, k_sub, 'a case not at Approved'), (u_ag, k_shut, 'a closed case'), (u_lead, k_loan, 'somebody else''s case'),
                                 (u_bown, k_grp, 'another workspace'), (u_guest, k_grp, 'a guest'), (u_view, k_grp, 'a viewer')) v(uid, k, label) LOOP
    r := pg_temp.uf_try('authenticated', x.uid, format('SELECT public.funding_reminders(%L)::text', x.k));
    r2 := pg_temp.uf_try('authenticated', x.uid, format('SELECT public.funding_reminders_stop(%L, true)', x.k));
    n := n + 1; failed := failed || pg_temp.uf_ok(r = 'null' AND r2 LIKE 'ERROR 42501%', 'case: open to ' || x.label || ' (' || r || ', ' || r2 || ')');
  END LOOP;
  r := pg_temp.uf_try('authenticated', u_owner, format('SELECT public.funding_reminders(%L)::text', k_loan));
  n := n + 1; failed := failed || pg_temp.uf_ok(r::jsonb->'has_person' = 'false' AND r::jsonb->>'blocked' = 'loan', 'case: nobody to remind (' || r || ')');
  r := pg_temp.uf_try('authenticated', u_ag, format('SELECT public.funding_reminders_stop(%L, true)', k_grp));
  SELECT to_jsonb(s) INTO j FROM case_funding_stops s WHERE s.case_id = k_grp;
  r2 := pg_temp.uf_try('authenticated', u_ag, format('SELECT public.funding_reminders(%L)::text', k_grp));
  n := n + 1; failed := failed || pg_temp.uf_ok(j->>'stopped_by' = u_ag::text AND r2::jsonb->>'blocked' = 'stopped' AND (r2::jsonb->>'stopped_at')::timestamptz = now(),
    'case: stopped by its agent (' || r || ', ' || r2 || ')');
  r := pg_temp.uf_try('authenticated', u_ag, format('SELECT public.funding_reminders_stop(%L, false)', k_grp));
  SELECT count(*) INTO i1 FROM case_funding_stops s WHERE s.case_id = k_grp;
  n := n + 1; failed := failed || pg_temp.uf_ok(i1 = 0, 'case: not resumed (' || r || ')');
  -- Stopped for an earlier approval.
  INSERT INTO case_funding_stops (case_id, account_id, stopped_at) VALUES (k_grp, a_acct, pg_temp.uf_at(0, '19:00'));
  r2 := pg_temp.uf_try('authenticated', u_ag, format('SELECT public.funding_reminders(%L)::text', k_grp));
  n := n + 1; failed := failed || pg_temp.uf_ok(r2::jsonb->'stopped_at' = 'null' AND r2::jsonb->'blocked' = 'null', 'case: a stop older than the newest approval counts (' || r2 || ')');
  UPDATE staff_alert_unfunded SET customer_on = false WHERE account_id = a_acct;
  r := pg_temp.uf_try('authenticated', u_ag, format('SELECT public.funding_reminders(%L)::text', k_grp));
  n := n + 1; failed := failed || pg_temp.uf_ok(r = 'null', 'case: shown while both are switched off (' || r || ')');

  -- Undo every fixture; failed and n survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZU451', MESSAGE = 'verify-unfunded-reminders rollback';
  EXCEPTION WHEN SQLSTATE 'ZU451' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'Unfunded reminders verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'Unfunded reminders verification passed (% checks)', n;
END
$verify$;
