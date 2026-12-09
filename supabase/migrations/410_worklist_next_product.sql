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
--   * its MOST RECENT case in the active account, account-wide (by
--     opened_at, then id), has outcome 'Approved' and closed_at at least
--     p_min_days ago (default 30, NEXT_PRODUCT_MIN_DAYS in
--     src/lib/worklist/next-product.ts, passed from TS as 380 takes
--     RESTART_QUIET_HOURS), and the caller can read that case. An older
--     approval followed by a Declined or Withdrawn case does not count;
--   * it has no open case (closed_at IS NULL) in the account, whoever
--     holds it;
--   * it has not opted out (076) and is not marked do not contact (086):
--     the same predicate as 380's worklist_quiet_chats;
--   * cases with no contact (contact_id NULL) are skipped.
--
--   * "Most recent" and "no open case" are judged on EVERY case of the
--     account, not on the cases the caller can read. An agent reads only
--     the cases they hold (case_role, 122/161), so judged under RLS a
--     customer whose newer application sits with a colleague (open, or
--     declined) looked ready on the first agent's list, and they pitched
--     a customer that colleague was mid-application with.
--     private.worklist_contact_latest_case(contact) answers it without
--     RLS: the id of the contact's latest case when that case is
--     Approved and nothing is open, else NULL. It returns one case id and
--     nothing else, and lives in the schema `private`, which the API does
--     not expose (407; NEVER add `private` to PGRST_DB_SCHEMAS), so no
--     client can call it: only this function, which compares the id with
--     a case the caller has already read.
--   * Everything else stays SECURITY INVOKER: the shown row is a case the
--     caller reads under cases_select, and it is listed only when its id
--     IS that latest case, so the product, bank and amount come from a
--     case RLS gave the caller, and an older readable approval under a
--     newer approval held by a colleague is not shown. contacts_select
--     decides which customers appear, as for worklist_waiting_chats (238)
--     and worklist_quiet_chats (380).
--   * Speed: candidates are picked first with plain-column conditions
--     (account, outcome 'Approved', closed_at, contact present), which
--     under RLS are the only ones the planner may use as an index
--     condition (CLAUDE.md, "Database migrations"); the partial index
--     below holds exactly those rows. cases_select's case_rls_can_read
--     and the lookup then run per candidate, not on every case of the
--     account as a DISTINCT ON over all cases did.
--   * conversation_id: the contact's company chat (personal_owner_id IS
--     NULL) the caller can see, the most recently active one; NULL when
--     there is none, and the worklist opens the customer page instead.
--   * Longest-waiting first (closed_at ascending).
--
-- Nothing here sends or writes: a row opens the chat, and a person
-- decides what to offer.
--
-- Apply as a role that bypasses row-level security (postgres on
-- Supabase), like 407: the lookup runs as its owner and must see every
-- case (cases FORCEs row-level security, 122). Refused otherwise, before
-- anything is created.
--
-- Re-runnable: CREATE ... IF NOT EXISTS and CREATE OR REPLACE of the
-- objects this file owns. Asserted by
-- supabase/ci/verify-worklist-next-product.sql.
-- ============================================================

-- The index below is a plain CREATE INDEX on cases: wait at most 5 s
-- for its lock rather than queue every case write behind a long
-- transaction (as 409 and 411 do).
SET lock_timeout = '5s';

-- Every refusal before the first DDL.
DO $$ BEGIN
  IF NOT (SELECT r.rolsuper OR r.rolbypassrls
            FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) THEN
    RAISE EXCEPTION '410: apply as a role that bypasses row-level security (postgres on Supabase): the lookup runs as its owner and must see every case';
  END IF;
END $$;

-- The candidates: approved cases of a contact, by account and closing
-- time (closed_at ascending is also the list's order).
CREATE INDEX IF NOT EXISTS cases_account_approved_closed_idx
  ON public.cases (account_id, closed_at)
  WHERE contact_id IS NOT NULL AND outcome = 'Approved';

CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon;
GRANT USAGE ON SCHEMA private TO authenticated;

CREATE OR REPLACE FUNCTION private.worklist_contact_latest_case(p_contact uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT l.id
    FROM (SELECT public.current_account_id() AS id) acct
    CROSS JOIN LATERAL (
      SELECT c.id, c.outcome
        FROM public.cases c
       WHERE c.account_id = acct.id
         AND c.contact_id = p_contact
       ORDER BY c.opened_at DESC, c.id DESC
       LIMIT 1
    ) l
   WHERE l.outcome = 'Approved'
     AND NOT EXISTS (
       SELECT 1 FROM public.cases o
        WHERE o.account_id = acct.id
          AND o.contact_id = p_contact
          AND o.closed_at IS NULL
     )
$$;
COMMENT ON FUNCTION private.worklist_contact_latest_case(uuid) IS
  'The id of the contact''s latest case in the caller''s active account when it is Approved and no case of the contact is open, else NULL; read without row-level security. Decides nothing alone: worklist_next_product_customers shows a row only for a case the caller reads under RLS whose id equals this. Not reachable from the API (schema private). Migration 410.';

REVOKE ALL ON FUNCTION private.worklist_contact_latest_case(uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION private.worklist_contact_latest_case(uuid) TO authenticated;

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
  ), due AS (
    -- Plain-column conditions only, written against the scalar account
    -- and date so they are index conditions on
    -- cases_account_approved_closed_idx; the lookup runs on what passes.
    SELECT c.id, c.contact_id, c.agent_id, c.product, c.bank_code, c.amount,
           c.closed_at
      FROM public.cases c
     WHERE c.account_id = (SELECT public.current_account_id())
       AND c.contact_id IS NOT NULL
       AND c.outcome = 'Approved'
       AND c.closed_at <= now() - make_interval(days => least(greatest(coalesce(p_min_days, 30), 1), 3650))
       AND c.id = private.worklist_contact_latest_case(c.contact_id)
       AND NOT EXISTS (
         SELECT 1 FROM public.contacts ct
          WHERE ct.id = c.contact_id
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
  'Customers whose most recent case in the account (whoever holds it) was approved at least p_min_days (30) ago and who have no open case, longest-waiting first; the row is that case, shown only when the caller''s RLS reads it; opted-out and do-not-contact customers left out. Migration 410.';
