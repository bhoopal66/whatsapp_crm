-- Migration 478: a deal's qualification checklist. A member who sees
-- the deal sets a criterion (updated_by is always them); only the
-- status and note change; an agent who cannot see the deal reads and
-- writes nothing of it; a viewer writes nothing; another workspace and
-- a bank guest read and write nothing; bad values are refused; deleting
-- the deal deletes its checklist; the PDPL erase clears the notes of the
-- customer's deals and keeps the statuses. Rolled back.
DO $verify$
DECLARE
  u_own  uuid := '00000000-0000-4000-8000-000000478001';
  u_ag   uuid := '00000000-0000-4000-8000-000000478002';
  u_vw   uuid := '00000000-0000-4000-8000-000000478003';
  u_out  uuid := '00000000-0000-4000-8000-000000478004';
  u_gst  uuid := '00000000-0000-4000-8000-000000478005';
  a_acct uuid;
  b_acct uuid;
  p_id   uuid;
  s_id   uuid;
  c_id   uuid;
  d_id   uuid;
  d2_id  uuid;
  b_out  uuid;
  r      record;
  before jsonb;
  k      int;
  n      int := 0;
  failed text[] := '{}';
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (u_own, 'dq478-own@example.invalid'),
    (u_ag,  'dq478-agent@example.invalid'),
    (u_vw,  'dq478-viewer@example.invalid'),
    (u_out, 'dq478-out@example.invalid'),
    (u_gst, 'dq478-guest@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT id INTO a_acct FROM accounts WHERE owner_user_id = u_own;
  SELECT id INTO b_acct FROM accounts WHERE owner_user_id = u_out;
  IF a_acct IS NULL OR b_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision the accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id = u_ag;
  UPDATE profiles SET account_id = a_acct, account_role = 'viewer' WHERE user_id = u_vw;
  UPDATE profiles SET account_id = a_acct, account_role = 'bank_guest', bank_code = 'DQ478' WHERE user_id = u_gst;

  INSERT INTO pipelines (account_id, user_id, name) VALUES (a_acct, u_own, 'DQ478') RETURNING id INTO p_id;
  INSERT INTO pipeline_stages (pipeline_id, name, position) VALUES (p_id, 'Lead', 0) RETURNING id INTO s_id;
  INSERT INTO contacts (account_id, user_id, name, phone)
  VALUES (a_acct, u_own, 'DQ478 Customer', '971500478001') RETURNING id INTO c_id;
  INSERT INTO deals (account_id, user_id, pipeline_id, stage_id, contact_id, title)
  VALUES (a_acct, u_own, p_id, s_id, c_id, 'qualified deal') RETURNING id INTO d_id;
  INSERT INTO deals (account_id, user_id, pipeline_id, stage_id, title)
  VALUES (a_acct, u_own, p_id, s_id, 'other deal') RETURNING id INTO d2_id;

  -- 1. As the owner: a criterion is set with updated_by the caller,
  --    whatever was sent, and its status changes.
  PERFORM set_config('request.jwt.claim.sub', u_own::text, true);
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', u_own, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  INSERT INTO public.deal_qualification (deal_id, account_id, criterion, status, note, updated_by)
  VALUES (d_id, a_acct, 'budget', 'unknown', 'Omar will confirm the salary transfer', u_ag);
  UPDATE public.deal_qualification SET status = 'yes', updated_by = u_ag WHERE deal_id = d_id AND criterion = 'budget';
  -- 2. The deal and the criterion cannot change.
  n := n + 1;
  BEGIN
    UPDATE public.deal_qualification SET criterion = 'need' WHERE deal_id = d_id AND criterion = 'budget';
    failed := failed || 'a row changed its criterion'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  n := n + 1;
  BEGIN
    UPDATE public.deal_qualification SET deal_id = d2_id WHERE deal_id = d_id AND criterion = 'budget';
    failed := failed || 'a row moved to another deal'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  -- The upsert the app and the API use, as a person: the second one
  -- changes the status and leaves the note it does not name.
  INSERT INTO public.deal_qualification (deal_id, account_id, criterion, status, note)
  VALUES (d_id, a_acct, 'need', 'unknown', 'A second account')
  ON CONFLICT (deal_id, criterion) DO UPDATE SET status = EXCLUDED.status, note = EXCLUDED.note;
  INSERT INTO public.deal_qualification (deal_id, account_id, criterion, status)
  VALUES (d_id, a_acct, 'need', 'yes')
  ON CONFLICT (deal_id, criterion) DO UPDATE SET status = EXCLUDED.status;
  n := n + 1;
  SELECT status, note INTO r FROM public.deal_qualification WHERE deal_id = d_id AND criterion = 'need';
  IF r.status IS DISTINCT FROM 'yes' OR r.note IS DISTINCT FROM 'A second account' THEN
    failed := failed || 'the second upsert as a person did not change the status, or touched the note'::text;
  END IF;
  DELETE FROM public.deal_qualification WHERE deal_id = d_id AND criterion = 'need';
  RESET ROLE;
  n := n + 1;
  BEGIN
    SELECT id INTO b_out FROM accounts WHERE owner_user_id = u_out;
    UPDATE deal_qualification SET account_id = b_out WHERE deal_id = d_id AND criterion = 'budget';
    failed := failed || 'a row moved to another account'::text;
  EXCEPTION
    WHEN check_violation THEN NULL;
    WHEN foreign_key_violation THEN
      failed := failed || 'only the foreign key, not the trigger, kept a row in its account'::text;
  END;
  n := n + 1;
  IF EXISTS (SELECT 1 FROM deal_qualification WHERE deal_id = d_id AND criterion = 'need') THEN
    failed := failed || 'the clear as a person did not work'::text;
  END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.deal_qualification'::regclass
                  AND tgname = 'aa_session_row_sane') THEN
    failed := failed || 'the table has no aa_session_row_sane trigger'::text;
  END IF;
  n := n + 1;
  SELECT status, updated_by INTO r FROM deal_qualification WHERE deal_id = d_id AND criterion = 'budget';
  IF r.status IS DISTINCT FROM 'yes' OR r.updated_by IS DISTINCT FROM u_own THEN
    failed := failed || 'the status did not change, or updated_by was not the caller'::text;
  END IF;

  -- 3. Refusals: an unknown criterion or status, an empty or 301-character
  --    note, the same criterion twice.
  n := n + 1;
  BEGIN
    INSERT INTO deal_qualification (deal_id, account_id, criterion, status) VALUES (d_id, a_acct, 'vibes', 'yes');
    failed := failed || 'an unknown criterion was kept'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  n := n + 1;
  BEGIN
    INSERT INTO deal_qualification (deal_id, account_id, criterion, status) VALUES (d_id, a_acct, 'need', 'maybe');
    failed := failed || 'an unknown status was kept'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  n := n + 1;
  BEGIN
    INSERT INTO deal_qualification (deal_id, account_id, criterion, status, note) VALUES (d_id, a_acct, 'need', 'yes', '');
    failed := failed || 'an empty note was kept'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  n := n + 1;
  BEGIN
    INSERT INTO deal_qualification (deal_id, account_id, criterion, status, note) VALUES (d_id, a_acct, 'need', 'yes', repeat('x', 301));
    failed := failed || 'a 301-character note was kept'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  n := n + 1;
  BEGIN
    INSERT INTO deal_qualification (deal_id, account_id, criterion, status) VALUES (d_id, a_acct, 'budget', 'no');
    failed := failed || 'a criterion was set twice'::text;
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- 4. The agent cannot see the owner's deal: reads, sets, changes and
  --    clears nothing.
  PERFORM set_config('request.jwt.claim.sub', u_ag::text, true);
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', u_ag, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  n := n + 1;
  SELECT count(*) INTO k FROM public.deal_qualification WHERE deal_id = d_id;
  IF k <> 0 THEN failed := failed || ('an agent who cannot see the deal read ' || k || ' rows'); END IF;
  n := n + 1;
  BEGIN
    INSERT INTO public.deal_qualification (deal_id, account_id, criterion, status) VALUES (d_id, a_acct, 'need', 'no');
    failed := failed || 'an agent set a criterion on a deal they cannot see'::text;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  UPDATE public.deal_qualification SET status = 'no' WHERE deal_id = d_id;
  DELETE FROM public.deal_qualification WHERE deal_id = d_id;
  RESET ROLE;
  n := n + 1;
  IF (SELECT status FROM deal_qualification WHERE deal_id = d_id AND criterion = 'budget') IS DISTINCT FROM 'yes' THEN
    failed := failed || 'an agent changed or cleared a criterion on a deal they cannot see'::text;
  END IF;

  -- 4b. Once the deal is the agent's, they set a criterion.
  UPDATE deals SET assigned_to = (SELECT id FROM profiles WHERE user_id = u_ag AND account_id = a_acct)
   WHERE id = d_id;
  SET LOCAL ROLE authenticated;
  n := n + 1;
  BEGIN
    INSERT INTO public.deal_qualification (deal_id, account_id, criterion, status) VALUES (d_id, a_acct, 'timeline', 'yes');
  EXCEPTION WHEN insufficient_privilege THEN
    failed := failed || 'the deal''s agent could not set a criterion'::text;
  END;
  RESET ROLE;
  UPDATE deals SET assigned_to = NULL WHERE id = d_id;

  -- 5. A viewer writes nothing, even on a deal they see (it is theirs).
  UPDATE deals SET assigned_to = (SELECT id FROM profiles WHERE user_id = u_vw AND account_id = a_acct)
   WHERE id = d_id;
  PERFORM set_config('request.jwt.claim.sub', u_vw::text, true);
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', u_vw, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  n := n + 1;
  SELECT count(*) INTO k FROM public.deal_qualification WHERE deal_id = d_id;
  IF k = 0 THEN failed := failed || 'the viewer could not see the deal they hold (fixture)'::text; END IF;
  n := n + 1;
  BEGIN
    INSERT INTO public.deal_qualification (deal_id, account_id, criterion, status) VALUES (d_id, a_acct, 'need', 'yes');
    failed := failed || 'a viewer set a criterion'::text;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  UPDATE public.deal_qualification SET status = 'no' WHERE deal_id = d_id;
  DELETE FROM public.deal_qualification WHERE deal_id = d_id;
  RESET ROLE;
  UPDATE deals SET assigned_to = NULL WHERE id = d_id;
  n := n + 1;
  IF (SELECT status FROM deal_qualification WHERE deal_id = d_id AND criterion = 'budget') IS DISTINCT FROM 'yes' THEN
    failed := failed || 'a viewer changed or cleared a criterion'::text;
  END IF;

  -- 6. Another workspace reads and writes nothing.
  PERFORM set_config('request.jwt.claim.sub', u_out::text, true);
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', u_out, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  n := n + 1;
  SELECT count(*) INTO k FROM public.deal_qualification WHERE account_id = a_acct;
  IF k <> 0 THEN failed := failed || ('another workspace read ' || k || ' rows'); END IF;
  FOREACH b_out IN ARRAY ARRAY[a_acct, b_acct] LOOP
    n := n + 1;
    BEGIN
      INSERT INTO public.deal_qualification (deal_id, account_id, criterion, status) VALUES (d_id, b_out, 'need', 'no');
      failed := failed || 'another workspace set a criterion'::text;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
  UPDATE public.deal_qualification SET status = 'no' WHERE deal_id = d_id;
  DELETE FROM public.deal_qualification WHERE deal_id = d_id;
  RESET ROLE;

  -- 6b. A bank guest of this workspace reads and writes nothing.
  PERFORM set_config('request.jwt.claim.sub', u_gst::text, true);
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', u_gst, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  n := n + 1;
  SELECT count(*) INTO k FROM public.deal_qualification;
  IF k <> 0 THEN failed := failed || ('a bank guest read ' || k || ' rows'); END IF;
  n := n + 1;
  BEGIN
    INSERT INTO public.deal_qualification (deal_id, account_id, criterion, status) VALUES (d_id, a_acct, 'need', 'no');
    failed := failed || 'a bank guest set a criterion'::text;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  UPDATE public.deal_qualification SET status = 'no' WHERE deal_id = d_id;
  DELETE FROM public.deal_qualification WHERE deal_id = d_id;
  RESET ROLE;
  n := n + 1;
  IF (SELECT status FROM deal_qualification WHERE deal_id = d_id AND criterion = 'budget') IS DISTINCT FROM 'yes' THEN
    failed := failed || 'another workspace or a bank guest changed or cleared a criterion'::text;
  END IF;
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);

  -- 7. The service role (the public API) writes with updated_by NULL.
  n := n + 1;
  INSERT INTO deal_qualification (deal_id, account_id, criterion, status, note, updated_by)
  VALUES (d_id, a_acct, 'documents', 'no', 'Trade licence missing', u_own);
  IF (SELECT updated_by FROM deal_qualification WHERE deal_id = d_id AND criterion = 'documents') IS NOT NULL THEN
    failed := failed || 'an API row kept an updated_by'::text;
  END IF;

  -- 8. The export carries the customer's checklist; the erase clears
  --    the notes and keeps the statuses; both are registered.
  n := n + 1;
  IF jsonb_array_length(public.privacy_deal_qualification_export(a_acct, c_id)) <> 3 THEN
    failed := failed || 'the export did not carry the customer''s checklist'::text;
  END IF;
  -- Set some days ago: this file is one transaction, so an erase that
  -- stamped the rows anew would leave the same time otherwise.
  ALTER TABLE deal_qualification DISABLE TRIGGER deal_qualification_stamp;
  UPDATE deal_qualification SET updated_at = now() - interval '3 days' WHERE deal_id = d_id;
  ALTER TABLE deal_qualification ENABLE TRIGGER deal_qualification_stamp;
  SELECT jsonb_agg(jsonb_build_array(criterion, status, updated_by, updated_at) ORDER BY criterion)
    INTO before FROM deal_qualification WHERE deal_id = d_id;
  PERFORM set_config('request.jwt.claim.sub', u_own::text, true);
  PERFORM public.privacy_deal_qualification_erase(a_acct, c_id);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  n := n + 1;
  IF EXISTS (SELECT 1 FROM deal_qualification WHERE deal_id = d_id AND note IS NOT NULL) THEN
    failed := failed || 'the erase left a note'::text;
  END IF;
  n := n + 1;
  IF (SELECT jsonb_agg(jsonb_build_array(criterion, status, updated_by, updated_at) ORDER BY criterion)
        FROM deal_qualification WHERE deal_id = d_id) IS DISTINCT FROM before THEN
    failed := failed || 'the erase changed a status, or who set it and when'::text;
  END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM privacy_extensions
                  WHERE name = 'deal_qualification' AND erase_fn = 'privacy_deal_qualification_erase') THEN
    failed := failed || 'the erase is not registered in privacy_extensions'::text;
  END IF;

  -- 9. Deleting the deal deletes its checklist.
  DELETE FROM deals WHERE id = d_id;
  n := n + 1;
  IF EXISTS (SELECT 1 FROM deal_qualification WHERE deal_id = d_id) THEN
    failed := failed || 'deleting the deal left its checklist'::text;
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT478', MESSAGE = 'verify-deal-qualification rollback';
  EXCEPTION WHEN SQLSTATE 'ZT478' THEN NULL;
  END;
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'deal qualification verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'deal qualification verification passed (% checks)', n;
END
$verify$;
