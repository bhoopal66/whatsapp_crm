-- Behavioural regression suite for commission rates per bank and the
-- expected commission on the funnel report (migration 411).
--
-- Rates are owners/admins only, in their ACTIVE account: an admin
-- writes and reads them, a team leader or agent sees no row and cannot
-- write one, another account sees nothing. The rate is 0..100; the bank
-- must be one of the account's. funnel_report sums round(amount * rate
-- / 100, 2) over the Approved cases 409 sums, and counts the ones with
-- an amount but no rate. ONE statement on purpose (the pinned CLI
-- rejects several); fixtures are rolled back through a sentinel.

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000411001';
  u_admin  UUID := '00000000-0000-4000-8000-000000411002';
  u_lead   UUID := '00000000-0000-4000-8000-000000411003';
  u_agent  UUID := '00000000-0000-4000-8000-000000411004';
  u_other  UUID := '00000000-0000-4000-8000-000000411005';
  a_acct   UUID;
  b_acct   UUID;
  c1 UUID; c2 UUID;
  r        TEXT;
  j        JSONB;
  n        INT := 0;
  failed   TEXT[] := '{}';
  v_from   TEXT := (now() - interval '7 days')::text;
  v_to     TEXT := (now() + interval '1 minute')::text;
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.bcr_try(p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text;
    BEGIN
      BEGIN
        PERFORM set_config('request.jwt.claim.sub', p_uid::text, true);
        PERFORM set_config('request.jwt.claims',
          json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
        SET LOCAL ROLE authenticated;
        EXECUTE p_sql INTO v;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN coalesce(v, 'null');
      EXCEPTION WHEN OTHERS THEN
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ERROR: ' || SQLERRM;
      END;
    END $body$
  $fn$;

  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'bcr411-owner@example.invalid'),
    (u_admin, 'bcr411-admin@example.invalid'),
    (u_lead,  'bcr411-lead@example.invalid'),
    (u_agent, 'bcr411-agent@example.invalid'),
    (u_other, 'bcr411-other@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_other;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision separate accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'admin'       WHERE user_id = u_admin;
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id = u_lead;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent'       WHERE user_id = u_agent;

  INSERT INTO case_banks (account_id, code, name)
  VALUES (a_acct, 'BCR411A', 'Bank A'), (a_acct, 'BCR411B', 'Bank B'), (b_acct, 'BCR411A', 'Other bank A')
  ON CONFLICT DO NOTHING;
  -- Account B's own BCR411A carries a rate too (written as the owner of
  -- this script, past RLS): a commission join that lost its account
  -- condition would count A's cases twice.
  INSERT INTO case_bank_commission (account_id, bank_code, rate_percent)
  VALUES (b_acct, 'BCR411A', 10) ON CONFLICT DO NOTHING;

  -- An admin sets Bank A's rate, then changes it; Bank B has none.
  r := pg_temp.bcr_try(u_admin, format(
    'INSERT INTO case_bank_commission (account_id, bank_code, rate_percent) VALUES (%L, %L, 1.000) RETURNING bank_code',
    a_acct, 'BCR411A'));
  n := n + 1;
  IF r <> 'BCR411A' THEN failed := array_append(failed, 'an admin could not set a rate: ' || r); END IF;
  r := pg_temp.bcr_try(u_admin, format(
    'UPDATE case_bank_commission SET rate_percent = 2.5 WHERE account_id = %L AND bank_code = %L RETURNING bank_code',
    a_acct, 'BCR411A'));
  n := n + 1;
  IF r <> 'BCR411A' THEN failed := array_append(failed, 'an admin could not change a rate: ' || r); END IF;

  r := pg_temp.bcr_try(u_admin, 'SELECT string_agg(bank_code || ''='' || rate_percent::text, '','') FROM case_bank_commission');
  n := n + 1;
  IF r <> 'BCR411A=2.500' THEN failed := array_append(failed, 'an admin did not read back the changed rate: ' || r); END IF;
  r := pg_temp.bcr_try(u_owner, 'SELECT count(*)::text FROM case_bank_commission');
  n := n + 1;
  IF r <> '1' THEN failed := array_append(failed, 'the owner did not see the rate: ' || r); END IF;
  n := n + 1;
  IF (SELECT updated_by FROM case_bank_commission WHERE account_id = a_acct AND bank_code = 'BCR411A') IS DISTINCT FROM u_admin THEN
    failed := array_append(failed, 'updated_by is not the admin who wrote the rate');
  END IF;

  -- A team leader or agent: no row, no write.
  FOREACH r IN ARRAY ARRAY[u_lead::text, u_agent::text] LOOP
    n := n + 1;
    IF pg_temp.bcr_try(r::uuid, 'SELECT count(*)::text FROM case_bank_commission') <> '0' THEN
      failed := array_append(failed, 'a team leader or agent saw a commission rate (' || r || ')');
    END IF;
    n := n + 1;
    IF pg_temp.bcr_try(r::uuid, format(
         'INSERT INTO case_bank_commission (account_id, bank_code, rate_percent) VALUES (%L, %L, 5) RETURNING bank_code',
         a_acct, 'BCR411B')) NOT LIKE 'ERROR:%' THEN
      failed := array_append(failed, 'a team leader or agent set a commission rate (' || r || ')');
    END IF;
    PERFORM pg_temp.bcr_try(r::uuid, format(
      'UPDATE case_bank_commission SET rate_percent = 50 WHERE account_id = %L RETURNING bank_code', a_acct));
  END LOOP;
  n := n + 1;
  IF (SELECT rate_percent FROM case_bank_commission WHERE account_id = a_acct AND bank_code = 'BCR411A') IS DISTINCT FROM 2.5 THEN
    failed := array_append(failed, 'a team leader or agent changed a commission rate');
  END IF;

  -- Another account's owner sees none of A's rates.
  r := pg_temp.bcr_try(u_other, format('SELECT count(*)::text FROM case_bank_commission WHERE account_id = %L', a_acct));
  n := n + 1;
  IF r <> '0' THEN failed := array_append(failed, 'another account''s owner saw A''s rate: ' || r); END IF;
  r := pg_temp.bcr_try(u_other, format(
    'INSERT INTO case_bank_commission (account_id, bank_code, rate_percent) VALUES (%L, %L, 3) RETURNING bank_code',
    a_acct, 'BCR411B'));
  n := n + 1;
  IF r NOT LIKE 'ERROR:%' THEN failed := array_append(failed, 'another account''s owner wrote a rate into A'); END IF;

  -- The rate is 0..100, and the bank one of the account's.
  r := pg_temp.bcr_try(u_admin, format(
    'INSERT INTO case_bank_commission (account_id, bank_code, rate_percent) VALUES (%L, %L, 101) RETURNING bank_code',
    a_acct, 'BCR411B'));
  n := n + 1;
  IF r NOT LIKE '%case_bank_commission_rate_check%' THEN failed := array_append(failed, 'a rate of 101 was not refused by the check: ' || r); END IF;
  r := pg_temp.bcr_try(u_admin, format(
    'INSERT INTO case_bank_commission (account_id, bank_code, rate_percent) VALUES (%L, %L, -1) RETURNING bank_code',
    a_acct, 'BCR411B'));
  n := n + 1;
  IF r NOT LIKE '%case_bank_commission_rate_check%' THEN failed := array_append(failed, 'a rate of -1 was not refused by the check: ' || r); END IF;
  r := pg_temp.bcr_try(u_admin, format(
    'INSERT INTO case_bank_commission (account_id, bank_code, rate_percent) VALUES (%L, %L, 1) RETURNING bank_code',
    a_acct, 'NOPE411'));
  n := n + 1;
  IF r NOT LIKE '%case_bank_commission_bank_fkey%' THEN failed := array_append(failed, 'an unknown bank was not refused by the foreign key: ' || r); END IF;

  n := n + 1;
  IF has_table_privilege('anon', 'public.case_bank_commission', 'SELECT') THEN
    failed := array_append(failed, 'anon can read commission rates');
  END IF;

  -- Expected commission. c1 (ad): Approved at A for 100.20 twice
  -- (2.5% -> 2.505 each, rounded per case to 2.51 + 2.51 = 5.02; rounding
  -- the sum instead would give 5.01), Approved at A with no amount (neither key),
  -- Declined at A for 9999 (not counted). c2 (web_form): Approved at B
  -- for 500 (no rate -> approved_without_rate).
  INSERT INTO contacts (account_id, user_id, phone, name, lead_source) VALUES (a_acct, u_agent, '971500411001', 'BCR one', 'ad')       RETURNING id INTO c1;
  INSERT INTO contacts (account_id, user_id, phone, name, lead_source) VALUES (a_acct, u_agent, '971500411002', 'BCR two', 'web_form') RETURNING id INTO c2;
  INSERT INTO conversations (account_id, user_id, contact_id, assigned_agent_id, created_at)
  VALUES (a_acct, u_agent, c1, u_agent, now() - interval '2 days'),
         (a_acct, u_agent, c2, NULL,    now() - interval '1 day');
  INSERT INTO cases (account_id, agent_id, contact_id, bank_code, stage, outcome, closed_at, amount)
  VALUES (a_acct, u_agent, c1, 'BCR411A', 'Closed', 'Approved', now(), 100.20),
         (a_acct, u_agent, c1, 'BCR411A', 'Closed', 'Approved', now(), 100.20),
         (a_acct, u_agent, c1, 'BCR411A', 'Closed', 'Approved', now(), NULL),
         (a_acct, u_agent, c1, 'BCR411A', 'Closed', 'Declined', now(), 9999.00),
         (a_acct, u_agent, c2, 'BCR411B', 'Closed', 'Approved', now(), 500.00),
         -- 425: an Unfunded case at the rated bank earns no commission.
         (a_acct, u_agent, c1, 'BCR411A', 'Closed', 'Unfunded', now(), 8888.00);

  r := pg_temp.bcr_try(u_owner, format('SELECT funnel_report(%L, %L, %L)::text', v_from, v_to, 'Asia/Dubai'));
  n := n + 1;
  IF r LIKE 'ERROR:%' THEN
    failed := array_append(failed, 'the owner could not run the funnel report: ' || r);
  ELSE
    j := r::jsonb;
    n := n + 1;
    IF j->'totals'->>'expected_commission' IS DISTINCT FROM '5.02'
       OR (j->'totals'->>'approved_without_rate')::int IS DISTINCT FROM 1 THEN
      failed := array_append(failed, 'totals are not 5.02 with one case without a rate: ' || (j->'totals')::text);
    END IF;
    n := n + 1;
    IF (j->'totals'->>'unfunded')::int IS DISTINCT FROM 1
       OR (SELECT (b->>'unfunded')::int FROM jsonb_array_elements(j->'by_bank') b WHERE b->>'key' = 'BCR411A') IS DISTINCT FROM 1
       OR (SELECT b->>'approved_amount' FROM jsonb_array_elements(j->'by_bank') b WHERE b->>'key' = 'BCR411A') IS DISTINCT FROM '200.40' THEN
      failed := array_append(failed, 'the Unfunded case is not counted once with no money (425): ' || (j->'by_bank')::text);
    END IF;
    n := n + 1;
    IF (SELECT b->>'expected_commission' FROM jsonb_array_elements(j->'by_bank') b WHERE b->>'key' = 'BCR411A') IS DISTINCT FROM '5.02'
       OR (SELECT (b->>'approved_without_rate')::int FROM jsonb_array_elements(j->'by_bank') b WHERE b->>'key' = 'BCR411A') IS DISTINCT FROM 0 THEN
      failed := array_append(failed, 'Bank A is not 5.02 with none missing a rate: ' || (j->'by_bank')::text);
    END IF;
    n := n + 1;
    IF (SELECT b->>'expected_commission' FROM jsonb_array_elements(j->'by_bank') b WHERE b->>'key' = 'BCR411B') IS DISTINCT FROM '0.00'
       OR (SELECT (b->>'approved_without_rate')::int FROM jsonb_array_elements(j->'by_bank') b WHERE b->>'key' = 'BCR411B') IS DISTINCT FROM 1 THEN
      failed := array_append(failed, 'Bank B is not 0.00 with one missing a rate: ' || (j->'by_bank')::text);
    END IF;
    n := n + 1;
    IF (SELECT x->>'expected_commission' FROM jsonb_array_elements(j->'by_source') x WHERE x->>'key' = 'ad') IS DISTINCT FROM '5.02'
       OR (SELECT (x->>'approved_without_rate')::int FROM jsonb_array_elements(j->'by_source') x WHERE x->>'key' = 'web_form') IS DISTINCT FROM 1 THEN
      failed := array_append(failed, 'by_source commission is wrong: ' || (j->'by_source')::text);
    END IF;
    n := n + 1;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(j->'by_agent') x WHERE NOT (x ? 'expected_commission' AND x ? 'approved_without_rate'))
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(j->'by_number') x WHERE NOT (x ? 'expected_commission' AND x ? 'approved_without_rate'))
       OR jsonb_array_length(j->'by_agent') = 0 OR jsonb_array_length(j->'by_number') = 0 THEN
      failed := array_append(failed, 'a by_agent or by_number row has no commission keys');
    END IF;
  END IF;
  -- The bank filter narrows it to Bank B.
  r := pg_temp.bcr_try(u_owner, format('SELECT (funnel_report(%L, %L, %L, NULL, NULL, %L)->''totals'')::text', v_from, v_to, 'UTC', 'BCR411B'));
  n := n + 1;
  IF r LIKE 'ERROR:%' OR r::jsonb->>'expected_commission' IS DISTINCT FROM '0.00'
     OR (r::jsonb->>'approved_without_rate')::int IS DISTINCT FROM 1 THEN
    failed := array_append(failed, 'the bank filter did not narrow the commission to Bank B: ' || r);
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT411', MESSAGE = 'verify-bank-commission rollback';
  EXCEPTION WHEN SQLSTATE 'ZT411' THEN
    NULL;
  END;

  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'bank commission verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'bank commission verification passed (% checks)', n;
END
$verify$;
