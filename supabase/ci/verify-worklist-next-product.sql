-- Behavioural suite for "Ready for a next product" on My worklist
-- (migration 410).
--
-- worklist_next_product_customers(): customers whose most recent case
-- (by opened_at) was approved at least 30 days ago and who have no open
-- case, longest-waiting first, as RLS shows them. Never listed: an
-- approval under 30 days old, a customer with a newer open case, one
-- whose latest case was declined after an older approval, an opted-out
-- or do-not-contact customer, a customer the caller cannot see (an
-- agent never sees another agent's), and a customer whose newer case is
-- held by a colleague the caller cannot read (open, declined, or a newer
-- approval): judged by the DEFINER lookup in `private`. The row carries
-- the approved
-- case's product, bank name and amount, and the company chat (NULL when
-- there is none). anon cannot call it.
--
-- ONE statement on purpose (`supabase db query --file`). Each read is
-- its own statement after the writes. Fixtures are rolled back by a
-- sentinel exception; failures are named in the last.

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000410001';
  u_g1    UUID := '00000000-0000-4000-8000-000000410002';
  u_g2    UUID := '00000000-0000-4000-8000-000000410003';
  a_acct  UUID;
  k       UUID[] := '{}';
  k2      UUID[] := '{}';
  c11     UUID;
  cv      UUID[] := '{}';
  ct      UUID;
  c       UUID;
  v       TEXT;
  i       INT;
  n       INT := 0;
  failed  TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.wnp_as(p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text; st text;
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
        RETURN coalesce(v, '');
      EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS st = RETURNED_SQLSTATE;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ERROR ' || st;
      END;
    END $body$
  $fn$;
  -- The list as a caller sees it: the fixture numbers, in the
  -- function's order, comma-separated.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.wnp_list(p_uid uuid, p_k uuid[], p_min_days int)
    RETURNS text LANGUAGE sql AS $body$
      SELECT pg_temp.wnp_as(p_uid, format(
        'SELECT coalesce(string_agg(array_position(%L::uuid[], q.contact_id)::text, '','' ORDER BY o), '''')'
        || ' FROM public.worklist_next_product_customers(%s, 50) WITH ORDINALITY AS q(contact_id, contact_name,'
        || ' contact_phone, conversation_id, case_id, case_agent_id, product, bank_name, amount, closed_at, o)'
        || ' WHERE q.contact_id = ANY (%L::uuid[])', p_k, p_min_days, p_k))
    $body$
  $fn$;

  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'wnp410-owner@example.invalid'), (u_g1, 'wnp410-g1@example.invalid'),
    (u_g2, 'wnp410-g2@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT id INTO a_acct FROM accounts WHERE owner_user_id = u_owner;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_g1, u_g2);
  INSERT INTO case_banks (account_id, code, name) VALUES (a_acct, 'WNP_NBD', 'WNP410 Bank');

  -- Every customer's chat is G1's, bar 6 (G2's) and 8 (no chat at all).
  -- 1 approved 40 days ago                   -> listed
  -- 2 approved 10 days ago                   -> too recent
  -- 3 approved 60 days ago, newer case open  -> has an open case
  -- 4 approved 150 days ago, newer Declined  -> latest is not approved
  -- 5 approved 40 days ago, opted out        -> excluded
  -- 6 approved 50 days ago, G2's case + chat -> owner yes, G1 no
  -- 7 approved 45 days ago, do not contact   -> excluded
  -- 8 approved 35 days ago, no chat          -> owner yes, conversation NULL
  FOR i IN 1..8 LOOP
    INSERT INTO contacts (account_id, user_id, phone, name)
    VALUES (a_acct, u_owner, '97150410' || lpad(i::text, 4, '0'), 'WNP410 customer ' || i)
    RETURNING id INTO ct;
    k := k || ct;
    IF i <> 8 THEN
      INSERT INTO conversations (account_id, user_id, contact_id, assigned_agent_id)
      VALUES (a_acct, u_owner, ct, CASE WHEN i = 6 THEN u_g2 ELSE u_g1 END)
      RETURNING id INTO c;
      cv := cv || c;
    ELSE
      cv := cv || NULL::uuid;
    END IF;
  END LOOP;

  INSERT INTO cases (account_id, contact_id, agent_id, stage, outcome, opened_at, closed_at,
                     bank_code, product, amount)
  VALUES
    (a_acct, k[1], u_g1, 'Closed', 'Approved', now() - interval '70 days', now() - interval '40 days',
     'WNP_NBD', 'Personal loan', 50000),
    (a_acct, k[2], u_g1, 'Closed', 'Approved', now() - interval '20 days', now() - interval '10 days',
     NULL, NULL, NULL),
    (a_acct, k[3], u_g1, 'Closed', 'Approved', now() - interval '90 days', now() - interval '60 days',
     NULL, NULL, NULL),
    (a_acct, k[4], u_g1, 'Closed', 'Approved', now() - interval '200 days', now() - interval '150 days',
     NULL, NULL, NULL),
    (a_acct, k[4], u_g1, 'Closed', 'Declined', now() - interval '100 days', now() - interval '90 days',
     NULL, NULL, NULL),
    (a_acct, k[5], u_g1, 'Closed', 'Approved', now() - interval '70 days', now() - interval '40 days',
     NULL, NULL, NULL),
    (a_acct, k[6], u_g2, 'Closed', 'Approved', now() - interval '80 days', now() - interval '50 days',
     NULL, NULL, NULL),
    (a_acct, k[7], u_g1, 'Closed', 'Approved', now() - interval '70 days', now() - interval '45 days',
     NULL, NULL, NULL),
    (a_acct, k[8], u_g1, 'Closed', 'Approved', now() - interval '60 days', now() - interval '35 days',
     NULL, NULL, NULL);
  INSERT INTO cases (account_id, contact_id, agent_id, stage, opened_at)
  VALUES (a_acct, k[3], u_g1, 'Interested', now() - interval '5 days');
  UPDATE contacts SET opted_out_at = now() WHERE id = k[5];
  UPDATE contacts SET do_not_contact_at = now() WHERE id = k[7];

  -- A colleague's newer case, which G1 cannot read. Each customer's chat
  -- is G1's and G1 holds an Approved case closed 60 days ago; G2 holds:
  -- 9  a newer open case                 -> nobody lists 9
  -- 10 a newer case, Declined            -> nobody lists 10
  -- 11 a newer approval, closed 42 days  -> the owner lists 11 with G2's
  --                                         case; G1 does not (not theirs)
  FOR i IN 9..11 LOOP
    INSERT INTO contacts (account_id, user_id, phone, name)
    VALUES (a_acct, u_owner, '97150410' || lpad(i::text, 4, '0'), 'WNP410 customer ' || i)
    RETURNING id INTO ct;
    k2 := k2 || ct;
    INSERT INTO conversations (account_id, user_id, contact_id, assigned_agent_id)
    VALUES (a_acct, u_owner, ct, u_g1);
    INSERT INTO cases (account_id, contact_id, agent_id, stage, outcome, opened_at, closed_at)
    VALUES (a_acct, ct, u_g1, 'Closed', 'Approved', now() - interval '90 days', now() - interval '60 days');
  END LOOP;
  INSERT INTO cases (account_id, contact_id, agent_id, stage, opened_at)
  VALUES (a_acct, k2[1], u_g2, 'Interested', now() - interval '20 days');
  INSERT INTO cases (account_id, contact_id, agent_id, stage, outcome, opened_at, closed_at)
  VALUES (a_acct, k2[2], u_g2, 'Closed', 'Declined', now() - interval '30 days', now() - interval '10 days');
  INSERT INTO cases (account_id, contact_id, agent_id, stage, outcome, opened_at, closed_at)
  VALUES (a_acct, k2[3], u_g2, 'Closed', 'Approved', now() - interval '50 days', now() - interval '42 days')
  RETURNING id INTO c11;

  -- The owner: 6 (50 days), 1 (40 days), 8 (35 days); nothing else.
  n := n + 1;
  v := pg_temp.wnp_list(u_owner, k, 30);
  IF v <> '6,1,8' THEN failed := failed || ('owner list: ' || v); END IF;

  -- G1 sees only their own customer; G2 only theirs.
  n := n + 1;
  v := pg_temp.wnp_list(u_g1, k, 30);
  IF v <> '1' THEN failed := failed || ('agent list: ' || v); END IF;
  n := n + 1;
  v := pg_temp.wnp_list(u_g2, k, 30);
  IF v <> '6' THEN failed := failed || ('other agent list: ' || v); END IF;

  -- A 5-day minimum brings in 2 (10 days); 3, 4, 5 and 7 stay out.
  n := n + 1;
  v := pg_temp.wnp_list(u_owner, k, 5);
  IF v <> '6,1,8,2' THEN failed := failed || ('min days 5: ' || v); END IF;

  -- The row: the approved case's details, the bank's name, the chat.
  n := n + 1;
  v := pg_temp.wnp_as(u_g1, format(
    'SELECT q.product || ''|'' || q.bank_name || ''|'' || q.amount::text || ''|'' || (q.conversation_id = %L)::text'
    || ' FROM public.worklist_next_product_customers(30, 50) q WHERE q.contact_id = %L', cv[1], k[1]));
  IF v <> 'Personal loan|WNP410 Bank|50000.00|true' THEN
    failed := failed || ('row 1: ' || v);
  END IF;
  n := n + 1;
  v := pg_temp.wnp_as(u_owner, format(
    'SELECT (q.conversation_id IS NULL)::text FROM public.worklist_next_product_customers(30, 50) q'
    || ' WHERE q.contact_id = %L', k[8]));
  IF v <> 'true' THEN failed := failed || ('row 8 conversation: ' || v); END IF;

  -- The colleague's newer case: G1 reads only their own older approval
  -- of 9, 10 and 11, and lists none of them; the owner lists only 11.
  n := n + 1;
  v := pg_temp.wnp_list(u_g1, k2, 30);
  IF v <> '' THEN failed := failed || ('agent, colleague''s newer case: ' || v); END IF;
  n := n + 1;
  v := pg_temp.wnp_list(u_owner, k2, 30);
  IF v <> '3' THEN failed := failed || ('owner, colleague''s newer case: ' || v); END IF;
  n := n + 1;
  v := pg_temp.wnp_as(u_owner, format(
    'SELECT (q.case_id = %L AND q.case_agent_id = %L)::text FROM public.worklist_next_product_customers(30, 50) q'
    || ' WHERE q.contact_id = %L', c11, u_g2, k2[3]));
  IF v <> 'true' THEN failed := failed || ('row 11 is the latest case: ' || v); END IF;

  -- Grants, and the function is INVOKER.
  n := n + 1;
  IF has_function_privilege('anon', 'public.worklist_next_product_customers(integer, integer)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.worklist_next_product_customers(integer, integer)', 'EXECUTE') THEN
    failed := failed || 'grants'::text;
  END IF;
  n := n + 1;
  IF (SELECT prosecdef FROM pg_proc
       WHERE oid = 'public.worklist_next_product_customers(integer, integer)'::regprocedure) THEN
    failed := failed || 'security definer'::text;
  END IF;

  -- The lookup is DEFINER in `private`, which anon cannot reach and no
  -- client is served; only authenticated (through the function) runs it.
  n := n + 1;
  IF NOT (SELECT prosecdef FROM pg_proc
           WHERE oid = 'private.worklist_contact_latest_case(uuid)'::regprocedure) THEN
    failed := failed || 'lookup not security definer'::text;
  END IF;
  n := n + 1;
  IF has_schema_privilege('anon', 'private', 'USAGE')
     OR has_function_privilege('anon', 'private.worklist_contact_latest_case(uuid)', 'EXECUTE')
     OR has_function_privilege('service_role', 'private.worklist_contact_latest_case(uuid)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'private.worklist_contact_latest_case(uuid)', 'EXECUTE') THEN
    failed := failed || 'lookup grants'::text;
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT410', MESSAGE = 'verify-worklist-next-product rollback';
  EXCEPTION WHEN SQLSTATE 'ZT410' THEN
    NULL;
  END;
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'worklist next product verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'worklist next product verification passed (% checks)', n;
END
$verify$;
