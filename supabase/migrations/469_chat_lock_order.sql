-- 469: two people in one channel of team chat no longer stop each other.
--
-- Since 468 every write first reads its channel FOR KEY SHARE
-- (chat_assert_can_write), so that it waits for a change of the channel's
-- type. Two functions lock more than that, in an order that could deadlock:
-- both wait, and after a second PostgreSQL stops one with an error.
--
--   * chat_set_pin took the channel FOR UPDATE next. Two people who pinned
--     at the same moment each held the read the other's lock waits for. FOR
--     NO KEY UPDATE does not wait for a read and still lets one of them in at
--     a time, which the limit of 100 pins needs.
--   * chat_edit_message took the message first and the channel second,
--     chat_delete_channel the other way round. It takes the channel first now.
--
-- Nothing else changes in either body. They are 157's and 368's: run this
-- file again after one of those.
--
-- Safe to run twice. Needs 368 and 468. supabase/ci/verify-chat-lock-order.sql
-- asserts it.

CREATE OR REPLACE FUNCTION public.chat_set_pin(p_message uuid, p_pinned boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_msg public.internal_messages;
BEGIN
  SELECT * INTO v_msg FROM public.internal_messages WHERE id = p_message;
  IF NOT FOUND OR NOT public.chat_can_read_channel(v_msg.channel_id) THEN
    RAISE EXCEPTION 'chat_set_pin: message not found' USING ERRCODE = 'P0002';
  END IF;
  PERFORM public.chat_assert_can_write(v_msg.channel_id, true);
  PERFORM public.chat_assert_permission(v_msg.account_id, 'pin_messages');  -- 157: pin and unpin
  -- Serialise the 100 cap. 469: not FOR UPDATE, which waits for everyone who
  -- has passed chat_assert_can_write above, and they for us.
  PERFORM 1 FROM public.chat_channels WHERE id = v_msg.channel_id FOR NO KEY UPDATE;
  IF p_pinned THEN
    IF (SELECT count(*) FROM public.message_pins WHERE channel_id = v_msg.channel_id) >= 100 THEN
      RAISE EXCEPTION 'chat_set_pin: a channel can have at most 100 pins' USING ERRCODE = '23514';
    END IF;
    INSERT INTO public.message_pins (channel_id, message_id, pinned_by)
    VALUES (v_msg.channel_id, p_message, auth.uid()) ON CONFLICT DO NOTHING;
  ELSE
    DELETE FROM public.message_pins WHERE channel_id = v_msg.channel_id AND message_id = p_message;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.chat_edit_message(p_message uuid, p_body text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_msg      public.internal_messages;
  v_mentions uuid[];
  v_removed  uuid[];
BEGIN
  -- 469: the channel before the message, as chat_delete_channel takes them.
  PERFORM 1 FROM public.chat_channels c
    JOIN public.internal_messages m ON m.channel_id = c.id
   WHERE m.id = p_message FOR KEY SHARE OF c;
  SELECT * INTO v_msg FROM public.internal_messages WHERE id = p_message FOR UPDATE;
  IF NOT FOUND OR NOT public.chat_can_read_channel(v_msg.channel_id) THEN
    RAISE EXCEPTION 'chat_edit_message: message not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_msg.author_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'chat_edit_message: only the author can edit' USING ERRCODE = '42501';
  END IF;
  IF v_msg.deleted_at IS NOT NULL OR v_msg.erased_at IS NOT NULL THEN
    RAISE EXCEPTION 'chat_edit_message: message was deleted' USING ERRCODE = '42501';
  END IF;
  PERFORM public.chat_assert_can_write(v_msg.channel_id, false);
  -- 157: only the author edits, so edit_own and the edit window always apply.
  PERFORM public.chat_assert_permission(v_msg.account_id, 'edit_own');
  PERFORM public.chat_assert_window(v_msg, 'edit');
  UPDATE public.internal_messages SET body = p_body WHERE id = p_message;
  -- The bell rows keep a copy of the body: rebuild it from the new text,
  -- or a recipient keeps reading what was edited away (the edit history
  -- is owner/admin only).
  UPDATE public.notifications
     SET body = public.chat_bell_body(p_body, v_msg.account_id)
   WHERE account_id = v_msg.account_id
     AND type IN ('chat_mention','chat_dm','chat_thread_reply','chat_broadcast')
     AND meta->>'message_id' = p_message::text
     -- 307: not the bell of somebody who may no longer read the channel
     AND public.chat_user_can_read_channel(v_msg.channel_id, user_id, true);

  -- 277: the mentions are those of the new text, by chat_post_message's
  -- rules. @channel / @here are not recalculated: an edit notifies nobody
  -- but the people it names.
  SELECT coalesce(array_agg(DISTINCT (t[1])::uuid), '{}') INTO v_mentions
    FROM regexp_matches(p_body, '<@([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})>', 'g') t;
  WITH gone AS (
    DELETE FROM public.message_mentions
     WHERE message_id = p_message AND user_id <> ALL (v_mentions)
    RETURNING user_id)
  SELECT coalesce(array_agg(DISTINCT user_id), '{}') INTO v_removed FROM gone;
  -- 368: a person this edit no longer names loses the mention's bell,
  -- and its push if it has not gone out (push_on_notification tags it
  -- 'bell:<id>'). A DM, thread-reply or broadcast bell stays.
  IF cardinality(v_removed) > 0 THEN
    DELETE FROM public.chat_notifications
     WHERE message_id = p_message AND kind = 'mention'
       AND user_id = ANY (v_removed);
    WITH b AS (
      DELETE FROM public.notifications
       WHERE account_id = v_msg.account_id
         AND type = 'chat_mention'
         AND meta->>'message_id' = p_message::text
         AND user_id = ANY (v_removed)
      RETURNING id, user_id)
    DELETE FROM public.push_outbox o
     USING b
     WHERE o.tag = 'bell:' || b.id
       AND o.user_id = b.user_id
       AND o.account_id = v_msg.account_id
       AND o.sent_at IS NULL;
  END IF;
  -- Only a mention this edit added rings, and nobody this message has
  -- already rung (as a mention, a DM, a thread reply or a broadcast).
  WITH added AS (
    INSERT INTO public.message_mentions (message_id, user_id)
    SELECT p_message, u FROM unnest(v_mentions) u
     WHERE public.chat_user_can_read_channel(v_msg.channel_id, u, true)
    ON CONFLICT DO NOTHING
    RETURNING user_id)
  INSERT INTO public.chat_notifications (user_id, account_id, message_id, kind)
  SELECT a.user_id, v_msg.account_id, p_message, 'mention'
    FROM added a WHERE a.user_id <> v_msg.author_id
  ON CONFLICT (user_id, message_id) DO NOTHING;
END $function$;
