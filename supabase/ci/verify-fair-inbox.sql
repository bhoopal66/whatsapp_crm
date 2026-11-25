-- Migration 326: every workspace's turn in the inbound retry queue.
-- One statement; rolled back by the sentinel at its end (the sequence is
-- not, and need not be).
DO $$
DECLARE
  u uuid := '00000000-0000-4000-8000-000000326001';
  u2 uuid := '00000000-0000-4000-8000-000000326002';
  u3 uuid := '00000000-0000-4000-8000-000000326003';
  a uuid; b uuid; c uuid; ca uuid; cb uuid; cc uuid;
  r record; n int; x text;
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (u, 'fq326-a@example.invalid'), (u2, 'fq326-b@example.invalid'), (u3, 'fq326-c@example.invalid');
  SELECT account_id INTO a FROM profiles WHERE user_id = u;
  SELECT account_id INTO b FROM profiles WHERE user_id = u2;
  SELECT account_id INTO c FROM profiles WHERE user_id = u3;
  INSERT INTO whatsapp_config (user_id, account_id, phone_number_id, access_token, provider, status)
  VALUES (u, a, 'fq326-a', 'x', 'openwa', 'connected') RETURNING id INTO ca;
  INSERT INTO whatsapp_config (user_id, account_id, phone_number_id, access_token, provider, status)
  VALUES (u2, b, 'fq326-b', 'x', 'openwa', 'connected') RETURNING id INTO cb;
  INSERT INTO whatsapp_config (user_id, account_id, phone_number_id, access_token, provider, status)
  VALUES (u3, c, 'fq326-c', 'x', 'openwa', 'connected') RETURNING id INTO cc;
  -- Rows another verify file left would be claimed as well.
  UPDATE webhook_inbox SET done_at = now() WHERE done_at IS NULL AND dead_at IS NULL;

  INSERT INTO webhook_inbox (account_id, channel, provider, event_key, kind, payload, received_at)
  SELECT a, ca, 'openwa', 'fq326-s' || i, 'status', '{}', now() - interval '1 day' + make_interval(secs => i)
    FROM generate_series(1, 1000) i;
  INSERT INTO webhook_inbox (account_id, channel, provider, event_key, kind, payload, received_at)
  VALUES (b, cb, 'openwa', 'fq326-b1', 'message', '{"t":"b"}', now());

  -- ---------- 1. Messages before receipts ----------
  PERFORM setval('webhook_inbox_claim_seq', 1);
  SELECT * INTO r FROM webhook_inbox_claim(1);
  ASSERT r.account_id = b AND r.event_key = 'fq326-b1' AND r.attempt = 1 AND r.payload->>'t' = 'b'
     AND r.channel = cb AND r.provider = 'openwa' AND r.kind = 'message',
     'another workspace''s message waits behind 1,000 receipts: ' || coalesce(r.event_key, '(nothing)');
  SELECT count(*), min(k.event_key) INTO n, x FROM webhook_inbox_claim(1) k;
  ASSERT n = 1 AND x = 'fq326-s1', 'the oldest receipt is next: ' || coalesce(x, '(nothing)');

  -- ---------- 2. Receipts among themselves: whoever waited longest ----------
  INSERT INTO webhook_inbox (account_id, channel, provider, event_key, kind, payload, received_at)
  VALUES (b, cb, 'openwa', 'fq326-b2', 'status', '{}', now()), (c, cc, 'openwa', 'fq326-c1', 'status', '{}', now());
  x := '';
  FOR i IN 1..3 LOOP
    SELECT x || k.event_key || ' ' INTO x FROM webhook_inbox_claim(1) k;
  END LOOP;
  ASSERT x = 'fq326-c1 fq326-b2 fq326-s2 ', 'turns of receipts: ' || x;

  -- ---------- 3. Messages among themselves ----------
  -- A's are older; it was served last, so C and B go first, then A, then A.
  INSERT INTO webhook_inbox (account_id, channel, provider, event_key, kind, payload, received_at)
  VALUES (a, ca, 'openwa', 'fq326-m1', 'group_message', '{}', now() - interval '2 days'),
         (a, ca, 'openwa', 'fq326-m2', 'own_send', '{}', now() - interval '1 day'),
         (b, cb, 'openwa', 'fq326-m3', 'message', '{}', now()),
         (c, cc, 'openwa', 'fq326-m4', 'message', '{}', now());
  PERFORM setval('webhook_inbox_claim_seq', 1);
  x := '';
  FOR i IN 1..4 LOOP
    SELECT x || k.event_key || ' ' INTO x FROM webhook_inbox_claim(1) k;
  END LOOP;
  ASSERT x = 'fq326-m4 fq326-m3 fq326-m1 fq326-m2 ', 'turns of messages: ' || x;

  -- ---------- 4. Every tenth call: receipts first ----------
  INSERT INTO webhook_inbox (account_id, channel, provider, event_key, kind, payload, received_at)
  VALUES (b, cb, 'openwa', 'fq326-m5', 'message', '{}', now());
  PERFORM setval('webhook_inbox_claim_seq', 9);
  SELECT * INTO r FROM webhook_inbox_claim(1);
  ASSERT r.event_key = 'fq326-s3', 'receipts wait for good: ' || r.event_key;
  SELECT * INTO r FROM webhook_inbox_claim(1);
  ASSERT r.event_key = 'fq326-m5', 'two turns of receipts in a row: ' || r.event_key;

  -- ---------- 5. Several rows in one call ----------
  INSERT INTO webhook_inbox (account_id, channel, provider, event_key, kind, payload, received_at)
  VALUES (a, ca, 'openwa', 'fq326-m6', 'message', '{}', now() - interval '2 days'),
         (a, ca, 'openwa', 'fq326-m7', 'message', '{}', now() - interval '1 day'),
         (b, cb, 'openwa', 'fq326-m8', 'message', '{}', now());
  PERFORM setval('webhook_inbox_claim_seq', 1);
  SELECT string_agg(k.event_key, ' ' ORDER BY k.o) INTO x
    FROM (SELECT q.event_key, row_number() OVER () AS o FROM webhook_inbox_claim(5) q) k;
  ASSERT x = 'fq326-m6 fq326-m8 fq326-m7 fq326-s4 fq326-s5', 'five at once: ' || x;
  SELECT count(*) INTO n FROM webhook_inbox_claim(500);
  ASSERT n = 50, 'at most 50 a call: ' || n;

  -- ---------- 6. Not due, leased and spent rows stay out ----------
  DELETE FROM webhook_inbox WHERE account_id IN (a, b, c);
  INSERT INTO webhook_inbox (account_id, channel, provider, event_key, kind, payload, attempts, next_attempt_at, claimed_at, done_at, dead_at)
  VALUES (a, ca, 'openwa', 'fq326-n1', 'message', '{}', 1, now() + interval '1 minute', NULL, NULL, NULL),
         (a, ca, 'openwa', 'fq326-n2', 'message', '{}', 1, now(), now() - interval '4 minutes', NULL, NULL),
         (a, ca, 'openwa', 'fq326-n3', 'message', '{}', 8, now(), NULL, NULL, NULL),
         (a, ca, 'openwa', 'fq326-n4', 'message', '{}', 1, now(), NULL, now(), NULL),
         (a, ca, 'openwa', 'fq326-n5', 'status', '{}', 1, now(), NULL, NULL, now()),
         (a, ca, 'openwa', 'fq326-n6', 'message', '{}', 1, now(), now() - interval '6 minutes', NULL, NULL);
  SELECT string_agg(k.event_key, ' ') INTO x FROM webhook_inbox_claim(50) k;
  ASSERT x = 'fq326-n6', 'due rows: ' || coalesce(x, '(nothing)');

  -- ---------- 7. Nobody but the function ----------
  ASSERT (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class
           WHERE oid = 'public.webhook_inbox_turns'::regclass), 'rls is not forced';
  ASSERT NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'webhook_inbox_turns'), 'a policy';
  FOREACH x IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    ASSERT NOT has_table_privilege(x, 'public.webhook_inbox_turns', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE'), 'table grant ' || x;
    ASSERT NOT has_sequence_privilege(x, 'public.webhook_inbox_claim_seq', 'USAGE,SELECT,UPDATE'), 'sequence grant ' || x;
    ASSERT has_function_privilege(x, 'public.webhook_inbox_claim(integer)', 'EXECUTE') = (x = 'service_role'), 'claim grant ' || x;
  END LOOP;
  ASSERT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.webhook_inbox_turns'::regclass
                   AND contype = 'f' AND confdeltype = 'c'), 'a deleted workspace keeps its turn';

  RAISE EXCEPTION 'fq326 rollback';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'fq326 rollback' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'fair inbox: ok';
END $$;
