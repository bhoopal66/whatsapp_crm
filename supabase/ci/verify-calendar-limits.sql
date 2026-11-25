-- Migration 324: what a calendar row may ask of the app.
-- One statement; rolled back by the sentinel at its end.
DO $$
DECLARE
  u uuid := '00000000-0000-4000-8000-000000324001';
  u2 uuid := '00000000-0000-4000-8000-000000324002';
  a uuid; e uuid; n int; r text; v_exp timestamptz;
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES (u, 'cal324-a@example.invalid'), (u2, 'cal324-b@example.invalid');
  SELECT account_id INTO a FROM profiles WHERE user_id = u;
  UPDATE profiles SET account_id = a, account_role = 'viewer' WHERE user_id = u2;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u2, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', u2::text, true);
  SET LOCAL ROLE authenticated;

  -- ---------- 1. Rules ----------
  FOREACH r IN ARRAY ARRAY['FREQ=HOURLY;BYHOUR=24', 'FREQ=SECONDLY;BYSECOND=99', 'FREQ=DAILY;BYHOUR=0,1',
                           'FREQ=MINUTELY', 'FREQ=DAILY;BYWEEKNO=60', 'FREQ=DAILY;COUNT=', 'FREQ=DAILY;X=1'] LOOP
    BEGIN
      INSERT INTO calendar_events (account_id, created_by, title, start_at, end_at, time_zone, rrule)
      VALUES (a, u2, 'x', now(), now() + interval '1 hour', 'UTC', r);
      ASSERT false, 'a rule the app does not make is stored: ' || r;
    EXCEPTION WHEN check_violation THEN NULL; END;
  END LOOP;
  FOREACH r IN ARRAY ARRAY['FREQ=DAILY', 'FREQ=WEEKLY;BYDAY=MO,TU;INTERVAL=2;UNTIL=20270101T000000Z',
                           'FREQ=MONTHLY;BYDAY=-1FR;BYSETPOS=1', 'FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29;COUNT=4;WKST=MO'] LOOP
    INSERT INTO calendar_events (account_id, created_by, title, start_at, end_at, time_zone, rrule)
    VALUES (a, u2, 'x', now(), now() + interval '1 hour', 'UTC', r);
  END LOOP;

  -- ---------- 2. How many ----------
  FOR i IN 1..296 LOOP
    INSERT INTO calendar_events (account_id, created_by, title, start_at, end_at, time_zone, rrule)
    VALUES (a, u2, 'x', now(), now() + interval '1 hour', 'UTC', 'FREQ=DAILY');
  END LOOP;
  BEGIN
    INSERT INTO calendar_events (account_id, created_by, title, start_at, end_at, time_zone, rrule)
    VALUES (a, u2, 'x', now(), now() + interval '1 hour', 'UTC', 'FREQ=DAILY');
    ASSERT false, 'a person has no limit of series';
  EXCEPTION WHEN check_violation THEN NULL; END;
  INSERT INTO calendar_events (account_id, created_by, title, start_at, end_at, time_zone)
  VALUES (a, u2, 'one-off', now(), now() + interval '1 hour', 'UTC');
  BEGIN
    INSERT INTO calendar_events (account_id, created_by, title, start_at, end_at, time_zone, exdates)
    VALUES (a, u2, 'x', now(), now() + interval '1 hour', 'UTC', array_fill(now(), ARRAY[1001]));
    ASSERT false, 'cancelled dates have no limit';
  EXCEPTION WHEN check_violation THEN NULL; END;

  -- ---------- 3. Cancelling ----------
  SELECT id, updated_at INTO e, v_exp FROM calendar_events WHERE created_by = u2 AND rrule = 'FREQ=DAILY' LIMIT 1;
  BEGIN
    PERFORM calendar_cancel_occurrence(e, v_exp, 'infinity');
    ASSERT false, 'an endless moment is a date';
  EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  BEGIN
    PERFORM calendar_cancel_occurrence(e, v_exp, now() - interval '3 years');
    ASSERT false, 'a date before the series is cancelled';
  EXCEPTION WHEN invalid_parameter_value THEN NULL; END;
  n := 0;
  BEGIN
    FOR i IN 1..70 LOOP
      SELECT updated_at INTO v_exp FROM calendar_events WHERE id = e;
      PERFORM calendar_cancel_occurrence(e, v_exp, now() + make_interval(days => i));
      n := n + 1;
    END LOOP;
  EXCEPTION WHEN program_limit_exceeded THEN NULL; END;
  ASSERT n = 60, 'cancelled in an hour: ' || n;
  RESET ROLE;

  RAISE EXCEPTION 'cal324 rollback';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'cal324 rollback' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'calendar limits: ok';
END $$;
