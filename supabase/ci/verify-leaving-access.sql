-- Migration 330: access ends when a person leaves, and stays with the case.
-- One statement; rolled back by the sentinel at its end.
DO $$
DECLARE
  u_own uuid := '00000000-0000-4000-8000-000000330001';
  u_s   uuid := '00000000-0000-4000-8000-000000330002';  -- leaves, and comes back
  u_m   uuid := '00000000-0000-4000-8000-000000330003';  -- stays in the channel
  u_b   uuid := '00000000-0000-4000-8000-000000330004';  -- agent of the second case
  u_c   uuid := '00000000-0000-4000-8000-000000330005';  -- the bank coordinator of both
  a uuid; b uuid; w uuid; ch uuid; dm uuid; msg uuid; c uuid; g uuid; g2 uuid; k uuid; k2 uuid; d uuid; d2 uuid; d3 uuid;
  n int; f uuid; x text; v_profile uuid;
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (u_own, 'la330-own@example.invalid'), (u_s, 'la330-s@example.invalid'),
    (u_m, 'la330-m@example.invalid'), (u_b, 'la330-b@example.invalid'), (u_c, 'la330-c@example.invalid');
  SELECT account_id INTO a FROM profiles WHERE user_id = u_own;
  SELECT account_id INTO b FROM profiles WHERE user_id = u_s;
  UPDATE accounts SET internal_chat_enabled = true WHERE id = a;
  UPDATE profiles SET account_id = a, account_role = 'agent' WHERE user_id IN (u_m, u_b, u_c);
  -- u_s has a workspace of their own and works in a too.
  INSERT INTO profiles (user_id, email, full_name, account_id, account_role, is_active)
  VALUES (u_s, 'la330-s@example.invalid', 'S', a, 'agent', false) RETURNING id INTO v_profile;

  -- ---------- 1. Leaving ends the private channels and what else was held ----------
  INSERT INTO chat_channels (account_id, kind, name, created_by) VALUES (a, 'private', 'la330', u_s) RETURNING id INTO ch;
  INSERT INTO chat_channel_members (channel_id, user_id, role, joined_at) VALUES
    (ch, u_s, 'admin', now() - interval '2 days'), (ch, u_m, 'member', now() - interval '1 day');
  INSERT INTO hr_team_members (account_id, user_id, inbox, role) VALUES (a, u_s, 'recruiter', 'member') ON CONFLICT DO NOTHING;
  INSERT INTO coordinator_phones (account_id, user_id, phone) VALUES (a, u_s, '971500330001') ON CONFLICT DO NOTHING;
  ASSERT chat_user_can_read_channel(ch, u_s), 'fixture: a member reads';
  DELETE FROM profiles WHERE id = v_profile;
  ASSERT NOT EXISTS (SELECT 1 FROM chat_channel_members WHERE channel_id = ch AND user_id = u_s), 'the membership stayed';
  ASSERT (SELECT role FROM chat_channel_members WHERE channel_id = ch AND user_id = u_m) = 'admin', 'the channel has no admin left';
  ASSERT NOT EXISTS (SELECT 1 FROM hr_team_members WHERE account_id = a AND user_id = u_s)
     AND NOT EXISTS (SELECT 1 FROM coordinator_phones WHERE account_id = a AND user_id = u_s), 'other rows stayed';
  -- Back as a partner bank's guest: nothing of the old time, whatever row is there.
  INSERT INTO profiles (user_id, email, full_name, account_id, account_role, bank_code, is_active)
  VALUES (u_s, 'la330-s@example.invalid', 'S', a, 'bank_guest', 'ENBD', false);
  ASSERT NOT chat_user_can_read_channel(ch, u_s), 'a guest reads the old channel';
  INSERT INTO chat_channel_members (channel_id, user_id, role) VALUES (ch, u_s, 'member');
  ASSERT NOT chat_user_can_read_channel(ch, u_s), 'a staff row opens the channel to a guest';
  UPDATE chat_channel_members SET role = 'guest' WHERE channel_id = ch AND user_id = u_s;
  ASSERT chat_user_can_read_channel(ch, u_s), 'a guest let in as one no longer reads';

  -- ---------- 2. Documents of a case ----------
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_own, a, 'whapi', 'LA330-1', 'x', 'connected', true) RETURNING id INTO w;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a, u_m, '971500330009', 'LA330') RETURNING id INTO c;
  g := (SELECT o.group_id FROM sg_open(a, 'LA330-A', c, w, 'a', NULL,
    jsonb_build_array(jsonb_build_object('user_id', u_c, 'label', 'coordinator'),
                      jsonb_build_object('user_id', u_m, 'label', 'agent')), NULL) o);
  g2 := (SELECT o.group_id FROM sg_open(a, 'LA330-B', c, w, 'b', NULL,
    jsonb_build_array(jsonb_build_object('user_id', u_c, 'label', 'coordinator'),
                      jsonb_build_object('user_id', u_b, 'label', 'agent')), NULL) o);
  k := (SELECT y.case_id FROM case_open(g, 'LA330X', 'Bank X', 'Loan', 1000, NULL) y);
  k2 := (SELECT y.case_id FROM case_open(g2, 'LA330Y', 'Bank Y', 'Loan', 1000, NULL) y);
  ASSERT case_can_read(k, u_m) AND NOT case_can_read(k2, u_m) AND case_can_read(k2, u_b), 'fixture: one case each';
  SELECT r.document_id INTO d FROM customer_documents_record_internal(a, c, 'staff_upload', 'document', 'case-files',
    'la330/2.pdf', now(), 'application/pdf', 'two.pdf', NULL, u_b) r;
  UPDATE customer_documents SET case_id = k2 WHERE id = d;
  SELECT r.document_id INTO d2 FROM customer_documents_record_internal(a, c, 'staff_upload', 'document', 'case-files',
    'la330/1.pdf', now(), 'application/pdf', 'one.pdf', NULL, u_m) r;
  UPDATE customer_documents SET case_id = k WHERE id = d2;
  BEGIN
    f := case_document_file_register(u_m, k, d);
    ASSERT false, 'another case''s upload was registered';
  EXCEPTION WHEN no_data_found THEN NULL; END;
  f := case_document_file_register(u_m, k, d2);
  ASSERT f IS NOT NULL, 'one''s own upload is refused';
  SELECT r.document_id INTO d3 FROM customer_documents_record_internal(a, c, 'staff_upload', 'document', 'case-files',
    'la330/3.pdf', now(), 'application/pdf', 'three.pdf', NULL, u_m) r;
  UPDATE customer_documents SET source = 'case_build', case_id = k, uploaded_by = NULL WHERE id = d3;
  BEGIN
    f := case_document_file_register(u_m, k, d3);
    ASSERT false, 'a built file was registered as a document';
  EXCEPTION WHEN no_data_found THEN NULL; END;
  f := case_document_file_register(u_own, k, d);
  ASSERT f IS NOT NULL, 'somebody who reads both cases is refused';
  -- The list of the contact's documents shows a case's own only to its people.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u_m, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', u_m::text, true);
  SET LOCAL ROLE authenticated;
  SELECT string_agg(id::text, ',') INTO x FROM customer_documents WHERE contact_id = c;
  RESET ROLE;
  ASSERT x IN (d2 || ',' || d3, d3 || ',' || d2), 'the contact''s owner sees another case''s documents: ' || coalesce(x, '(none)');

  -- ---------- 3. Off a submission group ----------
  PERFORM sg_access_remove(g, u_m);
  INSERT INTO coordinator_phones (account_id, user_id, phone) VALUES (a, u_m, '971500330033');
  ASSERT sg_staff_number_joined(g, '971500330033') IS NULL
     AND NOT EXISTS (SELECT 1 FROM submission_group_access WHERE group_id = g AND user_id = u_m AND removed_at IS NULL),
     'the group''s link gave the access back';
  ASSERT sg_staff_number_joined(g2, '971500330033') = u_m, 'a first join no longer counts';
  PERFORM sg_access_set(g, u_m, 'agent', u_own);
  ASSERT sg_staff_number_joined(g, '971500330033') = u_m, 'an admin cannot add the person again';

  RAISE EXCEPTION 'la330 rollback';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'la330 rollback' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'leaving access: ok';
END $$;
