-- Migration 333: every workspace's turn in the outbound webhooks, and their limits.
-- One statement; rolled back by the sentinel at its end (the sequence is
-- not, and need not be).
DO $$
DECLARE
  u uuid := '00000000-0000-4000-8000-000000333001';
  u2 uuid := '00000000-0000-4000-8000-000000333002';
  u3 uuid := '00000000-0000-4000-8000-000000333003';
  a uuid; b uuid; c uuid; ct uuid; e uuid;
  n int; m int; x text; d0 bigint; d1 bigint; t timestamptz;
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (u, 'fw333-a@example.invalid'), (u2, 'fw333-b@example.invalid'), (u3, 'fw333-c@example.invalid');
  SELECT account_id INTO a FROM profiles WHERE user_id = u;
  SELECT account_id INTO b FROM profiles WHERE user_id = u2;
  SELECT account_id INTO c FROM profiles WHERE user_id = u3;
  -- Rows another verify file left would be claimed as well.
  UPDATE webhook_event_outbox SET delivered_at = now() WHERE delivered_at IS NULL;

  -- ---------- 1. Turns ----------
  INSERT INTO webhook_event_outbox (account_id, event, payload)
  SELECT a, 'case.stage_changed', jsonb_build_object('k', 'a' || i) FROM generate_series(1, 4000) i;
  INSERT INTO webhook_event_outbox (account_id, event, payload) VALUES (b, 'case.stage_changed', '{"k":"b1"}');
  SELECT string_agg(k.payload ->> 'k', ' '), min(k.attempts), count(k.delivered_at) INTO x, n, m
    FROM webhook_outbox_claim(10) k;
  ASSERT x LIKE '% b1 %' OR x LIKE 'b1 %', 'another workspace''s event waits behind 4,000: ' || x;
  ASSERT n = 1 AND m = 10, 'a claimed row is marked delivered, and a lone backlog fills the batch: ' || n || ' ' || m;
  ASSERT (SELECT count(*) FROM webhook_outbox_claim(10) k WHERE k.payload ->> 'k' = 'b1') = 0, 'handed out twice';

  -- Served longest ago first, also when the limit is below the number of workspaces.
  INSERT INTO webhook_event_outbox (account_id, event, payload)
  VALUES (b, 'case.stage_changed', '{"k":"b2"}'), (c, 'case.stage_changed', '{"k":"c1"}'), (c, 'case.stage_changed', '{"k":"c2"}');
  x := '';
  FOR i IN 1..4 LOOP
    SELECT x || (k.payload ->> 'k') || ' ' INTO x FROM webhook_outbox_claim_turns(1, 2, '{}') k;
  END LOOP;
  ASSERT x = 'c1 b2 a20 c2 ', 'turns: ' || x;

  -- Per account, and the ones still being sent.
  INSERT INTO webhook_event_outbox (account_id, event, payload) VALUES (b, 'case.stage_changed', '{"k":"b3"}');
  SELECT count(*) FILTER (WHERE k.account_id = a), count(*) INTO n, m FROM webhook_outbox_claim_turns(10, 2, '{}') k;
  ASSERT n = 2 AND m = 3, 'at most two of one workspace: ' || n || ' of ' || m;
  SELECT count(*) INTO n FROM webhook_outbox_claim_turns(10, 2, ARRAY[a]);
  ASSERT n = 0, 'a skipped workspace was served: ' || n;
  SELECT k.id::text INTO x FROM webhook_outbox_claim_turns(1, 2, '{}') k;
  ASSERT webhook_outbox_release(x::bigint), 'given back';
  ASSERT (SELECT k.id::text FROM webhook_outbox_claim_turns(1, 2, '{}') k) = x, 'a row given back is next of its workspace';

  -- ---------- 2. Endpoints ----------
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', u::text, true);
  SET LOCAL ROLE authenticated;
  FOR i IN 1..20 LOOP
    INSERT INTO webhook_endpoints (account_id, created_by, url, secret, events, is_active)
    VALUES (a, u, 'https://fw333.example.invalid/' || i, 's', ARRAY['contact.opted_out'], i = 1);
  END LOOP;
  BEGIN
    INSERT INTO webhook_endpoints (account_id, created_by, url, secret, events)
    VALUES (a, u, 'https://fw333.example.invalid/21', 's', ARRAY['contact.opted_out']);
    ASSERT false, 'a session made a 21st endpoint';
  EXCEPTION WHEN program_limit_exceeded THEN NULL; END;
  SELECT id INTO e FROM webhook_endpoints WHERE account_id = a ORDER BY url LIMIT 1;
  -- 368: a session may only switch an endpoint off; its url and events
  -- are the v1 API's (service role).
  FOREACH x IN ARRAY ARRAY['url = ''https://fw333.example.invalid/session''', 'events = ARRAY[''case.file_ready'']'] LOOP
    BEGIN
      EXECUTE format('UPDATE webhook_endpoints SET %s WHERE id = %L', x, e);
      ASSERT false, 'a session set ' || left(x, 60);
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  END LOOP;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  SET LOCAL ROLE service_role;
  FOREACH x IN ARRAY ARRAY[
    'url = ''http://fw333.example.invalid/''', 'url = ''https://''', 'url = ''https://a b/''',
    format('url = %L', 'https://fw333.example.invalid/' || repeat('x', 2048)),
    'events = ARRAY[''nope'']', 'events = ARRAY[NULL::text]'] LOOP
    BEGIN
      EXECUTE format('UPDATE webhook_endpoints SET %s WHERE id = %L', x, e);
      ASSERT false, 'the API set ' || left(x, 60);
    EXCEPTION WHEN check_violation THEN NULL; END;
  END LOOP;
  UPDATE webhook_endpoints SET is_active = true, url = 'https://fw333.example.invalid/ok', events = ARRAY['contact.opted_out', 'case.file_ready'] WHERE id = e;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', u::text, true);
  FOREACH x IN ARRAY ARRAY['http://fw333.example.invalid/', 'ftp://x/', repeat('h', 3000)] LOOP
    BEGIN
      INSERT INTO webhook_endpoints (account_id, url, secret) VALUES (b, x, 's');
      ASSERT false, 'made with ' || left(x, 40);
    EXCEPTION WHEN check_violation THEN NULL; END;
  END LOOP;
  BEGIN
    INSERT INTO webhook_endpoints (account_id, url, secret, events) VALUES (b, 'https://x.invalid/', 's', ARRAY['message.received', 'nope']);
    ASSERT false, 'an unknown event';
  EXCEPTION WHEN check_violation THEN NULL; END;
  BEGIN  -- every writer
    INSERT INTO webhook_endpoints (account_id, url, secret) VALUES (a, 'https://x.invalid/', 's');
    ASSERT false, 'a 21st endpoint';
  EXCEPTION WHEN program_limit_exceeded THEN NULL; END;
  -- An account above the cap keeps what it has, and may switch it off.
  ALTER TABLE webhook_endpoints DISABLE TRIGGER webhook_endpoints_limits;
  INSERT INTO webhook_endpoints (account_id, url, secret) SELECT a, 'http://old.invalid/' || i, 's' FROM generate_series(1, 5) i;
  ALTER TABLE webhook_endpoints ENABLE TRIGGER webhook_endpoints_limits;
  UPDATE webhook_endpoints SET is_active = false, failure_count = 1 WHERE url LIKE 'http://old.invalid/%';
  GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 5, 'an old endpoint cannot be switched off: ' || n;
  ASSERT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.webhook_endpoints_limits()'::regprocedure
                   AND prosrc LIKE '%pg_advisory_xact_lock%'), 'parallel inserts pass the cap';

  -- ---------- 3. Enqueue ----------
  DELETE FROM webhook_event_outbox WHERE account_id IN (a, b, c);
  INSERT INTO contacts (user_id, account_id, phone, name)
  SELECT u, a, '97150333' || lpad(i::text, 4, '0'), 'fw333' FROM generate_series(1, 300) i;
  SELECT id INTO ct FROM contacts WHERE account_id = a AND name = 'fw333' ORDER BY phone LIMIT 1;
  FOR i IN 1..3 LOOP
    UPDATE contacts SET opted_out_at = now() WHERE account_id = a AND name = 'fw333';
    UPDATE contacts SET opted_out_at = NULL WHERE account_id = a AND name = 'fw333';
  END LOOP;
  SELECT count(*) INTO n FROM webhook_event_outbox WHERE account_id = a;
  ASSERT n = 300, 'one opt-out per contact: ' || n;
  -- Delivered a moment ago: none. Delivered, and longer ago: one.
  UPDATE webhook_event_outbox SET delivered_at = now() WHERE account_id = a;
  UPDATE contacts SET opted_out_at = now() WHERE id = ct;
  ASSERT (SELECT count(*) FROM webhook_event_outbox WHERE account_id = a AND delivered_at IS NULL) = 0, 'a second one within the minute';
  UPDATE webhook_event_outbox SET created_at = now() - interval '2 minutes' WHERE account_id = a;
  UPDATE contacts SET opted_out_at = NULL WHERE id = ct;
  UPDATE contacts SET opted_out_at = now() WHERE id = ct;
  ASSERT (SELECT count(*) FROM webhook_event_outbox WHERE account_id = a AND delivered_at IS NULL
             AND payload ->> 'contact_id' = ct::text AND payload ->> 'phone' IS NOT NULL) = 1, 'a later opt-out is lost';

  -- The cap: 20,000, and no writer fails.
  INSERT INTO webhook_event_outbox (account_id, event, payload) SELECT a, 'case.stage_changed', '{}' FROM generate_series(1, 20000);
  PERFORM set_config('wacrm.webhook_room', '', true);
  SELECT CASE WHEN is_called THEN last_value ELSE 0 END INTO d0 FROM webhook_outbox_dropped_seq;
  UPDATE contacts SET opted_out_at = NULL WHERE account_id = a AND name = 'fw333';
  UPDATE webhook_event_outbox SET delivered_at = now(), created_at = now() - interval '2 minutes' WHERE account_id = a AND event = 'contact.opted_out';
  t := clock_timestamp();
  UPDATE contacts SET opted_out_at = now() WHERE account_id = a AND name = 'fw333';
  GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 300, 'a writer was refused: ' || n;
  SELECT count(*) INTO n FROM webhook_event_outbox WHERE account_id = a AND delivered_at IS NULL;
  ASSERT n = 20000, 'rows past the cap: ' || n;
  SELECT last_value INTO d1 FROM webhook_outbox_dropped_seq;
  ASSERT d1 - d0 = 300, 'dropped and not counted: ' || (d1 - d0);
  RAISE NOTICE 'full: 300 opt-outs in %', clock_timestamp() - t;
  -- The next count sees the room again; another account has its own.
  DELETE FROM webhook_event_outbox WHERE account_id = a AND event = 'case.stage_changed';
  UPDATE contacts SET opted_out_at = NULL WHERE account_id = a AND name = 'fw333';
  UPDATE contacts SET opted_out_at = now() WHERE account_id = a AND name = 'fw333';
  SELECT count(*) INTO n FROM webhook_event_outbox WHERE account_id = a AND delivered_at IS NULL;
  ASSERT n > 100, 'full for good: ' || n;
  INSERT INTO webhook_endpoints (account_id, url, secret, events) VALUES (b, 'https://x.invalid/', 's', ARRAY['case.file_ready']);
  ASSERT webhook_enqueue(b, 'case.file_ready', '{}') AND webhook_enqueue(a, 'case.file_ready', '{}')
     AND NOT webhook_enqueue(b, 'case.stage_changed', '{}'), 'enqueue';

  -- ---------- 4. Nobody but the functions ----------
  ASSERT (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class
           WHERE oid = 'public.webhook_outbox_turns'::regclass), 'rls is not forced';
  ASSERT NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'webhook_outbox_turns'), 'a policy';
  FOREACH x IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    ASSERT NOT has_table_privilege(x, 'public.webhook_outbox_turns', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE'), 'table grant ' || x;
    ASSERT NOT has_sequence_privilege(x, 'public.webhook_outbox_dropped_seq', 'USAGE,UPDATE'), 'sequence grant ' || x;
    ASSERT has_function_privilege(x, 'public.webhook_outbox_claim(integer)', 'EXECUTE') = (x = 'service_role'), 'claim grant ' || x;
    ASSERT has_function_privilege(x, 'public.webhook_outbox_claim_turns(integer,integer,uuid[])', 'EXECUTE') = (x = 'service_role'), 'turns grant ' || x;
    ASSERT NOT has_function_privilege(x, 'public.webhook_enqueue(uuid,text,jsonb)', 'EXECUTE') OR x = 'service_role', 'enqueue grant ' || x;
  END LOOP;

  RAISE EXCEPTION 'fw333 rollback';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'fw333 rollback' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'fair webhooks: ok';
END $$;
