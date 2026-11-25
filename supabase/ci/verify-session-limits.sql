-- Migration 334: what one signed-in person can set off in a short time is
-- bounded. One statement; rolled back by the sentinel at its end.
DO $$
DECLARE
  ua uuid := '00000000-0000-4000-8000-000000334001';
  ub uuid := '00000000-0000-4000-8000-000000334002';
  a uuid; c uuid; cv uuid; m uuid; ch uuid; r text; n integer; t timestamptz; msg1 uuid; msg2 uuid;
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES (ua, 'sl334a@example.invalid'), (ub, 'sl334b@example.invalid');
  SELECT account_id INTO a FROM profiles WHERE user_id = ua;
  DELETE FROM profiles WHERE user_id = ub;
  INSERT INTO profiles (user_id, account_id, account_role, full_name, email, is_active)
  VALUES (ub, a, 'agent', 'B', 'sl334b@example.invalid', true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', ua, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', ua::text, true);

  -- 1. A task handed over and back again and again: 200 bells, not 600.
  SET LOCAL ROLE authenticated;
  INSERT INTO tasks (account_id, created_by, title, kind, source, assigned_to)
  SELECT a, ua, 'T' || g, 'manual', 'manual', ub FROM generate_series(1, 300) g;
  UPDATE tasks SET assigned_to = ua WHERE created_by = ua;
  UPDATE tasks SET assigned_to = ub WHERE created_by = ua;
  RESET ROLE;
  SELECT count(*) INTO n FROM notifications WHERE user_id = ub AND type = 'task_assigned';
  ASSERT n = 200, 'task bells: ' || n;
  ASSERT (SELECT count(*) FROM tasks WHERE assigned_to = ub) = 300, 'the tasks themselves are written';
  -- An invitation rings once a minute per meeting.
  INSERT INTO meetings (account_id, host_user_id, title) VALUES (a, ua, 'M') RETURNING id INTO m;
  FOR i IN 1..5 LOOP
    INSERT INTO meeting_invitees (meeting_id, account_id, user_id) VALUES (m, a, ub);
    DELETE FROM meeting_invitees WHERE meeting_id = m AND user_id = ub;
  END LOOP;
  SELECT count(*) INTO n FROM notifications WHERE user_id = ub AND type = 'meeting_invite';
  ASSERT n = 1, 'invitation bells: ' || n;
  -- A job's bells are not counted.
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  INSERT INTO notifications (account_id, user_id, type, title)
  SELECT a, ub, 'response_target_missed', 'x' FROM generate_series(1, 250);
  SELECT count(*) INTO n FROM notifications WHERE user_id = ub AND type = 'response_target_missed';
  ASSERT n = 250, 'a job is bounded: ' || n;

  -- 2. Refusals.
  INSERT INTO contacts (account_id, user_id, phone) VALUES (a, ua, '971500334001') RETURNING id INTO c;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a, ua, c) RETURNING id INTO cv;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', ua, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', ua::text, true);
  SET LOCAL ROLE authenticated;
  FOR i IN 1..130 LOOP
    PERFORM team_activity_record_block(cv, NULL, 'jev_cold_pitch', '{"p": 0.91234567}');
  END LOOP;
  BEGIN
    PERFORM team_activity_record_block(cv, NULL, 'jev_cold_pitch', '{"p": 7}');
    ASSERT false, 'a probability of 7';
  EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  RESET ROLE;
  SELECT count(*) INTO n FROM team_activity_blocks WHERE user_id = ua;
  ASSERT n = 120, 'refusals: ' || n;
  ASSERT (SELECT detail FROM team_activity_blocks WHERE user_id = ua LIMIT 1) = '{"p": 0.9123}', 'the detail';

  -- 3. Nobody gives an unlock back by hand; the app does, once the send failed.
  ASSERT NOT has_function_privilege('authenticated', 'public.team_activity_release_unlock(uuid)', 'EXECUTE')
     AND NOT has_function_privilege('authenticated', 'public.team_activity_return_unlock(uuid, uuid, uuid)', 'EXECUTE')
     AND has_function_privilege('service_role', 'public.team_activity_return_unlock(uuid, uuid, uuid)', 'EXECUTE'),
    'who gives an unlock back';
  INSERT INTO team_activity_unlocks (account_id, requester_id, conversation_id, rule, reason, status, used_at, expires_at)
  VALUES (a, ua, cv, 'chase', 'a reason', 'used', now(), now() + interval '1 hour');
  ASSERT NOT team_activity_return_unlock(a, ub, cv), 'another person''s';
  ASSERT team_activity_return_unlock(a, ua, cv), 'not given back';
  ASSERT (SELECT status FROM team_activity_unlocks WHERE requester_id = ua) = 'approved', 'the row';
  ASSERT NOT team_activity_return_unlock(a, ua, cv), 'twice';

  -- 4. An infinite end answers at once.
  t := clock_timestamp();
  ASSERT response_business_minutes(NULL, 'UTC', '2020-01-01', 'infinity') = 0, 'infinity';
  ASSERT clock_timestamp() - t < interval '2 seconds', 'infinity took long';
  ASSERT response_business_minutes(NULL, 'Asia/Dubai', now() - interval '40 days', now()) > 0, 'a real span';

  -- 5. Team chat: a file belongs to one message; a person posts 120 a minute.
  INSERT INTO chat_channels (account_id, kind, name, created_by) VALUES (a, 'team', 'sl334', ua) RETURNING id INTO ch;
  n := 0;
  BEGIN
    FOR i IN 1..121 LOOP
      INSERT INTO internal_messages (channel_id, account_id, author_kind, author_id, body)
      VALUES (ch, a, 'user', ua, 'm' || i);
      n := i;
    END LOOP;
    ASSERT false, 'the 121st message';
  EXCEPTION WHEN raise_exception THEN
    ASSERT SQLERRM LIKE 'You are posting too fast%', SQLERRM;
  END;
  ASSERT n = 120, 'messages before the limit: ' || n;
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  INSERT INTO internal_messages (channel_id, account_id, author_kind, author_id, body)
  VALUES (ch, a, 'user', ua, 'one') RETURNING id INTO msg1;
  INSERT INTO internal_messages (channel_id, account_id, author_kind, author_id, body)
  VALUES (ch, a, 'user', ua, 'two') RETURNING id INTO msg2;
  INSERT INTO message_attachments (message_id, storage_path, name, mime, bytes) VALUES (msg1, 'sl334/a.pdf', 'a', 'application/pdf', 1);
  BEGIN
    INSERT INTO message_attachments (message_id, storage_path, name, mime, bytes) VALUES (msg2, 'sl334/a.pdf', 'a', 'application/pdf', 1);
    ASSERT false, 'one file in two messages';
  EXCEPTION WHEN unique_violation THEN NULL; END;
  RAISE EXCEPTION 'sl334 rollback';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'sl334 rollback' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'session limits: ok';
END $$;
