-- ============================================================
-- 408 — a broadcast skips numbers that are already being worked
--
-- The owner's request: the broadcast wizard carries a box, ticked by
-- default, "skip numbers that already have an active chat or an open
-- account application". A campaign message to a customer someone is
-- talking to, or whose application is in progress, cuts across that
-- work. A chat with no message for the chosen period (default 90 days;
-- the wizard offers 30/60/90/180) is not active. A workspace holds one
-- contact per number (022), so the rule works on contact ids.
--
--  * broadcasts.skip_active_days: the period the campaign was built
--    with. NULL = built without the rule (switched off, or a campaign
--    from before 408). INSERT-only for clients, like skip_recent_days
--    (301, 331) and reply_assignee_id (404): the rule is fixed once the
--    campaign exists.
--  * broadcast_busy_contacts(days): the wizard, as the signed-in admin,
--    asks once for every busy contact of the ACTIVE workspace and leaves
--    them out of the audience.
--  * broadcast_contact_busy(account, contact, days): the delivery, on
--    the service role, asks again for each recipient just before its
--    send, because a customer may write in or open an application
--    between the build and the send ('open_case', 'active_chat' or NULL).
--
-- "Busy" is ONE rule written twice: (a) a chat of the contact whose
-- last_message_at is within the period, or (b) a case of the contact
-- with closed_at IS NULL. supabase/ci/verify-broadcast-skip-active.sql
-- asks both functions about the same contacts and fails when they
-- disagree. Change one, change both.
--
-- Being sent a broadcast never makes a chat active: a broadcast send
-- writes no row into messages and does not touch conversations (the
-- gateways' copies of our own sends are dropped), so last_message_at
-- does not move. A customer's reply to one does move it.
--
-- No new index: idx_conversations_contact_id, idx_conversations_account,
-- cases_account_contact_idx and cases_account_closed_idx serve both.
--
-- Additive: the build before 408 never names the column or calls the
-- functions, so 408 is applied BEFORE the build swap. Re-runnable.
-- Apply after 331 and 404, in order, once: re-applying 331 revokes the
-- column grant below, as it does 404's.
--
-- Apply as a role that bypasses row-level security (postgres on
-- Supabase), like 122 and 407: both functions run as their owner and
-- read conversations and cases, and cases FORCEs its policies (122).
-- Owned by any other role, the delivery's call (the service role, no
-- signed-in person) would be shown no case and answer "not busy" for a
-- customer with an open application. The file refuses instead.
-- ============================================================

SET lock_timeout = '5s';

-- Every refusal before the first DDL.
DO $$ BEGIN
  IF NOT (SELECT r.rolsuper OR r.rolbypassrls
            FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) THEN
    RAISE EXCEPTION '408: apply as a role that bypasses row-level security (postgres on Supabase): both functions run as their owner and must see every chat and case of the workspace';
  END IF;
END $$;

-- ---------- 1. The column ----------

ALTER TABLE public.broadcasts
  ADD COLUMN IF NOT EXISTS skip_active_days integer
    CHECK (skip_active_days BETWEEN 1 AND 365);

COMMENT ON COLUMN public.broadcasts.skip_active_days IS
  'Days of silence after which a chat no longer counts as active: the campaign skipped contacts with a chat active within this period or an open case (broadcast_busy_contacts, broadcast_contact_busy). NULL = built without the rule. Set when the broadcast is created, never changed by a client. Migration 408.';

-- ---------- 2. The wizard sets it when it creates the row ----------
-- 331's column grants, INSERT only: the rule is fixed once the campaign
-- exists. The revoke makes "no client UPDATE" true whatever was granted
-- on the column before. One statement, as in 331 and 404: between a
-- revoke and a grant nobody could create a broadcast with the rule.

DO $$ BEGIN
  REVOKE INSERT (skip_active_days), UPDATE (skip_active_days)
    ON public.broadcasts FROM PUBLIC, anon, authenticated;
  GRANT INSERT (skip_active_days) ON public.broadcasts TO authenticated;
END $$;

RESET lock_timeout;

-- ---------- 3. Every busy contact of the caller's workspace ----------
-- SECURITY DEFINER so the answer covers the whole workspace, not only
-- the chats and cases the caller's row-level security hands them: a
-- campaign must skip every busy customer. It returns ids only, of the
-- caller's ACTIVE workspace only, and only to an admin, who can send a
-- broadcast to any of them anyway.

CREATE OR REPLACE FUNCTION public.broadcast_busy_contacts(p_days integer)
RETURNS uuid[]
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account uuid;
BEGIN
  IF p_days IS NULL OR p_days NOT BETWEEN 1 AND 365 THEN
    RAISE EXCEPTION 'The period must be between 1 and 365 days' USING ERRCODE = '22023';
  END IF;
  -- NULL for a partner-bank guest (082): refused like any non-admin.
  v_account := public.current_account_id();
  IF NOT (v_account IS NOT NULL AND public.is_account_member(v_account, 'admin')) THEN
    RAISE EXCEPTION 'Only an admin can build a campaign' USING ERRCODE = '42501';
  END IF;
  -- Never NULL: an empty array when nobody is busy.
  RETURN ARRAY(
    SELECT c.contact_id
      FROM public.conversations c
     WHERE c.account_id = v_account
       AND c.contact_id IS NOT NULL
       AND c.last_message_at >= now() - make_interval(days => p_days)
    UNION
    SELECT k.contact_id
      FROM public.cases k
     WHERE k.account_id = v_account
       AND k.contact_id IS NOT NULL
       AND k.closed_at IS NULL);
END;
$$;

REVOKE ALL ON FUNCTION public.broadcast_busy_contacts(integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.broadcast_busy_contacts(integer) TO authenticated;

COMMENT ON FUNCTION public.broadcast_busy_contacts(integer) IS
  'Contact ids of the caller''s active workspace with a chat whose last message is within p_days, or an open case (closed_at IS NULL). Admins only; an empty array when nobody is busy. Restates broadcast_contact_busy''s rule: change one, change both (supabase/ci/verify-broadcast-skip-active.sql compares them). Migration 408.';

-- ---------- 4. One recipient, just before its send ----------
-- A wrong call raises, never answers "not busy": a NULL here would send
-- the campaign to someone the admin asked to skip.

CREATE OR REPLACE FUNCTION public.broadcast_contact_busy(
  p_account uuid,
  p_contact uuid,
  p_days    integer
)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_account IS NULL OR p_contact IS NULL OR p_days IS NULL
     OR p_days NOT BETWEEN 1 AND 365 THEN
    RAISE EXCEPTION 'An account, a contact and a period of 1 to 365 days are required'
      USING ERRCODE = '22023';
  END IF;
  -- When both hold, the open case is the reason given.
  IF EXISTS (
       SELECT 1 FROM public.cases k
        WHERE k.account_id = p_account
          AND k.contact_id = p_contact
          AND k.closed_at IS NULL) THEN
    RETURN 'open_case';
  END IF;
  IF EXISTS (
       SELECT 1 FROM public.conversations c
        WHERE c.account_id = p_account
          AND c.contact_id = p_contact
          AND c.last_message_at >= now() - make_interval(days => p_days)) THEN
    RETURN 'active_chat';
  END IF;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.broadcast_contact_busy(uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.broadcast_contact_busy(uuid, uuid, integer) TO service_role;

COMMENT ON FUNCTION public.broadcast_contact_busy(uuid, uuid, integer) IS
  'Why a broadcast recipient is skipped just before its send: ''open_case'' (a case with closed_at IS NULL), else ''active_chat'' (a chat whose last message is within p_days), else NULL. Raises on a NULL argument or a period outside 1..365. Service role only. Restates broadcast_busy_contacts''s rule: change one, change both (supabase/ci/verify-broadcast-skip-active.sql compares them). Migration 408.';
