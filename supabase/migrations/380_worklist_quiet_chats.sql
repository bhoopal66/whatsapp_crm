-- ============================================================
-- 380: "Gone quiet" on My worklist.
--
-- worklist_quiet_chats(p_limit, p_min_hours, p_max_days): the company
-- chats where we wrote last and the customer has not answered for at
-- least p_min_hours (default 48, RESTART_QUIET_HOURS in
-- src/lib/chat-assist/restart.ts) and at most p_max_days (default 30;
-- older ones are Recycle's, 251). The other half of 238's waiting
-- customers: a chat is in one list or neither, never both.
--
--   * SECURITY INVOKER: the conversations policies (set-based since 217)
--     decide which chats a caller sees, as for worklist_waiting_chats.
--   * Not listed: closed and personal chats, a customer who opted out
--     (076) or is marked do not contact (086), and a chat whose customer
--     is waiting (237's customer_waiting_since is set).
--   * Most recently quiet first: the freshest chats are the ones a
--     short message most often brings back.
--   * customer_ever_wrote: false when only we have written (a campaign
--     nobody answered), which the worklist says in words.
--
-- Nothing here sends or writes: a row opens the chat, where the
-- Assistant drafts the message and a person sends it.
--
-- Reads in idx_conversations_account_last_msg's order (059). Re-runnable:
-- only CREATE OR REPLACE of the one function this file owns.
-- Asserted by supabase/ci/verify-worklist-quiet.sql.
-- ============================================================

CREATE OR REPLACE FUNCTION public.worklist_quiet_chats(
  p_limit     integer DEFAULT 50,
  p_min_hours integer DEFAULT 48,
  p_max_days  integer DEFAULT 30
)
RETURNS TABLE (
  conversation_id     uuid,
  contact_id          uuid,
  contact_name        text,
  contact_phone       text,
  assigned_agent_id   uuid,
  quiet_since         timestamptz,
  customer_ever_wrote boolean,
  unassigned          boolean
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  WITH acct AS (
    SELECT public.current_account_id() AS id
  ), bounds AS (
    SELECT now() - make_interval(hours => least(greatest(coalesce(p_min_hours, 48), 1), 24 * 30)) AS newest,
           now() - make_interval(days => least(greatest(coalesce(p_max_days, 30), 1), 90)) AS oldest
  ), quiet AS (
    SELECT c.id, c.contact_id, c.assigned_agent_id, c.last_message_at
      FROM public.conversations c, acct, bounds b
     WHERE c.account_id = acct.id
       AND c.personal_owner_id IS NULL
       AND c.status <> 'closed'
       AND c.customer_waiting_since IS NULL
       AND c.last_message_at IS NOT NULL
       AND c.last_message_at <= b.newest
       AND c.last_message_at >= b.oldest
       AND NOT EXISTS (
         SELECT 1 FROM public.contacts ct
          WHERE ct.id = c.contact_id
            AND (ct.opted_out_at IS NOT NULL OR ct.do_not_contact_at IS NOT NULL)
       )
     ORDER BY c.last_message_at DESC, c.id DESC
     LIMIT CASE WHEN coalesce(p_limit, 0) < 1 THEN 50 ELSE least(p_limit, 200) END
  )
  SELECT q.id,
         q.contact_id,
         ct.name,
         ct.phone,
         q.assigned_agent_id,
         q.last_message_at,
         EXISTS (SELECT 1 FROM public.messages m
                  WHERE m.conversation_id = q.id
                    AND m.sender_type = 'customer'),
         q.assigned_agent_id IS NULL
    FROM quiet q
    LEFT JOIN public.contacts ct ON ct.id = q.contact_id
   ORDER BY q.last_message_at DESC, q.id DESC
$$;

REVOKE ALL ON FUNCTION public.worklist_quiet_chats(integer, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.worklist_quiet_chats(integer, integer, integer) TO authenticated, service_role;

COMMENT ON FUNCTION public.worklist_quiet_chats(integer, integer, integer) IS
  'Company chats where we wrote last and the customer has been quiet for p_min_hours (48) to p_max_days (30), most recent first, as the caller''s RLS shows them; opted-out and do-not-contact customers left out. Migration 380.';
