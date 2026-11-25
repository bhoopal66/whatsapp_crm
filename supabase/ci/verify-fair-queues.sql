-- Migration 331: queues every workspace shares are not held up by one.
-- One statement; rolled back by the sentinel at its end.
DO $$
DECLARE
  u uuid := '00000000-0000-4000-8000-000000331001';
  u2 uuid := '00000000-0000-4000-8000-000000331002';
  a uuid; b uuid; c uuid; d uuid; k uuid; q uuid; n int; x text; t timestamptz;
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (u, 'fq331-a@example.invalid'), (u2, 'fq331-b@example.invalid');
  SELECT account_id INTO a FROM profiles WHERE user_id = u;
  SELECT account_id INTO b FROM profiles WHERE user_id = u2;
  INSERT INTO contacts (user_id, account_id, phone, name) VALUES (u, a, '+971500331001', 'fq331') RETURNING id INTO k;

  -- ---------- 1. What a session writes of a campaign ----------
  PERFORM set_config('request.jwt.claim.sub', u::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  -- The wizard's own writes.
  INSERT INTO broadcasts (user_id, account_id, name, template_name, template_language, template_variables,
                          audience_filter, header_media_url, quiet_hours, follow_up_flow_id, scheduled_at,
                          status, total_recipients, skip_recent_days)
  VALUES (u, a, 'fq331', 't', 'en_US', '{}', '{"type":"all"}', NULL, NULL, NULL, now(), 'scheduled', 1, 3)
  RETURNING id INTO c;
  INSERT INTO broadcast_recipients (broadcast_id, contact_id, template_params) VALUES (c, k, '[]');
  SELECT status INTO x FROM broadcast_recipients WHERE broadcast_id = c;
  ASSERT x = 'pending', 'a new recipient: ' || x;
  SELECT sent_count + delivered_count + read_count + replied_count + failed_count INTO n FROM broadcasts WHERE id = c;
  ASSERT n = 0, 'the counters of a new campaign';
  INSERT INTO broadcasts (user_id, account_id, name, template_name, status, total_recipients)
  VALUES (u, a, 'fq331 draft', 't', 'draft', 0) RETURNING id INTO d;
  UPDATE broadcasts SET name = 'fq331 d2', template_name = 't2', template_language = 'ar', template_variables = '{}',
         audience_filter = '{}', header_media_url = NULL, quiet_hours = NULL, follow_up_flow_id = NULL
   WHERE id = d AND status = 'draft';
  ASSERT FOUND, 'a draft is saved';
  -- And nothing more.
  FOREACH x IN ARRAY ARRAY[
    format('INSERT INTO broadcasts (user_id, account_id, name, template_name, delivery_locked_at) VALUES (%L, %L, ''x'', ''t'', ''2099-01-01'')', u, a),
    format('INSERT INTO broadcasts (user_id, account_id, name, template_name, updated_at) VALUES (%L, %L, ''x'', ''t'', ''2000-01-01'')', u, a),
    format('INSERT INTO broadcasts (user_id, account_id, name, template_name, sent_count) VALUES (%L, %L, ''x'', ''t'', 5)', u, a),
    format('UPDATE broadcasts SET delivery_locked_at = ''2099-01-01'' WHERE id = %L', c),
    format('UPDATE broadcasts SET status = ''sending'' WHERE id = %L', c),
    format('UPDATE broadcasts SET scheduled_at = now() WHERE id = %L', c),
    format('UPDATE broadcasts SET failed_count = 1 WHERE id = %L', c),
    format('UPDATE broadcasts SET updated_at = ''2000-01-01'' WHERE id = %L', c),
    format('UPDATE broadcasts SET account_id = %L WHERE id = %L', b, c),
    format('INSERT INTO broadcast_recipients (broadcast_id, contact_id, status) VALUES (%L, %L, ''sent'')', c, k),
    format('INSERT INTO broadcast_recipients (broadcast_id, contact_id, sent_at) VALUES (%L, %L, now())', c, k),
    format('UPDATE broadcast_recipients SET status = ''sent'' WHERE broadcast_id = %L', c),
    format('UPDATE broadcast_recipients SET error_message = ''x'' WHERE broadcast_id = %L', c),
    format('DELETE FROM broadcast_recipients WHERE broadcast_id = %L', c)
  ] LOOP
    BEGIN
      EXECUTE x;
      RAISE EXCEPTION 'a session may: %', x USING ERRCODE = 'assert_failure';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;

  -- ---------- 2. Stop: an admin of that workspace ----------
  PERFORM set_config('request.jwt.claim.sub', u2::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u2, 'role', 'authenticated')::text, true);
  BEGIN
    PERFORM broadcast_stop(c);
    RAISE EXCEPTION 'a stranger stops a campaign' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN no_data_found THEN NULL;
  END;
  RESET ROLE;
  UPDATE profiles SET account_role = 'agent' WHERE user_id = u2 AND account_id = b;
  UPDATE broadcasts SET account_id = b WHERE id = c;
  SET LOCAL ROLE authenticated;
  BEGIN
    PERFORM broadcast_stop(c);
    RAISE EXCEPTION 'an agent stops a campaign' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  RESET ROLE;
  UPDATE broadcasts SET account_id = a WHERE id = c;
  PERFORM set_config('request.jwt.claim.sub', u::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  ASSERT broadcast_stop(c) = '{"sent": 0, "remaining": 1}'::jsonb, 'stop answers the counts';
  SELECT status INTO x FROM broadcasts WHERE id = c;
  ASSERT x = 'stopped', 'stopped: ' || x;
  BEGIN
    PERFORM broadcast_stop(c);
    RAISE EXCEPTION 'stopped twice' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL;
  END;
  -- Deleting stays a session's write, and takes the recipients along.
  DELETE FROM broadcasts WHERE id IN (c, d);
  RESET ROLE;
  SELECT count(*) INTO n FROM broadcasts WHERE id IN (c, d);
  ASSERT n = 0, 'an admin deletes a campaign';
  ASSERT NOT has_function_privilege('anon', 'public.broadcast_stop(uuid)', 'EXECUTE'), 'anon stop';

  -- ---------- 3. The zone ----------
  PERFORM set_config('request.jwt.claim.sub', u::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
  FOREACH x IN ARRAY ARRAY['Factory', 'posixrules', 'localtime', 'posix/Asia/Dubai', 'right/UTC', 'Nowhere/City'] LOOP
    BEGIN
      PERFORM hr_automsg_settings_set(NULL, NULL, NULL, x, NULL, NULL);
      RAISE EXCEPTION 'zone %', x USING ERRCODE = 'assert_failure';
    EXCEPTION WHEN assert_failure THEN RAISE;
      WHEN OTHERS THEN ASSERT SQLERRM LIKE '%time zone%', x || ': ' || SQLERRM;
    END;
  END LOOP;
  FOREACH x IN ARRAY ARRAY['UTC', 'Etc/GMT+4', 'America/Argentina/Buenos_Aires', 'America/Port-au-Prince', 'Asia/Dubai'] LOOP
    PERFORM hr_automsg_settings_set(NULL, NULL, NULL, x, NULL, NULL);
  END LOOP;

  -- ---------- Queues: rows without their parents ----------
  SET LOCAL session_replication_role = replica;

  -- ---------- 4. HR automated messages ----------
  UPDATE hr_automsg_outbox SET status = 'cancelled' WHERE status IN ('queued', 'held', 'failed');
  INSERT INTO hr_automsg_outbox (account_id, conversation_id, contact_id, trigger, template_kind, dedupe_key, status, channel, created_at)
  SELECT a, gen_random_uuid(), gen_random_uuid(), 'cv_received', 'cv_ack', 'fq331-a' || i, 'queued', 'whatsapp', now() - interval '1 hour'
    FROM generate_series(1, 1000) i;
  INSERT INTO hr_automsg_outbox (account_id, conversation_id, contact_id, trigger, template_kind, dedupe_key, status, channel, created_at)
  VALUES (b, gen_random_uuid(), gen_random_uuid(), 'cv_received', 'cv_ack', 'fq331-b', 'queued', 'whatsapp', now());
  ASSERT EXISTS (SELECT 1 FROM hr_automsg_due_page(100, NULL, '{}') p WHERE p.dedupe_key = 'fq331-b'),
         'hr: another workspace waits behind 1,000 rows';

  -- ---------- 5. Satisfaction questions ----------
  -- 12:00 in Dubai. A's rows wait for 20:00; B's one is reached (and goes,
  -- as its case is not due).
  t := (date_trunc('day', now() AT TIME ZONE 'Asia/Dubai') + interval '12 hours') AT TIME ZONE 'Asia/Dubai';
  UPDATE case_csat_requests SET status = 'cancelled' WHERE status IN ('queued', 'held');
  INSERT INTO case_csat_settings (account_id, enabled, ask_on_submitted, send_start_hour, send_end_hour)
  VALUES (a, true, true, 20, 21), (b, true, true, 9, 20)
  ON CONFLICT (account_id) DO UPDATE SET enabled = true, ask_on_submitted = true,
    send_start_hour = EXCLUDED.send_start_hour, send_end_hour = EXCLUDED.send_end_hour;
  INSERT INTO case_csat_requests (account_id, case_id, trigger, stage, status, created_at)
  SELECT a, gen_random_uuid(), 'submitted', 'submitted', 'queued', t - interval '1 day' FROM generate_series(1, 600);
  INSERT INTO case_csat_requests (account_id, case_id, trigger, stage, status, created_at)
  VALUES (b, gen_random_uuid(), 'submitted', 'submitted', 'queued', t) RETURNING id INTO q;
  PERFORM count(*) FROM case_csat_claim(t, 5);
  SELECT status_reason INTO x FROM case_csat_requests WHERE id = q;
  ASSERT x = 'case_changed', 'csat: another workspace waits behind 600 rows: ' || coalesce(x, '(not reached)');
  SELECT count(*) INTO n FROM case_csat_requests WHERE account_id = a AND status = 'queued';
  ASSERT n = 600, 'csat: the rows of A still wait: ' || n;

  -- ---------- 6. Document reminders ----------
  UPDATE desk_digest_outbox SET status = 'cancelled' WHERE status = 'queued';
  INSERT INTO desk_digest_outbox (account_id, customer_id, contact_id, conversation_id, local_day, app_number, summary, pending, created_at)
  SELECT a, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), desk_today(t), 'fq331', 's', 1, t - interval '3 hours'
    FROM generate_series(1, 600);
  INSERT INTO desk_digest_outbox (account_id, customer_id, contact_id, conversation_id, local_day, app_number, summary, pending, created_at)
  VALUES (b, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), desk_today(t), 'fq331', 's', 1, t) RETURNING id INTO q;
  PERFORM count(*) FROM desk_digest_claim(t, 5);
  SELECT status INTO x FROM desk_digest_outbox WHERE id = q;
  ASSERT x = 'cancelled', 'digest: another workspace waits behind 600 rows: ' || x;
  SET LOCAL session_replication_role = origin;

  FOREACH x IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    ASSERT has_function_privilege(x, 'public.hr_automsg_due_page(integer, uuid, uuid[])', 'EXECUTE') = (x = 'service_role'), 'due_page ' || x;
    ASSERT has_function_privilege(x, 'public.case_csat_claim(timestamptz, integer)', 'EXECUTE') = (x = 'service_role'), 'csat ' || x;
    ASSERT has_function_privilege(x, 'public.desk_digest_claim(timestamptz, integer)', 'EXECUTE') = (x = 'service_role'), 'digest ' || x;
  END LOOP;

  RAISE EXCEPTION 'fq331 rollback';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'fq331 rollback' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'fair queues: ok';
END $$;
