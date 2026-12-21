-- Migration 464: whatsapp_config.status_changed_at, since when a number has
-- the status it has. A change of status sets it; a rename, a new default or
-- a hand-written time does not. A row from before 464 takes the best time
-- known on its first save: a number that is down its old updated_at, a
-- connected one its connected_at (else updated_at). An admin's session may
-- read it; the trigger function is nobody's to call. Each write is read back
-- in a statement of its own. Rolled back.
DO $verify$
DECLARE
  u_own  uuid := '00000000-0000-4000-8000-000000464001';
  a      uuid;
  w_down uuid;
  w_up   uuid;
  w_odd  uuid;
  w_new  uuid;
  t_link timestamptz := '2026-01-04 06:00:00+00';
  t_drop timestamptz := '2026-01-05 08:00:00+00';
  got    timestamptz;
  upd    timestamptz;
  n      int := 0;
  failed text[] := '{}';
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES (u_own, 'nss464-own@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT id INTO a FROM accounts WHERE owner_user_id = u_own;
  IF a IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;

  -- Three rows as they are before 464: no time stored.
  ALTER TABLE whatsapp_config DISABLE TRIGGER whatsapp_config_status_since;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_primary, label, status, connected_at, updated_at)
  VALUES (u_own, a, 'openwa', 'nss464-down', 't', false, 'Down', 'disconnected', t_link, t_drop) RETURNING id INTO w_down;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_primary, label, status, connected_at, updated_at)
  VALUES (u_own, a, 'openwa', 'nss464-up', 't', false, 'Up', 'connected', t_link, t_drop) RETURNING id INTO w_up;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_primary, label, status, connected_at, updated_at)
  VALUES (u_own, a, 'openwa', 'nss464-odd', 't', false, 'Odd', 'connected', NULL, t_drop) RETURNING id INTO w_odd;
  ALTER TABLE whatsapp_config ENABLE TRIGGER whatsapp_config_status_since;

  -- 1. A down number's first save keeps the time it went down, although
  --    updated_at moves on.
  n := n + 1;
  UPDATE whatsapp_config SET label = 'Down, renamed' WHERE id = w_down;
  SELECT status_changed_at, updated_at INTO got, upd FROM whatsapp_config WHERE id = w_down;
  IF got IS DISTINCT FROM t_drop OR upd IS NOT DISTINCT FROM t_drop THEN
    failed := failed || ('a rename of a down number gave ' || coalesce(got::text, 'null'));
  END IF;

  -- 2. And so does every later save.
  n := n + 1;
  UPDATE whatsapp_config SET mirror_inbound_media = false WHERE id = w_down;
  UPDATE whatsapp_config SET status = 'disconnected' WHERE id = w_down;
  SELECT status_changed_at INTO got FROM whatsapp_config WHERE id = w_down;
  IF got IS DISTINCT FROM t_drop THEN
    failed := failed || ('a save without a change of status moved it to ' || coalesce(got::text, 'null'));
  END IF;

  -- 3. No other time can be written into it.
  n := n + 1;
  UPDATE whatsapp_config SET status_changed_at = '2020-01-01' WHERE id = w_down;
  SELECT status_changed_at INTO got FROM whatsapp_config WHERE id = w_down;
  IF got IS DISTINCT FROM t_drop THEN
    failed := failed || ('a hand-written time was kept: ' || coalesce(got::text, 'null'));
  END IF;

  -- 4. A connected row takes the time it linked, or else its last save.
  n := n + 1;
  UPDATE whatsapp_config SET label = 'Up, renamed' WHERE id = w_up;
  SELECT status_changed_at INTO got FROM whatsapp_config WHERE id = w_up;
  IF got IS DISTINCT FROM t_link THEN
    failed := failed || ('a connected row took ' || coalesce(got::text, 'null') || ', not its connected_at');
  END IF;
  n := n + 1;
  UPDATE whatsapp_config SET label = 'Odd, renamed' WHERE id = w_odd;
  SELECT status_changed_at INTO got FROM whatsapp_config WHERE id = w_odd;
  IF got IS DISTINCT FROM t_drop THEN
    failed := failed || ('a connected row without connected_at took ' || coalesce(got::text, 'null'));
  END IF;

  -- 5. A change of status is now, both ways.
  n := n + 1;
  UPDATE whatsapp_config SET status = 'connected' WHERE id = w_down;
  SELECT status_changed_at INTO got FROM whatsapp_config WHERE id = w_down;
  IF got IS DISTINCT FROM now() THEN
    failed := failed || ('linking again gave ' || coalesce(got::text, 'null'));
  END IF;
  n := n + 1;
  UPDATE whatsapp_config SET status = 'disconnected' WHERE id = w_up;
  SELECT status_changed_at INTO got FROM whatsapp_config WHERE id = w_up;
  IF got IS DISTINCT FROM now() THEN
    failed := failed || ('going down gave ' || coalesce(got::text, 'null'));
  END IF;

  -- 6. A new number starts now.
  n := n + 1;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_primary, status_changed_at)
  VALUES (u_own, a, 'openwa', 'nss464-new', 't', false, '2020-01-01') RETURNING id INTO w_new;
  SELECT status_changed_at INTO got FROM whatsapp_config WHERE id = w_new;
  IF got IS DISTINCT FROM now() THEN
    failed := failed || ('a new number got ' || coalesce(got::text, 'null'));
  END IF;

  -- 7. Its own admin's session reads it; nobody may call the function.
  n := n + 1;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u_own, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', u_own::text, true);
  SET LOCAL ROLE authenticated;
  SELECT status_changed_at INTO got FROM whatsapp_config WHERE id = w_new;
  RESET ROLE;
  IF got IS NULL THEN
    failed := failed || 'an admin cannot read status_changed_at'::text;
  END IF;
  n := n + 1;
  IF has_function_privilege('anon', 'private.whatsapp_config_status_since()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'private.whatsapp_config_status_since()', 'EXECUTE') THEN
    failed := failed || 'the trigger function may be called'::text;
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT464', MESSAGE = 'verify-number-status-since rollback';
  EXCEPTION WHEN SQLSTATE 'ZT464' THEN NULL;
  END;
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'number status since verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'number status since verification passed (% checks)', n;
END
$verify$;
