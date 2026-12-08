-- ============================================================
-- 410: "Ready for a next product" on My worklist.
--
-- Why: broadcasts and lead assignment pull agents toward new numbers,
-- while a customer we already won is the cheapest next sale. This lists
-- the customers whose last application was approved a while ago and who
-- have nothing open, so an agent offers them another product.
--
-- worklist_next_product_customers(p_min_days, p_limit): a contact is
-- listed when
--   * its MOST RECENT case in the active account (by opened_at) has
--     outcome 'Approved' and closed_at at least p_min_days ago (default
--     30, NEXT_PRODUCT_MIN_DAYS in src/lib/worklist/next-product.ts,
--     passed from TS as 380 takes RESTART_QUIET_HOURS). An older
--     approval followed by a Declined or Withdrawn case does not count;
--   * it has no open case (closed_at IS NULL) in the account;
--   * it has not opted out (076) and is not marked do not contact (086):
--     the same predicate as 380's worklist_quiet_chats;
--   * cases with no contact (contact_id NULL) are skipped.
--
--   * SECURITY INVOKER: the cases_select and contacts_select policies
--     decide what a caller sees, as for worklist_waiting_chats (238) and
--     worklist_quiet_chats (380). "Most recent" and "no open case" are
--     therefore judged on the cases the caller can read.
--   * conversation_id: the contact's company chat (personal_owner_id IS
--     NULL) the caller can see, the most recently active one; NULL when
--     there is none, and the worklist opens the customer page instead.
--   * Longest-waiting first (closed_at ascending).
--
-- Nothing here sends or writes: a row opens the chat, and a person
-- decides what to offer.
--
-- Re-runnable: only CREATE OR REPLACE of the one function this file
-- owns. Asserted by supabase/ci/verify-worklist-next-product.sql.
-- ============================================================

CREATE OR REPLACE FUNCTION public.worklist_next_product_customers(
  p_min_days integer DEFAULT 30,
  p_limit    integer DEFAULT 50
)
RETURNS TABLE (
  contact_id      uuid,
  contact_name    text,
  contact_phone   text,
  conversation_id uuid,
  case_id         uuid,
  case_agent_id   uuid,
  product         text,
  bank_name       text,
  amount          numeric,
  closed_at       timestamptz
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
  WITH acct AS (
    SELECT public.current_account_id() AS id
  ), bounds AS (
    SELECT now() - make_interval(days => least(greatest(coalesce(p_min_days, 30), 1), 3650)) AS newest
  ), latest AS (
    SELECT DISTINCT ON (c.contact_id)
           c.id, c.contact_id, c.agent_id, c.product, c.bank_code, c.amount,
           c.outcome, c.closed_at
      FROM public.cases c, acct
     WHERE c.account_id = acct.id
       AND c.contact_id IS NOT NULL
     ORDER BY c.contact_id, c.opened_at DESC, c.id DESC
  ), due AS (
    SELECT l.*
      FROM latest l, acct, bounds b
     WHERE l.outcome = 'Approved'
       AND l.closed_at IS NOT NULL
       AND l.closed_at <= b.newest
       AND NOT EXISTS (
         SELECT 1 FROM public.cases o
          WHERE o.account_id = acct.id
            AND o.contact_id = l.contact_id
            AND o.closed_at IS NULL
       )
       AND NOT EXISTS (
         SELECT 1 FROM public.contacts ct
          WHERE ct.id = l.contact_id
            AND (ct.opted_out_at IS NOT NULL OR ct.do_not_contact_at IS NOT NULL)
       )
  )
  SELECT d.contact_id,
         ct.name,
         ct.phone,
         cv.id,
         d.id,
         d.agent_id,
         d.product,
         b.name,
         d.amount,
         d.closed_at
    FROM due d
    CROSS JOIN acct
    JOIN public.contacts ct ON ct.id = d.contact_id AND ct.account_id = acct.id
    LEFT JOIN public.case_banks b ON b.account_id = acct.id AND b.code = d.bank_code
    LEFT JOIN LATERAL (
      SELECT c.id
        FROM public.conversations c
       WHERE c.account_id = acct.id
         AND c.contact_id = d.contact_id
         AND c.personal_owner_id IS NULL
       ORDER BY c.last_message_at DESC NULLS LAST, c.id DESC
       LIMIT 1
    ) cv ON true
   ORDER BY d.closed_at ASC, d.contact_id
   LIMIT CASE WHEN coalesce(p_limit, 0) < 1 THEN 50 ELSE least(p_limit, 200) END
$$;

REVOKE ALL ON FUNCTION public.worklist_next_product_customers(integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.worklist_next_product_customers(integer, integer) TO authenticated;

COMMENT ON FUNCTION public.worklist_next_product_customers(integer, integer) IS
  'Customers whose most recent case was approved at least p_min_days (30) ago and who have no open case, longest-waiting first, as the caller''s RLS shows them; opted-out and do-not-contact customers left out. Migration 410.';
