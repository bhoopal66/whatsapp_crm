-- Migration 371: interview times (365) neither count toward nor are refused
-- by 336's 20-moves-an-hour cap; moves still are. One statement; rolled back
-- by the sentinel at its end.
DO $$
DECLARE
  ua uuid := '00000000-0000-4000-8000-000000371001';
  a uuid; c uuid; cv uuid; n integer;
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES (ua, 'hir371a@example.invalid');
  SELECT account_id INTO a FROM profiles WHERE user_id = ua;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a, ua, '971500371001', 'C') RETURNING id INTO c;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a, ua, c) RETURNING id INTO cv;
  INSERT INTO hr_conversations (conversation_id, account_id, inbox, topic) VALUES (cv, a, 'dept', 'other');
  PERFORM set_config('request.jwt.claims', json_build_object('sub', ua, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', ua::text, true);

  -- 25 interview times in the hour: none refused.
  FOR i IN 1..25 LOOP
    INSERT INTO hr_stage_history (conversation_id, account_id, event, to_inbox, actor) VALUES (cv, a, 'interview', 'dept', ua);
  END LOOP;

  -- They did not use up the cap: 20 moves still go through, the 21st not.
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
  ASSERT n = 20, 'moves after 25 interview times: ' || n;

  -- And an interview time still goes in once the moves are capped.
  INSERT INTO hr_stage_history (conversation_id, account_id, event, to_inbox, actor) VALUES (cv, a, 'interview', 'dept', ua);

  ASSERT NOT has_function_privilege('authenticated', 'public.hr_stage_history_rate()', 'EXECUTE'), 'grant';
  RAISE EXCEPTION 'hir371 rollback';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'hir371 rollback' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'hr interview rate: ok';
END $$;
