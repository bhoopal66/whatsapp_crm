-- 323: a person's own database session never writes a message, and writes
-- only the columns of a chat the screens write.
--
-- A signed-in person could, through PostgREST, record a message that was
-- never sent in a chat they see (which also stopped the customer's waiting
-- clock), and change columns of the chat no screen offers: its owner, its
-- last message, its number, its age. The chat records are evidence. Sends go
-- through the server: it asks message_send_allowed on the sender's own session
-- BEFORE the gateway, then records with the service role. The triggers on a
-- recorded reply read NEW.sender_id, never the session, so they are unchanged.
--
-- A session keeps: the assignee, the unread counter, the chat tags, and the
-- AI pause and draft fields (their guards and history need auth.uid());
-- starting a chat, always its own.
--
-- message_send_allowed RESTATES messages_insert (284) and
-- messages_coordinator_insert (133): change them together.
-- conversations_session_guard restates 284's: re-run 323 after 284 and after
-- any file that grants these tables. DEPLOY THE BUILD FIRST: an older one
-- still inserts the message with the session, after it was sent. Safe to run
-- twice. supabase/ci/verify-session-message-writes.sql asserts it.

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '323 must be applied by a superuser or BYPASSRLS role';
  END IF;
  IF to_regprocedure('public.conversations_session_guard()') IS NULL
     OR to_regprocedure('public.personal_number_visible_ids()') IS NULL THEN
    RAISE EXCEPTION '323: apply 217 and 284 first';
  END IF;
END $$;

-- ---------- 1. May this person send in this chat, on this number ----------
CREATE OR REPLACE FUNCTION public.message_send_allowed(p_conversation uuid, p_channel uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT auth.uid() IS NOT NULL AND EXISTS (
    SELECT 1
      FROM public.conversations c
     WHERE c.id = p_conversation
       AND c.account_id = (SELECT public.current_account_id())
       AND (
         -- messages_insert
         ((SELECT public.current_role_rank()) >= 2
          AND ((SELECT public.current_role_rank()) >= 4
               OR CASE WHEN c.personal_owner_id IS NULL THEN
                    c.user_id IN (SELECT public.contact_visibility_people())
                    OR c.assigned_agent_id IN (SELECT public.contact_visibility_people())
                    OR c.channel_id IN (SELECT public.personal_number_visible_ids())
                  ELSE
                    c.personal_owner_id IN (SELECT public.contact_visibility_people())
                  END))
         -- messages_coordinator_insert (under conversations_coordinator_select)
         OR (c.personal_owner_id IS NULL
             AND p_channel IS NOT NULL
             AND (p_channel = c.channel_id OR p_channel = c.send_channel_id)
             AND public.coordinator_share_grants(c.id))
       )
  );
$$;
REVOKE ALL ON FUNCTION public.message_send_allowed(uuid, uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.message_send_allowed(uuid, uuid) TO authenticated;

-- ---------- 2. A chat is started as one's own ----------
CREATE OR REPLACE FUNCTION public.conversations_session_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.contact_id IS DISTINCT FROM OLD.contact_id
       OR NEW.account_id IS DISTINCT FROM OLD.account_id THEN
      RAISE EXCEPTION 'A chat cannot be moved to another contact or workspace'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.personal_owner_id IS NOT NULL AND NOT (
       NEW.personal_owner_id IS NOT DISTINCT FROM auth.uid()
       AND public.is_account_member(NEW.account_id, 'agent')
       AND EXISTS (
         SELECT 1 FROM public.whatsapp_config w
          WHERE w.id = NEW.channel_id
            AND w.account_id = NEW.account_id
            AND w.is_personal
            AND w.user_id = NEW.personal_owner_id
       )
     ) THEN
    RAISE EXCEPTION 'A personal chat can only be started by its owner, on their own personal number'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.user_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'A chat is started in your own name'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$function$;

-- ---------- 3. Grants ----------
-- PostgREST learns the function before sessions lose the insert, and a send
-- in flight that could not ask yet still records itself.
NOTIFY pgrst, 'reload schema';
SELECT pg_sleep(15);

-- One statement: between them nobody could assign a chat or clear a count.
DO $$ BEGIN
  REVOKE INSERT, UPDATE, DELETE ON TABLE public.messages FROM PUBLIC, anon, authenticated;
  REVOKE INSERT, UPDATE, DELETE ON TABLE public.conversations FROM PUBLIC, anon, authenticated;
  GRANT INSERT (account_id, user_id, contact_id, assigned_agent_id, personal_owner_id, channel_id)
    ON TABLE public.conversations TO authenticated;
  GRANT UPDATE (assigned_agent_id, unread_count, chat_tag_id, chat_sub_tag_id,
                ai_autoreply_disabled, ai_attention_at, ai_paused_reason, ai_paused_at,
                ai_reply_count, ai_handoff_summary, ai_handoff_reason,
                ai_pending_draft, ai_pending_draft_at)
    ON TABLE public.conversations TO authenticated;
  -- 432 adds the draft's source to these (the draft route puts back the
  -- label of a draft it restores). A re-run of this file after 432 must
  -- not take it away: the REVOKE above drops every column grant.
  IF EXISTS (SELECT 1 FROM pg_attribute
              WHERE attrelid = 'public.conversations'::regclass
                AND attname = 'ai_pending_draft_source' AND NOT attisdropped) THEN
    GRANT UPDATE (ai_pending_draft_source) ON TABLE public.conversations TO authenticated;
  END IF;
END $$;

RESET lock_timeout;
