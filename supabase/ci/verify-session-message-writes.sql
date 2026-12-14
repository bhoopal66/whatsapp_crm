-- Migration 323: a session records no message and writes only the granted
-- columns of a chat; message_send_allowed answers what the policies answered;
-- the server's own record of a reply has every effect the session's had.
-- One statement; rolled back by the sentinel at its end.
DO $$
DECLARE
  u uuid := '00000000-0000-4000-8000-000000323001';        -- owner
  u_agent uuid := '00000000-0000-4000-8000-000000323002';
  u_other uuid := '00000000-0000-4000-8000-000000323003';  -- another workspace
  u_viewer uuid := '00000000-0000-4000-8000-000000323004';
  u_agent2 uuid := '00000000-0000-4000-8000-000000323005';
  a uuid; ct uuid; ct2 uuid; ct3 uuid; cv uuid; cv2 uuid; ch uuid; q text; r record; b boolean; by_policy boolean; n int;
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES (u, 'sm323-a@example.invalid'), (u_agent, 'sm323-b@example.invalid'),
    (u_other, 'sm323-c@example.invalid'), (u_viewer, 'sm323-d@example.invalid'), (u_agent2, 'sm323-e@example.invalid');
  SELECT account_id INTO a FROM profiles WHERE user_id = u;
  UPDATE profiles SET account_id = a, account_role = 'agent' WHERE user_id IN (u_agent, u_agent2);
  UPDATE profiles SET account_id = a, account_role = 'viewer' WHERE user_id = u_viewer;
  INSERT INTO contacts (account_id, user_id, phone) VALUES (a, u_agent, '971503230001') RETURNING id INTO ct;
  INSERT INTO contacts (account_id, user_id, phone) VALUES (a, u, '971503230002') RETURNING id INTO ct2;
  INSERT INTO contacts (account_id, user_id, phone) VALUES (a, u_agent, '971503230003') RETURNING id INTO ct3;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a, u_agent, ct) RETURNING id INTO cv;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a, u, ct2) RETURNING id INTO cv2;
  INSERT INTO ai_configs (account_id, provider, model, api_key, is_active, auto_reply_enabled, pause_on_agent_reply)
    VALUES (a, 'openai', 'x', 'x', true, true, true);
  INSERT INTO messages (conversation_id, sender_type, content_type, content_text, message_id)
    VALUES (cv, 'customer', 'text', 'hello', 'sm323-in');
  ASSERT (SELECT customer_waiting_since FROM conversations WHERE id = cv) IS NOT NULL, 'the fixture does not wait';

  -- 1. Refused: the record of a message, and every other column of a chat.
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u_agent, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', u_agent::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  SET LOCAL ROLE authenticated;
  FOREACH q IN ARRAY ARRAY[
    format('INSERT INTO messages (conversation_id, sender_type, sender_id, content_text, status) VALUES (%L, ''agent'', %L, ''never sent'', ''sent'')', cv, u_agent),
    format('UPDATE messages SET content_text = ''x'' WHERE conversation_id = %L', cv),
    format('DELETE FROM messages WHERE conversation_id = %L', cv),
    format('DELETE FROM conversations WHERE id = %L', cv),
    format('INSERT INTO conversations (account_id, user_id, contact_id) VALUES (%L, %L, %L)', a, u, ct3),
    format('INSERT INTO conversations (account_id, user_id, contact_id, last_message_text) VALUES (%L, %L, %L, ''x'')', a, u_agent, ct3)
  ] LOOP
    BEGIN
      EXECUTE q;
      ASSERT false, 'written past the server: ' || q;
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  END LOOP;
  ASSERT (SELECT customer_waiting_since FROM conversations WHERE id = cv) IS NOT NULL, 'the wait was cleared by a session';
  RESET ROLE;

  -- Exactly the columns the screens and routes write. 432 adds the draft's
  -- source: the draft route puts back the label of a draft it restores.
  SELECT string_agg(attname, ',' ORDER BY attname) INTO q FROM pg_attribute
   WHERE attrelid = 'public.conversations'::regclass AND attnum > 0 AND NOT attisdropped
     AND has_column_privilege('authenticated', attrelid, attnum, 'UPDATE');
  ASSERT q = 'ai_attention_at,ai_autoreply_disabled,ai_handoff_reason,ai_handoff_summary,ai_paused_at,ai_paused_reason,'
    || 'ai_pending_draft,ai_pending_draft_at,ai_pending_draft_source,ai_reply_count,assigned_agent_id,chat_sub_tag_id,chat_tag_id,unread_count',
    'a session updates other columns: ' || q;
  SELECT string_agg(attname, ',' ORDER BY attname) INTO q FROM pg_attribute
   WHERE attrelid = 'public.conversations'::regclass AND attnum > 0 AND NOT attisdropped
     AND has_column_privilege('authenticated', attrelid, attnum, 'INSERT');
  ASSERT q = 'account_id,assigned_agent_id,channel_id,contact_id,personal_owner_id,user_id', 'a session starts a chat with: ' || q;
  ASSERT NOT has_any_column_privilege('anon', 'public.conversations', 'INSERT, UPDATE')
     AND NOT has_any_column_privilege('anon', 'public.messages', 'INSERT, UPDATE')
     AND NOT has_any_column_privilege('authenticated', 'public.messages', 'INSERT, UPDATE'), 'a message grant is left';
  ASSERT NOT has_function_privilege('anon', 'public.message_send_allowed(uuid,uuid)', 'EXECUTE')
     AND has_function_privilege('authenticated', 'public.message_send_allowed(uuid,uuid)', 'EXECUTE'), 'who may ask';

  -- 2. Kept: what the routes and screens write, and starting one's own chat.
  SET LOCAL ROLE authenticated;
  UPDATE conversations SET unread_count = 0, assigned_agent_id = NULL, ai_autoreply_disabled = false,
         ai_attention_at = NULL, ai_paused_reason = NULL, ai_paused_at = NULL, ai_reply_count = 0,
         ai_handoff_summary = NULL, ai_handoff_reason = NULL, ai_pending_draft = NULL, ai_pending_draft_at = NULL
   WHERE id = cv;
  GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 1, 'the chat''s own agent no longer changes it';
  INSERT INTO conversations (account_id, user_id, contact_id, assigned_agent_id) VALUES (a, u_agent, ct3, u_agent);
  RESET ROLE;

  -- 3. The answer is the policies'. Their own answer is taken with the old
  -- grant lent, each insert undone.
  GRANT INSERT ON messages TO authenticated;
  FOR r IN SELECT p.who, c.conv FROM (VALUES (u), (u_agent), (u_other), (u_viewer), (u_agent2)) p(who),
                                     (VALUES (cv), (cv2), (gen_random_uuid())) c(conv) LOOP
    PERFORM set_config('request.jwt.claims', json_build_object('sub', r.who, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', r.who::text, true);
    SET LOCAL ROLE authenticated;
    b := message_send_allowed(r.conv, NULL);
    BEGIN
      INSERT INTO messages (conversation_id, sender_type, sender_id, content_text, status)
        VALUES (r.conv, 'agent', r.who, 'x', 'sent');
      RAISE EXCEPTION 'undo' USING ERRCODE = 'ZT323';
    EXCEPTION WHEN SQLSTATE 'ZT323' THEN by_policy := true;
      WHEN insufficient_privilege THEN by_policy := false; END;
    RESET ROLE;
    ASSERT b = by_policy, format('%s in %s: asked %s, policies %s', r.who, r.conv, b, by_policy);
    ASSERT b = (r.conv IN (cv, cv2) AND (r.who = u OR (r.who = u_agent AND r.conv = cv))),
      format('%s in %s: %s', r.who, r.conv, b);
  END LOOP;
  REVOKE INSERT ON messages FROM authenticated;

  -- 4. The server's record: the same effects, named after the sender.
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  UPDATE conversations SET ai_attention_at = now(), insight_attention_at = now(),
         insight_attention_reason = 'upset' WHERE id = cv;
  SET LOCAL ROLE service_role;
  INSERT INTO messages (conversation_id, sender_type, sender_id, content_text, status)
    VALUES (cv, 'agent', u_agent, 'sent', 'sent');
  UPDATE conversations SET last_message_text = 'sent', last_message_at = now() WHERE id = cv;
  RESET ROLE;
  SELECT * INTO r FROM conversations WHERE id = cv;
  ASSERT r.customer_waiting_since IS NULL, 'the customer still waits';
  ASSERT r.ai_autoreply_disabled AND r.ai_paused_reason = 'agent_reply' AND r.ai_attention_at IS NULL, 'the bot is not paused';
  ASSERT r.human_engaged_at IS NOT NULL AND r.assigned_agent_id IS NULL, 'the person is not recorded';
  ASSERT r.insight_attention_at IS NULL AND EXISTS (
    SELECT 1 FROM conversation_events e WHERE e.conversation_id = cv AND e.kind = 'insight_attention_cleared'
       AND e.actor_user_id = u_agent), 'the attention pin is not cleared in the sender''s name';

  RAISE EXCEPTION 'sm323 rollback';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'sm323 rollback' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'session message writes: ok';
END $$;
