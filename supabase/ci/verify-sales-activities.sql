-- Migration 463: the sales activity log. A member logs an activity on a
-- deal they can see (created_by is always them; a deal's activity takes
-- the deal's customer, and another contact is refused); an agent who cannot see the deal reads and
-- writes nothing of it; a viewer logs nothing; only the author or an
-- admin deletes; another workspace reads nothing; bad values are
-- refused; deleting the deal deletes its activities; the PDPL erase
-- deletes the customer's. Rolled back.
DO $verify$
DECLARE
  u_own  uuid := '00000000-0000-4000-8000-000000463001';
  u_ag   uuid := '00000000-0000-4000-8000-000000463002';
  u_vw   uuid := '00000000-0000-4000-8000-000000463003';
  u_out  uuid := '00000000-0000-4000-8000-000000463004';
  a_acct uuid;
  b_acct uuid;
  p_id   uuid;
  s_id   uuid;
  c_id   uuid;
  c2_id  uuid;
  d_id   uuid;
  d_out  uuid;
  act    uuid;
  act2   uuid;
  r      record;
  k      int;
  n      int := 0;
  failed text[] := '{}';
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (u_own, 'sa463-own@example.invalid'),
    (u_ag,  'sa463-agent@example.invalid'),
    (u_vw,  'sa463-viewer@example.invalid'),
    (u_out, 'sa463-out@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT id INTO a_acct FROM accounts WHERE owner_user_id = u_own;
  SELECT id INTO b_acct FROM accounts WHERE owner_user_id = u_out;
  IF a_acct IS NULL OR b_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision the accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id = u_ag;
  UPDATE profiles SET account_id = a_acct, account_role = 'viewer' WHERE user_id = u_vw;

  INSERT INTO pipelines (account_id, user_id, name) VALUES (a_acct, u_own, 'SA463') RETURNING id INTO p_id;
  INSERT INTO pipeline_stages (pipeline_id, name, position) VALUES (p_id, 'Lead', 0) RETURNING id INTO s_id;
  INSERT INTO contacts (account_id, user_id, name, phone)
  VALUES (a_acct, u_own, 'SA463 Customer', '971500463001') RETURNING id INTO c_id;
  INSERT INTO contacts (account_id, user_id, name, phone)
  VALUES (a_acct, u_own, 'SA463 Other', '971500463002') RETURNING id INTO c2_id;
  -- The owner's own deal (no assignee): the agent cannot see it.
  INSERT INTO deals (account_id, user_id, pipeline_id, stage_id, contact_id, title)
  VALUES (a_acct, u_own, p_id, s_id, c_id, 'activity deal') RETURNING id INTO d_id;

  -- 1. As the owner: an activity on the deal names them and takes the
  --    deal's customer; a created_by sent for someone else is replaced.
  PERFORM set_config('request.jwt.claim.sub', u_own::text, true);
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', u_own, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  INSERT INTO public.sales_activities (account_id, deal_id, kind, occurred_at, title, summary, created_by)
  VALUES (a_acct, d_id, 'call', now() - interval '1 hour', 'Called Omar', 'Agreed to send the offer', u_own)
  RETURNING id INTO act;
  n := n + 1;
  BEGIN
    INSERT INTO public.sales_activities (account_id, contact_id, kind, occurred_at, title, created_by)
    VALUES (a_acct, c2_id, 'meeting', now(), 'Met at the branch', u_ag)
    RETURNING id INTO act2;
    -- With created_by forced to the caller the insert passes.
  EXCEPTION WHEN insufficient_privilege THEN
    failed := failed || 'a created_by naming someone else was refused, not replaced'::text;
  END;
  RESET ROLE;
  n := n + 1;
  SELECT created_by, contact_id INTO r FROM sales_activities WHERE id = act;
  IF r.created_by IS DISTINCT FROM u_own OR r.contact_id IS DISTINCT FROM c_id THEN
    failed := failed || 'the deal''s activity did not name its author and the deal''s customer'::text;
  END IF;
  n := n + 1;
  IF (SELECT created_by FROM sales_activities WHERE id = act2) IS DISTINCT FROM u_own THEN
    failed := failed || 'created_by was not the caller'::text;
  END IF;

  -- 2. Refusals: an unknown kind, an empty or 201-character title, a
  --    2001-character summary, no deal and no customer, another
  --    workspace's deal.
  INSERT INTO pipelines (account_id, user_id, name) VALUES (b_acct, u_out, 'SA463 B') RETURNING id INTO p_id;
  INSERT INTO pipeline_stages (pipeline_id, name, position) VALUES (p_id, 'Lead', 0) RETURNING id INTO s_id;
  INSERT INTO deals (account_id, user_id, pipeline_id, stage_id, title)
  VALUES (b_acct, u_out, p_id, s_id, 'foreign deal') RETURNING id INTO d_out;
  n := n + 1;
  BEGIN
    INSERT INTO sales_activities (account_id, deal_id, kind, occurred_at, title)
    VALUES (a_acct, d_id, 'fax', now(), 'x');
    failed := failed || 'an unknown kind was kept'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  n := n + 1;
  BEGIN
    INSERT INTO sales_activities (account_id, deal_id, kind, occurred_at, title)
    VALUES (a_acct, d_id, 'call', now(), '');
    failed := failed || 'an empty title was kept'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  n := n + 1;
  BEGIN
    INSERT INTO sales_activities (account_id, deal_id, kind, occurred_at, title)
    VALUES (a_acct, d_id, 'call', now(), repeat('x', 201));
    failed := failed || 'a 201-character title was kept'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  n := n + 1;
  BEGIN
    INSERT INTO sales_activities (account_id, deal_id, kind, occurred_at, title, summary)
    VALUES (a_acct, d_id, 'call', now(), 'x', repeat('x', 2001));
    failed := failed || 'a 2001-character summary was kept'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  n := n + 1;
  BEGIN
    INSERT INTO sales_activities (account_id, kind, occurred_at, title)
    VALUES (a_acct, 'call', now(), 'x');
    failed := failed || 'an activity with no deal and no customer was kept'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  n := n + 1;
  BEGIN
    INSERT INTO sales_activities (account_id, deal_id, kind, occurred_at, title)
    VALUES (a_acct, d_out, 'call', now(), 'x');
    failed := failed || 'another workspace''s deal was accepted'::text;
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  -- 3. The agent cannot see the owner's deal: they read none of its
  --    activities, log none on it and delete none.
  PERFORM set_config('request.jwt.claim.sub', u_ag::text, true);
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', u_ag, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  n := n + 1;
  SELECT count(*) INTO k FROM public.sales_activities WHERE deal_id = d_id;
  IF k <> 0 THEN failed := failed || ('an agent who cannot see the deal read ' || k || ' activities'); END IF;
  n := n + 1;
  BEGIN
    INSERT INTO public.sales_activities (account_id, deal_id, kind, occurred_at, title)
    VALUES (a_acct, d_id, 'call', now(), 'planted');
    failed := failed || 'an agent logged on a deal they cannot see'::text;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  DELETE FROM public.sales_activities WHERE id = act;
  RESET ROLE;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM sales_activities WHERE id = act) THEN
    failed := failed || 'an agent deleted an activity of a deal they cannot see'::text;
  END IF;

  -- 4. Once the deal is the agent's, they read and log on it, but
  --    cannot delete the owner's activity; nobody edits one.
  UPDATE deals SET assigned_to = (SELECT id FROM profiles WHERE user_id = u_ag AND account_id = a_acct)
   WHERE id = d_id;
  SET LOCAL ROLE authenticated;
  n := n + 1;
  SELECT count(*) INTO k FROM public.sales_activities WHERE deal_id = d_id;
  IF k <> 1 THEN failed := failed || ('the deal''s agent read ' || k || ' activities, not 1'); END IF;
  n := n + 1;
  BEGIN
    INSERT INTO public.sales_activities (account_id, deal_id, kind, occurred_at, title)
    VALUES (a_acct, d_id, 'whatsapp', now(), 'Sent the offer on WhatsApp');
  EXCEPTION WHEN insufficient_privilege THEN
    failed := failed || 'the deal''s agent could not log on it'::text;
  END;
  n := n + 1;
  BEGIN
    INSERT INTO public.sales_activities (account_id, deal_id, contact_id, kind, occurred_at, title, summary)
    VALUES (a_acct, d_id, c2_id, 'call', now(), 'filed elsewhere', 'about the deal''s customer');
    failed := failed || 'an activity on a deal was filed under another contact'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  DELETE FROM public.sales_activities WHERE id = act;
  n := n + 1;
  BEGIN
    UPDATE public.sales_activities SET title = 'changed' WHERE deal_id = d_id;
    failed := failed || 'an activity was edited'::text;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  RESET ROLE;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM sales_activities WHERE id = act) THEN
    failed := failed || 'an agent deleted someone else''s activity'::text;
  END IF;

  -- 5. A viewer logs nothing.
  PERFORM set_config('request.jwt.claim.sub', u_vw::text, true);
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', u_vw, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  n := n + 1;
  BEGIN
    INSERT INTO public.sales_activities (account_id, contact_id, kind, occurred_at, title)
    VALUES (a_acct, c2_id, 'call', now(), 'viewer note');
    failed := failed || 'a viewer logged an activity'::text;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  RESET ROLE;

  -- 6. Another workspace reads nothing.
  PERFORM set_config('request.jwt.claim.sub', u_out::text, true);
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', u_out, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  n := n + 1;
  SELECT count(*) INTO k FROM public.sales_activities WHERE account_id = a_acct;
  IF k <> 0 THEN failed := failed || ('another workspace read ' || k || ' activities'); END IF;
  RESET ROLE;

  -- 7. The owner (admin and up) deletes any activity.
  PERFORM set_config('request.jwt.claim.sub', u_own::text, true);
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', u_own, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  DELETE FROM public.sales_activities
   WHERE deal_id = d_id AND created_by = u_ag;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  n := n + 1;
  IF EXISTS (SELECT 1 FROM sales_activities WHERE deal_id = d_id AND created_by = u_ag) THEN
    failed := failed || 'an admin could not delete an agent''s activity'::text;
  END IF;

  -- 8. The service role (the public API) logs with created_by NULL.
  n := n + 1;
  INSERT INTO sales_activities (account_id, contact_id, kind, occurred_at, title, created_by)
  VALUES (a_acct, c2_id, 'email', now(), 'Emailed the forms', u_own) RETURNING id INTO act2;
  IF (SELECT created_by FROM sales_activities WHERE id = act2) IS NOT NULL THEN
    failed := failed || 'an API activity kept a created_by'::text;
  END IF;

  -- 9. The PDPL export carries the customer's activities, the erase
  --    deletes them (on the customer and on their deals) and both are
  --    registered.
  n := n + 1;
  IF jsonb_array_length(public.privacy_sales_activities_export(a_acct, c_id)) <> 1
     OR jsonb_array_length(public.privacy_sales_activities_export(a_acct, c2_id)) <> 2 THEN
    failed := failed || 'the export did not carry the customer''s activity'::text;
  END IF;
  INSERT INTO sales_activities (account_id, deal_id, kind, occurred_at, title)
  VALUES (a_acct, d_id, 'call', now(), 'on the deal of c');
  PERFORM public.privacy_sales_activities_erase(a_acct, c_id);
  n := n + 1;
  IF EXISTS (SELECT 1 FROM sales_activities WHERE contact_id = c_id OR deal_id = d_id) THEN
    failed := failed || 'the erase left an activity of the customer or their deal'::text;
  END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM sales_activities WHERE id = act2) THEN
    failed := failed || 'the erase deleted another customer''s activity'::text;
  END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM privacy_extensions
                  WHERE name = 'sales_activities'
                    AND export_fn = 'privacy_sales_activities_export'
                    AND erase_fn = 'privacy_sales_activities_erase') THEN
    failed := failed || 'the export and erase are not registered in privacy_extensions'::text;
  END IF;

  -- 10. Deleting the deal deletes its activities.
  INSERT INTO sales_activities (account_id, deal_id, kind, occurred_at, title)
  VALUES (a_acct, d_id, 'call', now(), 'before the delete');
  DELETE FROM deals WHERE id = d_id;
  n := n + 1;
  IF EXISTS (SELECT 1 FROM sales_activities WHERE deal_id = d_id) THEN
    failed := failed || 'deleting the deal left its activities'::text;
  END IF;

  -- 11. The trigger's function is private, with an empty search_path,
  --     and no client role may call it.
  n := n + 1;
  IF to_regprocedure('private.sales_activities_stamp()') IS NULL
     OR NOT (SELECT p.proconfig @> ARRAY['search_path=""'] FROM pg_proc p
              WHERE p.oid = to_regprocedure('private.sales_activities_stamp()'))
     OR has_function_privilege('authenticated', to_regprocedure('private.sales_activities_stamp()'), 'EXECUTE')
     OR has_function_privilege('anon', to_regprocedure('private.sales_activities_stamp()'), 'EXECUTE')
     OR has_function_privilege('service_role', to_regprocedure('private.sales_activities_stamp()'), 'EXECUTE')
  THEN
    failed := failed || 'the stamp function is not private, with an empty search_path, shut to every client role'::text;
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT463', MESSAGE = 'verify-sales-activities rollback';
  EXCEPTION WHEN SQLSTATE 'ZT463' THEN NULL;
  END;
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'sales activities verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'sales activities verification passed (% checks)', n;
END
$verify$;
