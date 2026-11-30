-- ============================================================
-- 376_ready_gate_signoff.sql — two fixes to the case desk's Ready check
-- (366) once an admin switches its packet-build gate on.
--
-- Restates 366's desk_case_ready_eval: apply in order, once (re-running
-- 366 after this file brings the old sign-off rule back; re-run 376
-- after it). 182's guarded block and 366's desk_case_build_check,
-- desk_case_ready and desk_overview_extra call it by the same signature,
-- so they pick the fix up unchanged.
--
--  * The sign-off covers only what the draft saw. 366 counted the latest
--    review draft as a sign-off when it was APPROVED at or after the
--    newest file passed, so an old draft approved after a newer file
--    passed covered a file it never saw. A draft is built from the files
--    as they stood when it was CREATED (225's worker reads them, then
--    inserts the draft), so the rule is now: approved, and created at or
--    after the newest pass. The body is otherwise 366's.
--  * desk_case_request_review(actor, account, case): a way out of
--    NO_SIGN_OFF / SIGN_OFF_STALE. 225 queues a review only when a file's
--    status changes to 'passed'; a case whose files passed before the
--    reviewer was switched on, or whose latest draft was rejected, never
--    got another draft, and with the gate on every build was refused
--    READY_CHECK_FAILED for good. For an open desk case of the caller's
--    account that the actor may write (122's case_can_write), it queues a
--    review through 225's case_review_enqueue unless one is already on
--    its way (a pending draft, or the case queued or running); answers
--    whether it queued one. Refusals (220's desk_refuse): CASE_NOT_FOUND
--    (not a desk case of this account, or unreadable), NOT_ALLOWED (read
--    only), CASE_CLOSED, REVIEWER_OFF (the workspace's reviewer is off:
--    no draft can come).
--
-- Nothing here files, moves, submits or messages. PRIVILEGES: SECURITY
-- DEFINER, search_path '', service_role only (the eval: nobody). Apply as
-- a superuser or BYPASSRLS role after 366. Asserted by
-- supabase/ci/verify-ready-gate-signoff.sql. docs/case-desk.md.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '376 must be applied by a superuser or BYPASSRLS role (the desk functions read RLS-forced tables)';
  END IF;
  IF to_regprocedure('public.desk_case_ready_eval(uuid, timestamp with time zone)') IS NULL
     OR to_regprocedure('public.case_review_enqueue(uuid, interval)') IS NULL
     OR to_regprocedure('public.case_can_write(uuid, uuid)') IS NULL THEN
    RAISE EXCEPTION '376: apply 366 first';
  END IF;
END $$;

-- ---------- 1. The Ready check (366's, the sign-off rule fixed) ----------

CREATE OR REPLACE FUNCTION public.desk_case_ready_eval(p_case uuid, p_now timestamptz DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_today    date := public.desk_today(p_now);
  v_account  uuid;
  v_docs     jsonb;
  v_required integer;
  v_block    text[];
  v_newest   timestamptz;
  v_reviewer boolean;
  v_status   text;
  v_created  timestamptz;
  v_decided  timestamptz;
  v_by       uuid;
  v_sign     jsonb;
BEGIN
  SELECT k.account_id INTO v_account FROM public.cases k WHERE k.id = p_case;
  WITH req AS (
    SELECT s.doc_key, s."position", coalesce(s.min_valid_days, 0) AS min_days,
           public.desk_case_doc_cell(p_case, s.doc_key) AS cell
      FROM public.case_file_spec_rows(p_case) s
     WHERE s.required
  ), judged AS (
    SELECT r.doc_key, r."position", r.min_days, r.cell ->> 'status' AS status,
           nullif(r.cell ->> 'expires_on', '')::date AS expires_on
      FROM req r
  ), problems AS (
    SELECT j.*,
           CASE
             WHEN j.status = 'missing' THEN 'missing'
             WHEN j.status <> 'passed' THEN 'not_passed'
             WHEN j.expires_on IS NOT NULL AND j.expires_on < v_today + j.min_days THEN 'expires_too_soon'
           END AS problem
      FROM judged j
  )
  SELECT count(*)::integer,
         coalesce(jsonb_agg(jsonb_build_object(
           'doc_key', p.doc_key, 'status', p.status, 'expires_on', p.expires_on,
           'min_valid_days', p.min_days, 'problem', p.problem) ORDER BY p."position", p.doc_key COLLATE "C"), '[]'::jsonb),
         coalesce(array_agg(upper(p.problem) || ':' || p.doc_key ORDER BY p."position", p.doc_key COLLATE "C")
                    FILTER (WHERE p.problem IS NOT NULL), '{}')
    INTO v_required, v_docs, v_block
    FROM problems p;
  IF v_required = 0 THEN
    v_block := ARRAY['NO_CHECKLIST'] || v_block;
  END IF;

  -- The sign-off: the latest review draft, approved, and CREATED at or
  -- after the newest file passed (376: the draft saw the files as they
  -- stood when it was made; approving an older draft later does not
  -- cover a file it never saw).
  SELECT coalesce((SELECT st.review_enabled FROM public.case_account_settings st
                    WHERE st.account_id = v_account), false)
    INTO v_reviewer;
  SELECT max(coalesce(f.passed_at, f.classified_at)) INTO v_newest
    FROM public.case_document_files f WHERE f.case_id = p_case AND f.status = 'passed';
  SELECT d.status, d.created_at, d.decided_at, d.decided_by INTO v_status, v_created, v_decided, v_by
    FROM public.case_review_drafts d
   WHERE d.case_id = p_case AND d.status <> 'superseded'
   ORDER BY d.created_at DESC, d.id DESC
   LIMIT 1;
  IF NOT v_reviewer THEN
    -- No draft can come: not asked (see 366's header).
    v_sign := jsonb_build_object('status', 'reviewer_off');
  ELSIF v_status = 'approved' AND (v_newest IS NULL OR v_created >= v_newest) THEN
    v_sign := jsonb_build_object('status', 'approved', 'decided_at', v_decided, 'decided_by', v_by);
  ELSIF v_status = 'approved' THEN
    v_block := v_block || 'SIGN_OFF_STALE'::text;
    v_sign := jsonb_build_object('status', 'stale', 'decided_at', v_decided, 'decided_by', v_by);
  ELSE
    v_block := v_block || 'NO_SIGN_OFF'::text;
    v_sign := jsonb_build_object('status', coalesce(v_status, 'none'));
  END IF;

  RETURN jsonb_build_object(
    'ready', cardinality(v_block) = 0,
    'blockers', to_jsonb(v_block),
    'documents', v_docs,
    'sign_off', v_sign);
END;
$$;

-- ---------- 2. Asking for a review ----------

CREATE OR REPLACE FUNCTION public.desk_case_request_review(p_actor uuid, p_account uuid, p_case uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_closed timestamptz;
BEGIN
  SELECT k.closed_at INTO v_closed FROM public.cases k
   WHERE k.id = p_case AND k.account_id = p_account AND k.desk_customer_id IS NOT NULL;
  IF p_actor IS NULL OR p_account IS NULL OR p_case IS NULL OR NOT FOUND
     OR NOT coalesce(public.case_can_read(p_case, p_actor), false) THEN
    PERFORM public.desk_refuse('desk_case_request_review', 'CASE_NOT_FOUND', 'case not found');
  END IF;
  IF NOT coalesce(public.case_can_write(p_case, p_actor), false) THEN
    PERFORM public.desk_refuse('desk_case_request_review', 'NOT_ALLOWED', 'read-only on this case');
  END IF;
  IF v_closed IS NOT NULL THEN
    PERFORM public.desk_refuse('desk_case_request_review', 'CASE_CLOSED', 'the case is closed');
  END IF;
  IF NOT coalesce((SELECT st.review_enabled FROM public.case_account_settings st
                    WHERE st.account_id = p_account), false) THEN
    PERFORM public.desk_refuse('desk_case_request_review', 'REVIEWER_OFF',
      'the case file reviewer is off: no draft can come');
  END IF;
  -- One already on its way: a draft waiting for a decision, or the case
  -- queued or being reviewed (225's queue). Nothing to add.
  IF EXISTS (SELECT 1 FROM public.case_review_drafts d WHERE d.case_id = p_case AND d.status = 'pending')
     OR EXISTS (SELECT 1 FROM public.case_review_queue q
                 WHERE q.case_id = p_case AND q.state IN ('queued', 'running')) THEN
    RETURN false;
  END IF;
  PERFORM public.case_review_enqueue(p_case);
  RETURN true;
END;
$$;

-- ---------- 3. Privileges ----------

REVOKE ALL ON FUNCTION
  public.desk_case_ready_eval(uuid, timestamptz),
  public.desk_case_request_review(uuid, uuid, uuid)
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.desk_case_request_review(uuid, uuid, uuid) TO service_role;
