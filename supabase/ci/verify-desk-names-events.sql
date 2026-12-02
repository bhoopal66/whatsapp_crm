-- Behavioural regression suite for the desk's names, live events and file
-- sources (migration 249).
--
-- desk_uploader_names gives an uploader's name only for the actor's own
-- uploads and for items still waiting in a queue the actor sorts; any other
-- id, workspace or non-staff actor gets nothing. desk_recent_events lists
-- the last intake events the actor may see (own uploads, queues they sort,
-- cases they can read), at most 20. desk_file_sources names who registered
-- each file of a company's cases the actor can read, else CUSTOMER_NOT_FOUND.
-- All three are closed to the API roles.
--
-- ONE statement on purpose: `supabase db query --file` sends the file as
-- a single prepared statement and rejects several. Fixtures are rolled
-- back by a sentinel exception; failures are named in the final one.

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000249101';
  u_agent  UUID := '00000000-0000-4000-8000-000000249102';
  u_agent2 UUID := '00000000-0000-4000-8000-000000249103';
  u_crak   UUID := '00000000-0000-4000-8000-000000249104';
  u_cenb   UUID := '00000000-0000-4000-8000-000000249105';
  u_away   UUID := '00000000-0000-4000-8000-000000249106';
  a_acct   UUID;
  c1       UUID;
  i_wait   UUID := gen_random_uuid();
  i_case   UUID := gen_random_uuid();
  i_file   UUID := gen_random_uuid();
  k1       UUID;
  cu1      UUID;
  v        TEXT;
  n        INT := 0;
  failed   TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.dn_try(p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text; h text;
    BEGIN
      EXECUTE p_sql INTO v;
      RETURN coalesce(v, 'ok');
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS h = PG_EXCEPTION_HINT;
      RETURN 'ERROR ' || SQLSTATE || ' ' || coalesce(nullif(h, ''), '-') || ': ' || SQLERRM;
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.dn_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.dn_as(p_role text, p_sql text)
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
        RETURN 'ERROR ' || SQLSTATE;
      END;
    END $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'dne-owner@example.invalid'), (u_agent, 'dne-agent@example.invalid'),
    (u_agent2, 'dne-agent2@example.invalid'), (u_crak, 'dne-crak@example.invalid'),
    (u_cenb, 'dne-cenb@example.invalid'), (u_away, 'dne-away@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent'
   WHERE user_id IN (u_agent, u_agent2, u_crak, u_cenb);
  UPDATE profiles SET full_name = 'Omar Test' WHERE user_id = u_agent AND account_id = a_acct;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500249501', 'DNE one')
    RETURNING id INTO c1;
  INSERT INTO case_banks (account_id, code, name) VALUES
    (a_acct, 'RAK', 'RAKBANK'), (a_acct, 'ENBD', 'Emirates NBD')
  ON CONFLICT DO NOTHING;
  INSERT INTO coordinator_banks (account_id, user_id, bank_code) VALUES
    (a_acct, u_crak, 'RAK'), (a_acct, u_cenb, 'ENBD');
  PERFORM desk_bank_code_set(u_owner, a_acct, 'RAK', 'RAK');
  PERFORM desk_bank_code_set(u_owner, a_acct, 'ENBD', 'ENB');
  -- One upload waiting in the RAK queue, and a RAK case with one file.
  PERFORM intake_submit(u_agent, a_acct, i_wait, 'dne-idem-0001', NULL, 'RAK', NULL, NULL, NULL, NULL, NULL,
                        NULL, 'to sort', NULL, NULL, NULL, NULL, NULL, now());
  PERFORM intake_submit(u_agent, a_acct, i_case, 'dne-idem-0002', 'new_case', 'RAK', NULL, 'Kite General Trading',
                        '2490501', 'Business account', c1, NULL, NULL, NULL, NULL, NULL, NULL, NULL, now());
  SELECT filed_case_id INTO k1 FROM intake_items WHERE id = i_case;
  SELECT desk_customer_id INTO cu1 FROM cases WHERE id = k1;
  PERFORM intake_submit(u_agent, a_acct, i_file, 'dne-idem-0003', 'pending_doc', NULL,
                        (SELECT case_number FROM cases WHERE id = k1), NULL, NULL, NULL, NULL, NULL, NULL,
                        'intake/' || i_file || '/' || repeat('d', 64) || '.pdf', 'licence.pdf',
                        'application/pdf', 1000, repeat('d', 64), now());

  -- ---------- 1. uploader names ----------
  n := n + 1; failed := failed || pg_temp.dn_ok(
    pg_temp.dn_try(format('SELECT uploader_name FROM desk_uploader_names(%L, %L, ARRAY[%L]::uuid[])',
                          u_crak, a_acct, i_wait)) = 'Omar Test',
    'the RAK holder did not get the uploader''s name for a RAK item');
  n := n + 1; failed := failed || pg_temp.dn_ok(
    pg_temp.dn_try(format('SELECT uploader_name FROM desk_uploader_names(%L, %L, ARRAY[%L]::uuid[])',
                          u_agent, a_acct, i_wait)) = 'Omar Test',
    'the uploader did not get their own name');
  n := n + 1; failed := failed || pg_temp.dn_ok(
    pg_temp.dn_try(format('SELECT count(*)::text FROM desk_uploader_names(%L, %L, ARRAY[%L]::uuid[])',
                          u_cenb, a_acct, i_wait)) = '0',
    'the ENBD holder got the name for a RAK item');
  n := n + 1; failed := failed || pg_temp.dn_ok(
    pg_temp.dn_try(format('SELECT count(*)::text FROM desk_uploader_names(%L, %L, ARRAY[%L]::uuid[])',
                          u_agent2, a_acct, i_wait)) = '0',
    'an unrelated agent got an uploader''s name');
  n := n + 1; failed := failed || pg_temp.dn_ok(
    pg_temp.dn_try(format('SELECT count(*)::text FROM desk_uploader_names(%L, %L, ARRAY[%L]::uuid[])',
                          u_away, a_acct, i_wait)) = '0',
    'someone outside the workspace got an uploader''s name');
  n := n + 1; failed := failed || pg_temp.dn_ok(
    pg_temp.dn_try(format('SELECT count(*)::text FROM desk_uploader_names(%L, %L, ARRAY[gen_random_uuid()])',
                          u_crak, a_acct)) = '0',
    'an unknown item id answered');

  -- ---------- 2. recent events ----------
  -- Every item starts with an 'untagged' event, so the uploader's own list
  -- is every event of the three items.
  SELECT count(*)::text INTO v FROM intake_item_events e
    JOIN intake_items i ON i.id = e.item_id WHERE i.account_id = a_acct AND i.uploaded_by = u_agent;
  n := n + 1; failed := failed || pg_temp.dn_ok(
    pg_temp.dn_try(format('SELECT count(*)::text FROM desk_recent_events(%L, %L, 20)', u_agent, a_acct)) = v,
    'the uploader did not see every event of their uploads');
  n := n + 1; failed := failed || pg_temp.dn_ok(
    pg_temp.dn_try(format('SELECT count(*)::text FROM desk_recent_events(%L, %L, 1000)', u_agent, a_acct)) = v,
    'a huge limit was not clamped to what exists');
  n := n + 1; failed := failed || pg_temp.dn_ok(
    pg_temp.dn_try(format('SELECT count(*)::text FROM desk_recent_events(%L, %L, 2)', u_agent, a_acct)) = '2',
    'the limit was not honoured');
  n := n + 1; failed := failed || pg_temp.dn_ok(
    pg_temp.dn_try(format('SELECT (count(*) > 0 AND count(*) <= %s)::text FROM desk_recent_events(%L, %L, 20)',
                          v, u_crak, a_acct)) = 'true',
    'the RAK holder did not see (only) the RAK events');
  n := n + 1; failed := failed || pg_temp.dn_ok(
    pg_temp.dn_try(format('SELECT count(*)::text FROM desk_recent_events(%L, %L, 20)', u_cenb, a_acct)) = '0',
    'the ENBD holder saw RAK events');
  n := n + 1; failed := failed || pg_temp.dn_ok(
    pg_temp.dn_try(format('SELECT count(*)::text FROM desk_recent_events(%L, %L, 20)', u_agent2, a_acct)) = '0',
    'an unrelated agent saw events');
  n := n + 1; failed := failed || pg_temp.dn_ok(
    pg_temp.dn_try(format('SELECT count(*)::text FROM desk_recent_events(%L, %L, 20)', u_away, a_acct)) = '0',
    'someone outside the workspace saw events');
  n := n + 1; failed := failed || pg_temp.dn_ok(
    pg_temp.dn_try(format('SELECT string_agg(DISTINCT case_number, '','') FROM desk_recent_events(%L, %L, 20) WHERE case_number IS NOT NULL',
                          u_owner, a_acct)) LIKE 'TC-%-RAK',
    'the owner did not see the case number on an event');

  -- ---------- 3. file sources ----------
  v := pg_temp.dn_try(format('SELECT uploaded_by_name || ''|'' || source FROM desk_file_sources(%L, %L, %L)',
                             u_owner, a_acct, cu1));
  n := n + 1; failed := failed || pg_temp.dn_ok(v LIKE 'Omar Test|%', format('the file source did not name the uploader (%s)', v));
  n := n + 1; failed := failed || pg_temp.dn_ok(
    pg_temp.dn_try(format('SELECT count(*)::text FROM desk_file_sources(%L, %L, %L)', u_crak, a_acct, cu1)) = '1',
    'the RAK holder did not see the RAK case file source');
  n := n + 1; failed := failed || pg_temp.dn_ok(
    pg_temp.dn_try(format('SELECT count(*)::text FROM desk_file_sources(%L, %L, %L)', u_agent2, a_acct, cu1))
      LIKE 'ERROR % CUSTOMER_NOT_FOUND:%',
    'an unrelated agent read a company''s file sources');

  -- ---------- 4. privileges ----------
  n := n + 1; failed := failed || pg_temp.dn_ok(
    pg_temp.dn_as('authenticated', format('SELECT count(*)::text FROM desk_uploader_names(%L, %L, ARRAY[%L]::uuid[])',
                                           u_crak, a_acct, i_wait)) = 'ERROR 42501',
    'authenticated called desk_uploader_names');
  n := n + 1; failed := failed || pg_temp.dn_ok(
    pg_temp.dn_as('authenticated', format('SELECT count(*)::text FROM desk_recent_events(%L, %L, 5)', u_agent, a_acct))
      = 'ERROR 42501', 'authenticated called desk_recent_events');
  n := n + 1; failed := failed || pg_temp.dn_ok(
    pg_temp.dn_as('authenticated', format('SELECT count(*)::text FROM desk_file_sources(%L, %L, %L)', u_owner, a_acct, cu1))
      = 'ERROR 42501', 'authenticated called desk_file_sources');
  n := n + 1; failed := failed || pg_temp.dn_ok(
    pg_temp.dn_as('service_role', format('SELECT count(*)::text FROM desk_recent_events(%L, %L, 5)', u_agent, a_acct))
      <> 'ERROR 42501', 'service_role could not call desk_recent_events');
  n := n + 1; failed := failed || pg_temp.dn_ok(
    pg_temp.dn_as('service_role', format('SELECT desk_person_name(%L, %L)', a_acct, u_agent)) = 'ERROR 42501',
    'service_role called the internal name helper');

  RAISE EXCEPTION USING ERRCODE = 'ZT249', MESSAGE = 'verify-desk-names-events rollback';
  EXCEPTION WHEN SQLSTATE 'ZT249' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'desk names/events verification: % of % checks failed: %', cardinality(failed), n,
      array_to_string(failed, '; ');
  END IF;
END
$verify$;
