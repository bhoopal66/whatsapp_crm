-- ============================================================
-- 366_desk_ready_overview.sql — the case desk's Ready check, its gate on
-- the packet build, and the team-lead overview (desk design v2: "Ready
-- for submission: all required documents passed, validity above the bank
-- minimum, pre-submission checks passed, coordinator sign-off. Then the
-- existing packet build."; 8.7 Team lead - Overview).
--
--  * desk_case_ready_eval(case[, now]) (internal) / desk_case_ready(actor,
--    account, case[, now]): is a desk case ready? Its checklist (181's
--    case_file_spec_rows) has at least one required document, every
--    required document has a PASSED file (233/316's desk_case_doc_cell: a
--    newer failed version wins) still valid for the bank's minimum
--    (expires_on >= Dubai today + min_valid_days; no expiry date = valid),
--    and a person signed it off: the case's latest review draft (225) is
--    APPROVED at or after the moment the newest file PASSED its checks
--    (case_document_files.passed_at, stamped here; before 366, or never
--    re-passed, classified_at stands in). With the workspace's reviewer
--    (225) off no draft can come, so sign-off is not asked: the check is
--    the documents alone and says `reviewer_off` (a gate switched on
--    earlier never deadlocks every build).
--    Answers {ready, blockers[], documents[], sign_off}. A blocker is a
--    code, or CODE:doc_key for a document. Read: anyone case_can_read
--    allows.
--  * desk_gate_settings / desk_gate_get / desk_gate_set: per workspace,
--    OFF by default (no row = off): "build a desk case's packet only when
--    it is ready". Owners and admins set it; turning it on needs the
--    reviewer on (REVIEWER_OFF); switched off later, see above.
--  * desk_case_build_check(case[, now]) (internal): NULL when the packet
--    may be built (not a desk case, the switch off, or ready), else the
--    evaluation. 182's case_file_build_gate (every build path: gate,
--    reserve, record) refuses READY_CHECK_FAILED on it. 182 carries the
--    same body, the call behind a to_regprocedure guard, so re-running
--    182 keeps the gate.
--  * desk_overview_extra(actor, account[, now]): the columns 220's
--    intake_desk_overview lacks for 8.7: per bank, its primary and second
--    coordinator (232), the files waiting for checks on its open desk
--    cases, and its open desk cases not yet submitted that are ready.
--    Team leaders and up; the app shows it beside 220's queue and alert.
--
-- Nothing here files, moves, submits or messages; the gate only refuses.
-- PRIVILEGES: SECURITY DEFINER, search_path '', service_role only;
-- desk_gate_settings is FORCE RLS with no grants. Apply as a superuser or
-- BYPASSRLS role after 316. Re-runnable. Asserted by
-- supabase/ci/verify-desk-ready-overview.sql. docs/case-desk.md.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '366 must be applied by a superuser or BYPASSRLS role (the desk functions read RLS-forced tables)';
  END IF;
  IF to_regprocedure('public.desk_case_doc_cell(uuid, text)') IS NULL
     OR to_regprocedure('public.desk_bank_cover(uuid, text, date)') IS NULL
     OR to_regclass('public.case_review_drafts') IS NULL THEN
    RAISE EXCEPTION '366: apply 225, 232 and 233 first';
  END IF;
END $$;

-- ---------- 0. When a file passed ----------

-- A file is classified first and passes its checks later (181); the
-- sign-off must postdate the pass. Stamped on the way into 'passed',
-- cleared on the way out.
ALTER TABLE public.case_document_files ADD COLUMN IF NOT EXISTS passed_at timestamptz NULL;

CREATE OR REPLACE FUNCTION public.case_document_files_passed_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.status = 'passed' THEN
    IF TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'passed' THEN
      NEW.passed_at := now();
    END IF;
  ELSE
    NEW.passed_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.case_document_files_passed_at() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS case_document_files_passed_at ON public.case_document_files;
CREATE TRIGGER case_document_files_passed_at
  BEFORE INSERT OR UPDATE OF status ON public.case_document_files
  FOR EACH ROW EXECUTE FUNCTION public.case_document_files_passed_at();

-- ---------- 1. The Ready check ----------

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

  -- The sign-off: the latest review draft, approved at or after the
  -- newest file passed (a later file needs a new look).
  SELECT coalesce((SELECT st.review_enabled FROM public.case_account_settings st
                    WHERE st.account_id = v_account), false)
    INTO v_reviewer;
  SELECT max(coalesce(f.passed_at, f.classified_at)) INTO v_newest
    FROM public.case_document_files f WHERE f.case_id = p_case AND f.status = 'passed';
  SELECT d.status, d.decided_at, d.decided_by INTO v_status, v_decided, v_by
    FROM public.case_review_drafts d
   WHERE d.case_id = p_case AND d.status <> 'superseded'
   ORDER BY d.created_at DESC, d.id DESC
   LIMIT 1;
  IF NOT v_reviewer THEN
    -- No draft can come: not asked (see the header).
    v_sign := jsonb_build_object('status', 'reviewer_off');
  ELSIF v_status = 'approved' AND (v_newest IS NULL OR v_decided >= v_newest) THEN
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

CREATE OR REPLACE FUNCTION public.desk_case_ready(p_actor uuid, p_account uuid, p_case uuid,
  p_now timestamptz DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_actor IS NULL OR p_account IS NULL OR p_case IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.cases k
                     WHERE k.id = p_case AND k.account_id = p_account AND k.desk_customer_id IS NOT NULL)
     OR NOT coalesce(public.case_can_read(p_case, p_actor), false) THEN
    PERFORM public.desk_refuse('desk_case_ready', 'CASE_NOT_FOUND', 'case not found');
  END IF;
  RETURN public.desk_case_ready_eval(p_case, p_now);
END;
$$;

-- ---------- 2. The gate ----------

CREATE TABLE IF NOT EXISTS public.desk_gate_settings (
  account_id            uuid PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  build_requires_ready  boolean NOT NULL DEFAULT false,
  updated_at            timestamptz NOT NULL DEFAULT now(),
  updated_by            uuid NULL
);
ALTER TABLE public.desk_gate_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.desk_gate_settings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.desk_gate_settings FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE public.desk_gate_settings IS
  'Case desk: build a desk case''s packet only when the Ready check passes. Off by default (no row = off). Written only through desk_gate_set. Migration 366.';

CREATE OR REPLACE FUNCTION public.desk_gate_get(p_account uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'build_requires_ready', coalesce(g.build_requires_ready, false),
    'updated_at', g.updated_at)
    FROM (SELECT 1) one
    LEFT JOIN public.desk_gate_settings g ON g.account_id = p_account
$$;

CREATE OR REPLACE FUNCTION public.desk_gate_set(p_actor uuid, p_account uuid, p_on boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_actor IS NULL OR p_account IS NULL
     OR coalesce(public.case_account_role(p_account, p_actor) IN ('admin', 'super_admin'), false) IS NOT TRUE THEN
    PERFORM public.desk_refuse('desk_gate_set', 'NOT_ALLOWED', 'owners and admins only');
  END IF;
  IF p_on IS NULL THEN
    PERFORM public.desk_refuse('desk_gate_set', 'INVALID', 'on must be true or false');
  END IF;
  IF p_on AND NOT coalesce((SELECT st.review_enabled FROM public.case_account_settings st
                             WHERE st.account_id = p_account), false) THEN
    PERFORM public.desk_refuse('desk_gate_set', 'REVIEWER_OFF',
      'turn the case file reviewer on first: the Ready check needs its sign-off');
  END IF;
  INSERT INTO public.desk_gate_settings AS g (account_id, build_requires_ready, updated_at, updated_by)
  VALUES (p_account, p_on, now(), p_actor)
  ON CONFLICT (account_id) DO UPDATE
    SET build_requires_ready = EXCLUDED.build_requires_ready, updated_at = now(), updated_by = EXCLUDED.updated_by;
  RETURN public.desk_gate_get(p_account);
END;
$$;

CREATE OR REPLACE FUNCTION public.desk_case_build_check(p_case uuid, p_now timestamptz DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account uuid;
  v_eval    jsonb;
BEGIN
  SELECT k.account_id INTO v_account FROM public.cases k
   WHERE k.id = p_case AND k.desk_customer_id IS NOT NULL;
  IF v_account IS NULL
     OR NOT coalesce((SELECT g.build_requires_ready FROM public.desk_gate_settings g
                       WHERE g.account_id = v_account), false) THEN
    RETURN NULL;
  END IF;
  v_eval := public.desk_case_ready_eval(p_case, p_now);
  RETURN CASE WHEN (v_eval ->> 'ready')::boolean THEN NULL ELSE v_eval END;
END;
$$;

-- 182's gate, restated with the Ready check (182 carries the same body).
CREATE OR REPLACE FUNCTION public.case_file_build_gate(p_actor uuid, p_case uuid)
RETURNS integer
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  c       public.cases%ROWTYPE;
  v_ready jsonb;
BEGIN
  SELECT * INTO c FROM public.cases x WHERE x.id = p_case;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'case % not found', p_case USING ERRCODE = 'no_data_found', HINT = 'CASE_NOT_FOUND';
  END IF;
  IF p_actor IS NOT NULL
     AND NOT coalesce(public.case_role(p_case, p_actor) IN ('coordinator', 'team_lead', 'admin', 'super_admin'), false) THEN
    RAISE EXCEPTION 'only the coordinator, the team lead, an admin or the owner may build the case file'
      USING ERRCODE = 'insufficient_privilege', HINT = 'NOT_ALLOWED';
  END IF;
  IF c.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'case % is closed', p_case USING ERRCODE = 'check_violation', HINT = 'CASE_CLOSED';
  END IF;
  IF NOT public.case_file_ready(p_case) THEN
    RAISE EXCEPTION 'case % is not File ready', p_case USING ERRCODE = 'check_violation', HINT = 'FILE_NOT_READY';
  END IF;
  -- 366: a desk case of a workspace that switched the gate on is built
  -- only when its Ready check passes (sign-off included).
  IF to_regprocedure('public.desk_case_build_check(uuid, timestamp with time zone)') IS NOT NULL THEN
    v_ready := public.desk_case_build_check(p_case, NULL);
    IF v_ready IS NOT NULL THEN
      RAISE EXCEPTION 'case % is not ready: %', p_case,
        (SELECT string_agg(b, ', ') FROM jsonb_array_elements_text(v_ready -> 'blockers') b)
        USING ERRCODE = 'check_violation', HINT = 'READY_CHECK_FAILED';
    END IF;
  END IF;
  RETURN (SELECT coalesce(max(b.version), 0) + 1 FROM public.case_file_builds b WHERE b.case_id = p_case);
END;
$$;

-- ---------- 3. The team-lead overview ----------

-- The columns 220's intake_desk_overview lacks (8.7): per bank of the
-- workspace, its primary and second coordinator (232's desk_bank_roles),
-- the files waiting for checks on its open desk cases (submitted ones
-- too: a file the bank asks for later still needs checking), and its
-- open desk cases not yet submitted that pass the Ready check. The app
-- shows them beside 220's queue counts and alert. Team leaders and up.
CREATE OR REPLACE FUNCTION public.desk_overview_extra(p_actor uuid, p_account uuid, p_now timestamptz DEFAULT NULL)
RETURNS TABLE (bank_code text, primary_id uuid, primary_name text, second_id uuid, second_name text,
  to_verify integer, ready integer)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_now timestamptz := coalesce(p_now, now());
BEGIN
  IF p_actor IS NULL OR p_account IS NULL
     OR coalesce(public.case_account_role(p_account, p_actor), '') NOT IN ('team_lead', 'admin', 'super_admin') THEN
    PERFORM public.desk_refuse('desk_overview_extra', 'NOT_ALLOWED', 'team leaders and up only');
  END IF;
  RETURN QUERY
  WITH open_cases AS (
    SELECT k.id, k.bank_code AS bank, k.stage FROM public.cases k
     WHERE k.account_id = p_account AND k.desk_customer_id IS NOT NULL AND k.closed_at IS NULL
  ), verify AS (
    SELECT oc.bank, count(*)::integer AS n
      FROM open_cases oc JOIN public.case_document_files f ON f.case_id = oc.id
     WHERE f.status IN ('unclassified', 'pending_checks')
     GROUP BY oc.bank
  ), ready AS (
    SELECT oc.bank, count(*)::integer AS n
      FROM open_cases oc
     WHERE public.case_stage_is_presub(oc.stage)
       AND (public.desk_case_ready_eval(oc.id, v_now) ->> 'ready')::boolean
     GROUP BY oc.bank
  ), roles AS (
    SELECT r.bank_code AS bank,
           (array_agg(r.user_id) FILTER (WHERE r.role = 'primary'))[1] AS p1,
           (array_agg(r.user_id) FILTER (WHERE r.role = 'second'))[1] AS p2
      FROM public.desk_bank_roles r WHERE r.account_id = p_account GROUP BY r.bank_code
  )
  SELECT cb.code, ro.p1,
         (SELECT p.full_name FROM public.profiles p WHERE p.user_id = ro.p1 AND p.account_id = p_account),
         ro.p2,
         (SELECT p.full_name FROM public.profiles p WHERE p.user_id = ro.p2 AND p.account_id = p_account),
         coalesce(v.n, 0), coalesce(rd.n, 0)
    FROM public.case_banks cb
    LEFT JOIN roles ro ON ro.bank = cb.code
    LEFT JOIN verify v ON v.bank = cb.code
    LEFT JOIN ready rd ON rd.bank = cb.code
   WHERE cb.account_id = p_account
   ORDER BY cb.code COLLATE "C";
END;
$$;

-- ---------- 4. Privileges ----------

REVOKE ALL ON FUNCTION
  public.case_document_files_passed_at(),
  public.desk_case_ready_eval(uuid, timestamptz),
  public.desk_case_ready(uuid, uuid, uuid, timestamptz),
  public.desk_gate_get(uuid),
  public.desk_gate_set(uuid, uuid, boolean),
  public.desk_case_build_check(uuid, timestamptz),
  public.desk_overview_extra(uuid, uuid, timestamptz)
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.desk_case_ready(uuid, uuid, uuid, timestamptz),
  public.desk_gate_get(uuid),
  public.desk_gate_set(uuid, uuid, boolean),
  public.desk_overview_extra(uuid, uuid, timestamptz)
TO service_role;
