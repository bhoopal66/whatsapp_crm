-- ============================================================
-- 456: Compass's new status words.
--
-- Compass (the bank-submission tracker that calls the public API) wrote on
-- 2026-12-18 that it now sends these words, and the product owner decided
-- the same day how the CRM reads them:
--   'Approved UF'  approved, not funded: the word a case gets when it is
--                  approved. Moves an open case to Approved, like plain
--                  'Approved', and stamps its group's approved_at.
--   'Approved F'   approved AND funded: final, read as Funded ('Funded'
--                  itself may never arrive). Closes an open case from any
--                  stage, Approved included.
--   'Approved'     sent only for cases submitted before 2026-08-01. Still
--                  moves a case to Approved, but it does not say whether
--                  the case was funded, so the funding reminders (451) are
--                  not sent for it.
--   Final at any point, besides 423's words: 'Rejected' (Declined),
--   'Cancelled' / 'Canceled' and 'Agency Withdrawal' (Withdrawn).
--
-- What changes (each body is its latest definition with only this edit):
--   * case_final_result_for_status (423): arms for APPROVED F, REJECTED,
--     CANCELLED, CANCELED and AGENCY WITHDRAWAL.
--   * case_apply_submission_status (423): APPROVED UF moves to Approved
--     like APPROVED; APPROVED F reaches Funded through the final branch.
--   * private.submission_groups_stamp_approved (422): stamps approved_at
--     for APPROVED, APPROVED UF and APPROVED F.
--   * private.unfunded_cases (451): only cases whose group's word is
--     APPROVED UF; a case at Approved without a group, or with plain
--     Approved, gets no funding reminder.
-- Then a one-time catch-up for words already stored: open cases of ACTIVE
-- groups whose word is one of the new ones are applied again, and ACTIVE
-- groups with an approval word get approved_at. Re-running it finds
-- nothing left to do.
--
-- CREATE OR REPLACE keeps each function's grants; none are added.
-- The TypeScript mirror (DEFAULT_FINAL_STATUSES / FINAL_STATUS_STAGES in
-- src/lib/submission-groups/rules.ts) changes with this file.
--
-- Apply after 455, in order, once: re-applying 422, 423 or 451 would undo
-- it (each restates one of these functions).
-- Asserted by supabase/ci/verify-compass-status-words.sql.
-- ============================================================

-- ---------- 1. Final words (423's body + five arms) ----------

CREATE OR REPLACE FUNCTION public.case_final_result_for_status(p text, OUT stage text, OUT outcome text)
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT m.s, public.case_outcome_for_stage(m.s)
    FROM (SELECT CASE public.case_status_key(p)
                   WHEN 'FUNDED'             THEN 'Funded'
                   WHEN 'APPROVED F'         THEN 'Funded'
                   WHEN 'UNFUNDED'           THEN 'Unfunded'
                   WHEN 'DECLINED'           THEN 'Declined'
                   WHEN 'REJECTED'           THEN 'Declined'
                   WHEN 'WITHDRAWN'          THEN 'Withdrawn'
                   WHEN 'CUSTOMER WITHDRAWN' THEN 'Withdrawn'
                   WHEN 'AGENCY WITHDRAWN'   THEN 'Withdrawn'
                   WHEN 'AGENCY WITHDRAWAL'  THEN 'Withdrawn'
                   WHEN 'CANCELLED'          THEN 'Withdrawn'
                   WHEN 'CANCELED'           THEN 'Withdrawn'
                   WHEN 'TERMINATED'         THEN 'Withdrawn'
                   WHEN 'CLOSED'             THEN 'Closed'
                 END AS s) m
$$;

COMMENT ON FUNCTION public.case_final_result_for_status(text) IS
  'The final stage and outcome a Compass submission status closes its case at (FUNDED and APPROVED F, UNFUNDED, DECLINED and REJECTED, WITHDRAWN, CUSTOMER/AGENCY WITHDRAWN, AGENCY WITHDRAWAL, CANCELLED/CANCELED, TERMINATED, CLOSED), else NULLs. APPROVED and APPROVED UF are not final. Mirrored by DEFAULT_FINAL_STATUSES / FINAL_STATUS_STAGES in src/lib/submission-groups/rules.ts. Migrations 423, 456.';

-- ---------- 2. Compass status -> case (423's body, APPROVED UF) ----------

CREATE OR REPLACE FUNCTION public.case_apply_submission_status(p_group uuid, p_status text)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  c         public.cases%ROWTYPE;
  v_norm    text := upper(btrim(coalesce(p_status, '')));
  v_stage   text;
  v_outcome text;
BEGIN
  SELECT r.stage, r.outcome INTO v_stage, v_outcome FROM public.case_final_result_for_status(p_status) r;
  IF v_stage IS NOT NULL THEN
    SELECT * INTO c FROM public.cases x WHERE x.group_id = p_group FOR UPDATE;
    IF NOT FOUND OR c.closed_at IS NOT NULL THEN
      RETURN false;
    END IF;
    UPDATE public.cases x
       SET stage = v_stage,
           outcome = coalesce(v_outcome, x.outcome),
           closed_at = now(),
           group_ended_at = coalesce(x.group_ended_at,
             (SELECT g.ended_at FROM public.submission_groups g
               WHERE g.id = c.group_id AND g.status = 'ENDED'))
     WHERE x.id = c.id;
    INSERT INTO public.case_stage_history (case_id, account_id, from_stage, to_stage, outcome, actor_id, actor_role)
    VALUES (c.id, c.account_id, c.stage, v_stage, coalesce(v_outcome, c.outcome), NULL, 'api');
    RETURN true;
  END IF;

  -- 137: a non-final status names a stage.
  IF v_norm = '' THEN
    RETURN false;
  END IF;
  SELECT * INTO c FROM public.cases x WHERE x.group_id = p_group FOR UPDATE;
  IF NOT FOUND OR c.closed_at IS NOT NULL THEN
    RETURN false;
  END IF;
  IF public.case_status_key(p_status) IN ('APPROVED', 'APPROVED UF') THEN
    -- 423: Approved is in every list (case_bank_stages_check).
    -- 456: Approved UF (approved, not funded) is Compass's word for it.
    v_stage := 'Approved';
  ELSIF c.stage = 'Approved' THEN
    -- 423: an approved case waits there for Funded or Unfunded.
    RETURN false;
  ELSE
    -- 151: the account's map first, when its stage is in this case's list,
    -- else 137's name rule.
    v_stage := public.case_status_target_stage(c.account_id, c.bank_code, p_status);
  END IF;
  -- A final stage is reached only through the final branch above.
  IF v_stage IS NULL OR v_stage = c.stage OR public.case_stage_is_final(v_stage) THEN
    RETURN false;
  END IF;
  UPDATE public.cases x SET stage = v_stage WHERE x.id = c.id;
  INSERT INTO public.case_stage_history (case_id, account_id, from_stage, to_stage, outcome, actor_id, actor_role)
  VALUES (c.id, c.account_id, c.stage, v_stage, c.outcome, NULL, 'api');
  RETURN true;
END;
$$;

COMMENT ON FUNCTION public.case_apply_submission_status(uuid, text) IS
  'Applies a Compass submission status to its case as the API (actor NULL, role api): a final status (case_final_result_for_status, 423, 456) closes it; APPROVED or APPROVED UF moves an open case to Approved; another moves it to the account''s mapped stage when that is in the case''s bank list (151), else to the stage of the same name (137), never away from Approved. Migrations 423, 456.';

-- ---------- 3. approved_at (422's body, three approval words) ----------

CREATE OR REPLACE FUNCTION private.submission_groups_stamp_approved()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.approved_at IS NULL
     AND NEW.status = 'ACTIVE'
     AND (TG_OP = 'INSERT' OR OLD.status = 'ACTIVE')
     AND public.case_status_key(NEW.submission_status) IN ('APPROVED', 'APPROVED UF', 'APPROVED F') THEN
    NEW.approved_at := coalesce(NEW.submission_status_at, now());
  END IF;
  RETURN NEW;
END;
$$;

-- ---------- 4. Funding reminders (451's body, Approved UF only) ----------

-- A workspace's open cases at Approved whose Compass word is Approved UF
-- (456: plain Approved, sent for cases from before August, does not say
-- whether the case was funded), since when, who hears of them, and how
-- the customer can be reached. blocked says why no message goes to the
-- customer; NULL when one can. Without a contact there is no opt-out and
-- no daily cap to check, so there is no route either.
CREATE OR REPLACE FUNCTION private.unfunded_cases(p_account uuid)
RETURNS TABLE (case_id uuid, ref text, company text, bank_code text, bank_name text, product text,
               since timestamptz, person_id uuid, contact_id uuid, contact_name text,
               route text, group_id uuid, conversation_id uuid, blocked text)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT c.id, c.ref_number,
         coalesce(nullif(btrim(g.customer_name), ''), nullif(btrim(ct.name), ''),
                  c.ref_number, g.submission_ref),
         c.bank_code,
         coalesce(b.name, c.bank_code, ''),
         c.product,
         a.since,
         private.case_banner_viewer(c.account_id, c.agent_id),
         ct.id, ct.name,
         r.route, g.id, v.id,
         CASE WHEN s.stopped_at >= a.since THEN 'stopped'
              -- The bank pays a loan out: nothing to deposit.
              WHEN c.product ~* '\mloan' THEN 'loan'
              WHEN ct.opted_out_at IS NOT NULL THEN 'opted_out'
              WHEN ct.do_not_contact_at IS NOT NULL THEN 'do_not_contact'
              WHEN r.route IS NULL THEN 'no_chat' END
    FROM public.cases c
    LEFT JOIN public.submission_groups g ON g.id = c.group_id
    LEFT JOIN public.contacts ct ON ct.id = coalesce(c.contact_id, g.contact_id)
    LEFT JOIN public.case_banks b ON b.account_id = c.account_id AND b.code = c.bank_code
    LEFT JOIN public.case_funding_stops s ON s.case_id = c.id
    CROSS JOIN LATERAL (
      SELECT coalesce((SELECT max(h.changed_at) FROM public.case_stage_history h
                        WHERE h.case_id = c.id AND h.to_stage = 'Approved'),
                      g.approved_at, c.opened_at) AS since) a
    -- Their one company chat (191), unless its number may not write to them.
    LEFT JOIN public.conversations v
      ON v.account_id = c.account_id AND v.contact_id = ct.id AND v.personal_owner_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM public.whatsapp_config w
                      WHERE w.id = coalesce(v.send_channel_id, v.channel_id)
                        AND (w.is_personal OR w.automation_only))
    CROSS JOIN LATERAL (
      SELECT CASE WHEN ct.id IS NULL THEN NULL
                  WHEN g.status = 'ACTIVE' AND g.wa_mode = 'group' AND g.wa_group_id IS NOT NULL
                       AND g.channel_id IS NOT NULL AND g.customer_membership = 'joined' THEN 'group'
                  WHEN v.id IS NOT NULL THEN 'chat' END AS route) r
   WHERE c.account_id = p_account
     AND c.closed_at IS NULL
     AND c.stage = 'Approved'
     AND public.case_status_key(g.submission_status) = 'APPROVED UF'
$$;

-- ---------- 5. Catch-up for words already stored ----------

-- (a) An open case of an ACTIVE group whose word is new to the CRM: applied
-- now as the API would have (Approved UF -> Approved, the final words
-- close it). A closed case is left alone by the function itself.
-- (b) An ACTIVE group whose word is an approval word gets approved_at, as
-- 422's own catch-up did for APPROVED.
DO $catchup$
DECLARE
  g       record;
  n_cases int := 0;
  n_dates int;
BEGIN
  FOR g IN
    SELECT s.id, s.submission_status
      FROM public.submission_groups s
      JOIN public.cases c ON c.group_id = s.id
     WHERE s.status = 'ACTIVE'
       AND c.closed_at IS NULL
       AND public.case_status_key(s.submission_status)
           IN ('APPROVED UF', 'APPROVED F', 'REJECTED', 'CANCELLED', 'CANCELED', 'AGENCY WITHDRAWAL')
     ORDER BY s.id
  LOOP
    IF public.case_apply_submission_status(g.id, g.submission_status) THEN
      n_cases := n_cases + 1;
    END IF;
  END LOOP;

  UPDATE public.submission_groups
     SET approved_at = coalesce(submission_status_at, now())
   WHERE status = 'ACTIVE'
     AND approved_at IS NULL
     AND public.case_status_key(submission_status) IN ('APPROVED', 'APPROVED UF', 'APPROVED F');
  GET DIAGNOSTICS n_dates = ROW_COUNT;

  RAISE NOTICE '456: % open case(s) moved by a stored Compass word, % group(s) given approved_at', n_cases, n_dates;
END
$catchup$;
