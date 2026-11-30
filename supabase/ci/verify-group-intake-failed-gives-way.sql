-- Behavioural regression suite for a retried group file's outcome
-- (migration 375).
--
-- A 'failed' row gives way to any later outcome, with or without an
-- intake item, and 372's schedule is cleared with it (never claimed
-- again); a filing still replaces a failure; 'filed' stays final; a
-- no_copy still gives way to a filing and not to an outcome without an
-- item; a second 'failed' on a failed row changes nothing and does not
-- re-arm the retries.
--
-- ONE statement on purpose: `supabase db query --file` sends the file as
-- a single prepared statement and rejects several. Fixtures (prefix
-- gfg375-) are rolled back by a sentinel exception; failures are named in
-- the final one.

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000375001';
  u_agent UUID := '00000000-0000-4000-8000-000000375002';
  a_acct  UUID;
  t0      TIMESTAMPTZ := date_trunc('minute', now());
  w1      UUID;
  g1      UUID;
  m1      UUID;
  m2      UUID;
  m3      UUID;
  m4      UUID;
  m5      UUID;
  m6      UUID;
  i_f     UUID := gen_random_uuid();
  v       TEXT;
  d       RECORD;
  n       INT := 0;
  failed  TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.gfg_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.gfg_claimed(p_now timestamptz, p_msg uuid)
    RETURNS boolean LANGUAGE sql AS $body$
      SELECT EXISTS (SELECT 1 FROM public.desk_group_retry_claim(p_now, 50) c WHERE c.group_message_id = p_msg)
    $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.gfg_msg(p_acct uuid, p_group uuid, p_wa text, p_at timestamptz)
    RETURNS uuid LANGUAGE sql AS $body$
      INSERT INTO public.whatsapp_group_messages (account_id, group_id, wa_message_id, direction, sender_wa_id, type,
                                                 created_at)
      VALUES (p_acct, p_group, p_wa, 'in', '971500375051', 'document', p_at) RETURNING id
    $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'gfg375-owner@example.invalid'), (u_agent, 'gfg375-agent@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id = u_agent;
  INSERT INTO case_banks (account_id, code, name) VALUES (a_acct, 'RAK', 'RAKBANK') ON CONFLICT DO NOTHING;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'GFG375-1', 'x', 'connected', true) RETURNING id INTO w1;
  INSERT INTO whatsapp_groups (account_id, channel_id, wa_group_id, name, created_by, our_role) VALUES
    (a_acct, w1, '120363000000375001@g.us', 'GFG one', u_owner, 'admin') RETURNING id INTO g1;
  m1 := pg_temp.gfg_msg(a_acct, g1, 'gfg375-m1', t0);
  m2 := pg_temp.gfg_msg(a_acct, g1, 'gfg375-m2', t0);
  m3 := pg_temp.gfg_msg(a_acct, g1, 'gfg375-m3', t0);
  m4 := pg_temp.gfg_msg(a_acct, g1, 'gfg375-m4', t0);
  m5 := pg_temp.gfg_msg(a_acct, g1, 'gfg375-m5', t0);
  m6 := pg_temp.gfg_msg(a_acct, g1, 'gfg375-m6', t0);
  PERFORM desk_group_link_set(u_owner, a_acct, g1, 'RAK', true, false, t0);
  PERFORM intake_submit(u_agent, a_acct, i_f, 'gfg375-000001', NULL, 'RAK', NULL, NULL, NULL, NULL, NULL, NULL,
                        'from the group', NULL, NULL, NULL, NULL, NULL, t0);

  -- ---------- 1. failed -> unknown_sender replaces it and stops the retries ----------
  PERFORM desk_group_intake_record(a_acct, m1, 'failed', NULL, 'ERROR', t0);
  n := n + 1; failed := failed || pg_temp.gfg_ok(pg_temp.gfg_claimed(t0 + interval '5 minutes', m1),
    'the failure was not claimed for its first retry');
  -- Two statements: one statement's subquery would not see the record's write.
  v := desk_group_intake_record(a_acct, m1, 'unknown_sender', NULL, NULL, t0 + interval '6 minutes');
  SELECT x.outcome, x.detail, x.intake_item_id, x.retry_at, x.updated_at INTO d
    FROM desk_group_intake x WHERE x.group_message_id = m1;
  n := n + 1; failed := failed || pg_temp.gfg_ok(v = 'unknown_sender' AND d.outcome = 'unknown_sender'
    AND d.detail IS NULL AND d.intake_item_id IS NULL AND d.updated_at = t0 + interval '6 minutes',
    format('a failed row did not give way to unknown_sender (%s, %s, %s)', v, d.outcome, d.detail));
  n := n + 1; failed := failed || pg_temp.gfg_ok(d.retry_at IS NULL,
    format('unknown_sender left a retry scheduled (%s)', d.retry_at));
  n := n + 1; failed := failed || pg_temp.gfg_ok(NOT pg_temp.gfg_claimed(t0 + interval '1 day', m1),
    'a row that became unknown_sender was claimed for a retry');

  -- ---------- 2. failed -> no_copy and file_type keep their reason code ----------
  PERFORM desk_group_intake_record(a_acct, m2, 'failed', NULL, 'ERROR', t0);
  v := desk_group_intake_record(a_acct, m2, 'no_copy', NULL, 'READ_FAILED', t0 + interval '6 minutes');
  SELECT x.outcome, x.detail, x.retry_at INTO d FROM desk_group_intake x WHERE x.group_message_id = m2;
  n := n + 1; failed := failed || pg_temp.gfg_ok(v = 'no_copy' AND d.outcome = 'no_copy'
    AND d.detail = 'READ_FAILED' AND d.retry_at IS NULL,
    format('a failed row did not give way to no_copy (%s, %s, %s)', d.outcome, d.detail, d.retry_at));
  PERFORM desk_group_intake_record(a_acct, m3, 'failed', NULL, 'ERROR', t0);
  v := desk_group_intake_record(a_acct, m3, 'file_type', NULL, 'FILE_INVALID', t0 + interval '6 minutes');
  SELECT x.outcome, x.detail, x.retry_at INTO d FROM desk_group_intake x WHERE x.group_message_id = m3;
  n := n + 1; failed := failed || pg_temp.gfg_ok(v = 'file_type' AND d.detail = 'FILE_INVALID' AND d.retry_at IS NULL,
    format('a failed row did not give way to file_type (%s, %s, %s)', d.outcome, d.detail, d.retry_at));

  -- ---------- 3. failed -> filed still replaces it ----------
  PERFORM desk_group_intake_record(a_acct, m4, 'failed', NULL, 'STORE_ERROR', t0);
  v := desk_group_intake_record(a_acct, m4, 'filed', i_f, NULL, t0 + interval '6 minutes');
  SELECT x.outcome, x.intake_item_id, x.detail, x.retry_at INTO d FROM desk_group_intake x WHERE x.group_message_id = m4;
  n := n + 1; failed := failed || pg_temp.gfg_ok(v = 'filed' AND d.intake_item_id = i_f AND d.detail IS NULL
    AND d.retry_at IS NULL,
    format('a failed row did not give way to a filing (%s, %s)', d.outcome, d.retry_at));

  -- ---------- 4. filed stays final ----------
  v := desk_group_intake_record(a_acct, m4, 'unknown_sender', NULL, NULL, t0 + interval '7 minutes');
  n := n + 1; failed := failed || pg_temp.gfg_ok(v = 'filed', format('unknown_sender replaced a filing (%s)', v));
  v := desk_group_intake_record(a_acct, m4, 'failed', NULL, 'ERROR', t0 + interval '8 minutes');
  SELECT x.outcome, x.intake_item_id, x.retry_at INTO d FROM desk_group_intake x WHERE x.group_message_id = m4;
  n := n + 1; failed := failed || pg_temp.gfg_ok(v = 'filed' AND d.intake_item_id = i_f AND d.retry_at IS NULL,
    format('a failure replaced a filing or scheduled a retry (%s, %s)', d.outcome, d.retry_at));

  -- ---------- 5. no_copy -> filed as before; no_copy does not give way without an item ----------
  PERFORM desk_group_intake_record(a_acct, m5, 'no_copy', NULL, NULL, t0);
  v := desk_group_intake_record(a_acct, m5, 'unknown_sender', NULL, NULL, t0 + interval '1 minute');
  n := n + 1; failed := failed || pg_temp.gfg_ok(v = 'no_copy',
    format('a no_copy row gave way to an outcome without an item (%s)', v));
  v := desk_group_intake_record(a_acct, m5, 'filed', i_f, NULL, t0 + interval '2 minutes');
  n := n + 1; failed := failed || pg_temp.gfg_ok(v = 'filed'
    AND (SELECT x.intake_item_id = i_f FROM desk_group_intake x WHERE x.group_message_id = m5),
    format('a no_copy row did not give way to a filing (%s)', v));

  -- ---------- 6. a second failure does not re-arm the retries ----------
  PERFORM desk_group_intake_record(a_acct, m6, 'failed', NULL, 'ERROR', t0);
  n := n + 1; failed := failed || pg_temp.gfg_ok(pg_temp.gfg_claimed(t0 + interval '5 minutes', m6),
    'the failure was not claimed for its first retry');
  v := desk_group_intake_record(a_acct, m6, 'failed', NULL, 'STORE_ERROR', t0 + interval '6 minutes');
  SELECT x.outcome, x.detail, x.retry_count, x.retry_at, x.updated_at INTO d
    FROM desk_group_intake x WHERE x.group_message_id = m6;
  n := n + 1; failed := failed || pg_temp.gfg_ok(v = 'failed' AND d.detail = 'ERROR' AND d.updated_at = t0
    AND d.retry_count = 1 AND d.retry_at = t0 + interval '20 minutes',
    format('a second failure changed the row or re-armed the retries (%s, %s, %s, %s)',
           d.detail, d.retry_count, d.retry_at - t0, d.updated_at - t0));
  n := n + 1; failed := failed || pg_temp.gfg_ok(NOT pg_temp.gfg_claimed(t0 + interval '19 minutes', m6),
    'a second failure made the row due early');

  RAISE EXCEPTION USING ERRCODE = 'ZT375', MESSAGE = 'verify-group-intake-failed-gives-way rollback';
  EXCEPTION WHEN SQLSTATE 'ZT375' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'group intake failed-gives-way verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'group intake failed-gives-way verification passed (% checks)', n;
END
$verify$;
