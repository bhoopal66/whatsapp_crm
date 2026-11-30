-- Behavioural regression suite for group intake retries (migration 372).
--
-- A group file recorded 'failed' is due again after 5 minutes; the claim
-- hands it out only once it is due, and only once per due time (it moves
-- retry_at on before the re-run); the waits are 5, 15 and 40 minutes and
-- nothing is scheduled after the third retry; a later filing clears the
-- schedule; a non-failed outcome never gets one. The claim is closed to
-- anon and authenticated.
--
-- ONE statement on purpose: `supabase db query --file` sends the file as
-- a single prepared statement and rejects several. Fixtures (prefix
-- gir372-) are rolled back by a sentinel exception; failures are named in
-- the final one.

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000372001';
  u_agent UUID := '00000000-0000-4000-8000-000000372002';
  a_acct  UUID;
  t0      TIMESTAMPTZ := date_trunc('minute', now());
  w1      UUID;
  g1      UUID;
  m1      UUID;
  m2      UUID;
  m3      UUID;
  i_f     UUID := gen_random_uuid();
  d       RECORD;
  n       INT := 0;
  failed  TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.gir_try(p_role text, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text;
    BEGIN
      BEGIN
        EXECUTE format('SET LOCAL ROLE %I', p_role);
        EXECUTE p_sql INTO v;
        RESET ROLE;
        RETURN coalesce(v, 'ok');
      EXCEPTION WHEN OTHERS THEN
        RESET ROLE;
        RETURN 'ERROR ' || SQLSTATE || ': ' || SQLERRM;
      END;
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.gir_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.gir_claimed(p_now timestamptz, p_msg uuid)
    RETURNS boolean LANGUAGE sql AS $body$
      SELECT EXISTS (SELECT 1 FROM public.desk_group_retry_claim(p_now, 50) c WHERE c.group_message_id = p_msg)
    $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'gir372-owner@example.invalid'), (u_agent, 'gir372-agent@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id = u_agent;
  INSERT INTO case_banks (account_id, code, name) VALUES (a_acct, 'RAK', 'RAKBANK') ON CONFLICT DO NOTHING;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'GIR372-1', 'x', 'connected', true) RETURNING id INTO w1;
  INSERT INTO whatsapp_groups (account_id, channel_id, wa_group_id, name, created_by, our_role) VALUES
    (a_acct, w1, '120363000000372001@g.us', 'GIR one', u_owner, 'admin') RETURNING id INTO g1;
  INSERT INTO whatsapp_group_messages (account_id, group_id, wa_message_id, direction, sender_wa_id, type, created_at)
  VALUES (a_acct, g1, 'gir372-m1', 'in', '971500372051', 'document', t0) RETURNING id INTO m1;
  INSERT INTO whatsapp_group_messages (account_id, group_id, wa_message_id, direction, sender_wa_id, type, created_at)
  VALUES (a_acct, g1, 'gir372-m2', 'in', '971500372051', 'document', t0) RETURNING id INTO m2;
  INSERT INTO whatsapp_group_messages (account_id, group_id, wa_message_id, direction, sender_wa_id, type, created_at)
  VALUES (a_acct, g1, 'gir372-m3', 'in', '971500372051', 'document', t0) RETURNING id INTO m3;
  PERFORM desk_group_link_set(u_owner, a_acct, g1, 'RAK', true, false, t0);
  PERFORM intake_submit(u_agent, a_acct, i_f, 'gir372-000001', NULL, 'RAK', NULL, NULL, NULL, NULL, NULL, NULL,
                        'from the group', NULL, NULL, NULL, NULL, NULL, t0);

  -- ---------- 1. a failure is scheduled; other outcomes are not ----------
  PERFORM desk_group_intake_record(a_acct, m1, 'failed', NULL, 'ERROR', t0);
  PERFORM desk_group_intake_record(a_acct, m2, 'unknown_sender', NULL, NULL, t0);
  SELECT * INTO d FROM desk_group_intake x WHERE x.group_message_id = m1;
  n := n + 1; failed := failed || pg_temp.gir_ok(d.retry_at = t0 + interval '5 minutes' AND d.retry_count = 0,
    format('a failure was not due after 5 minutes (%s, %s)', d.retry_at - t0, d.retry_count));
  n := n + 1; failed := failed || pg_temp.gir_ok(
    (SELECT x.retry_at IS NULL FROM desk_group_intake x WHERE x.group_message_id = m2),
    'an unknown_sender outcome was scheduled for a retry');

  -- ---------- 2. claimed only when due, and once per due time ----------
  n := n + 1; failed := failed || pg_temp.gir_ok(NOT pg_temp.gir_claimed(t0 + interval '4 minutes', m1),
    'a failure was claimed before it was due');
  n := n + 1; failed := failed || pg_temp.gir_ok(pg_temp.gir_claimed(t0 + interval '5 minutes', m1),
    'a due failure was not claimed');
  n := n + 1; failed := failed || pg_temp.gir_ok(NOT pg_temp.gir_claimed(t0 + interval '5 minutes', m1),
    'a failure was claimed twice for one due time');
  SELECT x.retry_count, x.retry_at INTO d FROM desk_group_intake x WHERE x.group_message_id = m1;
  n := n + 1; failed := failed || pg_temp.gir_ok(d.retry_count = 1 AND d.retry_at = t0 + interval '20 minutes',
    format('the first claim did not count and move on 15 minutes (%s, %s)', d.retry_count, d.retry_at - t0));
  n := n + 1; failed := failed || pg_temp.gir_ok(
    (SELECT c.wa_message_id = 'gir372-m1' AND c.wa_group_id = '120363000000372001@g.us' AND c.channel_id = w1
            AND c.account_id = a_acct AND c.retry_count = 2
       FROM desk_group_retry_claim(t0 + interval '20 minutes', 10) c WHERE c.group_message_id = m1),
    'the claim did not answer the message, group, number and count');

  -- ---------- 3. after the third retry nothing is scheduled ----------
  SELECT x.retry_at INTO d FROM desk_group_intake x WHERE x.group_message_id = m1;
  n := n + 1; failed := failed || pg_temp.gir_ok(d.retry_at = t0 + interval '60 minutes',
    format('the third retry was not 40 minutes after the second (%s)', d.retry_at - t0));
  n := n + 1; failed := failed || pg_temp.gir_ok(pg_temp.gir_claimed(t0 + interval '60 minutes', m1),
    'the third retry was not claimed');
  SELECT x.retry_count, x.retry_at INTO d FROM desk_group_intake x WHERE x.group_message_id = m1;
  n := n + 1; failed := failed || pg_temp.gir_ok(d.retry_count = 3 AND d.retry_at IS NULL,
    format('a fourth retry was scheduled (%s, %s)', d.retry_count, d.retry_at));
  -- A re-run that fails again changes nothing: still 'failed', no retry.
  PERFORM desk_group_intake_record(a_acct, m1, 'failed', NULL, 'ERROR', t0 + interval '61 minutes');
  n := n + 1; failed := failed || pg_temp.gir_ok(NOT pg_temp.gir_claimed(t0 + interval '1 day', m1)
    AND (SELECT x.outcome = 'failed' FROM desk_group_intake x WHERE x.group_message_id = m1),
    'a failure was retried a fourth time or lost its outcome');

  -- ---------- 4. a later filing clears the schedule ----------
  PERFORM desk_group_intake_record(a_acct, m3, 'failed', NULL, 'STORE_ERROR', t0);
  -- Two statements: one statement's subquery would not see the record's write.
  PERFORM desk_group_intake_record(a_acct, m3, 'queued', i_f, 'NO_CASE_REF', t0 + interval '1 minute');
  SELECT x.outcome, x.retry_at INTO d FROM desk_group_intake x WHERE x.group_message_id = m3;
  n := n + 1; failed := failed || pg_temp.gir_ok(d.outcome = 'queued' AND d.retry_at IS NULL,
    format('a later filing did not clear the retry (%s, %s)', d.outcome, d.retry_at));
  n := n + 1; failed := failed || pg_temp.gir_ok(NOT pg_temp.gir_claimed(t0 + interval '1 day', m3),
    'a filed message was claimed for a retry');

  -- ---------- 5. closed to API roles ----------
  n := n + 1; failed := failed || pg_temp.gir_ok(
    pg_temp.gir_try('anon', 'SELECT count(*)::text FROM public.desk_group_retry_claim(now(), 10)') LIKE 'ERROR 42501%',
    'anon called desk_group_retry_claim');
  n := n + 1; failed := failed || pg_temp.gir_ok(
    pg_temp.gir_try('authenticated', 'SELECT count(*)::text FROM public.desk_group_retry_claim(now(), 10)') LIKE 'ERROR 42501%',
    'authenticated called desk_group_retry_claim');
  n := n + 1; failed := failed || pg_temp.gir_ok(
    pg_temp.gir_try('service_role', 'SELECT count(*)::text FROM public.desk_group_retry_claim(now() - interval ''10 years'', 10)') = '0',
    'service_role could not call desk_group_retry_claim');

  RAISE EXCEPTION USING ERRCODE = 'ZT372', MESSAGE = 'verify-group-intake-retry rollback';
  EXCEPTION WHEN SQLSTATE 'ZT372' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'group intake retry verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'group intake retry verification passed (% checks)', n;
END
$verify$;
