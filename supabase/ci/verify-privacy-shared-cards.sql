-- Migration 405: an erased customer's Team chat cards are exported and
-- emptied; another customer's card stays. One statement; rolled back by the
-- sentinel at its end.
DO $$
DECLARE
  u uuid := '00000000-0000-4000-8000-000000405001';
  a uuid; c1 uuid; c2 uuid; cv1 uuid; cv2 uuid; ch uuid; m1 uuid; m2 uuid; r jsonb; s jsonb;
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES (u, 'sc405@example.invalid');
  SELECT account_id INTO a FROM profiles WHERE user_id = u;
  INSERT INTO contacts (account_id, user_id, phone, name, company)
  VALUES (a, u, '971500405001', 'Sc405 One', 'One Trading') RETURNING id INTO c1;
  INSERT INTO contacts (account_id, user_id, phone, name, company)
  VALUES (a, u, '971500405002', 'Sc405 Two', 'Two Trading') RETURNING id INTO c2;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a, u, c1) RETURNING id INTO cv1;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a, u, c2) RETURNING id INTO cv2;
  INSERT INTO messages (conversation_id, sender_type, content_text)
  VALUES (cv1, 'customer', 'sc405 salary of one'), (cv1, 'agent', 'sc405 noted one'),
         (cv2, 'customer', 'sc405 salary of two'), (cv2, 'agent', 'sc405 noted two');
  INSERT INTO chat_channels (account_id, kind, name, created_by) VALUES (a, 'team', 'sc405', u) RETURNING id INTO ch;
  INSERT INTO internal_messages (channel_id, account_id, author_id, body) VALUES (ch, a, u, 'card one') RETURNING id INTO m1;
  INSERT INTO internal_messages (channel_id, account_id, author_id, body) VALUES (ch, a, u, 'card two') RETURNING id INTO m2;
  INSERT INTO shared_conversations (message_id, conversation_id, shared_by, snapshot)
  VALUES (m1, cv1, u, chat_conversation_snapshot(cv1)), (m2, cv2, u, chat_conversation_snapshot(cv2));

  -- a. The export: contact 1's card only.
  r := privacy_shared_cards_export(a, c1);
  ASSERT jsonb_array_length(r -> 'shared_conversation_cards') = 1, 'the export: ' || r::text;
  ASSERT r -> 'shared_conversation_cards' -> 0 ->> 'contact_name' = 'Sc405 One', 'the exported name: ' || r::text;
  ASSERT r::text NOT LIKE '%Sc405 Two%' AND r::text NOT LIKE '%of two%', 'another customer in the export';
  ASSERT NOT (r -> 'shared_conversation_cards' -> 0) ? 'owner'
     AND NOT (r -> 'shared_conversation_cards' -> 0) ? 'chat_tag', 'staff fields in the export';

  -- b. The preview counts the card and changes nothing.
  r := privacy_subject_erase(u, a, c1, true, NULL);
  ASSERT r ->> 'mode' = 'dry_run' AND r ->> 'blocked' IS NULL, 'the preview: ' || r::text;
  ASSERT (r -> 'counts' ->> 'shared_conversations')::int = 1, 'the preview count: ' || (r -> 'counts')::text;
  s := (SELECT snapshot FROM shared_conversations WHERE message_id = m1);
  ASSERT s ->> 'contact_name' = 'Sc405 One', 'the preview changed the card: ' || s::text;

  -- c. The erase empties contact 1's copy; contact 2's stays.
  r := privacy_subject_erase(u, a, c1, false, 'ERASE ' || c1);
  ASSERT r ->> 'mode' = 'erase', 'the erase: ' || r::text;
  s := (SELECT snapshot FROM shared_conversations WHERE message_id = m1);
  ASSERT s ? 'erased' AND (s ->> 'erased')::boolean AND s ? 'taken_at'
     AND (SELECT count(*) FROM jsonb_object_keys(s)) = 2, 'the erased card: ' || s::text;
  ASSERT s::text NOT LIKE '%Sc405 One%' AND s::text NOT LIKE '%sc405%', 'the erased card keeps the customer: ' || s::text;
  s := (SELECT snapshot FROM shared_conversations WHERE message_id = m2);
  ASSERT s ->> 'contact_name' = 'Sc405 Two' AND s::text LIKE '%sc405 noted two%', 'another customer''s card: ' || s::text;

  -- d. Nothing left to erase.
  r := privacy_shared_cards_erase(a, c1);
  ASSERT (r -> 'counts' ->> 'shared_conversations')::int = 0, 'a second erase: ' || r::text;

  -- e. 405's backfill finds customers erased before it by this exact phone:
  -- if the erase ever anonymises the contact differently, change both.
  ASSERT (SELECT phone = 'erased-' || left(replace(id::text, '-', ''), 12) FROM contacts WHERE id = c1),
         'the erased phone marker 405 relies on';

  -- f. No client role runs either function.
  ASSERT NOT has_function_privilege('anon', 'public.privacy_shared_cards_export(uuid, uuid)', 'EXECUTE')
     AND NOT has_function_privilege('authenticated', 'public.privacy_shared_cards_export(uuid, uuid)', 'EXECUTE')
     AND NOT has_function_privilege('service_role', 'public.privacy_shared_cards_export(uuid, uuid)', 'EXECUTE')
     AND NOT has_function_privilege('anon', 'public.privacy_shared_cards_erase(uuid, uuid)', 'EXECUTE')
     AND NOT has_function_privilege('authenticated', 'public.privacy_shared_cards_erase(uuid, uuid)', 'EXECUTE')
     AND NOT has_function_privilege('service_role', 'public.privacy_shared_cards_erase(uuid, uuid)', 'EXECUTE'), 'EXECUTE';

  -- g. Registered.
  ASSERT EXISTS (SELECT 1 FROM privacy_extensions WHERE name = 'shared_conversation_cards' AND added_in = '405'
                    AND export_fn = 'privacy_shared_cards_export' AND erase_fn = 'privacy_shared_cards_erase'),
         'the privacy_extensions row';
  RAISE EXCEPTION 'sc405 rollback';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'sc405 rollback' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'privacy shared cards: ok';
END $$;
