-- Migration 466: the phone numbers that share new work and what each of them
-- started today (wa_number_load), and the switch accounts.share_new_chats.
-- In the list: every company phone, connected or not, for everyone or for
-- certain people only; never an official number, a person's own one, the
-- number for automatic messages or an HR line. Today's new chats and the limits are team_activity_auto_check's;
-- "recent" counts from the last moment one of the connected numbers came
-- back, a week's submission groups likewise (since 476, which has a check of
-- its own for when each last made one). A member and the server read it,
-- an outsider and anon do not; admins turn the switch, an agent does not, and
-- off means no numbers. Rolled back.
DO $verify$
DECLARE
  u_own uuid := '00000000-0000-4000-8000-000000466001';
  u_agt uuid := '00000000-0000-4000-8000-000000466002';
  u_out uuid := '00000000-0000-4000-8000-000000466003';
  a     uuid;
  w_old uuid;  -- whapi, the default, connected for a month
  w_bk  uuid;  -- openwa, came back in the middle of the day
  w_new uuid;  -- openwa, added three days ago, for certain people only
  w_dn  uuid;  -- whapi, down since a moment ago
  w_hr  uuid;
  day0  timestamptz := date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  t1    timestamptz;  -- before w_bk came back
  t2    timestamptz;  -- when it came back
  t3    timestamptz;  -- after
  j     jsonb;
  r     text;
  n     int := 0;
  failed text[] := '{}';
BEGIN
  t1 := day0 + (now() - day0) * 0.25;
  t2 := day0 + (now() - day0) * 0.5;
  t3 := day0 + (now() - day0) * 0.75;
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.nl_as(p_role text, p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text;
    BEGIN
      PERFORM set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
      PERFORM set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', p_role)::text, true);
      BEGIN
        EXECUTE format('SET LOCAL ROLE %I', p_role);
        EXECUTE p_sql INTO v;
        RESET ROLE;
      EXCEPTION WHEN OTHERS THEN
        RESET ROLE;
        v := 'ERROR ' || SQLSTATE;
      END;
      PERFORM set_config('request.jwt.claim.sub', '', true);
      PERFORM set_config('request.jwt.claims', '', true);
      RETURN coalesce(v, 'null');
    END $body$
  $fn$;
  -- A new chat started from a number at a time.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.nl_start(p_acct uuid, p_user uuid, p_channel uuid, p_at timestamptz)
    RETURNS void LANGUAGE plpgsql AS $body$
    DECLARE ct uuid; cv uuid;
    BEGIN
      INSERT INTO contacts (account_id, user_id, phone, name)
      VALUES (p_acct, p_user, '9715466' || lpad((SELECT count(*) FROM contacts WHERE account_id = p_acct)::text, 5, '0'), 'nl466')
      RETURNING id INTO ct;
      INSERT INTO conversations (account_id, user_id, contact_id, channel_id)
      VALUES (p_acct, p_user, ct, p_channel) RETURNING id INTO cv;
      INSERT INTO messages (conversation_id, sender_type, sender_id, content_text, created_at, channel_id, status)
      VALUES (cv, 'agent', p_user, 'nl466', p_at, p_channel, 'sent');
    END $body$
  $fn$;
  -- One number of the answer; one figure of it.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.nl_of(p jsonb, p_id uuid)
    RETURNS jsonb LANGUAGE sql AS $body$
      SELECT x FROM jsonb_array_elements(p -> 'numbers') x WHERE x ->> 'id' = p_id::text
    $body$
  $fn$;

  INSERT INTO auth.users (id, email) VALUES
    (u_own, 'nl466-own@example.invalid'),
    (u_agt, 'nl466-agt@example.invalid'),
    (u_out, 'nl466-out@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT id INTO a FROM accounts WHERE owner_user_id = u_own;
  IF a IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  UPDATE profiles SET account_id = a, account_role = 'agent' WHERE user_id = u_agt;
  -- Its own statement: a move to another workspace takes the right away.
  UPDATE profiles SET may_connect_personal_whatsapp = true WHERE user_id = u_agt;
  INSERT INTO team_activity_settings (account_id) VALUES (a) ON CONFLICT DO NOTHING;
  UPDATE team_activity_settings
     SET timezone = 'UTC', daily_new_chats_per_number = 50,
         block_over_limit = true, enforce_auto_senders = true, enforce_daily_number = true
   WHERE account_id = a;

  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_primary, status, created_at)
  VALUES (u_own, a, 'whapi', 'nl466-old', 't', true, 'connected', now() - interval '90 days') RETURNING id INTO w_old;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_primary, status, created_at)
  VALUES (u_own, a, 'openwa', 'nl466-back', 't', false, 'connected', now() - interval '60 days') RETURNING id INTO w_bk;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_primary, status, access_restricted, created_at)
  VALUES (u_own, a, 'openwa', 'nl466-new', 't', false, 'connected', true, now() - interval '3 days') RETURNING id INTO w_new;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_primary, status, created_at)
  VALUES (u_own, a, 'whapi', 'nl466-down', 't', false, 'disconnected', now() - interval '50 days') RETURNING id INTO w_dn;
  -- None of these takes part.
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_primary, status)
  VALUES (u_own, a, 'meta', 'nl466-meta', 't', false, 'connected');
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_primary, status, is_personal)
  VALUES (u_agt, a, 'openwa', 'nl466-own', 't', false, 'connected', true);
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_primary, status, automation_only, access_restricted)
  VALUES (u_own, a, 'openwa', 'nl466-auto', 't', false, 'connected', true, true);
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_primary, status)
  VALUES (u_own, a, 'openwa', 'nl466-hr', 't', false, 'connected') RETURNING id INTO w_hr;
  INSERT INTO hr_lines (channel_id, account_id) VALUES (w_hr, a);
  -- Since when each has its status: 464's trigger writes "now" on an insert.
  ALTER TABLE whatsapp_config DISABLE TRIGGER whatsapp_config_status_since;
  UPDATE whatsapp_config SET status_changed_at = now() - interval '30 days' WHERE id IN (w_old, w_new);
  UPDATE whatsapp_config SET status_changed_at = t2 WHERE id = w_bk;
  UPDATE whatsapp_config SET status_changed_at = now() WHERE id = w_dn;
  ALTER TABLE whatsapp_config ENABLE TRIGGER whatsapp_config_status_since;

  -- Started: the default two before the other came back and one after, that
  -- one one after, the new one yesterday only.
  PERFORM pg_temp.nl_start(a, u_own, w_old, t1);
  PERFORM pg_temp.nl_start(a, u_own, w_old, t1);
  PERFORM pg_temp.nl_start(a, u_own, w_old, t3);
  PERFORM pg_temp.nl_start(a, u_own, w_bk, t3);
  PERFORM pg_temp.nl_start(a, u_own, w_new, day0 - interval '1 hour');
  -- Groups: on the default one of yesterday, one from before the other came
  -- back and two after; one after on that one.
  INSERT INTO submission_groups (account_id, submission_ref, contact_id, channel_id, subject, created_at)
  SELECT a, 'NL466-' || x.o, (SELECT id FROM contacts WHERE account_id = a ORDER BY id LIMIT 1), x.w, 'nl466', x.at
  FROM (VALUES (1, w_old, now() - interval '1 day'), (2, w_old, t1), (3, w_old, t3), (4, w_old, t3), (5, w_bk, t3)) x(o, w, at);

  -- 1. Who takes part, oldest first; a number that is down is still listed.
  j := pg_temp.nl_as('service_role', NULL, format('SELECT wa_number_load(%L)', a))::jsonb;
  n := n + 1;
  SELECT string_agg(x ->> 'id', ',' ORDER BY o) INTO r FROM jsonb_array_elements(j -> 'numbers') WITH ORDINALITY y(x, o);
  IF r IS DISTINCT FROM concat_ws(',', w_old, w_bk, w_dn, w_new) OR (j ->> 'on') IS DISTINCT FROM 'true' THEN
    failed := failed || format('the list is not the four company phones: %s', j);
  END IF;

  -- 2. Today's new chats, and those since the last number came back.
  n := n + 1;
  SELECT string_agg((pg_temp.nl_of(j, w) ->> 'today') || '/' || (pg_temp.nl_of(j, w) ->> 'recent'), ' ' ORDER BY o)
    INTO r FROM unnest(ARRAY[w_old, w_bk, w_new, w_dn]) WITH ORDINALITY y(w, o);
  IF r IS DISTINCT FROM '3/1 1/1 0/0 0/0' THEN
    failed := failed || format('today/recent of the four are %s', r);
  END IF;
  n := n + 1;
  IF (pg_temp.nl_of(j, w_old) ->> 'last_at')::timestamptz IS DISTINCT FROM t3 THEN
    failed := failed || 'last_at is not the newest start'::text;
  END IF;

  -- 3. The day's limit, ten for a new number, and a campaign's half of it.
  n := n + 1;
  SELECT string_agg((pg_temp.nl_of(j, w) ->> 'limit') || '/' || (pg_temp.nl_of(j, w) ->> 'campaign_limit'), ' ' ORDER BY o)
    INTO r FROM unnest(ARRAY[w_old, w_new]) WITH ORDINALITY y(w, o);
  IF r IS DISTINCT FROM '50/25 10/5' THEN
    failed := failed || format('limit/campaign_limit are %s', r);
  END IF;
  n := n + 1;
  UPDATE team_activity_settings SET enforce_auto_senders = false WHERE account_id = a;
  j := pg_temp.nl_as('service_role', NULL, format('SELECT wa_number_load(%L)', a))::jsonb;
  IF jsonb_typeof(pg_temp.nl_of(j, w_old) -> 'campaign_limit') IS DISTINCT FROM 'null'
     OR (pg_temp.nl_of(j, w_old) ->> 'limit') IS DISTINCT FROM '50' THEN
    failed := failed || 'a campaign is held to a limit that is not enforced'::text;
  END IF;

  -- 4. A week's submission groups, and since when a phone is linked.
  n := n + 1;
  IF (pg_temp.nl_of(j, w_old) ->> 'groups') IS DISTINCT FROM '2' OR (pg_temp.nl_of(j, w_bk) ->> 'groups') IS DISTINCT FROM '1' THEN
    failed := failed || format('groups are %s and %s', pg_temp.nl_of(j, w_old) ->> 'groups', pg_temp.nl_of(j, w_bk) ->> 'groups');
  END IF;
  n := n + 1;
  IF (pg_temp.nl_of(j, w_bk) ->> 'linked_at')::timestamptz IS DISTINCT FROM t2 THEN
    failed := failed || 'linked_at is not when the number came back'::text;
  END IF;

  -- 5. Who may ask.
  n := n + 1;
  r := pg_temp.nl_as('authenticated', u_agt, format('SELECT jsonb_array_length(wa_number_load(%L) -> ''numbers'')', a))
    || ' ' || pg_temp.nl_as('authenticated', u_out, format('SELECT wa_number_load(%L)', a))
    || ' ' || pg_temp.nl_as('anon', NULL, format('SELECT wa_number_load(%L)', a));
  IF r IS DISTINCT FROM '4 ERROR 42501 ERROR 42501' THEN
    failed := failed || format('an agent, an outsider and anon got %s', r);
  END IF;

  -- 6. The switch: an agent changes nothing, an outsider neither, an admin
  --    does; off, no number takes part.
  n := n + 1;
  SELECT string_agg(pg_temp.nl_as('authenticated', w, format('UPDATE accounts SET share_new_chats = false WHERE id = %L RETURNING ''off''', a)), ' ' ORDER BY o)
    INTO r FROM unnest(ARRAY[u_agt, u_out, u_own]) WITH ORDINALITY y(w, o);
  IF r IS DISTINCT FROM 'null null off' THEN
    failed := failed || format('an agent, an outsider and the owner who turn the switch off: %s', r);
  END IF;
  n := n + 1;
  j := pg_temp.nl_as('service_role', NULL, format('SELECT wa_number_load(%L)', a))::jsonb;
  IF j IS DISTINCT FROM '{"on": false, "numbers": []}'::jsonb THEN
    failed := failed || format('switched off by the owner it answers %s', j);
  END IF;

  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-number-load: % of % failed: %', cardinality(failed), n, array_to_string(failed, '; ');
  END IF;
  RAISE EXCEPTION USING ERRCODE = 'ZT466', MESSAGE = 'verify-number-load rollback';
  EXCEPTION WHEN SQLSTATE 'ZT466' THEN
    RAISE NOTICE 'verify-number-load: % checks passed', n;
  END;
END
$verify$;
