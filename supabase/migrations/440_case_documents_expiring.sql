-- ============================================================
-- 440_case_documents_expiring.sql — the home page's "Documents expiring
-- soon" card: the customer documents on open cases that have expired or
-- expire by a given day, for someone who may read each case.
--
--  * case_documents_expiring(p_actor, p_account, p_until, p_limit)
--    (service role): every passed file (the current version of its
--    document: a replaced one is superseded, a failed one never counted)
--    with an expiry date on or before p_until, on an OPEN case of the
--    caller's ACTIVE workspace that case_can_read lets them read (an
--    agent their own cases, a team leader their team's, owners and admins
--    all). Already expired ones come first: they need replacing now.
--    Soonest first, then case number; at most p_limit (1 to 100).
--  * Returns ids, the document key, the date and the case's number,
--    bank, customer contact id and customer name (the Cases card's own:
--    coalesce(submission_groups.customer_name, contacts.name), as
--    case_inbox in 185 computes it; last column): no file name, path or
--    text.
--
-- Read-only. New function only: re-runnable, restates nothing. Asserted
-- by supabase/ci/verify-case-documents-expiring.sql.
-- ============================================================

CREATE OR REPLACE FUNCTION public.case_documents_expiring(p_actor uuid, p_account uuid, p_until date,
  p_limit integer DEFAULT 50)
RETURNS TABLE (file_id uuid, case_id uuid, doc_key text, expires_on date, case_number text,
  ref_number text, bank_code text, contact_id uuid, customer_name text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT f.id, c.id, f.doc_key, f.expires_on, c.case_number, c.ref_number, c.bank_code, c.contact_id,
         coalesce(g.customer_name, ct.name)
    FROM public.case_document_files f
    JOIN public.cases c ON c.id = f.case_id AND c.account_id = f.account_id
    LEFT JOIN public.submission_groups g ON g.id = c.group_id AND g.account_id = c.account_id
    LEFT JOIN public.contacts ct ON ct.id = c.contact_id AND ct.account_id = c.account_id
   WHERE p_actor IS NOT NULL
     AND f.account_id = p_account
     AND f.status = 'passed'
     AND f.expires_on IS NOT NULL
     AND f.expires_on <= p_until
     AND c.closed_at IS NULL
     AND coalesce(public.case_can_read(c.id, p_actor), false)
   ORDER BY f.expires_on, c.case_number NULLS LAST, f.id
   LIMIT greatest(1, least(coalesce(p_limit, 50), 100))
$$;

COMMENT ON FUNCTION public.case_documents_expiring(uuid, uuid, date, integer) IS
  'Passed customer documents on open cases the actor may read that have expired or expire by p_until, soonest first: the home page''s Documents expiring soon card. Service role only; the customer''s name as the Cases card shows it; no file name or text. Migration 440.';

REVOKE ALL ON FUNCTION public.case_documents_expiring(uuid, uuid, date, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.case_documents_expiring(uuid, uuid, date, integer) TO service_role;
