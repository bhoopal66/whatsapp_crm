-- Launch-blocker checks for the case desk that the 220-235 verify files do
-- not make (spec v2 section 9, tests 2, 3, 6, 7, 8, 9, 10 and 11).
--
-- Part A runs in one transaction that is rolled back (like the others):
--   2  the files table takes no direct write from the app roles
--   3  a bank holder reads only their bank's case, files and notes (RLS)
--   6  a rejection at one bank leaves the same company's case at another
--      bank exactly as it was
--  10  two different files for one case are two kept files
-- Part B needs real concurrency, so it drives separate connections through
-- dblink and COMMITS its fixtures (a workspace of its own, named lb-...,
-- left behind like the older verify files leave theirs; it is the last
-- step of the workflow for that reason):
--   7  50 concurrent new cases get 50 distinct numbers
--   8  20 concurrent uploads to 5 cases: every item filed, none lost
--   9  the same bytes from two staff at once: one file, one duplicate
--  11  two new-case items for one company and bank at once: one case
-- If dblink cannot be created or a connection cannot be opened, Part B is
-- SKIPPED with a NOTICE (never silently passed); Part A still runs.
--
-- ONE statement on purpose: `supabase db query --file` sends the file as
-- a single prepared statement and rejects several.

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000249001';
  u_agent UUID := '00000000-0000-4000-8000-000000249002';
  u_agent2 UUID := '00000000-0000-4000-8000-000000249003';
  u_crak  UUID := '00000000-0000-4000-8000-000000249004';
  u_cenb  UUID := '00000000-0000-4000-8000-000000249005';
  a_acct  UUID;
  c1      UUID;
  k_rak   UUID;
  k_enb   UUID;
  i1 UUID := gen_random_uuid();
  i2 UUID := gen_random_uuid();
  i3 UUID := gen_random_uuid();
  i4 UUID := gen_random_uuid();
  i5 UUID := gen_random_uuid();
  i6 UUID := gen_random_uuid();
  sha1 TEXT := repeat('1', 64);
  sha2 TEXT := repeat('2', 64);
  sha3 TEXT := repeat('3', 64);
  sha4 TEXT := repeat('4', 64);
  snap_before TEXT;
  snap_after  TEXT;
  v       TEXT;
  cnt     INT;
  n       INT := 0;
  failed  TEXT[] := '{}';
  skipped TEXT := NULL;
  -- Part B
  connstr TEXT;
  b_owner UUID := gen_random_uuid();
  b_agent UUID := gen_random_uuid();
  b_agent2 UUID := gen_random_uuid();
  b_acct  UUID;
  b_contacts UUID[];
  conns   TEXT[] := '{}';
  nm      TEXT;
  res     TEXT;
  k       INT;
  nums    TEXT[];
  dist    INT;
  case_nos TEXT[];
BEGIN
  -- A statement as p_role / p_uid (RLS needs the JWT claims): a SELECT's
  -- value, 'ok', or 'ERROR <sqlstate> <hint>: <message>'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.lb_try(p_role text, p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text; h text;
    BEGIN
      BEGIN
        IF p_role IS NOT NULL THEN
          PERFORM set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
          PERFORM set_config('request.jwt.claims',
            json_build_object('sub', p_uid, 'role', p_role)::text, true);
          EXECUTE format('SET LOCAL ROLE %I', p_role);
        END IF;
        IF p_sql ILIKE 'select%' THEN
          EXECUTE p_sql INTO v;
        ELSE
          EXECUTE p_sql;
        END IF;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN coalesce(v, 'ok');
      EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS h = PG_EXCEPTION_HINT;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ERROR ' || SQLSTATE || ' ' || coalesce(nullif(h, ''), '-') || ': ' || SQLERRM;
      END;
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.lb_check(p_name text, p_role text, p_uid uuid, p_sql text, p_like text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text := pg_temp.lb_try(p_role, p_uid, p_sql);
    BEGIN
      RETURN CASE WHEN v LIKE p_like THEN NULL ELSE p_name || ' (' || v || ')' END;
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.lb_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  -- intake_submit as SQL text (runs here or over dblink); the result is
  -- 'state|queue_reason|case_number|case_id|duplicate_of'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.lb_sub(p_actor uuid, p_account uuid, p_item uuid, p_idem text, p_kind text,
      p_bank text, p_ref text, p_company text, p_licence text, p_product text, p_contact uuid, p_sha text)
    RETURNS text LANGUAGE sql AS $body$
      SELECT format('SELECT x.state || ''|'' || coalesce(x.queue_reason, ''-'') || ''|'' || coalesce(x.case_number, ''-'')'
                    ' || ''|'' || coalesce(x.case_id::text, ''-'') || ''|'' || coalesce(x.duplicate_of_item::text, ''-'')'
                    ' FROM intake_submit(%L, %L, %L, %L, %L, %L, %L, %L, %L, %L, %L, NULL, NULL, %L, %L, %L, %s, %L) x',
                    p_actor, p_account, p_item, p_idem, p_kind, p_bank, p_ref, p_company, p_licence, p_product,
                    p_contact,
                    CASE WHEN p_sha IS NULL THEN NULL ELSE 'intake/' || p_item || '/' || p_sha || '.pdf' END,
                    CASE WHEN p_sha IS NULL THEN NULL ELSE 'doc.pdf' END,
                    CASE WHEN p_sha IS NULL THEN NULL ELSE 'application/pdf' END,
                    CASE WHEN p_sha IS NULL THEN 'NULL' ELSE '1000' END,
                    p_sha)
    $body$
  $fn$;

  -- =====================================================================
  -- Part A (rolled back)
  -- =====================================================================
  BEGIN
    INSERT INTO auth.users (id, email) VALUES
      (u_owner, 'lb-owner@example.invalid'), (u_agent, 'lb-agent@example.invalid'),
      (u_agent2, 'lb-agent2@example.invalid'), (u_crak, 'lb-crak@example.invalid'),
      (u_cenb, 'lb-cenb@example.invalid')
    ON CONFLICT DO NOTHING;
    SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
    IF a_acct IS NULL THEN
      RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
    END IF;
    UPDATE profiles SET account_id = a_acct, account_role = 'agent'
     WHERE user_id IN (u_agent, u_agent2, u_crak, u_cenb);
    INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500249001', 'LB one')
      RETURNING id INTO c1;
    INSERT INTO case_banks (account_id, code, name) VALUES (a_acct, 'RAK', 'RAKBANK'), (a_acct, 'ENBD', 'Emirates NBD')
      ON CONFLICT DO NOTHING;
    INSERT INTO coordinator_banks (account_id, user_id, bank_code) VALUES
      (a_acct, u_crak, 'RAK'), (a_acct, u_cenb, 'ENBD');
    PERFORM desk_bank_code_set(u_owner, a_acct, 'RAK', 'RAK');
    PERFORM desk_bank_code_set(u_owner, a_acct, 'ENBD', 'ENB');

    -- The same company at two banks: two cases of one customer.
    v := pg_temp.lb_try(NULL, NULL, pg_temp.lb_sub(u_agent, a_acct, i1, 'lb-idem-0001', 'new_case', 'RAK', NULL,
           'Kite General Trading', '2490001', 'Business account', c1, NULL));
    n := n + 1; failed := failed || pg_temp.lb_ok(v LIKE 'filed|-|TC-%-RAK|%', format('fixture: RAK case did not file (%s)', v));
    k_rak := NULLIF(split_part(v, '|', 4), '-')::uuid;
    v := pg_temp.lb_try(NULL, NULL, pg_temp.lb_sub(u_agent, a_acct, i2, 'lb-idem-0002', 'new_case', 'ENBD', NULL,
           'Kite General Trading', '2490001', 'Business account', c1, NULL));
    n := n + 1; failed := failed || pg_temp.lb_ok(v LIKE 'filed|-|TC-%-ENB|%', format('fixture: ENBD case did not file (%s)', v));
    k_enb := NULLIF(split_part(v, '|', 4), '-')::uuid;

    -- A file on each case, and a note on the ENBD case.
    PERFORM pg_temp.lb_try(NULL, NULL, pg_temp.lb_sub(u_agent, a_acct, i3, 'lb-idem-0003', 'pending_doc', NULL,
      (SELECT case_number FROM cases WHERE id = k_rak), NULL, NULL, NULL, NULL, sha1));
    PERFORM pg_temp.lb_try(NULL, NULL, pg_temp.lb_sub(u_agent, a_acct, i4, 'lb-idem-0004', 'pending_doc', NULL,
      (SELECT case_number FROM cases WHERE id = k_enb), NULL, NULL, NULL, NULL, sha2));
    INSERT INTO case_notes (case_id, account_id, author_id, body) VALUES (k_enb, a_acct, u_agent, 'ENBD only note');

    -- ---------- 2. the files table takes no direct write ----------
    n := n + 1; failed := failed || pg_temp.lb_check('authenticated inserted a case file', 'authenticated', u_agent,
      format('INSERT INTO case_document_files (case_id, account_id) VALUES (%L, %L)', k_rak, a_acct), 'ERROR 42501%');
    n := n + 1; failed := failed || pg_temp.lb_check('service_role inserted a case file', 'service_role', NULL,
      format('INSERT INTO case_document_files (case_id, account_id) VALUES (%L, %L)', k_rak, a_acct), 'ERROR 42501%');
    n := n + 1; failed := failed || pg_temp.lb_check('authenticated updated a case file', 'authenticated', u_agent,
      format('UPDATE case_document_files SET status = ''passed'' WHERE case_id = %L', k_rak), 'ERROR 42501%');
    n := n + 1; failed := failed || pg_temp.lb_check('authenticated deleted a case file', 'authenticated', u_agent,
      format('DELETE FROM case_document_files WHERE case_id = %L', k_rak), 'ERROR 42501%');
    n := n + 1; failed := failed || pg_temp.lb_check('service_role deleted a case file', 'service_role', NULL,
      format('DELETE FROM case_document_files WHERE case_id = %L', k_rak), 'ERROR 42501%');

    -- ---------- 3. a bank holder reads only their bank's case ----------
    n := n + 1; failed := failed || pg_temp.lb_check('the RAK holder could not read the RAK case', 'authenticated', u_crak,
      format('SELECT count(*)::text FROM cases WHERE id = %L', k_rak), '1');
    n := n + 1; failed := failed || pg_temp.lb_check('the RAK holder read the ENBD case', 'authenticated', u_crak,
      format('SELECT count(*)::text FROM cases WHERE id = %L', k_enb), '0');
    n := n + 1; failed := failed || pg_temp.lb_check('the RAK holder read the ENBD case files', 'authenticated', u_crak,
      format('SELECT count(*)::text FROM case_document_files WHERE case_id = %L', k_enb), '0');
    n := n + 1; failed := failed || pg_temp.lb_check('the RAK holder read the ENBD case notes', 'authenticated', u_crak,
      format('SELECT count(*)::text FROM case_notes WHERE case_id = %L', k_enb), '0');
    n := n + 1; failed := failed || pg_temp.lb_check('the ENBD holder could not read the ENBD notes', 'authenticated', u_cenb,
      format('SELECT count(*)::text FROM case_notes WHERE case_id = %L', k_enb), '1');
    n := n + 1; failed := failed || pg_temp.lb_check('the ENBD holder read the RAK case files', 'authenticated', u_cenb,
      format('SELECT count(*)::text FROM case_document_files WHERE case_id = %L', k_rak), '0');
    n := n + 1; failed := failed || pg_temp.lb_ok(
      case_can_read(k_rak, u_crak) AND NOT case_can_read(k_enb, u_crak) AND case_can_read(k_enb, u_cenb)
      AND NOT case_can_read(k_rak, u_cenb), 'case_can_read does not follow the bank');
    -- Staff who neither uploaded nor hold the case read nothing (test 18).
    n := n + 1; failed := failed || pg_temp.lb_check('an unrelated agent read a case', 'authenticated', u_agent2,
      format('SELECT count(*)::text FROM cases WHERE id IN (%L, %L)', k_rak, k_enb), '0');

    -- ---------- 6. a rejection at one bank leaves the other bank's case alone ----------
    SELECT md5(string_agg(row_to_json(c)::text, ',' ORDER BY c.id)) || '|' ||
           (SELECT count(*) FROM case_document_files f WHERE f.case_id = k_enb)::text || '|' ||
           (SELECT count(*) FROM intake_items x WHERE x.filed_case_id = k_enb)::text
      INTO snap_before FROM cases c WHERE c.id = k_enb;
    v := pg_temp.lb_try(NULL, NULL, pg_temp.lb_sub(u_agent2, a_acct, i5, 'lb-idem-0005', 'pending_doc', 'RAK', NULL,
           NULL, NULL, NULL, NULL, sha3));
    n := n + 1; failed := failed || pg_temp.lb_ok(v LIKE 'untagged|%', format('fixture: the RAK item did not wait (%s)', v));
    v := pg_temp.lb_try(NULL, NULL, format('SELECT x.state FROM intake_reject(%L, %L, %L, %L) x', u_crak, a_acct, i5,
           'not a document'));
    n := n + 1; failed := failed || pg_temp.lb_ok(v = 'rejected', format('the RAK holder could not reject the RAK item (%s)', v));
    SELECT md5(string_agg(row_to_json(c)::text, ',' ORDER BY c.id)) || '|' ||
           (SELECT count(*) FROM case_document_files f WHERE f.case_id = k_enb)::text || '|' ||
           (SELECT count(*) FROM intake_items x WHERE x.filed_case_id = k_enb)::text
      INTO snap_after FROM cases c WHERE c.id = k_enb;
    n := n + 1; failed := failed || pg_temp.lb_ok(snap_before = snap_after,
      'a rejection at RAK changed the same company''s ENBD case');
    n := n + 1; failed := failed || pg_temp.lb_check('the ENBD holder rejected a RAK item', 'postgres', NULL,
      format('SELECT x.state FROM intake_reject(%L, %L, %L, ''x y z'') x', u_cenb, a_acct, i5), 'ERROR %');

    -- ---------- 10. two different files for one case are two kept files ----------
    v := pg_temp.lb_try(NULL, NULL, pg_temp.lb_sub(u_agent2, a_acct, i6, 'lb-idem-0006', 'pending_doc', NULL,
           (SELECT case_number FROM cases WHERE id = k_rak), NULL, NULL, NULL, NULL, sha4));
    n := n + 1; failed := failed || pg_temp.lb_ok(v LIKE 'filed|%', format('a second, different file did not file (%s)', v));
    SELECT count(*), count(DISTINCT customer_document_id) INTO cnt, k
      FROM case_document_files WHERE case_id = k_rak;
    n := n + 1; failed := failed || pg_temp.lb_ok(cnt = 2 AND k = 2,
      format('two different files for one case are not two kept files (%s files, %s documents)', cnt, k));

    RAISE EXCEPTION USING ERRCODE = 'ZT249', MESSAGE = 'verify-desk-launch-blockers part A rollback';
  EXCEPTION WHEN SQLSTATE 'ZT249' THEN
    NULL;
  END;

  -- =====================================================================
  -- Part B (committed, concurrent, over dblink)
  -- =====================================================================
  BEGIN
    BEGIN
      EXECUTE 'CREATE EXTENSION IF NOT EXISTS dblink';
      -- dblink refuses a non-superuser unless the server really asked for the
      -- password, so connect to the address this session came in on (not
      -- loopback, which is trusted) with the CI password (postgres).
      connstr := format('host=%s dbname=%s port=%s user=%s password=%s',
        coalesce(host(inet_server_addr()), '127.0.0.1'), current_database(),
        current_setting('port'), current_user, coalesce(current_setting('desk.lb_password', true), 'postgres'));
      PERFORM dblink_connect('lb0', connstr);
    EXCEPTION WHEN OTHERS THEN
      skipped := 'dblink unavailable: ' || SQLERRM;
    END;

    IF skipped IS NULL THEN
      conns := conns || 'lb0'::text;
      -- Setup, committed on lb0 (autocommit).
      PERFORM dblink_exec('lb0', format(
        'INSERT INTO auth.users (id, email) VALUES (%L, %L), (%L, %L), (%L, %L)',
        b_owner, 'lb-' || b_owner || '@example.invalid', b_agent, 'lb-' || b_agent || '@example.invalid',
        b_agent2, 'lb-' || b_agent2 || '@example.invalid'));
      SELECT t.v::uuid INTO b_acct FROM dblink('lb0',
        format('SELECT account_id::text FROM profiles WHERE user_id = %L', b_owner)) AS t(v text);
      PERFORM dblink_exec('lb0', format(
        'UPDATE profiles SET account_id = %L, account_role = ''agent'' WHERE user_id IN (%L, %L)',
        b_acct, b_agent, b_agent2));
      PERFORM dblink_exec('lb0', format(
        'INSERT INTO contacts (account_id, user_id, phone, name) '
        'SELECT %L, %L, ''97150025'' || lpad(g::text, 4, ''0''), ''LB '' || g FROM generate_series(1, 60) g',
        b_acct, b_agent));
      SELECT array_agg(t.v::uuid ORDER BY t.p) INTO b_contacts FROM dblink('lb0',
        format('SELECT id::text, phone FROM contacts WHERE account_id = %L', b_acct)) AS t(v text, p text);
      PERFORM dblink_exec('lb0', format(
        'INSERT INTO case_banks (account_id, code, name) VALUES (%L, ''RAK'', ''RAKBANK'')', b_acct));
      PERFORM t.v FROM dblink('lb0', format('SELECT desk_bank_code_set(%L, %L, ''RAK'', ''RAK'')::text',
        b_owner, b_acct)) AS t(v text);

      -- ---------- 7. 50 concurrent new cases -> 50 distinct numbers ----------
      conns := '{}';
      FOR k IN 1..50 LOOP
        nm := 'lb7_' || k;
        PERFORM dblink_connect(nm, connstr);
        conns := conns || nm;
        PERFORM dblink_send_query(nm, pg_temp.lb_sub(b_agent, b_acct, gen_random_uuid(),
          'lb7-idem-' || lpad(k::text, 4, '0'), 'new_case', 'RAK', NULL, 'Concurrent Trading ' || k,
          (3000000 + k)::text, 'Business account', b_contacts[k], NULL));
      END LOOP;
      nums := '{}';
      FOREACH nm IN ARRAY conns LOOP
        SELECT t.v INTO res FROM dblink_get_result(nm) AS t(v text);
        nums := nums || split_part(res, '|', 3);
        PERFORM 1 FROM dblink_get_result(nm) AS t(v text);
        PERFORM dblink_disconnect(nm);
      END LOOP;
      SELECT count(DISTINCT x) INTO dist FROM unnest(nums) x WHERE x LIKE 'TC-%-RAK';
      n := n + 1; failed := failed || pg_temp.lb_ok(dist = 50 AND cardinality(nums) = 50,
        format('50 concurrent new cases did not get 50 distinct numbers (%s of %s)', dist, cardinality(nums)));

      -- ---------- 11. two new-case items for one company at once -> one case ----------
      conns := '{}';
      FOR k IN 1..2 LOOP
        nm := 'lb11_' || k;
        PERFORM dblink_connect(nm, connstr);
        conns := conns || nm;
        PERFORM dblink_send_query(nm, pg_temp.lb_sub(CASE WHEN k = 1 THEN b_agent ELSE b_agent2 END, b_acct,
          gen_random_uuid(), 'lb11-idem-000' || k, 'new_case', 'RAK', NULL, 'Twin Trading LLC', '3999999',
          'Business account', b_contacts[51], NULL));
      END LOOP;
      case_nos := '{}';
      FOREACH nm IN ARRAY conns LOOP
        SELECT t.v INTO res FROM dblink_get_result(nm) AS t(v text);
        case_nos := case_nos || (split_part(res, '|', 1) || '/' || split_part(res, '|', 4));
        PERFORM 1 FROM dblink_get_result(nm) AS t(v text);
        PERFORM dblink_disconnect(nm);
      END LOOP;
      SELECT t.v::int INTO cnt FROM dblink('lb0', format(
        'SELECT count(*)::text FROM cases WHERE account_id = %L AND contact_id = %L', b_acct, b_contacts[51])) AS t(v text);
      n := n + 1; failed := failed || pg_temp.lb_ok(cnt = 1 AND case_nos[1] LIKE 'filed/%' AND case_nos[2] LIKE 'filed/%'
        AND split_part(case_nos[1], '/', 2) = split_part(case_nos[2], '/', 2),
        format('two concurrent new-case items did not share one case (%s cases, %s)', cnt, case_nos));

      -- ---------- 8. 20 concurrent uploads to 5 cases: none lost ----------
      case_nos := '{}';
      FOR k IN 1..5 LOOP
        SELECT t.v INTO res FROM dblink('lb0', pg_temp.lb_sub(b_agent, b_acct, gen_random_uuid(),
          'lb8-case-' || lpad(k::text, 4, '0'), 'new_case', 'RAK', NULL, 'Upload Trading ' || k,
          (4000000 + k)::text, 'Business account', b_contacts[51 + k], NULL)) AS t(v text);
        case_nos := case_nos || split_part(res, '|', 3);
      END LOOP;
      conns := '{}';
      FOR k IN 1..20 LOOP
        nm := 'lb8_' || k;
        PERFORM dblink_connect(nm, connstr);
        conns := conns || nm;
        PERFORM dblink_send_query(nm, pg_temp.lb_sub(CASE WHEN k % 2 = 0 THEN b_agent ELSE b_agent2 END, b_acct,
          gen_random_uuid(), 'lb8-idem-' || lpad(k::text, 4, '0'), 'pending_doc', NULL, case_nos[(k - 1) % 5 + 1],
          NULL, NULL, NULL, NULL, lpad(to_hex(k), 64, '8')));
      END LOOP;
      cnt := 0;
      FOREACH nm IN ARRAY conns LOOP
        SELECT t.v INTO res FROM dblink_get_result(nm) AS t(v text);
        IF res LIKE 'filed|%' THEN cnt := cnt + 1; END IF;
        PERFORM 1 FROM dblink_get_result(nm) AS t(v text);
        PERFORM dblink_disconnect(nm);
      END LOOP;
      n := n + 1; failed := failed || pg_temp.lb_ok(cnt = 20, format('20 concurrent uploads: only %s filed', cnt));
      SELECT t.v INTO res FROM dblink('lb0', format(
        'SELECT string_agg(c::text, '','' ORDER BY k.case_number) FROM cases k '
        'CROSS JOIN LATERAL (SELECT count(*) AS c FROM case_document_files f WHERE f.case_id = k.id) f2(c) '
        'WHERE k.account_id = %L AND k.case_number = ANY (%L::text[])', b_acct, case_nos)) AS t(v text);
      n := n + 1; failed := failed || pg_temp.lb_ok(res = '4,4,4,4,4',
        format('20 concurrent uploads were not 4 files on each of 5 cases (%s)', res));
      SELECT t.v::int INTO cnt FROM dblink('lb0', format(
        'SELECT count(*)::text FROM intake_items WHERE account_id = %L AND idem_key LIKE ''lb8-idem-%%''', b_acct)) AS t(v text);
      n := n + 1; failed := failed || pg_temp.lb_ok(cnt = 20, format('an upload item was lost (%s of 20 recorded)', cnt));

      -- ---------- 9. the same bytes from two staff at once: one file, one duplicate ----------
      conns := '{}';
      FOR k IN 1..2 LOOP
        nm := 'lb9_' || k;
        PERFORM dblink_connect(nm, connstr);
        conns := conns || nm;
        PERFORM dblink_send_query(nm, pg_temp.lb_sub(CASE WHEN k = 1 THEN b_agent ELSE b_agent2 END, b_acct,
          gen_random_uuid(), 'lb9-idem-000' || k, 'pending_doc', NULL, case_nos[1], NULL, NULL, NULL, NULL,
          repeat('9', 64)));
      END LOOP;
      case_nos := case_nos[1:1] || '{}';
      res := '';
      FOREACH nm IN ARRAY conns LOOP
        SELECT t.v INTO v FROM dblink_get_result(nm) AS t(v text);
        res := res || split_part(v, '|', 1) || ',';
        PERFORM 1 FROM dblink_get_result(nm) AS t(v text);
        PERFORM dblink_disconnect(nm);
      END LOOP;
      n := n + 1; failed := failed || pg_temp.lb_ok(res IN ('filed,duplicate,', 'duplicate,filed,'),
        format('the same bytes at once were not one file and one duplicate (%s)', res));
      SELECT t.v::int INTO cnt FROM dblink('lb0', format(
        'SELECT count(*)::text FROM intake_items i JOIN case_document_files f ON f.id = i.file_id '
        'WHERE i.account_id = %L AND i.sha256 = %L', b_acct, repeat('9', 64))) AS t(v text);
      n := n + 1; failed := failed || pg_temp.lb_ok(cnt = 1,
        format('the same bytes at once made %s file rows', cnt));

      PERFORM dblink_disconnect('lb0');
    END IF;
  EXCEPTION WHEN OTHERS THEN
    failed := failed || format('part B stopped: %s %s', SQLSTATE, SQLERRM);
    -- Leave no connection behind.
    BEGIN
      PERFORM dblink_disconnect(c) FROM unnest(
        (SELECT coalesce(array_agg(x), '{}') FROM unnest(dblink_get_connections()) x)) c;
    EXCEPTION WHEN OTHERS THEN NULL;
    END;
  END;

  IF skipped IS NOT NULL THEN
    RAISE NOTICE 'verify-desk-launch-blockers: part B SKIPPED (%)', skipped;
  END IF;
  failed := array_remove(failed, NULL);
  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'desk launch blockers: % of % checks failed: %', cardinality(failed), n,
      array_to_string(failed, '; ');
  END IF;
END
$verify$;
