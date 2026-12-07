-- Migration 405: an erased customer's Team chat cards are exported and
-- emptied; another customer's card stays; a deleted chat's cards are emptied
-- with it; the backfill clears what came before. One statement; rolled back
-- by the sentinel at its end.
DO $$
DECLARE
  u uuid := '00000000-0000-4000-8000-000000405001';
  a uuid; c1 uuid; c2 uuid; c3 uuid; c4 uuid; c5 uuid; c6 uuid; c7 uuid;
  cv1 uuid; cv2 uuid; cv3 uuid; cv4 uuid; cv5 uuid; cv6 uuid; cv7 uuid;
  ch uuid; m1 uuid; m2 uuid; m3 uuid; m4 uuid; m5 uuid; m6 uuid; m7 uuid; m8 uuid;
  r jsonb; s jsonb; s6 jsonb; n integer;
  fake jsonb := '{"contact_name": "Sc405 Ghost", "phone": "+971 XXXXXXX99", "company": "Ghost Trading",
                  "last_messages": [{"text": "sc405 ghost salary"}], "taken_at": "2026-01-01T00:00:00Z"}';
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
  ASSERT s -> 'erased' = 'true'::jsonb AND s ? 'taken_at'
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

  -- f. Deleting a customer deletes their chat (001's cascade) and empties
  -- its card; deleted the way the app does it, as the signed-in owner.
  INSERT INTO contacts (account_id, user_id, phone, name, company)
  VALUES (a, u, '971500405006', 'Sc405 Six', 'Six Trading') RETURNING id INTO c6;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a, u, c6) RETURNING id INTO cv6;
  INSERT INTO messages (conversation_id, sender_type, content_text)
  VALUES (cv6, 'customer', 'sc405 salary of six'), (cv6, 'agent', 'sc405 noted six');
  INSERT INTO internal_messages (channel_id, account_id, author_id, body) VALUES (ch, a, u, 'card six') RETURNING id INTO m6;
  INSERT INTO shared_conversations (message_id, conversation_id, shared_by, snapshot)
  VALUES (m6, cv6, u, chat_conversation_snapshot(cv6));
  s6 := (SELECT snapshot FROM shared_conversations WHERE message_id = m6);
  ASSERT s6 ->> 'contact_name' = 'Sc405 Six' AND s6::text LIKE '%sc405 noted six%', 'the card to delete: ' || s6::text;
  PERFORM set_config('request.jwt.claim.sub', u::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  DELETE FROM contacts WHERE id = c6;
  GET DIAGNOSTICS n = ROW_COUNT;
  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '', true);
  ASSERT n = 1, 'the owner deleted the customer: ' || n;
  ASSERT NOT EXISTS (SELECT 1 FROM conversations WHERE id = cv6), 'the chat went with the customer';
  s := (SELECT snapshot FROM shared_conversations WHERE message_id = m6);
  ASSERT s = jsonb_build_object('erased', true, 'taken_at', s6 -> 'taken_at'),
         'a deleted chat''s card is emptied: ' || coalesce(s::text, 'no row');
  ASSERT s::text NOT LIKE '%Sc405 Six%' AND s::text NOT LIKE '%sc405%' AND s::text NOT LIKE '%Six Trading%',
         'a deleted chat''s card keeps the customer: ' || s::text;
  -- Another customer's card is untouched by that delete.
  s := (SELECT snapshot FROM shared_conversations WHERE message_id = m2);
  ASSERT s ->> 'contact_name' = 'Sc405 Two' AND s::text LIKE '%sc405 noted two%', 'the delete touched another card: ' || s::text;

  -- g. The backfill. First clear whatever the database already held, so the
  -- count below is this file's alone.
  PERFORM privacy_shared_cards_backfill();
  -- An orphan: a card whose chat was deleted before the trigger existed.
  INSERT INTO internal_messages (channel_id, account_id, author_id, body) VALUES (ch, a, u, 'card orphan') RETURNING id INTO m3;
  INSERT INTO shared_conversations (message_id, conversation_id, shared_by, snapshot)
  VALUES (m3, gen_random_uuid(), u, fake);
  -- Erased before 405, phone edited since: found by the erase's request row.
  INSERT INTO contacts (account_id, user_id, phone, name, company)
  VALUES (a, u, '971500405003', 'Sc405 Three', 'Three Trading') RETURNING id INTO c3;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a, u, c3) RETURNING id INTO cv3;
  INSERT INTO internal_messages (channel_id, account_id, author_id, body) VALUES (ch, a, u, 'card three') RETURNING id INTO m4;
  INSERT INTO shared_conversations (message_id, conversation_id, shared_by, snapshot)
  VALUES (m4, cv3, u, fake || '{"contact_name": "Sc405 Three"}');
  INSERT INTO privacy_requests (account_id, kind, contact_hash, actor_id, detail)
  VALUES (a, 'erase', privacy_contact_hash(a, c3), u, '{"counts": {}}');
  -- Erased before 405, phone untouched: found by the phone marker alone.
  INSERT INTO contacts (account_id, user_id, phone, name, company)
  VALUES (a, u, '971500405005', 'Sc405 Five', 'Five Trading') RETURNING id INTO c5;
  UPDATE contacts SET phone = 'erased-' || left(replace(id::text, '-', ''), 12) WHERE id = c5;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a, u, c5) RETURNING id INTO cv5;
  INSERT INTO internal_messages (channel_id, account_id, author_id, body) VALUES (ch, a, u, 'card five') RETURNING id INTO m5;
  INSERT INTO shared_conversations (message_id, conversation_id, shared_by, snapshot)
  VALUES (m5, cv5, u, fake || '{"contact_name": "Sc405 Five"}');
  -- An erase refused by a legal hold erased nothing: that card stays.
  INSERT INTO contacts (account_id, user_id, phone, name, company)
  VALUES (a, u, '971500405004', 'Sc405 Four', 'Four Trading') RETURNING id INTO c4;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a, u, c4) RETURNING id INTO cv4;
  INSERT INTO internal_messages (channel_id, account_id, author_id, body) VALUES (ch, a, u, 'card four') RETURNING id INTO m7;
  INSERT INTO shared_conversations (message_id, conversation_id, shared_by, snapshot)
  VALUES (m7, cv4, u, fake || '{"contact_name": "Sc405 Four"}');
  INSERT INTO privacy_requests (account_id, kind, contact_hash, actor_id, detail)
  VALUES (a, 'erase', privacy_contact_hash(a, c4), u, '{"blocked": "legal_hold"}');
  -- A malformed "erased": not erased, and it must not throw.
  INSERT INTO contacts (account_id, user_id, phone, name, company)
  VALUES (a, u, '971500405007', 'Sc405 Seven', 'Seven Trading') RETURNING id INTO c7;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a, u, c7) RETURNING id INTO cv7;
  INSERT INTO internal_messages (channel_id, account_id, author_id, body) VALUES (ch, a, u, 'card seven') RETURNING id INTO m8;
  INSERT INTO shared_conversations (message_id, conversation_id, shared_by, snapshot)
  VALUES (m8, cv7, u, fake || '{"contact_name": "Sc405 Seven", "erased": "maybe"}');

  n := privacy_shared_cards_backfill();
  ASSERT n = 3, 'the backfill count (orphan, request row, phone marker): ' || n;
  s := (SELECT snapshot FROM shared_conversations WHERE message_id = m3);
  ASSERT s = '{"erased": true, "taken_at": "2026-01-01T00:00:00Z"}'::jsonb, 'the orphan card: ' || s::text;
  s := (SELECT snapshot FROM shared_conversations WHERE message_id = m4);
  ASSERT s -> 'erased' = 'true'::jsonb AND s::text NOT LIKE '%Sc405%' AND s::text NOT LIKE '%sc405%',
         'the card of a customer erased before 405: ' || s::text;
  s := (SELECT snapshot FROM shared_conversations WHERE message_id = m5);
  ASSERT s -> 'erased' = 'true'::jsonb AND s::text NOT LIKE '%Sc405%', 'the phone-marker card: ' || s::text;
  s := (SELECT snapshot FROM shared_conversations WHERE message_id = m7);
  ASSERT s ->> 'contact_name' = 'Sc405 Four', 'a refused erase emptied the card: ' || s::text;
  s := (SELECT snapshot FROM shared_conversations WHERE message_id = m8);
  ASSERT s ->> 'contact_name' = 'Sc405 Seven', 'a malformed value counted as erased: ' || s::text;
  s := (SELECT snapshot FROM shared_conversations WHERE message_id = m2);
  ASSERT s ->> 'contact_name' = 'Sc405 Two', 'the backfill touched a live customer''s card: ' || s::text;
  n := privacy_shared_cards_backfill();
  ASSERT n = 0, 'a second backfill: ' || n;

  -- h. The malformed value is exported and erased like any live card.
  r := privacy_shared_cards_export(a, c7);
  ASSERT jsonb_array_length(r -> 'shared_conversation_cards') = 1, 'the malformed card''s export: ' || r::text;
  r := privacy_shared_cards_erase(a, c7);
  ASSERT (r -> 'counts' ->> 'shared_conversations')::int = 1, 'the malformed card''s erase: ' || r::text;
  s := (SELECT snapshot FROM shared_conversations WHERE message_id = m8);
  ASSERT s -> 'erased' = 'true'::jsonb AND s::text NOT LIKE '%Sc405%', 'the malformed card after its erase: ' || s::text;

  -- i. No client role runs any of the functions.
  ASSERT NOT has_function_privilege('anon', 'public.privacy_shared_cards_export(uuid, uuid)', 'EXECUTE')
     AND NOT has_function_privilege('authenticated', 'public.privacy_shared_cards_export(uuid, uuid)', 'EXECUTE')
     AND NOT has_function_privilege('service_role', 'public.privacy_shared_cards_export(uuid, uuid)', 'EXECUTE')
     AND NOT has_function_privilege('anon', 'public.privacy_shared_cards_erase(uuid, uuid)', 'EXECUTE')
     AND NOT has_function_privilege('authenticated', 'public.privacy_shared_cards_erase(uuid, uuid)', 'EXECUTE')
     AND NOT has_function_privilege('service_role', 'public.privacy_shared_cards_erase(uuid, uuid)', 'EXECUTE'), 'EXECUTE';
  ASSERT NOT has_function_privilege('public', 'public.privacy_shared_cards_backfill()', 'EXECUTE')
     AND NOT has_function_privilege('anon', 'public.privacy_shared_cards_backfill()', 'EXECUTE')
     AND NOT has_function_privilege('authenticated', 'public.privacy_shared_cards_backfill()', 'EXECUTE')
     AND NOT has_function_privilege('service_role', 'public.privacy_shared_cards_backfill()', 'EXECUTE')
     AND NOT has_function_privilege('public', 'public.privacy_shared_cards_chat_deleted()', 'EXECUTE')
     AND NOT has_function_privilege('anon', 'public.privacy_shared_cards_chat_deleted()', 'EXECUTE')
     AND NOT has_function_privilege('authenticated', 'public.privacy_shared_cards_chat_deleted()', 'EXECUTE')
     AND NOT has_function_privilege('service_role', 'public.privacy_shared_cards_chat_deleted()', 'EXECUTE'),
         'EXECUTE on the backfill or the trigger function';

  -- j. Registered.
  ASSERT EXISTS (SELECT 1 FROM privacy_extensions WHERE name = 'shared_conversation_cards' AND added_in = '405'
                    AND export_fn = 'privacy_shared_cards_export' AND erase_fn = 'privacy_shared_cards_erase'),
         'the privacy_extensions row';
  RAISE EXCEPTION 'sc405 rollback';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'sc405 rollback' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'privacy shared cards: ok';
END $$;
