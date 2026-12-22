-- Migration 465: the people on a deal. A member adds a contact they can
-- see to a deal they can see, with a role (added_by is always them);
-- only the role can change; an agent who cannot see the deal reads and
-- writes nothing of it; a viewer writes nothing; another workspace
-- reads nothing; bad roles and foreign contacts are refused; deleting
-- the deal deletes its people; the PDPL erase deletes the contact's
-- rows. Rolled back.
DO $verify$
DECLARE
  u_own  uuid := '00000000-0000-4000-8000-000000465001';
  u_ag   uuid := '00000000-0000-4000-8000-000000465002';
  u_vw   uuid := '00000000-0000-4000-8000-000000465003';
  u_out  uuid := '00000000-0000-4000-8000-000000465004';
  a_acct uuid;
  b_acct uuid;
  p_id   uuid;
  s_id   uuid;
  c_id   uuid;
  c2_id  uuid;
  c_out  uuid;
  c_ag   uuid;
  d_id   uuid;
  d2_id  uuid;
  k      int;
  n      int := 0;
  failed text[] := '{}';
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (u_own, 'dc465-own@example.invalid'),
    (u_ag,  'dc465-agent@example.invalid'),
    (u_vw,  'dc465-viewer@example.invalid'),
    (u_out, 'dc465-out@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT id INTO a_acct FROM accounts WHERE owner_user_id = u_own;
  SELECT id INTO b_acct FROM accounts WHERE owner_user_id = u_out;
  IF a_acct IS NULL OR b_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision the accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id = u_ag;
  UPDATE profiles SET account_id = a_acct, account_role = 'viewer' WHERE user_id = u_vw;

  INSERT INTO pipelines (account_id, user_id, name) VALUES (a_acct, u_own, 'DC465') RETURNING id INTO p_id;
  INSERT INTO pipeline_stages (pipeline_id, name, position) VALUES (p_id, 'Lead', 0) RETURNING id INTO s_id;
  INSERT INTO contacts (account_id, user_id, name, phone)
  VALUES (a_acct, u_own, 'DC465 Owner', '971500465001') RETURNING id INTO c_id;
  INSERT INTO contacts (account_id, user_id, name, phone)
  VALUES (a_acct, u_own, 'DC465 Partner', '971500465002') RETURNING id INTO c2_id;
  INSERT INTO contacts (account_id, user_id, name, phone)
  VALUES (b_acct, u_out, 'DC465 Elsewhere', '971500465003') RETURNING id INTO c_out;
  -- The agent's own customer: the one contact here they can see.
  INSERT INTO contacts (account_id, user_id, name, phone)
  VALUES (a_acct, u_ag, 'DC465 Agent''s', '971500465004') RETURNING id INTO c_ag;
  INSERT INTO deals (account_id, user_id, pipeline_id, stage_id, contact_id, title)
  VALUES (a_acct, u_own, p_id, s_id, c_id, 'people deal') RETURNING id INTO d_id;
  INSERT INTO deals (account_id, user_id, pipeline_id, stage_id, title)
  VALUES (a_acct, u_own, p_id, s_id, 'other deal') RETURNING id INTO d2_id;

  -- 1. As the owner: a contact is added with a role and added_by is them,
  --    whatever was sent.
  PERFORM set_config('request.jwt.claim.sub', u_own::text, true);
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', u_own, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  INSERT INTO public.deal_contacts (deal_id, contact_id, account_id, role, added_by)
  VALUES (d_id, c2_id, a_acct, 'decision_maker', u_ag);
  -- 2. The role changes; the contact cannot.
  UPDATE public.deal_contacts SET role = 'champion' WHERE deal_id = d_id AND contact_id = c2_id;
  n := n + 1;
  BEGIN
    UPDATE public.deal_contacts SET contact_id = c_id WHERE deal_id = d_id AND contact_id = c2_id;
    failed := failed || 'a row was moved to another contact'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  n := n + 1;
  BEGIN
    UPDATE public.deal_contacts SET deal_id = d2_id WHERE deal_id = d_id AND contact_id = c2_id;
    failed := failed || 'a row was moved to another deal'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  RESET ROLE;
  n := n + 1;
  IF (SELECT added_by FROM deal_contacts WHERE deal_id = d_id AND contact_id = c2_id) IS DISTINCT FROM u_own
     OR (SELECT role FROM deal_contacts WHERE deal_id = d_id AND contact_id = c2_id) IS DISTINCT FROM 'champion' THEN
    failed := failed || 'added_by was not the caller, or the role did not change'::text;
  END IF;

  -- 3. Refusals: an unknown role, the same contact twice, another
  --    workspace's contact.
  n := n + 1;
  BEGIN
    INSERT INTO deal_contacts (deal_id, contact_id, account_id, role) VALUES (d_id, c_id, a_acct, 'boss');
    failed := failed || 'an unknown role was kept'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  n := n + 1;
  BEGIN
    INSERT INTO deal_contacts (deal_id, contact_id, account_id, role) VALUES (d_id, c2_id, a_acct, 'user');
    failed := failed || 'the same contact was added twice'::text;
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  n := n + 1;
  BEGIN
    INSERT INTO deal_contacts (deal_id, contact_id, account_id, role) VALUES (d_id, c_out, a_acct, 'user');
    failed := failed || 'another workspace''s contact was added'::text;
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  -- 4. The agent cannot see the owner's deal: reads, adds and removes nothing.
  PERFORM set_config('request.jwt.claim.sub', u_ag::text, true);
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', u_ag, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  n := n + 1;
  SELECT count(*) INTO k FROM public.deal_contacts WHERE deal_id = d_id;
  IF k <> 0 THEN failed := failed || ('an agent who cannot see the deal read ' || k || ' rows'); END IF;
  n := n + 1;
  BEGIN
    INSERT INTO public.deal_contacts (deal_id, contact_id, account_id, role) VALUES (d_id, c_id, a_acct, 'user');
    failed := failed || 'an agent added to a deal they cannot see'::text;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  DELETE FROM public.deal_contacts WHERE deal_id = d_id;
  UPDATE public.deal_contacts SET role = 'blocker' WHERE deal_id = d_id;
  RESET ROLE;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM deal_contacts WHERE deal_id = d_id) THEN
    failed := failed || 'an agent removed people from a deal they cannot see'::text;
  END IF;
  n := n + 1;
  IF (SELECT role FROM deal_contacts WHERE deal_id = d_id AND contact_id = c2_id) IS DISTINCT FROM 'champion' THEN
    failed := failed || 'an agent changed a role on a deal they cannot see'::text;
  END IF;

  -- 4b. Once the deal is the agent's, they add their own customer, but
  --     not one of the workspace's they cannot see.
  UPDATE deals SET assigned_to = (SELECT id FROM profiles WHERE user_id = u_ag AND account_id = a_acct)
   WHERE id = d_id;
  SET LOCAL ROLE authenticated;
  n := n + 1;
  BEGIN
    INSERT INTO public.deal_contacts (deal_id, contact_id, account_id, role) VALUES (d_id, c_id, a_acct, 'user');
    failed := failed || 'an agent added a contact they cannot see'::text;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  n := n + 1;
  BEGIN
    INSERT INTO public.deal_contacts (deal_id, contact_id, account_id, role) VALUES (d_id, c_ag, a_acct, 'influencer');
  EXCEPTION WHEN insufficient_privilege THEN
    failed := failed || 'the deal''s agent could not add their own customer'::text;
  END;
  RESET ROLE;
  UPDATE deals SET assigned_to = NULL WHERE id = d_id;

  -- 5. A viewer writes nothing, even on a deal they see.
  PERFORM set_config('request.jwt.claim.sub', u_vw::text, true);
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', u_vw, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  n := n + 1;
  BEGIN
    INSERT INTO public.deal_contacts (deal_id, contact_id, account_id, role) VALUES (d_id, c_id, a_acct, 'user');
    failed := failed || 'a viewer added a person'::text;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  RESET ROLE;

  -- 6. Another workspace reads nothing.
  PERFORM set_config('request.jwt.claim.sub', u_out::text, true);
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', u_out, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  n := n + 1;
  SELECT count(*) INTO k FROM public.deal_contacts WHERE account_id = a_acct;
  IF k <> 0 THEN failed := failed || ('another workspace read ' || k || ' rows'); END IF;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);

  -- 7. The service role (the public API) adds with added_by NULL.
  n := n + 1;
  INSERT INTO deal_contacts (deal_id, contact_id, account_id, role, added_by) VALUES (d_id, c_id, a_acct, 'user', u_own);
  IF (SELECT added_by FROM deal_contacts WHERE deal_id = d_id AND contact_id = c_id) IS NOT NULL THEN
    failed := failed || 'an API row kept an added_by'::text;
  END IF;

  -- 8. Export and erase follow the contact, and are registered.
  n := n + 1;
  IF jsonb_array_length(public.privacy_deal_contacts_export(a_acct, c2_id)) <> 1 THEN
    failed := failed || 'the export did not carry the contact''s role'::text;
  END IF;
  PERFORM public.privacy_deal_contacts_erase(a_acct, c2_id);
  n := n + 1;
  IF EXISTS (SELECT 1 FROM deal_contacts WHERE contact_id = c2_id)
     OR NOT EXISTS (SELECT 1 FROM deal_contacts WHERE contact_id = c_id) THEN
    failed := failed || 'the erase did not delete exactly the contact''s rows'::text;
  END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM privacy_extensions
                  WHERE name = 'deal_contacts' AND erase_fn = 'privacy_deal_contacts_erase') THEN
    failed := failed || 'the erase is not registered in privacy_extensions'::text;
  END IF;

  -- 9. Deleting the deal deletes its people.
  DELETE FROM deals WHERE id = d_id;
  n := n + 1;
  IF EXISTS (SELECT 1 FROM deal_contacts WHERE deal_id = d_id) THEN
    failed := failed || 'deleting the deal left its people'::text;
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT465', MESSAGE = 'verify-deal-contacts rollback';
  EXCEPTION WHEN SQLSTATE 'ZT465' THEN NULL;
  END;
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'deal contacts verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'deal contacts verification passed (% checks)', n;
END
$verify$;
