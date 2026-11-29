-- Behavioural regression suite for migration 341 (review fixes for
-- 256-299):
--   A. a session cannot un-revoke an API key, nor re-enable or rewrite a
--      webhook endpoint; switching off and revoking still work;
--   B. a contacts handover moves their unassigned chats too, and a
--      receiving department with its own inbox is refused;
--   C. an escalated wait whose assignee leaves rings "nobody assigned";
--      an edit that removes a mention removes its bell; a shared number
--      tail never reaches another customer's draft; webhook_inbox is in
--      PDPL export and erase;
--   D. Meta reasons trim all white space; blank learned drafts are
--      refused; deactivated owners get no retention bell; the channel
--      guard's search_path.
--
-- ONE statement on purpose: `supabase db query --file` sends the file as
-- a single prepared statement and rejects several. Fixtures are rolled
-- back by a sentinel exception; failures are named in the final one. A
-- writing statement's effect is read in a later statement.

DO $verify$
DECLARE
  n      INT := 0;
  failed TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.rf_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  -- Run p_sql as p_role signed in as p_uid: a SELECT's value, 'ok', or 'ERROR <sqlstate>: <msg>'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.rf_try(p_role text, p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text;
    BEGIN
      BEGIN
        PERFORM set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
        PERFORM set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', p_role)::text, true);
        EXECUTE format('SET LOCAL ROLE %I', p_role);
        IF p_sql ILIKE 'select%' OR p_sql ILIKE 'with%' THEN EXECUTE p_sql INTO v; ELSE EXECUTE p_sql; END IF;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN coalesce(v, 'ok');
      EXCEPTION WHEN OTHERS THEN
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ERROR ' || SQLSTATE || ': ' || SQLERRM;
      END;
    END $body$
  $fn$;

  -- ---------- A. revoked keys stay revoked; sessions only switch webhooks off ----------
  DECLARE
    a_owner UUID := '00000000-0000-4000-8000-0003410a0001';
    a_admin UUID := '00000000-0000-4000-8000-0003410a0002';
    a_acct  UUID;
    a_k_rev UUID; a_k_live UUID; a_k_srv UUID;
    a_wh    UUID;
    a_t     TEXT;
    a_r     public.webhook_endpoints%ROWTYPE;
  BEGIN
    INSERT INTO auth.users (id, email) VALUES
      (a_owner, 'r341-a-owner@example.invalid'), (a_admin, 'r341-a-admin@example.invalid');
    SELECT account_id INTO a_acct FROM public.profiles WHERE user_id = a_owner;
    UPDATE public.profiles SET account_id = a_acct, account_role = 'admin', is_active = true WHERE user_id = a_admin;
    INSERT INTO public.api_keys (account_id, created_by, name, key_prefix, key_hash, revoked_at)
      VALUES (a_acct, a_owner, 'r341-a revoked', 'r341a1', 'r341-a-hash-1', now() - interval '1 day')
      RETURNING id INTO a_k_rev;
    INSERT INTO public.api_keys (account_id, created_by, name, key_prefix, key_hash)
      VALUES (a_acct, a_owner, 'r341-a live', 'r341a2', 'r341-a-hash-2') RETURNING id INTO a_k_live;
    INSERT INTO public.api_keys (account_id, created_by, name, key_prefix, key_hash, revoked_at)
      VALUES (a_acct, a_owner, 'r341-a srv', 'r341a3', 'r341-a-hash-3', now()) RETURNING id INTO a_k_srv;
    INSERT INTO public.webhook_endpoints (account_id, created_by, url, secret, events, is_active)
      VALUES (a_acct, a_admin, 'https://example.invalid/r341a', 's', '{message.received}', false)
      RETURNING id INTO a_wh;

    -- A1: un-revoking (and moving the stamp) is refused for an admin session.
    a_t := pg_temp.rf_try('authenticated', a_admin,
      format('UPDATE public.api_keys SET revoked_at = NULL WHERE id = %L', a_k_rev));
    n := n + 1; failed := failed || pg_temp.rf_ok(a_t LIKE 'ERROR 42501%', 'A1: an admin un-revoked a key (' || a_t || ')');
    n := n + 1; failed := failed || pg_temp.rf_ok(
      (SELECT revoked_at IS NOT NULL FROM public.api_keys WHERE id = a_k_rev), 'A1: the key is no longer revoked');
    a_t := pg_temp.rf_try('authenticated', a_admin,
      format('UPDATE public.api_keys SET revoked_at = now() + interval ''1 day'' WHERE id = %L', a_k_rev));
    n := n + 1; failed := failed || pg_temp.rf_ok(a_t LIKE 'ERROR 42501%', 'A1: an admin moved a revoke stamp (' || a_t || ')');
    -- Revoking a live key still works.
    a_t := pg_temp.rf_try('authenticated', a_admin,
      format('UPDATE public.api_keys SET revoked_at = now() WHERE id = %L AND revoked_at IS NULL', a_k_live));
    n := n + 1; failed := failed || pg_temp.rf_ok(a_t = 'ok', 'A1: an admin could not revoke (' || a_t || ')');
    n := n + 1; failed := failed || pg_temp.rf_ok(
      (SELECT revoked_at IS NOT NULL FROM public.api_keys WHERE id = a_k_live), 'A1: the revoke did not land');
    -- The service role is unaffected.
    a_t := pg_temp.rf_try('service_role', NULL,
      format('UPDATE public.api_keys SET revoked_at = NULL WHERE id = %L', a_k_srv));
    n := n + 1; failed := failed || pg_temp.rf_ok(a_t = 'ok', 'A1: the service role could not change revoked_at (' || a_t || ')');
    n := n + 1; failed := failed || pg_temp.rf_ok(
      (SELECT revoked_at IS NULL FROM public.api_keys WHERE id = a_k_srv), 'A1: the service role change did not land');

    -- A2: an admin session cannot switch on or rewrite an endpoint.
    a_t := pg_temp.rf_try('authenticated', a_admin,
      format('UPDATE public.webhook_endpoints SET is_active = true WHERE id = %L', a_wh));
    n := n + 1; failed := failed || pg_temp.rf_ok(a_t LIKE 'ERROR 42501%', 'A2: an admin switched a webhook on (' || a_t || ')');
    n := n + 1; failed := failed || pg_temp.rf_ok(
      (SELECT NOT is_active FROM public.webhook_endpoints WHERE id = a_wh), 'A2: the webhook is on');
    a_t := pg_temp.rf_try('authenticated', a_admin,
      format('UPDATE public.webhook_endpoints SET url = ''https://evil.invalid/x'' WHERE id = %L', a_wh));
    n := n + 1; failed := failed || pg_temp.rf_ok(a_t LIKE 'ERROR 42501%', 'A2: an admin changed a webhook url (' || a_t || ')');
    a_t := pg_temp.rf_try('authenticated', a_admin,
      format('UPDATE public.webhook_endpoints SET events = ''{bogus}'' WHERE id = %L', a_wh));
    n := n + 1; failed := failed || pg_temp.rf_ok(a_t LIKE 'ERROR 42501%', 'A2: an admin changed webhook events (' || a_t || ')');
    a_t := pg_temp.rf_try('authenticated', a_admin,
      format('UPDATE public.webhook_endpoints SET failure_count = 0 WHERE id = %L', a_wh));
    n := n + 1; failed := failed || pg_temp.rf_ok(a_t LIKE 'ERROR 42501%', 'A2: an admin changed failure_count (' || a_t || ')');
    SELECT * INTO a_r FROM public.webhook_endpoints WHERE id = a_wh;
    n := n + 1; failed := failed || pg_temp.rf_ok(
      a_r.url = 'https://example.invalid/r341a' AND a_r.events = '{message.received}', 'A2: the webhook row changed');

    -- The service role can do all of it.
    a_t := pg_temp.rf_try('service_role', NULL,
      format('UPDATE public.webhook_endpoints SET is_active = true, url = ''https://example.invalid/r341a2'', events = ''{contact.opted_out}'' WHERE id = %L', a_wh));
    n := n + 1; failed := failed || pg_temp.rf_ok(a_t = 'ok', 'A2: the service role could not update a webhook (' || a_t || ')');
    -- (293's streak trigger zeroes failure_count on a switch-on, so it is set on its own.)
    a_t := pg_temp.rf_try('service_role', NULL,
      format('UPDATE public.webhook_endpoints SET failure_count = 2 WHERE id = %L', a_wh));
    n := n + 1; failed := failed || pg_temp.rf_ok(a_t = 'ok', 'A2: the service role could not set failure_count (' || a_t || ')');
    SELECT * INTO a_r FROM public.webhook_endpoints WHERE id = a_wh;
    n := n + 1; failed := failed || pg_temp.rf_ok(
      a_r.is_active AND a_r.url = 'https://example.invalid/r341a2' AND a_r.events = '{contact.opted_out}' AND a_r.failure_count = 2,
      'A2: the service role update did not land');

    -- Switching off is still a session's to do.
    a_t := pg_temp.rf_try('authenticated', a_admin,
      format('UPDATE public.webhook_endpoints SET is_active = false WHERE id = %L', a_wh));
    n := n + 1; failed := failed || pg_temp.rf_ok(a_t = 'ok', 'A2: an admin could not switch a webhook off (' || a_t || ')');
    n := n + 1; failed := failed || pg_temp.rf_ok(
      (SELECT NOT is_active FROM public.webhook_endpoints WHERE id = a_wh), 'A2: the switch-off did not land');

    -- 315: revoking a key still switches its webhook off.
    UPDATE public.webhook_endpoints SET is_active = true, api_key_id = a_k_srv WHERE id = a_wh;
    a_t := pg_temp.rf_try('authenticated', a_admin,
      format('UPDATE public.api_keys SET revoked_at = now() WHERE id = %L AND revoked_at IS NULL', a_k_srv));
    n := n + 1; failed := failed || pg_temp.rf_ok(a_t = 'ok', 'A: an admin could not revoke a webhook''s key (' || a_t || ')');
    n := n + 1; failed := failed || pg_temp.rf_ok(
      (SELECT NOT is_active FROM public.webhook_endpoints WHERE id = a_wh), 'A: 315 did not switch the webhook off on revoke');
  END;

  -- ---------- B. member_handover: contacts take their chats; own-inbox receivers ----------
  DECLARE
    b_own  uuid := '00000000-0000-4000-8000-0003410b0001';
    b_adm  uuid := '00000000-0000-4000-8000-0003410b0002';  -- the caller
    b_lv   uuid := '00000000-0000-4000-8000-0003410b0003';  -- sales leaver
    b_to   uuid := '00000000-0000-4000-8000-0003410b0004';  -- sales agent
    b_hr   uuid := '00000000-0000-4000-8000-0003410b0005';  -- HR agent
    b_hr2  uuid := '00000000-0000-4000-8000-0003410b0006';  -- HR agent
    b_hadm uuid := '00000000-0000-4000-8000-0003410b0007';  -- HR admin
    b_acct uuid;
    b_k1 uuid; b_k2 uuid; b_k3 uuid;
    b_c1 uuid; b_c2 uuid; b_c3 uuid;
    b_t  text;
  BEGIN
    INSERT INTO auth.users (id, email) VALUES
      (b_own, 'r341-b-owner@example.invalid'), (b_adm, 'r341-b-admin@example.invalid'),
      (b_lv, 'r341-b-leaver@example.invalid'), (b_to, 'r341-b-to@example.invalid'),
      (b_hr, 'r341-b-hr@example.invalid'), (b_hr2, 'r341-b-hr2@example.invalid'),
      (b_hadm, 'r341-b-hradmin@example.invalid');
    INSERT INTO public.accounts (name, owner_user_id) VALUES ('r341-b', b_own) RETURNING id INTO b_acct;
    UPDATE public.profiles SET account_id = b_acct, account_role = 'owner' WHERE user_id = b_own;
    UPDATE public.profiles SET account_id = b_acct, account_role = 'admin' WHERE user_id IN (b_adm, b_hadm);
    UPDATE public.profiles SET account_id = b_acct, account_role = 'agent' WHERE user_id IN (b_lv, b_to, b_hr, b_hr2);
    UPDATE public.profiles SET department = 'hr' WHERE user_id IN (b_hr, b_hr2, b_hadm);
    -- HR: its own inbox, sales areas open (so only B2's rule can refuse).
    INSERT INTO public.account_departments (account_id, department, own_inbox, restricted)
    VALUES (b_acct, 'hr', true, false)
    ON CONFLICT (account_id, department) DO UPDATE SET own_inbox = true, restricted = false;

    INSERT INTO public.contacts (user_id, account_id, phone, name) VALUES (b_lv, b_acct, '+971503410101', 'r341 b1') RETURNING id INTO b_k1;
    INSERT INTO public.contacts (user_id, account_id, phone, name) VALUES (b_lv, b_acct, '+971503410102', 'r341 b2') RETURNING id INTO b_k2;
    INSERT INTO public.contacts (user_id, account_id, phone, name) VALUES (b_hr, b_acct, '+971503410103', 'r341 b3') RETURNING id INTO b_k3;
    INSERT INTO public.conversations (user_id, account_id, contact_id) VALUES (b_lv, b_acct, b_k1) RETURNING id INTO b_c1;
    INSERT INTO public.conversations (user_id, account_id, contact_id, assigned_agent_id) VALUES (b_lv, b_acct, b_k2, b_lv) RETURNING id INTO b_c2;
    INSERT INTO public.conversations (user_id, account_id, contact_id, assigned_agent_id) VALUES (b_hr, b_acct, b_k3, b_hr) RETURNING id INTO b_c3;

    -- B1. A contacts handover takes the customer's unassigned chat along.
    b_t := pg_temp.rf_try('authenticated', b_to, format('SELECT count(*)::text FROM public.conversations WHERE id = %L', b_c1));
    failed := array_append(failed, pg_temp.rf_ok(b_t = '0', 'B1 receiver sees the chat before: ' || b_t)); n := n + 1;
    b_t := pg_temp.rf_try('authenticated', b_adm, format('SELECT public.member_handover(%L, %L, ''{contacts}'')::text', b_lv, b_to));
    failed := array_append(failed, pg_temp.rf_ok(
      b_t = '{"chats": 0, "deals": 0, "tasks": 0, "contacts": 1, "contact_chats": 1}', 'B1 contacts handover: ' || b_t)); n := n + 1;
    failed := array_append(failed, pg_temp.rf_ok(
      (SELECT user_id FROM public.conversations WHERE id = b_c1) = b_to
      AND (SELECT user_id FROM public.contacts WHERE id = b_k1) = b_to
      AND (SELECT user_id FROM public.conversations WHERE id = b_c2) = b_lv
      AND (SELECT user_id FROM public.contacts WHERE id = b_k2) = b_lv,
      'B1 conversations.user_id did not move (or moved too much)')); n := n + 1;
    b_t := pg_temp.rf_try('authenticated', b_to, format('SELECT count(*)::text FROM public.conversations WHERE id = %L', b_c1));
    failed := array_append(failed, pg_temp.rf_ok(b_t = '1', 'B1 new holder cannot see the chat: ' || b_t)); n := n + 1;

    -- B2. Into a department with its own inbox, from sales: refused.
    b_t := pg_temp.rf_try('authenticated', b_adm, format('SELECT public.member_handover(%L, %L, ''{chats}'')::text', b_lv, b_hr));
    failed := array_append(failed, pg_temp.rf_ok(b_t LIKE 'ERROR 22023:%own inbox%', 'B2 chats to an HR agent: ' || b_t)); n := n + 1;
    b_t := pg_temp.rf_try('authenticated', b_adm, format('SELECT public.member_handover(%L, %L, ''{contacts}'')::text', b_to, b_hr));
    failed := array_append(failed, pg_temp.rf_ok(b_t LIKE 'ERROR 22023:%own inbox%', 'B2 contacts to an HR agent: ' || b_t)); n := n + 1;
    failed := array_append(failed, pg_temp.rf_ok(
      (SELECT assigned_agent_id FROM public.conversations WHERE id = b_c2) = b_lv
      AND (SELECT user_id FROM public.contacts WHERE id = b_k1) = b_to, 'B2 a refused handover moved something')); n := n + 1;
    -- Tasks still go anywhere.
    b_t := pg_temp.rf_try('authenticated', b_adm, format('SELECT public.member_handover(%L, %L, ''{tasks}'')::text', b_lv, b_hr));
    failed := array_append(failed, pg_temp.rf_ok(b_t LIKE '{%', 'B2 tasks to an HR agent: ' || b_t)); n := n + 1;
    -- An admin receiver (of the HR department) still takes anything.
    b_t := pg_temp.rf_try('authenticated', b_adm, format('SELECT public.member_handover(%L, %L, ''{chats}'')::text', b_lv, b_hadm));
    failed := array_append(failed, pg_temp.rf_ok(b_t LIKE '%"chats": 1%', 'B2 chats to an HR admin: ' || b_t)); n := n + 1;
    -- Same department: sales to sales, HR to HR.
    b_t := pg_temp.rf_try('authenticated', b_adm, format('SELECT public.member_handover(%L, %L, ''{chats}'')::text', b_hadm, b_own));
    failed := array_append(failed, pg_temp.rf_ok(b_t LIKE '%"chats": 1%', 'B2 chats to the owner: ' || b_t)); n := n + 1;
    b_t := pg_temp.rf_try('authenticated', b_adm, format('SELECT public.member_handover(%L, %L, ''{contacts}'')::text', b_to, b_lv));
    failed := array_append(failed, pg_temp.rf_ok(b_t LIKE '%"contacts": 1%', 'B2 sales to sales: ' || b_t)); n := n + 1;
    b_t := pg_temp.rf_try('authenticated', b_adm, format('SELECT public.member_handover(%L, %L, ''{chats}'')::text', b_hr, b_hr2));
    failed := array_append(failed, pg_temp.rf_ok(b_t LIKE '%"chats": 1%', 'B2 HR to HR: ' || b_t)); n := n + 1;
    failed := array_append(failed, pg_temp.rf_ok(
      (SELECT assigned_agent_id FROM public.conversations WHERE id = b_c3) = b_hr2
      AND (SELECT assigned_agent_id FROM public.conversations WHERE id = b_c2) = b_own,
      'B2 allowed handovers did not move the chats')); n := n + 1;
  END;

  -- ======================================================================
  -- C. Escalation after removal, edited mentions, PDPL number matches,
  --    webhook_inbox in PDPL
  -- ======================================================================
  DECLARE
    c_owner UUID := '00000000-0000-4000-8000-0003410c0001';
    c_admin UUID := '00000000-0000-4000-8000-0003410c0002';
    c_ag    UUID := '00000000-0000-4000-8000-0003410c0003';  -- assignee, deactivated later
    c_one   UUID := '00000000-0000-4000-8000-0003410c0004';  -- chat author
    c_two   UUID := '00000000-0000-4000-8000-0003410c0005';  -- mention removed
    c_three UUID := '00000000-0000-4000-8000-0003410c0006';  -- still mentioned
    c_acct  UUID;
    c_k     UUID;
    c_cv    UUID;
    c_ch    UUID;
    c_dm    UUID;
    c_m     UUID;
    c_md    UUID;
    c_n2    UUID;
    c_n3    UUID;
    c_ka    UUID;  -- 971503410101
    c_kb    UUID;  -- 0503410101: the same last 9 digits, another number
    c_b1    UUID;
    c_b2    UUID;
    c_num   UUID;
    c_w1    UUID;
    c_w2    UUID;
    c_w3    UUID;
    c_j     JSONB;
    c_r     TEXT;
    c_day   JSONB := '{"mon":[["00:00","24:00"]],"tue":[["00:00","24:00"]],"wed":[["00:00","24:00"]],"thu":[["00:00","24:00"]],"fri":[["00:00","24:00"]],"sat":[["00:00","24:00"]],"sun":[["00:00","24:00"]]}';
  BEGIN
    INSERT INTO auth.users (id, email) VALUES
      (c_owner, 'r341-c-owner@example.invalid'), (c_admin, 'r341-c-admin@example.invalid'),
      (c_ag, 'r341-c-agent@example.invalid'), (c_one, 'r341-c-one@example.invalid'),
      (c_two, 'r341-c-two@example.invalid'), (c_three, 'r341-c-three@example.invalid')
    ON CONFLICT DO NOTHING;
    SELECT id INTO c_acct FROM accounts WHERE owner_user_id = c_owner;
    IF c_acct IS NULL THEN
      RAISE EXCEPTION 'C fixture: auth.users trigger did not provision an account';
    END IF;
    UPDATE profiles SET account_id = c_acct, account_role = 'admin' WHERE user_id = c_admin;
    UPDATE profiles SET account_id = c_acct, account_role = 'agent' WHERE user_id IN (c_ag, c_one, c_two, c_three);

    -- ---------- C1. an escalated wait whose assignee goes ----------
    INSERT INTO response_settings (account_id, enabled, timezone, hours, target_minutes)
      VALUES (c_acct, true, 'UTC', c_day, 15)
      ON CONFLICT (account_id) DO UPDATE SET enabled = true, timezone = 'UTC', hours = c_day, target_minutes = 15;
    UPDATE response_settings SET enabled_at = now() - interval '8 days' WHERE account_id = c_acct;
    INSERT INTO contacts (account_id, user_id, phone, name)
      VALUES (c_acct, c_owner, '971503410001', 'R341 waiting') RETURNING id INTO c_k;
    INSERT INTO conversations (account_id, user_id, contact_id, assigned_agent_id)
      VALUES (c_acct, c_owner, c_k, c_ag) RETURNING id INTO c_cv;
    INSERT INTO messages (conversation_id, sender_type, content_text, created_at)
      VALUES (c_cv, 'customer', 'hello?', now() - interval '40 minutes');
    PERFORM public.response_escalation_sweep();
    PERFORM public.response_escalation_sweep();
    n := n + 1; failed := failed || pg_temp.rf_ok(
      (SELECT count(*) FROM notifications x WHERE x.conversation_id = c_cv AND x.type = 'response_target_missed') = 1
      AND (SELECT count(*) FROM notifications x WHERE x.conversation_id = c_cv AND x.type = 'response_escalated') = 2
      AND (SELECT count(*) FROM notifications x WHERE x.conversation_id = c_cv AND x.type = 'response_unassigned') = 0,
      'C1: fixture: the wait did not ring the assignee and escalate once');
    UPDATE profiles SET deactivated_at = now() WHERE user_id = c_ag AND account_id = c_acct;
    PERFORM public.response_escalation_sweep();
    n := n + 1; failed := failed || pg_temp.rf_ok(
      (SELECT count(*) FROM notifications x WHERE x.conversation_id = c_cv AND x.type = 'response_unassigned'
          AND x.user_id IN (c_owner, c_admin)) = 2,
      'C1: an escalated wait whose assignee was deactivated did not ring "nobody is assigned"');
    PERFORM public.response_escalation_sweep();
    n := n + 1; failed := failed || pg_temp.rf_ok(
      (SELECT count(*) FROM notifications x WHERE x.conversation_id = c_cv AND x.type = 'response_unassigned') = 2
      AND (SELECT count(*) FROM notifications x WHERE x.conversation_id = c_cv AND x.type = 'response_escalated') = 2
      AND (SELECT count(*) FROM notifications x WHERE x.conversation_id = c_cv AND x.type = 'response_target_missed') = 1,
      'C1: a chat already rung at its level rang again');

    -- ---------- C2. an edit that drops a mention drops its bell ----------
    UPDATE accounts SET internal_chat_enabled = true WHERE id = c_acct;
    INSERT INTO chat_channels (account_id, kind, name, created_by)
      VALUES (c_acct, 'team', 'r341-c-team', c_one) RETURNING id INTO c_ch;
    INSERT INTO chat_channel_members (channel_id, user_id, role) VALUES
      (c_ch, c_one, 'admin'), (c_ch, c_two, 'member'), (c_ch, c_three, 'member');
    c_m := pg_temp.rf_try('authenticated', c_one, format('SELECT public.chat_post_message(%L, %L)::text',
      c_ch, format('ask <@%s> <@%s>', c_two, c_three)))::uuid;
    SELECT id INTO c_n2 FROM notifications
     WHERE user_id = c_two AND type = 'chat_mention' AND meta->>'message_id' = c_m::text;
    SELECT id INTO c_n3 FROM notifications
     WHERE user_id = c_three AND type = 'chat_mention' AND meta->>'message_id' = c_m::text;
    n := n + 1; failed := failed || pg_temp.rf_ok(c_n2 IS NOT NULL AND c_n3 IS NOT NULL,
      'C2: fixture: the post did not ring both people');
    -- Their pushes, waiting to go out (as push_on_notification tags them).
    INSERT INTO push_outbox (user_id, account_id, kind, title, body, url, tag) VALUES
      (c_two, c_acct, 'chat_mention', 't', 'b', '/chat', 'bell:' || c_n2),
      (c_three, c_acct, 'chat_mention', 't', 'b', '/chat', 'bell:' || c_n3);
    c_r := pg_temp.rf_try('authenticated', c_one, format('SELECT public.chat_edit_message(%L, %L)::text',
      c_m, format('ask <@%s>', c_three)));
    n := n + 1; failed := failed || pg_temp.rf_ok(c_r IN ('', 'ok'), 'C2: fixture: the edit failed (' || c_r || ')');
    n := n + 1; failed := failed || pg_temp.rf_ok(
      NOT EXISTS (SELECT 1 FROM notifications WHERE id = c_n2)
      AND NOT EXISTS (SELECT 1 FROM chat_notifications WHERE message_id = c_m AND user_id = c_two),
      'C2: the person no longer mentioned kept the "mentioned you" bell');
    n := n + 1; failed := failed || pg_temp.rf_ok(
      NOT EXISTS (SELECT 1 FROM push_outbox WHERE tag = 'bell:' || c_n2),
      'C2: the removed mention''s push is still queued');
    n := n + 1; failed := failed || pg_temp.rf_ok(
      EXISTS (SELECT 1 FROM notifications WHERE id = c_n3 AND body LIKE 'ask %')
      AND EXISTS (SELECT 1 FROM chat_notifications WHERE message_id = c_m AND user_id = c_three AND kind = 'mention')
      AND EXISTS (SELECT 1 FROM push_outbox WHERE tag = 'bell:' || c_n3),
      'C2: the person still mentioned lost their bell or push');
    -- A DM's bell is not a mention's: an edit dropping the name keeps it.
    c_dm := pg_temp.rf_try('authenticated', c_one,
      format('SELECT public.chat_open_dm(%L, %L::uuid[])::text', c_acct, ARRAY[c_two]))::uuid;
    c_md := pg_temp.rf_try('authenticated', c_one, format('SELECT public.chat_post_message(%L, %L)::text',
      c_dm, 'hello'))::uuid;
    PERFORM pg_temp.rf_try('authenticated', c_one, format('SELECT public.chat_edit_message(%L, %L)::text',
      c_md, format('hello <@%s>', c_two)));
    PERFORM pg_temp.rf_try('authenticated', c_one, format('SELECT public.chat_edit_message(%L, %L)::text', c_md, 'hello'));
    n := n + 1; failed := failed || pg_temp.rf_ok(
      EXISTS (SELECT 1 FROM notifications WHERE user_id = c_two AND type = 'chat_dm' AND meta->>'message_id' = c_md::text)
      AND EXISTS (SELECT 1 FROM chat_notifications WHERE message_id = c_md AND user_id = c_two AND kind = 'dm'),
      'C2: dropping a name from a DM took the DM''s bell');
    n := n + 1; failed := failed || pg_temp.rf_ok(
      (SELECT string_agg(a, ',') FROM unnest(ARRAY['anon','authenticated','service_role']) a
        WHERE has_function_privilege(a, 'public.chat_edit_message(uuid,text)', 'EXECUTE')) = 'authenticated',
      'C2: the grants of chat_edit_message changed');

    -- ---------- C3. broadcast drafts: a shared number-tail ----------
    INSERT INTO contacts (account_id, user_id, phone, name)
      VALUES (c_acct, c_owner, '971503410101', 'R341 A') RETURNING id INTO c_ka;
    INSERT INTO contacts (account_id, user_id, phone, name)
      VALUES (c_acct, c_owner, '0503410101', 'R341 B') RETURNING id INTO c_kb;
    INSERT INTO broadcasts (account_id, user_id, name, template_name, status)
      VALUES (c_acct, c_owner, 'r341 draft A', 'r341_tpl', 'draft') RETURNING id INTO c_b1;
    INSERT INTO broadcasts (account_id, user_id, name, template_name, status)
      VALUES (c_acct, c_owner, 'r341 draft B', 'r341_tpl', 'draft') RETURNING id INTO c_b2;
    INSERT INTO broadcast_drafts (broadcast_id, account_id, state) VALUES
      (c_b1, c_acct, '{"audience":{"csvContacts":[{"phone":"+971 50 341 0101","name":"A row"}]}}'),
      (c_b2, c_acct, '{"audience":{"csvContacts":[{"phone":"0503410101","name":"B row"}]}}');
    c_j := privacy_broadcast_drafts_export(c_acct, c_ka);
    n := n + 1; failed := failed || pg_temp.rf_ok(
      jsonb_array_length(c_j -> 'broadcast_drafts') = 1
      AND c_j -> 'broadcast_drafts' -> 0 -> 'csv_row' ->> 'name' = 'A row',
      'C3: the export of a contact includes another contact''s draft row (' || c_j::text || ')');
    c_j := privacy_broadcast_drafts_export(c_acct, c_kb);
    n := n + 1; failed := failed || pg_temp.rf_ok(
      jsonb_array_length(c_j -> 'broadcast_drafts') = 1
      AND c_j -> 'broadcast_drafts' -> 0 -> 'csv_row' ->> 'name' = 'B row',
      'C3: the export of the second contact is not exactly their own row (' || c_j::text || ')');
    c_j := privacy_broadcast_drafts_erase(c_acct, c_ka);
    n := n + 1; failed := failed || pg_temp.rf_ok(
      (c_j -> 'counts' ->> 'broadcast_drafts')::int = 1
      AND NOT EXISTS (SELECT 1 FROM broadcast_drafts WHERE broadcast_id = c_b1)
      AND EXISTS (SELECT 1 FROM broadcast_drafts WHERE broadcast_id = c_b2),
      'C3: erasing a contact deleted another customer''s draft, or missed their own (' || c_j::text || ')');

    -- ---------- C4. webhook_inbox in PDPL ----------
    INSERT INTO whatsapp_config (user_id, account_id, phone_number_id, access_token, provider, status)
      VALUES (c_owner, c_acct, 'r341-c-session', 'x', 'openwa', 'connected') RETURNING id INTO c_num;
    INSERT INTO webhook_inbox (account_id, channel, provider, event_key, kind, payload)
      VALUES (c_acct, c_num, 'openwa', 'r341-c-1', 'message',
              '{"message":{"from":"971503410101","text":"my secret words"}}') RETURNING id INTO c_w1;
    INSERT INTO webhook_inbox (account_id, channel, provider, event_key, kind, payload)
      VALUES (c_acct, c_num, 'openwa', 'r341-c-2', 'status',
              '{"status":{"messageId":"x","recipientPhone":"971503410101"}}') RETURNING id INTO c_w2;
    INSERT INTO webhook_inbox (account_id, channel, provider, event_key, kind, payload)
      VALUES (c_acct, c_num, 'openwa', 'r341-c-3', 'message',
              '{"message":{"from":"0503410101","text":"B words"}}') RETURNING id INTO c_w3;
    n := n + 1; failed := failed || pg_temp.rf_ok(EXISTS (
      SELECT 1 FROM privacy_extensions x WHERE x.name = 'webhook_inbox'
         AND x.export_fn = 'privacy_webhook_inbox_export' AND x.erase_fn = 'privacy_webhook_inbox_erase'),
      'C4: webhook_inbox is not registered in privacy_extensions');
    c_j := privacy_subject_export(c_owner, c_acct, c_ka) -> 'data';
    n := n + 1; failed := failed || pg_temp.rf_ok(
      jsonb_array_length(c_j -> 'webhook_inbox') = 2
      AND (c_j -> 'webhook_inbox')::text LIKE '%my secret words%'
      AND (c_j -> 'webhook_inbox')::text NOT LIKE '%B words%',
      'C4: the export does not hold exactly the contact''s inbound events (' || coalesce((c_j -> 'webhook_inbox')::text, '<none>') || ')');
    c_j := NULL;  -- a named failure, not an error, while the hook is missing
    IF to_regprocedure('public.privacy_webhook_inbox_erase(uuid, uuid)') IS NOT NULL THEN
      EXECUTE 'SELECT public.privacy_webhook_inbox_erase($1, $2)' INTO c_j USING c_acct, c_ka;
    END IF;
    n := n + 1; failed := failed || pg_temp.rf_ok(
      (c_j -> 'counts' ->> 'webhook_inbox')::int = 2
      AND (SELECT count(*) FROM webhook_inbox WHERE id IN (c_w1, c_w2)
              AND payload = '{}'::jsonb AND done_at IS NOT NULL) = 2
      AND EXISTS (SELECT 1 FROM webhook_inbox WHERE id = c_w3 AND payload ->> 'message' LIKE '%B words%' AND done_at IS NULL),
      'C4: erase did not empty the contact''s inbound events, or touched another''s (' || coalesce(c_j::text, '<null>') || ')');
    c_r := pg_temp.rf_try('service_role', NULL, format('SELECT privacy_webhook_inbox_export(%L, %L)::text', c_acct, c_ka));
    n := n + 1; failed := failed || pg_temp.rf_ok(c_r LIKE 'ERROR 42501%',
      'C4: service_role called the export hook (' || c_r || ')');
  END;

  -- ======================== D. small fixes ========================
  DECLARE
    d_owner  UUID := '00000000-0000-4000-8000-0003410d0001';
    d_owner2 UUID := '00000000-0000-4000-8000-0003410d0002';
    d_acct   UUID;
    j        JSONB;
    v_rang   BOOLEAN;
  BEGIN
    -- D1: Meta's reason trims every kind of white space, as the TS does.
    n := n + 1; failed := failed || pg_temp.rf_ok(
      describe_meta_failure('131000', E'\n', NULL) = 'Meta 131000',
      'D1: a newline-only title is not dropped (' || describe_meta_failure('131000', E'\n', NULL) || ')');
    n := n + 1; failed := failed || pg_temp.rf_ok(
      describe_meta_failure(E' 131000\t', E'\t Bad thing \n', NULL) = 'Meta 131000: Bad thing',
      'D1: tabs and newlines around the code or title are kept');
    n := n + 1; failed := failed || pg_temp.rf_ok(
      describe_meta_failure(NULL, E'\n', E'\t') = 'Meta reported the message as failed without giving a reason.',
      'D1: white space only is not treated as no reason');

    INSERT INTO auth.users (id, email) VALUES
      (d_owner, 'r341-d-owner@example.invalid'), (d_owner2, 'r341-d-owner2@example.invalid')
    ON CONFLICT DO NOTHING;
    SELECT id INTO d_acct FROM accounts WHERE owner_user_id = d_owner;

    -- D2: a question or answer of only a tab or newline is invalid.
    INSERT INTO kb_learn_settings (account_id, enabled) VALUES (d_acct, true)
      ON CONFLICT (account_id) DO UPDATE SET enabled = true;
    j := kb_learn_record_draft(d_acct, NULL, repeat('a', 64), '{}', 'LRN-ABC123', E'\t\n', 'An answer', NULL, NULL, 1);
    n := n + 1; failed := failed || pg_temp.rf_ok(j ->> 'status' = 'invalid',
      'D2: a blank question was accepted (' || j::text || ')');
    j := kb_learn_record_draft(d_acct, NULL, repeat('a', 64), '{}', 'LRN-ABC124', 'A question?', E' \n\t', NULL, NULL, 1);
    n := n + 1; failed := failed || pg_temp.rf_ok(j ->> 'status' = 'invalid',
      'D2: a blank answer was accepted (' || j::text || ')');

    -- D3: a deactivated owner gets no retention-failure bell; a live one does.
    UPDATE profiles SET account_id = d_acct, account_role = 'owner' WHERE user_id = d_owner2;
    UPDATE profiles SET deactivated_at = now() WHERE user_id = d_owner2 AND account_id = d_acct;
    v_rang := privacy_retention_failed(d_acct, 'X1');
    n := n + 1; failed := failed || pg_temp.rf_ok(v_rang
        AND (SELECT count(*) FROM notifications WHERE account_id = d_acct AND type = 'retention_failed' AND user_id = d_owner) = 1
        AND (SELECT count(*) FROM notifications WHERE account_id = d_acct AND type = 'retention_failed' AND user_id = d_owner2) = 0,
      'D3: the retention bell did not reach the live owner only');

    -- D4: pg_temp is listed after public.
    n := n + 1; failed := failed || pg_temp.rf_ok(
      (SELECT 'search_path=public, pg_temp' = ANY (proconfig) FROM pg_proc
        WHERE oid = 'public.enforce_conversation_channel()'::regprocedure),
      'D4: enforce_conversation_channel does not list pg_temp in its search_path');
  END;

  RAISE EXCEPTION USING ERRCODE = 'ZT341', MESSAGE = 'verify-review-fixes-2 rollback';
  EXCEPTION WHEN SQLSTATE 'ZT341' THEN NULL;
  END;
  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'review fixes 2 verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'review fixes 2 verification passed (% checks)', n;
END
$verify$;
