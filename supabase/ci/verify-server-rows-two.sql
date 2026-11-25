-- Migration 336: more of what only the server writes. One statement; rolled
-- back by the sentinel at its end.
DO $$
DECLARE
  ua uuid := '00000000-0000-4000-8000-000000336001';
  ub uuid := '00000000-0000-4000-8000-000000336002';
  a uuid; c uuid; cv uuid; ch uuid; n integer; q text;
BEGIN
  ASSERT NOT has_any_column_privilege('authenticated', 'public.message_templates', 'INSERT')
     AND NOT has_any_column_privilege('authenticated', 'public.message_templates', 'UPDATE')
     AND NOT has_table_privilege('authenticated', 'public.message_templates', 'DELETE')
     AND has_table_privilege('authenticated', 'public.message_templates', 'SELECT')
     AND has_table_privilege('service_role', 'public.message_templates', 'INSERT'), 'templates';
  BEGIN
  INSERT INTO auth.users (id, email) VALUES (ua, 'st336a@example.invalid'), (ub, 'st336b@example.invalid');
  SELECT account_id INTO a FROM profiles WHERE user_id = ua;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a, ua, '971500336001', 'C') RETURNING id INTO c;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a, ua, c) RETURNING id INTO cv;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', ua, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', ua::text, true);
  SET LOCAL ROLE authenticated;
  BEGIN
    UPDATE contacts SET user_id = ub WHERE id = c;
    ASSERT false, 'a session changed whose customer it is';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  UPDATE contacts SET name = 'C2' WHERE id = c;
  -- Who checked is who writes, and not in the future.
  INSERT INTO bank_guest_policies (account_id, bank_code, guests_allowed, dsa_checked_by, dsa_checked_at)
  VALUES (a, 'ST336', true, ub, now());
  BEGIN
    UPDATE bank_guest_policies SET dsa_checked_at = now() + interval '30 days' WHERE bank_code = 'ST336';
    ASSERT false, 'checked in the future';
  EXCEPTION WHEN datetime_field_overflow THEN NULL; END;
  RESET ROLE;
  ASSERT (SELECT dsa_checked_by FROM bank_guest_policies WHERE bank_code = 'ST336') = ua, 'who checked';
  SET LOCAL ROLE authenticated;
  UPDATE bank_guest_policies SET dsa_checked_by = ub WHERE bank_code = 'ST336';
  RESET ROLE;
  ASSERT (SELECT dsa_checked_by FROM bank_guest_policies WHERE bank_code = 'ST336') = ua, 'who checked, changed';
  -- The server and the triggers still move the owner.
  UPDATE contacts SET user_id = ub WHERE id = c;

  -- 4. and 5. (as the definer functions write them)
  n := 0;
  BEGIN
    FOR i IN 1..11 LOOP
      INSERT INTO chat_channels (account_id, kind, name, created_by) VALUES (a, 'deal_room', 'st336' || i, ua) RETURNING id INTO ch;
      INSERT INTO deal_rooms (account_id, channel_id, contact_id, subject, status, created_by) VALUES (a, ch, c, 'R', 'creating', ua);
      n := i;
    END LOOP;
    ASSERT false, 'the 11th room';
  EXCEPTION WHEN raise_exception THEN
    ASSERT SQLERRM LIKE 'You have opened many deal rooms%', SQLERRM;
  END;
  ASSERT n = 10, 'rooms: ' || n;
  INSERT INTO hr_conversations (conversation_id, account_id, inbox, topic) VALUES (cv, a, 'dept', 'other');
  n := 0;
  BEGIN
    FOR i IN 1..21 LOOP
      INSERT INTO hr_stage_history (conversation_id, account_id, event, to_inbox, actor) VALUES (cv, a, 'move', 'dept', ua);
      n := i;
    END LOOP;
    ASSERT false, 'the 21st move';
  EXCEPTION WHEN raise_exception THEN
    ASSERT SQLERRM LIKE 'This chat was moved many times%', SQLERRM;
  END;
  ASSERT n = 20, 'moves: ' || n;
  RAISE EXCEPTION 'st336 rollback';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'st336 rollback' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'server rows two: ok';
END $$;
