-- Migration 477: two WhatsApp groups of a workspace are never made sooner than
-- the interval after each other, whichever of its numbers make them. A refusal
-- says when both that and the number's own pace, or the quiet hours, allow one,
-- and writes nothing. Rolled back.
DO $verify$
DECLARE
  u_own  uuid := '00000000-0000-4000-8000-000000477001';
  u_out  uuid := '00000000-0000-4000-8000-000000477002';
  a      uuid;
  b      uuid;
  w_1    uuid;
  w_2    uuid;
  w_far  uuid;
  r      text;
  j      jsonb;
  k      bigint;
  -- 14:00 in Dubai.
  t0     timestamptz := '2026-01-05 10:00:00+00';
  n      int := 0;
  failed text[] := '{}';
BEGIN
  BEGIN
  -- 'ok', the next time in UTC, or the error. Half an hour between two groups; one an hour and five a day per number.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.gap_slot(p_acct uuid, p_channel uuid, p_at timestamptz, p_between integer DEFAULT 1800) RETURNS text
    LANGUAGE plpgsql AS $body$
    DECLARE x jsonb;
    BEGIN
      x := wa_group_spaced_slot(p_acct, p_channel, 3600, 1, 5, p_between, p_at);
      RETURN CASE WHEN (x ->> 'ok')::boolean THEN 'ok'
                  ELSE to_char((x ->> 'next_at')::timestamptz AT TIME ZONE 'UTC', 'DD HH24:MI') END;
    EXCEPTION WHEN OTHERS THEN
      RETURN SQLSTATE;
    END $body$
  $fn$;

  INSERT INTO auth.users (id, email) VALUES
    (u_own, 'gap477-own@example.invalid'), (u_out, 'gap477-out@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT id INTO a FROM accounts WHERE owner_user_id = u_own;
  SELECT id INTO b FROM accounts WHERE owner_user_id = u_out;
  IF a IS NULL OR b IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_own, a, 'whapi', 'gap477-1', 't', 'connected', true) RETURNING id INTO w_1;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_own, a, 'openwa', 'gap477-2', 't', 'connected', false) RETURNING id INTO w_2;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_out, b, 'openwa', 'gap477-far', 't', 'connected', true) RETURNING id INTO w_far;

  -- 1. The other number waits for the interval, to the second.
  n := n + 1;
  r := pg_temp.gap_slot(a, w_1, t0);
  r := r || ', ' || pg_temp.gap_slot(a, w_2, t0);
  r := r || ', ' || pg_temp.gap_slot(a, w_2, t0 + interval '29 minutes 59 seconds');
  r := r || ', ' || pg_temp.gap_slot(a, w_2, t0 + interval '30 minutes');
  IF r IS DISTINCT FROM 'ok, 05 10:30, 05 10:30, ok' THEN
    failed := failed || format('two numbers, half an hour apart: %s', r);
  END IF;
  -- A call that began before the last one was taken.
  n := n + 1;
  r := pg_temp.gap_slot(a, w_1, t0 + interval '29 minutes 58 seconds');
  IF r IS DISTINCT FROM '05 11:00' THEN
    failed := failed || format('one taken a moment later does not count: %s', r);
  END IF;
  -- Another workspace is its own.
  n := n + 1;
  r := pg_temp.gap_slot(b, w_far, t0 + interval '31 minutes');
  IF r IS DISTINCT FROM 'ok' THEN
    failed := failed || format('held back by another workspace: %s', r);
  END IF;

  -- 2. The later of the two rules is the time given, and asking writes nothing:
  --    w_2 made one at 10:30, so its own hour ends at 11:30.
  n := n + 1;
  r := pg_temp.gap_slot(a, w_1, t0 + interval '40 minutes');
  r := r || ', ' || pg_temp.gap_slot(a, w_2, t0 + interval '40 minutes');
  IF r IS DISTINCT FROM '05 11:00, 05 11:30' THEN
    failed := failed || format('the interval, then the own pace: %s', r);
  END IF;
  -- With the interval over it is the own pace alone.
  n := n + 1;
  r := pg_temp.gap_slot(a, w_2, t0 + interval '70 minutes');
  IF r IS DISTINCT FROM '05 11:30' THEN
    failed := failed || format('the own pace after the interval: %s', r);
  END IF;
  n := n + 1;
  SELECT count(*) INTO k FROM wa_group_creates WHERE account_id = a;
  IF k IS DISTINCT FROM 2::bigint THEN
    failed := failed || format('refusals left %s creates, not 2', k);
  END IF;
  -- Nor does a refusal forget when a number last made one, days ago.
  n := n + 1;
  r := pg_temp.gap_slot(a, w_2, t0 + interval '5 days');
  r := r || ', ' || pg_temp.gap_slot(a, w_1, t0 + interval '5 days 10 minutes');
  SELECT count(*) INTO k FROM wa_group_creates WHERE channel_id = w_1 AND taken_at = t0;
  IF r IS DISTINCT FROM 'ok, 10 10:30' OR k IS DISTINCT FROM 1::bigint THEN
    failed := failed || format('asked in vain after five days: %s, its last create kept: %s', r, k);
  END IF;

  -- 3. A slot that is given back frees the interval.
  n := n + 1;
  j := wa_group_spaced_slot(a, w_1, 3600, 1, 5, 1800, t0 + interval '6 days');
  PERFORM wa_group_create_slot_void((j ->> 'slot')::uuid);
  r := pg_temp.gap_slot(a, w_2, t0 + interval '6 days 1 minute');
  IF r IS DISTINCT FROM 'ok' THEN
    failed := failed || format('after a slot that was given back: %s', r);
  END IF;

  -- 4. An interval that ends in the quiet hours ends with them: 22 to 8 in Dubai.
  n := n + 1;
  INSERT INTO team_activity_settings (account_id) VALUES (a) ON CONFLICT DO NOTHING;
  UPDATE team_activity_settings
     SET timezone = 'Asia/Dubai', quiet_hours_start = 22, quiet_hours_end = 8, enforce_quiet_hours = true, block_over_limit = true
   WHERE account_id = a;
  r := pg_temp.gap_slot(a, w_1, t0 + interval '7 days 7 hours 40 minutes');
  r := r || ', ' || pg_temp.gap_slot(a, w_2, t0 + interval '7 days 7 hours 50 minutes');
  IF r IS DISTINCT FROM 'ok, 13 04:00' THEN
    failed := failed || format('at 21:40 and 21:50: %s', r);
  END IF;

  -- 5. No interval is the own pace alone; a bad one, or another workspace's number, is refused.
  n := n + 1;
  r := pg_temp.gap_slot(a, w_1, t0 + interval '8 days', 0);
  r := r || ', ' || pg_temp.gap_slot(a, w_2, t0 + interval '8 days', 0);
  r := r || ', ' || pg_temp.gap_slot(a, w_1, t0 + interval '9 days', NULL);
  r := r || ', ' || pg_temp.gap_slot(a, w_1, t0 + interval '9 days', -1);
  r := r || ', ' || pg_temp.gap_slot(a, w_far, t0 + interval '9 days');
  IF r IS DISTINCT FROM 'ok, ok, 22023, 22023, 22023' THEN
    failed := failed || format('no interval, none given, below zero, another workspace''s number: %s', r);
  END IF;

  -- 6. One at a time in a workspace: its lock is held to the end, and taken
  --    before the last one is looked up, or two could both see none.
  n := n + 1;
  SELECT count(*) INTO k
    FROM (SELECT hashtextextended('wa_group_space:' || a::text, 0) AS key) x
    JOIN pg_locks l ON l.locktype = 'advisory' AND l.pid = pg_backend_pid() AND l.granted
     AND l.classid = ((x.key >> 32) & 4294967295)::oid AND l.objid = (x.key & 4294967295)::oid AND l.objsubid = 1;
  IF k IS DISTINCT FROM 1::bigint OR NOT (
    SELECT strpos(p.prosrc, 'pg_advisory_xact_lock(') BETWEEN 1 AND strpos(p.prosrc, 'SELECT max(')
      FROM pg_proc p WHERE p.oid = to_regprocedure('public.wa_group_spaced_slot(uuid,uuid,integer,integer,integer,integer,timestamptz)')) THEN
    failed := failed || 'two cases of one workspace could both take a slot'::text;
  END IF;

  -- 7. The service role only.
  n := n + 1;
  SELECT string_agg(has_function_privilege(x.who, 'public.wa_group_spaced_slot(uuid, uuid, integer, integer, integer, integer, timestamptz)', 'EXECUTE')::text, ' ' ORDER BY x.o)
    INTO r FROM unnest(ARRAY['anon', 'authenticated', 'service_role']) WITH ORDINALITY x(who, o);
  IF r IS DISTINCT FROM 'false false true' THEN
    failed := failed || format('anon, authenticated and service_role may run it: %s', r);
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT478', MESSAGE = 'verify-groups-apart rollback';
  EXCEPTION WHEN SQLSTATE 'ZT478' THEN NULL;
  END;
  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-groups-apart: % of % failed: %', cardinality(failed), n, array_to_string(failed, '; ');
  END IF;
  RAISE NOTICE 'verify-groups-apart: % checks passed', n;
END
$verify$;
