-- Migration 476: the company's phones take turns in making the WhatsApp groups
-- of submissions. A group may be opened on, and moved under its claim to, an
-- OpenWA company number like a Whapi one; never a person's own, the one for
-- automatic messages, an official one or another workspace's. wa_number_load
-- says when each number last made a group, however long ago. No slot is given
-- in the workspace's quiet hours, only in saved and enforced ones, and a time
-- that falls in them becomes their end. Rolled back.
DO $verify$
DECLARE
  u_own  uuid := '00000000-0000-4000-8000-000000476001';
  u_agt  uuid := '00000000-0000-4000-8000-000000476002';
  u_out  uuid := '00000000-0000-4000-8000-000000476003';
  a      uuid;
  b      uuid;
  w_wh   uuid;  -- whapi
  w_ow   uuid;  -- openwa
  w_auto uuid;
  w_pers uuid;
  w_meta uuid;
  w_far  uuid;
  ct     uuid;
  acc    jsonb;
  g      uuid;
  tok    uuid;
  slot   uuid;
  r      text;
  j      jsonb;
  ok     boolean;
  -- 14:00 in Dubai.
  t0     timestamptz := '2026-01-05 10:00:00+00';
  n      int := 0;
  failed text[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.git_try(p_sql text) RETURNS text LANGUAGE plpgsql AS $body$
    BEGIN
      EXECUTE p_sql;
      RETURN 'ok';
    EXCEPTION WHEN OTHERS THEN
      RETURN SQLSTATE;
    END $body$
  $fn$;
  -- 'ok', or the next time in UTC. A slot of one an hour and five a day.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.git_slot(p_acct uuid, p_channel uuid, p_at timestamptz) RETURNS text LANGUAGE sql AS $body$
      SELECT CASE WHEN (x ->> 'ok')::boolean THEN 'ok'
                  ELSE to_char((x ->> 'next_at')::timestamptz AT TIME ZONE 'UTC', 'DD HH24:MI') END
        FROM wa_group_create_slot(p_acct, p_channel, 3600, 1, 5, p_at) x
    $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.git_last(p_acct uuid, p_channel uuid) RETURNS timestamptz LANGUAGE sql AS $body$
      SELECT (x ->> 'last_group_at')::timestamptz FROM jsonb_array_elements(wa_number_load(p_acct) -> 'numbers') x
       WHERE x ->> 'id' = p_channel::text
    $body$
  $fn$;

  INSERT INTO auth.users (id, email) VALUES
    (u_own, 'git476-own@example.invalid'), (u_agt, 'git476-agt@example.invalid'),
    (u_out, 'git476-out@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT id INTO a FROM accounts WHERE owner_user_id = u_own;
  SELECT id INTO b FROM accounts WHERE owner_user_id = u_out;
  IF a IS NULL OR b IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  UPDATE profiles SET account_id = a, account_role = 'agent' WHERE user_id = u_agt;
  -- Its own statement: a move to another workspace takes the right away.
  UPDATE profiles SET may_connect_personal_whatsapp = true WHERE user_id = u_agt;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_own, a, 'whapi', 'git476-wh', 't', 'connected', true) RETURNING id INTO w_wh;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_own, a, 'openwa', 'git476-ow', 't', 'connected', false) RETURNING id INTO w_ow;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary, automation_only, access_restricted)
  VALUES (u_own, a, 'openwa', 'git476-auto', 't', 'connected', false, true, true) RETURNING id INTO w_auto;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary, is_personal)
  VALUES (u_agt, a, 'openwa', 'git476-pers', 't', 'connected', false, true) RETURNING id INTO w_pers;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_own, a, 'meta', 'git476-meta', 't', 'connected', false) RETURNING id INTO w_meta;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_out, b, 'openwa', 'git476-far', 't', 'connected', true) RETURNING id INTO w_far;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a, u_own, '971500476001', 'git476')
    RETURNING id INTO ct;
  acc := jsonb_build_array(jsonb_build_object('user_id', u_agt, 'label', 'agent'));

  -- 1. The number a group is opened on.
  n := n + 1;
  SELECT string_agg(pg_temp.git_try(format('SELECT * FROM sg_open(%L, %L, %L, %L, ''git476'', NULL, %L, NULL, ''group'')',
                                           a, 'git476-' || o, ct, w, acc)), ' ' ORDER BY o)
    INTO r FROM unnest(ARRAY[w_wh, w_ow, w_auto, w_pers, w_meta, w_far]) WITH ORDINALITY y(w, o);
  IF r IS DISTINCT FROM 'ok ok 23514 23514 23514 23514' THEN
    failed := failed || format('opened on whapi, openwa, automatic, personal, official and another workspace''s: %s', r);
  END IF;

  -- 2. The number it is moved to, by the function and past it.
  SELECT id INTO g FROM submission_groups WHERE account_id = a AND submission_ref = 'git476-1';
  tok := sg_claim_create(g, 60000);
  n := n + 1;
  r := (SELECT string_agg(sg_move_create(g, tok, w)::text, ' ' ORDER BY o)
          FROM unnest(ARRAY[w_auto, w_pers, w_meta, w_far]) WITH ORDINALITY y(w, o));
  IF r IS DISTINCT FROM 'false false false false' THEN
    failed := failed || format('moved to an automatic, personal, official and another workspace''s number: %s', r);
  END IF;
  n := n + 1;
  SELECT string_agg(pg_temp.git_try(format('UPDATE submission_groups SET channel_id = %L WHERE id = %L', w, g)), ' ' ORDER BY o)
    INTO r FROM unnest(ARRAY[w_auto, w_pers, w_meta, w_far]) WITH ORDINALITY y(w, o);
  IF r IS DISTINCT FROM '42501 42501 42501 42501' THEN
    failed := failed || format('the guard let a group go to such a number: %s', r);
  END IF;
  n := n + 1;
  ok := sg_move_create(g, tok, w_ow);
  IF ok IS NOT TRUE OR (SELECT channel_id FROM submission_groups WHERE id = g) IS DISTINCT FROM w_ow THEN
    failed := failed || 'a claimed group did not move to an OpenWA number'::text;
  END IF;

  -- 3. When each number last made a group.
  n := n + 1;
  IF pg_temp.git_last(a, w_wh) IS NOT NULL OR pg_temp.git_last(a, w_ow) IS NOT NULL THEN
    failed := failed || 'a number that made no group has a time'::text;
  END IF;
  n := n + 1;
  j := wa_group_create_slot(a, w_ow, 3600, 1, 5, t0);
  j := wa_group_create_slot(a, w_ow, 3600, 1, 5, t0 + interval '1 hour');
  slot := (j ->> 'slot')::uuid;
  IF pg_temp.git_last(a, w_ow) IS DISTINCT FROM t0 + interval '1 hour' OR pg_temp.git_last(a, w_wh) IS NOT NULL THEN
    failed := failed || format('last_group_at is %s', pg_temp.git_last(a, w_ow));
  END IF;
  -- Given back: the one before it counts again.
  n := n + 1;
  PERFORM wa_group_create_slot_void(slot);
  IF pg_temp.git_last(a, w_ow) IS DISTINCT FROM t0 THEN
    failed := failed || format('with its last slot given back last_group_at is %s', pg_temp.git_last(a, w_ow));
  END IF;

  -- 4. The quiet hours, 22 to 8 in Dubai (18:00 to 04:00 UTC). None were
  --    saved so far.
  n := n + 1;
  r := pg_temp.git_slot(a, w_wh, t0 + interval '9 hours');
  IF r IS DISTINCT FROM 'ok' THEN
    failed := failed || format('hours nobody saved held a group back: %s', r);
  END IF;
  INSERT INTO team_activity_settings (account_id) VALUES (a) ON CONFLICT DO NOTHING;
  UPDATE team_activity_settings
     SET timezone = 'Asia/Dubai', quiet_hours_start = 22, quiet_hours_end = 8, enforce_quiet_hours = true, block_over_limit = true
   WHERE account_id = a;
  -- 21:59, 22:00, 23:30, 03:00 the next day, 07:59 and 08:00, each a day
  -- after the last so that the pace never speaks.
  n := n + 1;
  SELECT string_agg(pg_temp.git_slot(a, w_wh, t0 - interval '10 hours' + make_interval(days => 2 + o::int, mins => m)), ', ' ORDER BY o)
    INTO r FROM unnest(ARRAY[17*60+59, 18*60, 19*60+30, 23*60, 3*60+59, 4*60]) WITH ORDINALITY y(m, o);
  IF r IS DISTINCT FROM 'ok, 10 04:00, 11 04:00, 12 04:00, 12 04:00, ok' THEN
    failed := failed || format('around the quiet hours: %s', r);
  END IF;
  -- Refused for five days, it is still known when it last made one.
  n := n + 1;
  r := pg_temp.git_slot(a, w_ow, t0 + interval '5 days 9 hours');
  IF r IS DISTINCT FROM '11 04:00' OR pg_temp.git_last(a, w_ow) IS DISTINCT FROM t0 THEN
    failed := failed || format('after five days: %s, last_group_at %s', r, pg_temp.git_last(a, w_ow));
  END IF;
  -- One made at 21:30: the next hour is over at 22:30, so in the morning.
  n := n + 1;
  r := pg_temp.git_slot(a, w_ow, t0 + interval '6 days 7 hours 30 minutes')
    || ', ' || pg_temp.git_slot(a, w_ow, t0 + interval '6 days 7 hours 40 minutes');
  IF r IS DISTINCT FROM 'ok, 12 04:00' THEN
    failed := failed || format('a pace that ends in the quiet hours: %s', r);
  END IF;
  -- And with it the ones older than two days went.
  n := n + 1;
  IF (SELECT count(*) FROM wa_group_creates WHERE channel_id = w_ow) IS DISTINCT FROM 1::bigint THEN
    failed := failed || 'old creates are kept beside a new one'::text;
  END IF;
  -- Hours inside one day; then the same hour twice, which is none at all.
  n := n + 1;
  UPDATE team_activity_settings SET quiet_hours_start = 13, quiet_hours_end = 15 WHERE account_id = a;
  r := pg_temp.git_slot(a, w_wh, t0 + interval '20 days') || ', ' || pg_temp.git_slot(a, w_wh, t0 + interval '20 days 1 hour');
  UPDATE team_activity_settings SET quiet_hours_start = 14, quiet_hours_end = 14 WHERE account_id = a;
  r := r || ', ' || pg_temp.git_slot(a, w_wh, t0 + interval '30 days');
  IF r IS DISTINCT FROM '25 11:00, ok, ok' THEN
    failed := failed || format('13 to 15, then 14 to 14: %s', r);
  END IF;
  -- Not enforced, or no restriction is.
  n := n + 1;
  UPDATE team_activity_settings SET quiet_hours_start = 22, quiet_hours_end = 8, enforce_quiet_hours = false WHERE account_id = a;
  r := pg_temp.git_slot(a, w_wh, t0 + interval '40 days 9 hours');
  UPDATE team_activity_settings SET enforce_quiet_hours = true, block_over_limit = false WHERE account_id = a;
  r := r || ', ' || pg_temp.git_slot(a, w_wh, t0 + interval '50 days 9 hours');
  IF r IS DISTINCT FROM 'ok, ok' THEN
    failed := failed || format('quiet hours that hold nobody back held a group back: %s', r);
  END IF;

  -- 5. Nobody calls the quiet hours by themselves.
  n := n + 1;
  IF has_function_privilege('authenticated', 'private.wa_group_quiet_until(uuid, timestamptz)', 'EXECUTE')
     OR has_function_privilege('anon', 'private.wa_group_quiet_until(uuid, timestamptz)', 'EXECUTE')
     OR has_function_privilege('service_role', 'private.wa_group_quiet_until(uuid, timestamptz)', 'EXECUTE') THEN
    failed := failed || 'private.wa_group_quiet_until has grants'::text;
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT476', MESSAGE = 'verify-groups-in-turn rollback';
  EXCEPTION WHEN SQLSTATE 'ZT476' THEN NULL;
  END;
  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-groups-in-turn: % of % failed: %', cardinality(failed), n, array_to_string(failed, '; ');
  END IF;
  RAISE NOTICE 'verify-groups-in-turn: % checks passed', n;
END
$verify$;
