-- ============================================================
-- 426_funded_one_time_fix.sql — one-time data step for "groups wait for
-- Funded/Unfunded" (the product owner, 2026-12-12)
--
-- Since 421-423 a submission group is ended (and its WhatsApp group
-- deleted) only once Compass says Funded or Unfunded, and its case waits
-- at the open stage Approved; Compass's Terminated now counts as a
-- withdrawal. Two fixes for rows that predate that, both the owner's
-- decisions of 2026-12-12:
--
--  A. REOPEN each group the old code ended on Approved that still has its
--     WhatsApp group: status ENDED, end_reason FINAL_STATUS:APPROVED or
--     CASE_APPROVED, wa_mode 'group', wa_group_id set, wa_closed_at NULL,
--     channel_id set (421 holds their WhatsApp close until 2099). It goes
--     back to ACTIVE with approved_at set (the "Not funded" tag, 422) to
--     the moment the old code ended it, which was the approval (not
--     submission_status_at: a later status's time, or unrelated to a
--     CASE_APPROVED end), its
--     staff access re-added for who was on it at the end and is still
--     live staff (sg_is_staff), and its case (cases.group_id = the group)
--     reopened at stage Approved, outcome NULL, the group-end fields
--     cleared, so Funded / Unfunded can close it. No case_stage_history
--     row is written (no CSAT, SLA, rule or webhook fires: the stage does
--     not change); a system case note records the step instead. Bells
--     sg_end turned or marked read are NOT restored, nor a WhatsApp close
--     error's history, nor an SLA timer stopped at the close.
--  B. END each ACTIVE group whose Compass status is Terminated
--     (case_status_key = 'TERMINATED') as the app ends a group on a final
--     status: sg_end(group, 'FINAL_STATUS:TERMINATED') (170's two-day
--     WhatsApp close hold; the cron's close retry closes it after), then
--     case_apply_submission_status (423), which closes an open case as
--     Withdrawn / Withdrawn and copies group_ended_at, in the order of
--     api/v1/submission-groups/[submissionId]/route.ts (endIfDue, then
--     applyCaseStatus). It checks that each Terminated group's case that
--     was open is closed at Withdrawn after the call, and raises (the
--     whole call is one statement: nothing changes) if not, as an older
--     case_apply_submission_status (a re-applied 137 or 166) would leave it.
--
-- REFUSES, changing nothing, when a reopen candidate is not plainly what
-- the old code left: its status is now final (case_status_key FUNDED,
-- UNFUNDED, DECLINED, WITHDRAWN, CUSTOMER WITHDRAWN, AGENCY WITHDRAWN,
-- CLOSED, TERMINATED), its workspace is archived (105), or its case is
-- neither a closed approval (stage Approved, outcome Approved, closed_at
-- set) nor open at Approved with no outcome, or has a stage-history row
-- after the last one into Approved (or none). A case open at Approved is
-- what the old build leaves when it ends a group on Compass's APPROVED
-- after 423 is applied and before the new build is live: that group is
-- reopened, and its case, already waiting for Funded / Unfunded, is left
-- as it is (no note; not counted in reopened_cases).
-- It also refuses unless 423 is in place: case_final_result_for_status
-- exists and closes TERMINATED at Withdrawn (step B relies on 423's
-- case_apply_submission_status). The refusal lists every such row; fix
-- them by hand, then re-run.
--
-- The refusal scan runs AFTER the two `private` functions are created, on
-- purpose: the scan is those functions. A refused run leaves only them
-- (inert, no client grant) and changes no row.
--
-- RUN AFTER the app build that no longer ends groups on Approved is live
-- (else the old code ends the reopened groups again). The logic is in two
-- functions in `private` (407, no client grant), which the verify file
-- calls on its own fixtures:
--   private.funded_fix_refusals(p_account) -> text[]  one line per refused row
--   private.funded_fix_apply(p_account)    -> jsonb   counts; raises if refused
-- p_account NULL (what this file passes) means every workspace; the
-- verify file passes its own so other files' fixtures don't interfere.
-- A re-run finds no candidates and changes nothing.
--
-- Run notes: step A disables a trigger on submission_groups, which takes
-- a SHARE ROW EXCLUSIVE lock on it until the statement ends, so group
-- writers (e.g. the bump on each group message) wait, up to the 10 s
-- lock_timeout: run it right after the swap, while traffic is low. SLA
-- timers and system tasks closed at the original close are not restored.
-- On the bank dashboard a reopened case's Approved span includes the time
-- it was closed.
--
-- Must be applied by a superuser or BYPASSRLS role (cases is RLS-forced).
-- Asserted by supabase/ci/verify-funded-fix.sql.
-- ============================================================

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '426 must be applied by a superuser or BYPASSRLS role (it reads RLS-forced cases)';
  END IF;
END $$;

SET lock_timeout = '10s';

CREATE SCHEMA IF NOT EXISTS private;

-- ---------- 1. The two functions (no data change) ----------

CREATE OR REPLACE FUNCTION private.funded_fix_refusals(p_account uuid DEFAULT NULL)
RETURNS text[]
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_pre   text;
  v_stage text;
  v_rows  text[];
BEGIN
  -- Step B needs 423: an older map leaves a Terminated case open. Asked
  -- through EXECUTE, only once the function is known to exist, so no
  -- cached plan keeps a folded answer of an IMMUTABLE function.
  IF to_regprocedure('public.case_final_result_for_status(text)') IS NULL THEN
    v_pre := '423 is not in place: public.case_final_result_for_status(text) is missing';
  ELSE
    EXECUTE 'SELECT r.stage FROM public.case_final_result_for_status($1) r' INTO v_stage USING 'TERMINATED';
    IF v_stage IS DISTINCT FROM 'Withdrawn' THEN
      v_pre := '423 is not in place: case_final_result_for_status(''TERMINATED'') does not close at Withdrawn';
    END IF;
  END IF;
  IF v_pre IS NOT NULL THEN
    v_pre := v_pre || ' (HINT: re-apply 423_case_funded_unfunded.sql and 424_case_funded_followups.sql, '
                   || 'which a re-applied 137 or 166 undoes, then re-run 426)';
  END IF;

  SELECT coalesce(array_agg(x.line ORDER BY x.line), '{}'::text[])
    INTO v_rows
    FROM (
      SELECT format('group %s: its status %s is now final; it stays ended', g.id, g.submission_status) AS line
        FROM public.submission_groups g
       WHERE g.status = 'ENDED' AND g.end_reason IN ('FINAL_STATUS:APPROVED', 'CASE_APPROVED')
         AND g.wa_mode = 'group' AND g.wa_group_id IS NOT NULL AND g.wa_closed_at IS NULL AND g.channel_id IS NOT NULL
         AND (p_account IS NULL OR g.account_id = p_account)
         AND public.case_status_key(g.submission_status) IN ('FUNDED', 'UNFUNDED', 'DECLINED', 'WITHDRAWN',
               'CUSTOMER WITHDRAWN', 'AGENCY WITHDRAWN', 'CLOSED', 'TERMINATED')
      UNION ALL
      SELECT format('group %s: its workspace %s is archived', g.id, g.account_id)
        FROM public.submission_groups g JOIN public.accounts a ON a.id = g.account_id
       WHERE g.status = 'ENDED' AND g.end_reason IN ('FINAL_STATUS:APPROVED', 'CASE_APPROVED')
         AND g.wa_mode = 'group' AND g.wa_group_id IS NOT NULL AND g.wa_closed_at IS NULL AND g.channel_id IS NOT NULL
         AND (p_account IS NULL OR g.account_id = p_account)
         AND a.archived_at IS NOT NULL
      UNION ALL
      SELECT format('group %s: case %s is neither a closed approval nor open at Approved (stage %s, outcome %s, closed %s)',
                    g.id, c.id, c.stage, coalesce(c.outcome, 'none'), coalesce(c.closed_at::text, 'no'))
        FROM public.submission_groups g JOIN public.cases c ON c.group_id = g.id
       WHERE g.status = 'ENDED' AND g.end_reason IN ('FINAL_STATUS:APPROVED', 'CASE_APPROVED')
         AND g.wa_mode = 'group' AND g.wa_group_id IS NOT NULL AND g.wa_closed_at IS NULL AND g.channel_id IS NOT NULL
         AND (p_account IS NULL OR g.account_id = p_account)
         AND NOT (c.stage = 'Approved'
                  AND ((c.outcome IS NOT DISTINCT FROM 'Approved' AND c.closed_at IS NOT NULL)
                       OR (c.outcome IS NULL AND c.closed_at IS NULL)))
      UNION ALL
      SELECT format('group %s: case %s has no stage-history row into Approved, or one after it', g.id, c.id)
        FROM public.submission_groups g JOIN public.cases c ON c.group_id = g.id
        LEFT JOIN LATERAL (SELECT h.to_stage FROM public.case_stage_history h
                            WHERE h.case_id = c.id ORDER BY h.changed_at DESC, h.id DESC LIMIT 1) last ON true
       WHERE g.status = 'ENDED' AND g.end_reason IN ('FINAL_STATUS:APPROVED', 'CASE_APPROVED')
         AND g.wa_mode = 'group' AND g.wa_group_id IS NOT NULL AND g.wa_closed_at IS NULL AND g.channel_id IS NOT NULL
         AND (p_account IS NULL OR g.account_id = p_account)
         AND last.to_stage IS DISTINCT FROM 'Approved'
    ) x;

  RETURN CASE WHEN v_pre IS NULL THEN v_rows ELSE v_pre || v_rows END;
END;
$$;

COMMENT ON FUNCTION private.funded_fix_refusals(uuid) IS
  'One line per row 426 must not touch automatically (a reopen candidate now at a final status, in an archived workspace, or with a case that is neither a plain closed approval nor open at Approved), and one when 423 is not in place. Empty when the step may run. Migration 426.';

CREATE OR REPLACE FUNCTION private.funded_fix_apply(p_account uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
  v_refused  text[] := private.funded_fix_refusals(p_account);
  g          record;
  v_case     uuid;
  v_was_closed boolean;
  v_n        int;
  v_groups   int := 0;
  v_access   int := 0;
  v_cases    int := 0;
  v_ended    int := 0;
  v_closed   int := 0;
BEGIN
  IF cardinality(v_refused) > 0 THEN
    RAISE EXCEPTION '426 refused, nothing changed: %', array_to_string(v_refused, '; ')
      USING ERRCODE = 'object_not_in_prerequisite_state', HINT = 'FUNDED_FIX_REFUSED';
  END IF;

  -- A. Reopen. 115/267's guard freezes an ENDED row: one bypass, as 141
  -- does, inside this transaction (an error rolls the DISABLE back too).
  -- The guard's other rules (identity, wa_group_id) are not at stake: only
  -- status, ended_at, end_reason, wa_close_error and approved_at change.
  -- 422's stamp trigger does not fire (submission_status is not set), so
  -- approved_at is set here; the webhook trigger sends nothing for
  -- ENDED -> ACTIVE.
  -- Only when there is something to reopen: a re-run takes no table lock.
  IF EXISTS (SELECT 1 FROM public.submission_groups s
              WHERE s.status = 'ENDED' AND s.end_reason IN ('FINAL_STATUS:APPROVED', 'CASE_APPROVED')
                AND s.wa_mode = 'group' AND s.wa_group_id IS NOT NULL AND s.wa_closed_at IS NULL
                AND s.channel_id IS NOT NULL AND (p_account IS NULL OR s.account_id = p_account)) THEN
  ALTER TABLE public.submission_groups DISABLE TRIGGER submission_groups_guard;
  FOR g IN
    SELECT s.id, s.account_id, s.ended_at
      FROM public.submission_groups s
     WHERE s.status = 'ENDED' AND s.end_reason IN ('FINAL_STATUS:APPROVED', 'CASE_APPROVED')
       AND s.wa_mode = 'group' AND s.wa_group_id IS NOT NULL AND s.wa_closed_at IS NULL AND s.channel_id IS NOT NULL
       AND (p_account IS NULL OR s.account_id = p_account)
     ORDER BY s.id
       FOR UPDATE
  LOOP
    UPDATE public.submission_groups s
       SET status = 'ACTIVE', ended_at = NULL, end_reason = NULL, wa_close_error = NULL,
           approved_at = coalesce(s.approved_at, g.ended_at)
     WHERE s.id = g.id;
    v_groups := v_groups + 1;

    -- sg_end closed every open row at ended_at; 115's access guard never
    -- reopens a row, so who was on it then and is still live staff gets a
    -- new open row (their latest label), as sg_open would add them.
    INSERT INTO public.submission_group_access (group_id, account_id, user_id, label, added_by)
    SELECT DISTINCT ON (a.user_id) a.group_id, a.account_id, a.user_id, a.label, a.added_by
      FROM public.submission_group_access a
     WHERE a.group_id = g.id AND a.removed_at = g.ended_at
       AND public.sg_is_staff(a.account_id, a.user_id)
       AND NOT EXISTS (SELECT 1 FROM public.submission_group_access o
                        WHERE o.group_id = g.id AND o.user_id = a.user_id AND o.removed_at IS NULL)
     ORDER BY a.user_id, a.added_at DESC, a.id;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_access := v_access + v_n;

    -- The case: open again at Approved (refusals proved it a plain closed
    -- approval, or already open at Approved). Stage unchanged and no
    -- history row: CSAT, SLA, the case rules and the stage webhook all key
    -- on a history row or on UPDATE OF stage, so none fires. A case that
    -- was already open (its group ended by the old build after 423) gets
    -- no note and is not counted.
    SELECT c.id, c.closed_at IS NOT NULL INTO v_case, v_was_closed
      FROM public.cases c WHERE c.group_id = g.id FOR UPDATE;
    IF FOUND THEN
      UPDATE public.cases c
         SET closed_at = NULL, outcome = NULL, group_end_claimed_at = NULL,
             group_end_tried_at = NULL, group_ended_at = NULL
       WHERE c.id = v_case;
      IF v_was_closed THEN
        PERFORM public.case_note_add_system(v_case, 'system:rules',
          'Reopened at Approved by a one-time data step (migration 426): the product owner decided on 2026-12-12 '
          || 'that a submission waits for Funded or Unfunded, and that Approved no longer ends its group or case.');
        v_cases := v_cases + 1;
      END IF;
    END IF;
  END LOOP;
  ALTER TABLE public.submission_groups ENABLE TRIGGER submission_groups_guard;
  END IF;

  -- B. Terminated: as the status path does, end first, then the case.
  -- A case open before must be closed at Withdrawn after (423's body); an
  -- older case_apply_submission_status leaves it open, so raise: the whole
  -- call rolls back. A case already closed stays as it is.
  FOR g IN
    SELECT s.id, s.submission_status
      FROM public.submission_groups s
     WHERE s.status = 'ACTIVE' AND public.case_status_key(s.submission_status) = 'TERMINATED'
       AND (p_account IS NULL OR s.account_id = p_account)
     ORDER BY s.id
  LOOP
    v_case := NULL;
    SELECT c.id INTO v_case FROM public.cases c WHERE c.group_id = g.id AND c.closed_at IS NULL;
    IF public.sg_end(g.id, 'FINAL_STATUS:TERMINATED') THEN
      v_ended := v_ended + 1;
    END IF;
    IF public.case_apply_submission_status(g.id, g.submission_status) THEN
      v_closed := v_closed + 1;
    END IF;
    IF v_case IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.cases c
                                           WHERE c.id = v_case AND c.closed_at IS NOT NULL AND c.stage = 'Withdrawn') THEN
      RAISE EXCEPTION '426 stopped, nothing changed: case % of Terminated group % is still open after case_apply_submission_status', v_case, g.id
        USING ERRCODE = 'object_not_in_prerequisite_state', HINT = 'FUNDED_FIX_NEEDS_423',
              DETAIL = 'An older case_apply_submission_status is in place (a re-applied 137 or 166): re-apply 423 and 424, then re-run 426.';
    END IF;
  END LOOP;

  RETURN jsonb_build_object('reopened_groups', v_groups, 'access_readded', v_access,
                            'reopened_cases', v_cases, 'terminated_ended', v_ended,
                            'terminated_cases_closed', v_closed);
END;
$$;

COMMENT ON FUNCTION private.funded_fix_apply(uuid) IS
  'The one-time step of 426: reopens the groups ended on Approved that still have their WhatsApp group (and their cases, at Approved), and ends the ACTIVE Terminated groups (their cases close as Withdrawn). Raises FUNDED_FIX_REFUSED when funded_fix_refusals() is not empty, and FUNDED_FIX_NEEDS_423 (rolling back the whole call) when a Terminated group''s open case is not closed at Withdrawn. A second call changes nothing. Migration 426.';

REVOKE ALL ON FUNCTION private.funded_fix_refusals(uuid), private.funded_fix_apply(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- ---------- 2. Refusals, before any data change ----------

-- As 130: the scan stores the refusal and makes the session read-only
-- without raising (that persists under autocommit); the next statement
-- raises it.
DO $$
DECLARE
  v_refused text[] := private.funded_fix_refusals();
BEGIN
  PERFORM set_config('wacrm.m426_refused', coalesce(array_to_string(v_refused, '; '), ''), false);
  IF cardinality(v_refused) > 0 THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF current_setting('wacrm.m426_refused', true) <> '' THEN
    RAISE EXCEPTION '426 refused, nothing changed (this session is now read-only; reconnect): %',
      current_setting('wacrm.m426_refused')
      USING ERRCODE = 'object_not_in_prerequisite_state', HINT = 'FUNDED_FIX_REFUSED';
  END IF;
END $$;

-- ---------- 3. The step ----------

DO $$
DECLARE
  v jsonb := private.funded_fix_apply();
BEGIN
  RAISE NOTICE '426: %', v;
END $$;

RESET lock_timeout;
