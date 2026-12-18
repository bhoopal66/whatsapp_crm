-- Migration 457: wa_group_create_slot paces group creates per number.
-- A slot inside the gap, past the hourly or past the daily cap is
-- refused with the earliest allowed time and takes nothing; another
-- number is unaffected; a voided slot no longer counts; rows older than
-- two days go; a number of another workspace and bad limits raise 22023;
-- only the service role may call either function, the table has no
-- grants and forced RLS. A group whose wa_create_error becomes a wait for
-- its number's pace (alone or after a prefix ending in ': ') queues no
-- submission_group.failed; a real error still queues one. Each write is
-- read back in a statement of its own. Rolled back.
DO $verify$
DECLARE
  u_own  uuid := '00000000-0000-4000-8000-000000457001';
  u_out  uuid := '00000000-0000-4000-8000-000000457002';
  a_acct uuid;
  b_acct uuid;
  c_gap  uuid;
  c_oth  uuid;
  c_hour uuid;
  c_day  uuid;
  c_max  uuid;
  c_far  uuid;
  c_late uuid;
  c_wh   uuid;
  ct     uuid;
  g_one  uuid;
  g_pre  uuid;
  g_real uuid;
  acc    jsonb := '[]'::jsonb;
  x      text;
  t0     timestamptz := '2026-01-05 08:00:00+00';
  r      jsonb;
  s1     uuid;
  s2     uuid;
  k      int;
  ok     boolean;
  rel    record;
  n      int := 0;
  failed text[] := '{}';
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (u_own, 'wgc457-own@example.invalid'),
    (u_out, 'wgc457-out@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT id INTO a_acct FROM accounts WHERE owner_user_id = u_own;
  SELECT id INTO b_acct FROM accounts WHERE owner_user_id = u_out;
  IF a_acct IS NULL OR b_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_primary)
  VALUES (u_own, a_acct, 'openwa', 'wgc457-gap', 't', false) RETURNING id INTO c_gap;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_primary)
  VALUES (u_own, a_acct, 'openwa', 'wgc457-oth', 't', false) RETURNING id INTO c_oth;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_primary)
  VALUES (u_own, a_acct, 'openwa', 'wgc457-hour', 't', false) RETURNING id INTO c_hour;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_primary)
  VALUES (u_own, a_acct, 'openwa', 'wgc457-day', 't', false) RETURNING id INTO c_day;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_primary)
  VALUES (u_own, a_acct, 'openwa', 'wgc457-max', 't', false) RETURNING id INTO c_max;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_primary)
  VALUES (u_out, b_acct, 'openwa', 'wgc457-far', 't', false) RETURNING id INTO c_far;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_primary)
  VALUES (u_own, a_acct, 'openwa', 'wgc457-late', 't', false) RETURNING id INTO c_late;

  -- 1. The first slot is allowed and takes a row at p_now.
  n := n + 1;
  r := wa_group_create_slot(a_acct, c_gap, 60, 3, 10, t0);
  s1 := (r ->> 'slot')::uuid;
  IF (r ->> 'ok')::boolean IS NOT TRUE OR s1 IS NULL
     OR NOT EXISTS (SELECT 1 FROM wa_group_creates
                     WHERE id = s1 AND channel_id = c_gap AND account_id = a_acct AND taken_at = t0) THEN
    failed := failed || ('first slot not allowed: ' || r::text);
  END IF;

  -- 2. A second inside the gap is refused, next_at = first + gap, no row.
  n := n + 1;
  r := wa_group_create_slot(a_acct, c_gap, 60, 3, 10, t0 + interval '30 seconds');
  SELECT count(*) INTO k FROM wa_group_creates WHERE channel_id = c_gap;
  IF (r ->> 'ok')::boolean IS NOT FALSE
     OR (r ->> 'next_at')::timestamptz IS DISTINCT FROM t0 + interval '60 seconds'
     OR r ? 'slot' OR k <> 1 THEN
    failed := failed || ('gap not kept: ' || r::text || ' rows ' || k);
  END IF;

  -- 3. Another number of the workspace is unaffected at that moment.
  n := n + 1;
  r := wa_group_create_slot(a_acct, c_oth, 60, 3, 10, t0 + interval '30 seconds');
  IF (r ->> 'ok')::boolean IS NOT TRUE THEN
    failed := failed || ('another number held back: ' || r::text);
  END IF;

  -- 4. Once the gap has passed a slot is allowed again.
  n := n + 1;
  r := wa_group_create_slot(a_acct, c_gap, 60, 3, 10, t0 + interval '60 seconds');
  s2 := (r ->> 'slot')::uuid;
  IF (r ->> 'ok')::boolean IS NOT TRUE OR s2 IS NULL THEN
    failed := failed || ('slot after the gap refused: ' || r::text);
  END IF;

  -- 5. Void deletes the row (once) and lets the next slot through: with
  --    the slot at t0+60s gone, t0+70s is a full gap after t0.
  n := n + 1;
  ok := wa_group_create_slot_void(s2);
  r := wa_group_create_slot(a_acct, c_gap, 60, 3, 10, t0 + interval '70 seconds');
  IF ok IS NOT TRUE
     OR EXISTS (SELECT 1 FROM wa_group_creates WHERE id = s2)
     OR (r ->> 'ok')::boolean IS NOT TRUE
     OR wa_group_create_slot_void(s2) IS NOT FALSE THEN
    failed := failed || ('void did not give the slot back: ' || coalesce(ok::text, 'null') || ' ' || r::text);
  END IF;

  -- 6. With no gap, the hourly cap refuses the (per_hour + 1)th inside an
  --    hour with next_at = the oldest + 1 hour, and takes nothing.
  n := n + 1;
  FOR i IN 0..2 LOOP
    r := wa_group_create_slot(a_acct, c_hour, 0, 3, 100, t0 + make_interval(mins => i));
    IF (r ->> 'ok')::boolean IS NOT TRUE THEN
      failed := failed || ('hourly: slot ' || i || ' refused: ' || r::text);
    END IF;
  END LOOP;
  r := wa_group_create_slot(a_acct, c_hour, 0, 3, 100, t0 + interval '3 minutes');
  SELECT count(*) INTO k FROM wa_group_creates WHERE channel_id = c_hour;
  IF (r ->> 'ok')::boolean IS NOT FALSE
     OR (r ->> 'next_at')::timestamptz IS DISTINCT FROM t0 + interval '1 hour'
     OR k <> 3 THEN
    failed := failed || ('hourly cap not kept: ' || r::text || ' rows ' || k);
  END IF;
  n := n + 1;
  r := wa_group_create_slot(a_acct, c_hour, 0, 3, 100, t0 + interval '1 hour');
  IF (r ->> 'ok')::boolean IS NOT TRUE THEN
    failed := failed || ('hourly: not allowed once the oldest aged out: ' || r::text);
  END IF;

  -- 7. The daily cap likewise: next_at = the oldest + 24 hours.
  n := n + 1;
  FOR i IN 0..2 LOOP
    r := wa_group_create_slot(a_acct, c_day, 0, 100, 3, t0 + make_interval(hours => 2 * i));
    IF (r ->> 'ok')::boolean IS NOT TRUE THEN
      failed := failed || ('daily: slot ' || i || ' refused: ' || r::text);
    END IF;
  END LOOP;
  r := wa_group_create_slot(a_acct, c_day, 0, 100, 3, t0 + interval '6 hours');
  SELECT count(*) INTO k FROM wa_group_creates WHERE channel_id = c_day;
  IF (r ->> 'ok')::boolean IS NOT FALSE
     OR (r ->> 'next_at')::timestamptz IS DISTINCT FROM t0 + interval '24 hours'
     OR k <> 3 THEN
    failed := failed || ('daily cap not kept: ' || r::text || ' rows ' || k);
  END IF;

  -- 8. Two rules at once: next_at is the later of them (gap 10 min,
  --    hour cap 1: the hour wins).
  n := n + 1;
  r := wa_group_create_slot(a_acct, c_max, 600, 1, 100, t0);
  r := wa_group_create_slot(a_acct, c_max, 600, 1, 100, t0 + interval '1 minute');
  IF (r ->> 'ok')::boolean IS NOT FALSE
     OR (r ->> 'next_at')::timestamptz IS DISTINCT FROM t0 + interval '1 hour' THEN
    failed := failed || ('next_at is not the latest rule: ' || r::text);
  END IF;

  -- 9. Rows older than two days go on the channel's next call.
  n := n + 1;
  r := wa_group_create_slot(a_acct, c_day, 0, 100, 3, t0 + interval '3 days');
  SELECT count(*) INTO k FROM wa_group_creates
   WHERE channel_id = c_day AND taken_at < t0 + interval '1 day';
  IF (r ->> 'ok')::boolean IS NOT TRUE OR k <> 0 THEN
    failed := failed || ('old rows kept: ' || k || ' ' || r::text);
  END IF;

  -- 10. A number of another workspace raises 22023, both ways round.
  n := n + 1;
  BEGIN
    PERFORM wa_group_create_slot(a_acct, c_far, 60, 3, 10, t0);
    failed := failed || 'another workspace''s number accepted'::text;
  EXCEPTION WHEN SQLSTATE '22023' THEN NULL;
  END;
  n := n + 1;
  BEGIN
    PERFORM wa_group_create_slot(b_acct, c_gap, 60, 3, 10, t0 + interval '1 day');
    failed := failed || 'a number named under another workspace accepted'::text;
  EXCEPTION WHEN SQLSTATE '22023' THEN NULL;
  END;

  -- 11. Bad limits raise 22023.
  n := n + 1;
  BEGIN
    PERFORM wa_group_create_slot(a_acct, c_oth, -1, 3, 10, t0 + interval '1 day');
    failed := failed || 'negative gap accepted'::text;
  EXCEPTION WHEN SQLSTATE '22023' THEN NULL;
  END;
  n := n + 1;
  BEGIN
    PERFORM wa_group_create_slot(a_acct, c_oth, 60, 0, 10, t0 + interval '1 day');
    failed := failed || 'per hour 0 accepted'::text;
  EXCEPTION WHEN SQLSTATE '22023' THEN NULL;
  END;
  n := n + 1;
  BEGIN
    PERFORM wa_group_create_slot(a_acct, c_oth, 60, 3, 0, t0 + interval '1 day');
    failed := failed || 'per day 0 accepted'::text;
  EXCEPTION WHEN SQLSTATE '22023' THEN NULL;
  END;

  -- 12. Only the service role may call either function.
  n := n + 1;
  IF has_function_privilege('authenticated', 'public.wa_group_create_slot(uuid,uuid,integer,integer,integer,timestamptz)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.wa_group_create_slot(uuid,uuid,integer,integer,integer,timestamptz)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.wa_group_create_slot_void(uuid)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.wa_group_create_slot_void(uuid)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.wa_group_create_slot(uuid,uuid,integer,integer,integer,timestamptz)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.wa_group_create_slot_void(uuid)', 'EXECUTE') THEN
    failed := failed || 'function grants wrong'::text;
  END IF;

  -- 13. The table: no grants for anon, authenticated or service_role,
  --     RLS enabled and forced.
  n := n + 1;
  IF has_table_privilege('anon', 'public.wa_group_creates', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
     OR has_table_privilege('authenticated', 'public.wa_group_creates', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
     OR has_table_privilege('service_role', 'public.wa_group_creates', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') THEN
    failed := failed || 'wa_group_creates has grants'::text;
  END IF;
  n := n + 1;
  SELECT relrowsecurity, relforcerowsecurity INTO rel
    FROM pg_class WHERE oid = 'public.wa_group_creates'::regclass;
  IF rel.relrowsecurity IS NOT TRUE OR rel.relforcerowsecurity IS NOT TRUE THEN
    failed := failed || 'wa_group_creates RLS not enabled and forced'::text;
  END IF;

  -- 14. A create taken after the caller's now (a call that began later but
  --     got the number's lock first) still counts: no window ends at now.
  n := n + 1;
  r := wa_group_create_slot(a_acct, c_late, 60, 3, 10, t0 + interval '1 second');
  IF (r ->> 'ok')::boolean IS NOT TRUE THEN
    failed := failed || ('late fixture slot refused: ' || r::text);
  ELSE
    r := wa_group_create_slot(a_acct, c_late, 60, 3, 10, t0);
    IF (r ->> 'ok')::boolean IS NOT FALSE
       OR (r ->> 'next_at')::timestamptz IS DISTINCT FROM t0 + interval '61 seconds'
       OR (SELECT count(*) FROM wa_group_creates WHERE channel_id = c_late) <> 1 THEN
      failed := failed || ('a create taken after now did not count: ' || r::text);
    END IF;
  END IF;

  -- 15-17. submission_group.failed (134's webhook, restated here) is
  --     not queued for a wait for the number's pace: alone, after the
  --     unconfirmed-attempt prefix, nor when the time moves. A real error
  --     still queues exactly one, also after such a wait.
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_own, a_acct, 'whapi', 'wgc457-wh', 't', 'connected', false) RETURNING id INTO c_wh;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_own, '971500457001', 'wgc457 one')
    RETURNING id INTO ct;
  INSERT INTO webhook_endpoints (account_id, url, secret, events, is_active)
  VALUES (a_acct, 'https://wgc457.example.invalid/hook', 'x', ARRAY['submission_group.failed'], true);
  g_one  := (SELECT o.group_id FROM sg_open(a_acct, 'wgc457-1', ct, c_wh, 'a', NULL, acc, NULL, 'group') o);
  g_pre  := (SELECT o.group_id FROM sg_open(a_acct, 'wgc457-2', ct, c_wh, 'b', NULL, acc, NULL, 'group') o);
  g_real := (SELECT o.group_id FROM sg_open(a_acct, 'wgc457-3', ct, c_wh, 'c', NULL, acc, NULL, 'group') o);

  n := n + 1;
  UPDATE submission_groups
     SET wa_create_error = 'Waiting for this number: it can make its next group at 2026-12-18T10:31:00.000Z'
   WHERE id = g_one;
  UPDATE submission_groups
     SET wa_create_error = 'Waiting for this number: it can make its next group at 2026-12-18T10:32:00.000Z'
   WHERE id = g_one;
  SELECT count(*) INTO k FROM webhook_event_outbox o
   WHERE o.account_id = a_acct AND o.event = 'submission_group.failed'
     AND (o.payload ->> 'submission_id') = 'wgc457-1';
  IF k <> 0 THEN
    failed := failed || ('a pace wait queued ' || k || ' submission_group.failed');
  END IF;

  n := n + 1;
  UPDATE submission_groups
     SET wa_create_error = 'Attempt 2 of 5 not confirmed at 2026-12-18T07:49:15.206Z: '
                        || 'Waiting for this number: it can make its next group at 2026-12-18T10:31:00.000Z'
   WHERE id = g_pre;
  SELECT count(*) INTO k FROM webhook_event_outbox o
   WHERE o.account_id = a_acct AND o.event = 'submission_group.failed'
     AND (o.payload ->> 'submission_id') = 'wgc457-2';
  IF k <> 0 THEN
    failed := failed || ('a pace wait after a prefix queued ' || k || ' submission_group.failed');
  END IF;

  n := n + 1;
  UPDATE submission_groups
     SET wa_create_error = 'Waiting for this number: it can make its next group at 2026-12-18T10:31:00.000Z'
   WHERE id = g_real;
  UPDATE submission_groups
     SET wa_create_error = 'need channel authorization for create group'
   WHERE id = g_real;
  SELECT count(*), max(o.payload ->> 'error') INTO k, x FROM webhook_event_outbox o
   WHERE o.account_id = a_acct AND o.event = 'submission_group.failed'
     AND (o.payload ->> 'submission_id') = 'wgc457-3';
  IF k <> 1 OR x IS DISTINCT FROM 'need channel authorization for create group' THEN
    failed := failed || ('a real error after a wait queued ' || k || ' submission_group.failed, not one (' || coalesce(x, 'null') || ')');
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT457', MESSAGE = 'verify-wa-group-create-pace rollback';
  EXCEPTION WHEN SQLSTATE 'ZT457' THEN NULL;
  END;
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'group create pace verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'group create pace verification passed (% checks)', n;
END
$verify$;
