-- Migration 335: a customer of a deal room can be erased, with the files they
-- sent there. One statement; rolled back by the sentinel at its end.
DO $$
DECLARE
  u uuid := '00000000-0000-4000-8000-000000335001';
  a uuid; c1 uuid; c2 uuid; ch uuid; rm uuid; p1 uuid; p2 uuid; r jsonb;
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES (u, 'pd335@example.invalid');
  SELECT account_id INTO a FROM profiles WHERE user_id = u;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a, u, '971500335001', 'One') RETURNING id INTO c1;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a, u, '971500335002', 'Two') RETURNING id INTO c2;
  INSERT INTO chat_channels (account_id, kind, name, created_by) VALUES (a, 'deal_room', 'pd335', u) RETURNING id INTO ch;
  INSERT INTO deal_rooms (account_id, channel_id, contact_id, subject, status) VALUES (a, ch, c2, 'Room', 'creating') RETURNING id INTO rm;
  INSERT INTO deal_room_participants (room_id, account_id, contact_id, display_name, phone, wa_id, role)
  VALUES (rm, a, c1, 'One', '971500335001', '971500335001', 'customer') RETURNING id INTO p1;
  INSERT INTO deal_room_participants (room_id, account_id, contact_id, display_name, phone, wa_id, role)
  VALUES (rm, a, c2, 'Two', '971500335002', '971500335002', 'customer') RETURNING id INTO p2;
  INSERT INTO group_messages (room_id, account_id, direction, sender_participant_id, type, body, wa_message_id, media)
  VALUES (rm, a, 'in', p1, 'document', 'x', 'pd335.1', '{}'), (rm, a, 'in', p2, 'document', 'y', 'pd335.2', '{}');
  INSERT INTO deal_files (account_id, room_id, storage_path, name, source, ref_type, ref_id)
  VALUES (a, rm, 'account-' || a || '/room-' || rm || '/one.pdf', 'passport one.pdf', 'deal_room_media', 'group_message', 'pd335.1'),
         (a, rm, 'account-' || a || '/room-' || rm || '/two.pdf', 'two.pdf', 'deal_room_media', 'group_message', 'pd335.2');
  ASSERT jsonb_array_length(privacy_deal_room_files_export(a, c1) -> 'deal_room_files') = 1, 'the export';
  r := privacy_subject_erase(u, a, c1, true, NULL);
  ASSERT r ->> 'mode' = 'dry_run' AND r ->> 'blocked' IS NULL, 'the preview: ' || r::text;
  ASSERT (SELECT count(*) FROM deal_files WHERE room_id = rm) = 2, 'the preview deletes nothing';
  r := privacy_subject_erase(u, a, c1, false, 'ERASE ' || c1);
  ASSERT r ->> 'mode' = 'erase', 'the erase: ' || r::text;
  ASSERT r -> 'objects' @> jsonb_build_array(jsonb_build_object('bucket', 'deal-files',
           'path', 'account-' || a || '/room-' || rm || '/one.pdf')), 'the file: ' || (r -> 'objects')::text;
  ASSERT (SELECT count(*) FROM deal_files WHERE room_id = rm) = 1
     AND EXISTS (SELECT 1 FROM deal_files WHERE ref_id = 'pd335.2'), 'another customer''s file';
  ASSERT (SELECT phone IS NULL AND wa_id IS NULL AND display_name = 'Erased customer'
            FROM deal_room_participants WHERE id = p1), 'the participant';
  ASSERT (SELECT phone IS NOT NULL FROM deal_room_participants WHERE id = p2), 'another participant';
  BEGIN
    UPDATE deal_room_participants SET phone = NULL WHERE id = p2;
    ASSERT false, 'a participant without a phone';
  EXCEPTION WHEN check_violation THEN NULL; END;
  ASSERT NOT has_function_privilege('authenticated', 'public.privacy_deal_room_files_erase(uuid, uuid)', 'EXECUTE')
     AND NOT has_function_privilege('service_role', 'public.privacy_deal_room_files_erase(uuid, uuid)', 'EXECUTE'), 'EXECUTE';
  RAISE EXCEPTION 'pd335 rollback';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'pd335 rollback' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'privacy deal rooms: ok';
END $$;
