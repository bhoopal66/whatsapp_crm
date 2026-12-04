-- Migration 391: the whatsapp_reconnect_reminder bell is accepted and its
-- push opens the holder's profile tab; one reminder row per number per
-- slot (the primary key is the claim); the table is service role only.
-- Fixtures (rc391-) are rolled back.

DO $verify$
DECLARE
  u_holder UUID := '00000000-0000-4000-8000-000000391001';
  a        UUID;
  cfg      UUID;
  nid      UUID;
  n        INT := 0;
  failed   TEXT[] := '{}';
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES (u_holder, 'rc391-holder@example.invalid') ON CONFLICT DO NOTHING;
  SELECT account_id INTO a FROM profiles WHERE user_id = u_holder;
  UPDATE profiles SET may_connect_personal_whatsapp = true WHERE user_id = u_holder;
  INSERT INTO whatsapp_config (account_id, user_id, is_personal, is_primary, provider, phone_number_id, access_token)
  VALUES (a, u_holder, true, false, 'openwa', 'rc391', 'x') RETURNING id INTO cfg;

  -- 1. The bell type is accepted.
  n := n + 1;
  BEGIN
    INSERT INTO notifications (account_id, user_id, type, title, body, meta)
    VALUES (a, u_holder, 'whatsapp_reconnect_reminder', 'Reconnect your WhatsApp', 'b',
            jsonb_build_object('personal', true, 'config_id', cfg, 'slot', '2026-12-04T10'))
    RETURNING id INTO nid;
  EXCEPTION WHEN check_violation THEN
    failed := failed || 'whatsapp_reconnect_reminder refused by notifications_type_check'::text;
  END;

  -- 2. Its push opens the profile tab; an older type still leads where it did.
  n := n + 1;
  IF nid IS NULL
     OR push_bell_url((SELECT x FROM notifications x WHERE x.id = nid)) <> '/settings?tab=profile' THEN
    failed := failed || 'push_bell_url of the reminder'::text;
  END IF;
  n := n + 1;
  IF position('''webhook_disabled''' IN (SELECT pg_get_constraintdef(oid) FROM pg_constraint
       WHERE conrelid = 'public.notifications'::regclass AND conname = 'notifications_type_check')) = 0 THEN
    failed := failed || 'an older type left the constraint'::text;
  END IF;

  -- 3. One row per number per slot.
  INSERT INTO whatsapp_reconnect_reminders (config_id, slot_key, account_id, user_id)
  VALUES (cfg, '2026-12-04T10', a, u_holder);
  n := n + 1;
  BEGIN
    INSERT INTO whatsapp_reconnect_reminders (config_id, slot_key, account_id, user_id)
    VALUES (cfg, '2026-12-04T10', a, u_holder);
    failed := failed || 'a second reminder row for the same slot was accepted'::text;
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  n := n + 1;
  INSERT INTO whatsapp_reconnect_reminders (config_id, slot_key, account_id, user_id)
  VALUES (cfg, '2026-12-04T15', a, u_holder);
  IF (SELECT count(*) FROM whatsapp_reconnect_reminders WHERE config_id = cfg) <> 2 THEN
    failed := failed || 'the next slot was not accepted'::text;
  END IF;
  n := n + 1;
  BEGIN
    INSERT INTO whatsapp_reconnect_reminders (config_id, slot_key, account_id, user_id)
    VALUES (cfg, 'morning', a, u_holder);
    failed := failed || 'a malformed slot key was accepted'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- 4. Removing the number takes its rows.
  n := n + 1;
  DELETE FROM whatsapp_config WHERE id = cfg;
  IF EXISTS (SELECT 1 FROM whatsapp_reconnect_reminders WHERE config_id = cfg) THEN
    failed := failed || 'reminder rows outlived their number'::text;
  END IF;

  -- 5. No client grants; RLS on; the service role reads and writes.
  n := n + 1;
  IF has_table_privilege('authenticated', 'public.whatsapp_reconnect_reminders', 'SELECT')
     OR has_table_privilege('authenticated', 'public.whatsapp_reconnect_reminders', 'INSERT')
     OR has_table_privilege('anon', 'public.whatsapp_reconnect_reminders', 'SELECT')
     OR has_table_privilege('anon', 'public.whatsapp_reconnect_reminders', 'INSERT')
     OR NOT has_table_privilege('service_role', 'public.whatsapp_reconnect_reminders', 'INSERT')
     OR NOT has_table_privilege('service_role', 'public.whatsapp_reconnect_reminders', 'SELECT')
     OR NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.whatsapp_reconnect_reminders'::regclass) THEN
    failed := failed || 'grants or RLS'::text;
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZP391', MESSAGE = 'rollback';
  EXCEPTION WHEN SQLSTATE 'ZP391' THEN NULL;
  END;
  IF n <> 8 OR cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-reconnect-reminders: % of 8 checks ran, failed: %', n, array_to_string(failed, '; ');
  END IF;
  RAISE NOTICE 'verify-reconnect-reminders: % checks passed', n;
END
$verify$;
