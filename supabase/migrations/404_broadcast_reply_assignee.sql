-- ============================================================
-- 404 — a broadcast names the person its replies go to
-- (docs/agents/release-2026-11-22.md, "Chat assignment").
--
-- The owner's request: an admin running a campaign may pick ONE staff
-- member, and each recipient's FIRST reply to that campaign assigns the
-- chat to that person.
--
--  * broadcasts.reply_assignee_id: an auth user id (the same kind of id
--    as conversations.assigned_agent_id, and like it no foreign key: a
--    campaign outlives a departed person, and the function below
--    re-checks the person at reply time). NULL = nobody named, the
--    behaviour before 404 (the broadcast pool of 236, when on).
--  * The wizard writes it when it creates the broadcast: the column
--    joins 331's column grants for INSERT only. No client UPDATE: the
--    person is fixed when the broadcast is made (a draft keeps its
--    choice in broadcast_drafts.state, not here).
--  * Row rule: broadcasts_reply_assignee_insert (RESTRICTIVE, beside
--    286's broadcasts_same_account_insert): the person must be live
--    staff of the broadcast's own account (a profile there, not
--    deactivated, not a bank guest or a viewer). The admin reads those
--    profiles through profiles_select (017: is_account_member). There
--    is deliberately no UPDATE rule: a WITH CHECK is evaluated on every
--    update of the row, so a broadcast whose person has since left
--    would refuse updates that have nothing to do with them.
--  * assignment_broadcast_reply_assign(): the inbound pipeline's first
--    reply hands the chat to that person, on the service role. Same lock
--    as 256's assignment_compass_assign; unlike it, an engaged chat is
--    not refused, and a chat still held by someone who has left is
--    given (see the function). It never takes a chat from a colleague
--    who can still work it, never a personal one, and applies no
--    presence test and no chat limit.
--
-- "Live staff" is one definition in three places: this row rule, this
-- function (the named person and the chat's holder) and the wizard's
-- picker. Change all three.
--
-- Needs 236 and 256 (assignment_compass_assign, assignment_settings),
-- 286 (the broadcasts row rules) and 331 (the column grants). Apply in
-- order, once: re-applying 331 revokes the column grant below, so it
-- needs 404 again. Every statement is re-runnable. Asserted by
-- supabase/ci/verify-broadcast-reply-assignee.sql.
-- ============================================================

DO $$
BEGIN
  IF to_regprocedure('public.assignment_compass_assign(uuid, uuid, uuid, uuid, text)') IS NULL
     OR to_regclass('public.assignment_settings') IS NULL THEN
    RAISE EXCEPTION '404 needs 236/256 (assignment_compass_assign, assignment_settings)';
  END IF;
END $$;

SET lock_timeout = '5s';

-- ---------- 1. The column ----------

ALTER TABLE public.broadcasts
  ADD COLUMN IF NOT EXISTS reply_assignee_id uuid;

COMMENT ON COLUMN public.broadcasts.reply_assignee_id IS
  'Auth user id of the live staff member each recipient''s first reply is assigned to (assignment_broadcast_reply_assign). NULL = nobody named. Set when the broadcast is created, never changed by a client. Migration 404.';

-- ---------- 2. The wizard names the person when it creates the row ----------
-- 331's column grants, INSERT only: the person is fixed once the
-- broadcast exists. The revoke makes "no client UPDATE" true whatever
-- was granted on the column before. One statement, as in 331: between a
-- revoke and a grant nobody could create a broadcast that names a person.

DO $$ BEGIN
  REVOKE INSERT (reply_assignee_id), UPDATE (reply_assignee_id)
    ON public.broadcasts FROM PUBLIC, anon, authenticated;
  GRANT INSERT (reply_assignee_id) ON public.broadcasts TO authenticated;
END $$;

-- ---------- 3. Row rule: only live staff of the broadcast's account ----------

-- No rule on UPDATE (see the header). An unreleased draft of this file
-- had one: a test database that saw it must not keep it.
DROP POLICY IF EXISTS broadcasts_reply_assignee_update ON public.broadcasts;

DROP POLICY IF EXISTS broadcasts_reply_assignee_insert ON public.broadcasts;
CREATE POLICY broadcasts_reply_assignee_insert ON public.broadcasts
  AS RESTRICTIVE FOR INSERT
  WITH CHECK (
    reply_assignee_id IS NULL OR EXISTS (
      SELECT 1 FROM public.profiles p
       WHERE p.account_id = broadcasts.account_id
         AND p.user_id = broadcasts.reply_assignee_id
         AND p.deactivated_at IS NULL
         AND p.account_role::text NOT IN ('bank_guest', 'viewer')));

-- ---------- 4. The first reply goes to the named person ----------

CREATE OR REPLACE FUNCTION public.assignment_broadcast_reply_assign(
  p_account_id      uuid,
  p_conversation_id uuid,
  p_broadcast_id    uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_person uuid;
  v_conv   record;
BEGIN
  SELECT b.reply_assignee_id INTO v_person
    FROM public.broadcasts b
   WHERE b.id = p_broadcast_id AND b.account_id = p_account_id;
  IF v_person IS NULL THEN
    RETURN jsonb_build_object('assigned_to', NULL, 'reason', 'no_assignee');
  END IF;

  -- The rotation lock (236): one automatic assigner at a time per account.
  PERFORM pg_advisory_xact_lock(hashtextextended('assignment_rotation:' || p_account_id::text, 0));

  SELECT c.id, c.account_id, c.personal_owner_id, c.assigned_agent_id
    INTO v_conv
    FROM public.conversations c
   WHERE c.id = p_conversation_id
   FOR UPDATE;
  IF NOT FOUND OR v_conv.account_id IS DISTINCT FROM p_account_id THEN
    RETURN jsonb_build_object('assigned_to', NULL, 'reason', 'not_found');
  END IF;
  IF v_conv.personal_owner_id IS NOT NULL THEN
    RETURN jsonb_build_object('assigned_to', NULL, 'reason', 'personal');
  END IF;
  -- Never taken from a colleague who can still work it, the named
  -- person included. A chat still held by someone who has left
  -- (deactivated, a viewer now, or with no profile here any more) has
  -- nobody to answer it, and a reply left there is seen by no one's
  -- Inbox: it is given, as an unassigned chat is.
  IF v_conv.assigned_agent_id IS NOT NULL AND EXISTS (
       SELECT 1 FROM public.profiles p
        WHERE p.account_id = p_account_id
          AND p.user_id = v_conv.assigned_agent_id
          AND p.deactivated_at IS NULL
          AND p.account_role::text NOT IN ('bank_guest', 'viewer')) THEN
    RETURN jsonb_build_object('assigned_to', NULL, 'reason', 'already_assigned');
  END IF;
  -- Deliberately NO human_engaged_at test, unlike rotation and Compass:
  -- human_engaged_at is write-once (067), so almost every existing
  -- customer's chat has it, and the admin named this person for this
  -- campaign. A chat with no assignee belongs to nobody. No presence
  -- test and no chat limit either: the admin's explicit choice.

  -- Live staff of this account NOW (the row rule's test, again: the
  -- person may have left since the campaign was made).
  IF NOT EXISTS (
       SELECT 1 FROM public.profiles p
        WHERE p.account_id = p_account_id
          AND p.user_id = v_person
          AND p.deactivated_at IS NULL
          AND p.account_role::text NOT IN ('bank_guest', 'viewer')) THEN
    RETURN jsonb_build_object('assigned_to', NULL, 'reason', 'assignee_not_eligible');
  END IF;

  -- 067's trigger stamps human_engaged_at, 027 rings the assignee, 169
  -- moves the contact's owner with the chat (as every assignment does).
  UPDATE public.conversations
     SET assigned_agent_id = v_person
   WHERE id = p_conversation_id;

  RETURN jsonb_build_object('assigned_to', v_person, 'reason', 'assigned');
END;
$$;

REVOKE ALL ON FUNCTION public.assignment_broadcast_reply_assign(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assignment_broadcast_reply_assign(uuid, uuid, uuid) TO service_role;

COMMENT ON FUNCTION public.assignment_broadcast_reply_assign(uuid, uuid, uuid) IS
  'First reply to a broadcast that names a person (reply_assignee_id): a company chat with no assignee, or one still held by someone who has left, goes to that person if they are still live staff, engaged or not. Never a chat a live colleague holds, never a personal one; no presence or limit test. Service role only. Migration 404.';

RESET lock_timeout;
