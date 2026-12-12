-- ============================================================
-- 423_case_funded_unfunded.sql — Approved no longer ends a submission;
-- Funded and Unfunded do (the product owner, 2026-12-12).
--
-- Compass's Approved is not the end: the bank may still not fund. The
-- case and its submission group now wait for Funded or Unfunded.
--
--  * Stages: Funded and Unfunded, right after Approved in
--    case_default_stages() and in every case_bank_stages list (added in
--    place; a list already holding both is left alone). Approved is an
--    OPEN stage. Final (closing) stages: Funded, Unfunded, Declined,
--    Withdrawn, Closed (case_stage_is_final). Every list must hold
--    Approved, Funded, Unfunded, Declined, Withdrawn, Closed.
--  * Outcomes (case_outcome_for_stage): Funded -> Approved (the win),
--    Unfunded -> Unfunded (new), Declined, Withdrawn; Closed keeps the
--    previous outcome. A legacy approval (stage Approved, outcome
--    Approved, closed_at set) stays closed and valid; nothing makes one
--    any more.
--  * Compass status (case_final_result_for_status): FUNDED, UNFUNDED,
--    TERMINATED (closes as Withdrawn), DECLINED, WITHDRAWN, CUSTOMER
--    WITHDRAWN, AGENCY WITHDRAWN, CLOSED are final. APPROVED moves an
--    open case to Approved; any other non-final status leaves a case at
--    Approved where it is. Mirrored by DEFAULT_FINAL_STATUSES and
--    FINAL_STATUS_STAGES in src/lib/submission-groups/rules.ts
--    (rules.test.ts reads this file).
--  * The three cases CHECKs (section 1) are replaced in ONE ALTER TABLE,
--    so a timeout leaves the old ones, never none, and before any
--    function changes, so a timeout there changes nothing at all.
--  * Bank lists (section 3): private.case_funded_add_bank_stages() adds
--    Funded, Unfunded and runs BEFORE the new case_bank_stages_check body
--    is installed, so a failed step leaves 130's check, which the old
--    lists pass. verify-case-funded-unfunded.sql calls the same function.
--  * case_claim_group_end_system claims only a case closed at a final
--    stage: an open Approved case and a legacy closed approval answer
--    NOT_FINAL, and the legacy approval's group is left as it is.
--  * case_set_stage, case_sync_from_submission (134 + 303),
--    case_claim_group_end_system (130 + 303), case_bank_stages_check
--    (130) and case_apply_submission_status (166) restated with only
--    these rules changed. CSAT (246/281) is unchanged: it already asks
--    on reaching the stage Approved.
--
-- Apply in order, once. Re-applying 122, 130, 134, 151 or 303 restores
-- an older body of a function restated here: re-run 423 after it. 166
-- refuses once this file has been applied (re-run this file instead).
-- Refusals (section 0) are private.case_funded_refusals(p_role), one
-- 'HINT_CODE: message' line each; section 0 raises the first. It is
-- created before the scan: the only change a refused run leaves (inert,
-- no client grant). Besides the data refusals it refuses FUNCTION_OWNER
-- when a function this file replaces, or public.cases (its CHECKs are
-- replaced), is owned by a role the applying role cannot act as (one
-- production copy had case_final_stage_for_status owned by
-- supabase_admin, and 423 stopped half-applied there).
-- Asserted by supabase/ci/verify-case-funded-refusals.sql.
-- Must be applied by a superuser or BYPASSRLS role. Requires 422
-- (submission_groups.approved_at, read by the build that needs 423):
-- refuses without it.
-- Asserted by supabase/ci/verify-case-funded-unfunded.sql.
-- ============================================================

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '423 must be applied by a superuser or BYPASSRLS role (it reads RLS-forced cases)';
  END IF;
END $$;

SET lock_timeout = '10s';

-- ---------- 0. Refusals, before any change ----------

CREATE SCHEMA IF NOT EXISTS private;

-- Every refusal that applies, one 'HINT_CODE: message' line each, in the
-- order below; empty when 423 may run. p_role is the role that will apply
-- the file (the verify file passes others).
CREATE OR REPLACE FUNCTION private.case_funded_refusals(p_role name DEFAULT current_user)
RETURNS text[]
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  -- Every CREATE OR REPLACE FUNCTION in this file, as regprocedure text
  -- (src/lib/cases/migration-423.test.ts pins it to the file). Replacing
  -- a function, like changing a table's CHECKs, needs its owner's rights.
  v_functions constant text[] := ARRAY[
    'private.case_funded_refusals(name)',
    'public.case_stage_is_final(text)',
    'public.case_outcome_for_stage(text)',
    'public.case_final_result_for_status(text)',
    'public.case_final_stage_for_status(text)',
    'public.case_default_stages()',
    'private.case_funded_add_bank_stages()',
    'public.case_bank_stages_check()',
    'public.case_apply_submission_status(uuid,text)',
    'public.case_set_stage(uuid,uuid,text,text,boolean)',
    'public.case_sync_from_submission(uuid,timestamp with time zone,jsonb)',
    'public.case_claim_group_end_system(uuid,interval)'
  ];
  v_out text[];
  -- Until this file's case_bank_stages_check body is in place (section 3
  -- installs it right after the data step; 122's and 130's never name
  -- Unfunded). After it, an admin may move Funded and Unfunded anywhere
  -- past Approved, and a re-run (after re-applying an older file) must not
  -- refuse that list; a first run that stopped earlier still checks.
  v_first constant boolean := coalesce(
    (SELECT strpos(p.prosrc, 'Unfunded') = 0 FROM pg_catalog.pg_proc p
      WHERE p.oid = to_regprocedure('public.case_bank_stages_check()')), true);
BEGIN
  WITH l AS (
    SELECT s.account_id, s.bank_code,
           count(*) FILTER (WHERE lower(s.stage) IN ('funded', 'unfunded')) AS n_like,
           count(*) FILTER (WHERE s.stage = 'Funded') AS n_fun,
           count(*) FILTER (WHERE s.stage = 'Unfunded') AS n_unf,
           max(s.o) FILTER (WHERE s.stage = 'Approved') AS o_app,
           max(s.o) FILTER (WHERE s.stage = 'Funded') AS o_fun,
           max(s.o) FILTER (WHERE s.stage = 'Unfunded') AS o_unf
      FROM (SELECT b.account_id, b.bank_code, b.stage,
                   row_number() OVER (PARTITION BY b.account_id, b.bank_code ORDER BY b.position) AS o
              FROM public.case_bank_stages b) s
     GROUP BY s.account_id, s.bank_code
  )
  SELECT coalesce(array_agg(x.line ORDER BY x.arm, x.k), '{}'::text[]) INTO v_out
    FROM (
      SELECT 1 AS arm, c.id::text AS k,
             format('LEGACY_APPROVAL_OUTCOME: case %s is closed at Approved without the outcome Approved; fix it, then re-run 423', c.id) AS line
        FROM public.cases c
       WHERE c.stage = 'Approved' AND c.closed_at IS NOT NULL AND c.outcome IS DISTINCT FROM 'Approved'
      UNION ALL
      SELECT 2, c.id::text,
             format('FUNDED_STAGE_IN_USE: open case %s is at a custom stage %s, which becomes final; move it, then re-run 423', c.id, c.stage)
        FROM public.cases c
       WHERE c.stage IN ('Funded', 'Unfunded') AND c.closed_at IS NULL
      -- Any other spelling, or a second one: the data step would skip or
      -- double the list.
      UNION ALL
      SELECT 3, l.account_id::text || '/' || l.bank_code,
             format('FUNDED_STAGES_CONFLICT: bank %s of account %s already has a stage named like Funded/Unfunded; rename it, then re-run 423',
                    l.bank_code, l.account_id)
        FROM l
       WHERE l.n_like > 0 AND NOT (l.n_fun = 1 AND l.n_unf = 1 AND l.n_like = 2)
      -- Both, spelled so, but elsewhere, before the first run: the data
      -- step leaves the list alone, and a Funded first after Review fails
      -- its next save.
      UNION ALL
      SELECT 3, l.account_id::text || '/' || l.bank_code,
             format('FUNDED_STAGES_CONFLICT: bank %s of account %s has Funded and Unfunded but not right after Approved; move them there (or rename them), then re-run 423',
                    l.bank_code, l.account_id)
        FROM l
       WHERE v_first AND l.n_fun = 1 AND l.n_unf = 1 AND l.n_like = 2 AND l.o_app IS NOT NULL
         AND (l.o_fun <> l.o_app + 1 OR l.o_unf <> l.o_app + 2)
      -- The data step inserts after Approved: without it, at position NULL.
      UNION ALL
      SELECT 4, l.account_id::text || '/' || l.bank_code,
             format('BANK_LIST_NO_APPROVED: bank %s of account %s has no stage Approved; add it, then re-run 423',
                    l.bank_code, l.account_id)
        FROM l
       WHERE l.o_app IS NULL
      -- The app build that needs 423 reads submission_groups.approved_at
      -- (422); without it every submission-group read fails.
      UNION ALL
      SELECT 5, '', 'APPLY_422_FIRST: submission_groups.approved_at is missing: apply 422 first, then re-run 423'
       WHERE NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_attribute a
          WHERE a.attrelid = to_regclass('public.submission_groups')
            AND a.attname = 'approved_at' AND NOT a.attisdropped)
      UNION ALL
      SELECT 6, f.sig,
             format('FUNCTION_OWNER: function %s is owned by %s, which %s cannot act as; as %s or a superuser: ALTER FUNCTION %s OWNER TO %s; then re-run 423',
                    p.oid::regprocedure, quote_ident(pg_catalog.pg_get_userbyid(p.proowner)), quote_ident(p_role),
                    quote_ident(pg_catalog.pg_get_userbyid(p.proowner)), p.oid::regprocedure, quote_ident(p_role))
        FROM unnest(v_functions) f(sig)
        JOIN pg_catalog.pg_proc p ON p.oid = to_regprocedure(f.sig)
       WHERE NOT pg_catalog.pg_has_role(p_role, p.proowner, 'USAGE')
      UNION ALL
      SELECT 6, 'public.cases',
             format('FUNCTION_OWNER: table public.cases is owned by %s, which %s cannot act as; as %s or a superuser: ALTER TABLE public.cases OWNER TO %s; then re-run 423',
                    quote_ident(pg_catalog.pg_get_userbyid(t.relowner)), quote_ident(p_role),
                    quote_ident(pg_catalog.pg_get_userbyid(t.relowner)), quote_ident(p_role))
        FROM pg_catalog.pg_class t
       WHERE t.oid = to_regclass('public.cases')
         AND NOT pg_catalog.pg_has_role(p_role, t.relowner, 'USAGE')
    ) x;
  RETURN v_out;
END;
$$;

COMMENT ON FUNCTION private.case_funded_refusals(name) IS
  'Why 423 may not run as p_role, one ''HINT_CODE: message'' line each (LEGACY_APPROVAL_OUTCOME, FUNDED_STAGE_IN_USE, FUNDED_STAGES_CONFLICT, BANK_LIST_NO_APPROVED, APPLY_422_FIRST, FUNCTION_OWNER); empty when it may. Section 0 of 423 raises the first. Migration 423.';

REVOKE ALL ON FUNCTION private.case_funded_refusals(name) FROM PUBLIC, anon, authenticated, service_role;

-- As 130: the scan stores the first refusal and makes the session
-- read-only without raising (that persists under autocommit); the next
-- statement raises it. On a re-run every condition already holds.
DO $$
DECLARE
  v_refused text[] := private.case_funded_refusals();
  v_first   text := v_refused[1];
BEGIN
  PERFORM set_config('wacrm.m423_refused', coalesce(
    substr(v_first, strpos(v_first, ': ') + 2)
      || CASE WHEN cardinality(v_refused) > 1
              THEN format(' (and %s more: SELECT unnest(private.case_funded_refusals()))', cardinality(v_refused) - 1)
              ELSE '' END, ''), false);
  PERFORM set_config('wacrm.m423_hint', coalesce(split_part(v_first, ': ', 1), ''), false);
  IF v_first IS NOT NULL THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF current_setting('wacrm.m423_refused', true) <> '' THEN
    RAISE EXCEPTION '423 refused, nothing changed (this session is now read-only; reconnect): %',
      current_setting('wacrm.m423_refused')
      USING ERRCODE = 'object_not_in_prerequisite_state', HINT = current_setting('wacrm.m423_hint');
  END IF;
END $$;

-- ---------- 1. cases CHECKs ----------

-- First, before any function changes: the one statement here that takes
-- a lock on a busy table (ACCESS EXCLUSIVE on cases, under the
-- lock_timeout above). The new CHECKs accept every row section 0 let
-- through and every write the older bodies make (a closed approval is
-- the legacy clause), so a timeout here leaves production exactly as it
-- was, with the old build still on the old rules.

-- One statement: each DROP and its ADD commit together, so a lock or scan
-- timeout leaves the old CHECKs in place instead of none (a plain `psql -f`
-- goes on after an error).
-- A legacy approval (stage Approved, outcome Approved) is the one closed
-- case at a stage that is otherwise open.
ALTER TABLE public.cases
  DROP CONSTRAINT IF EXISTS cases_outcome_valid,
  ADD CONSTRAINT cases_outcome_valid
    CHECK (outcome IS NULL OR outcome IN ('Approved', 'Declined', 'Withdrawn', 'Unfunded')),
  DROP CONSTRAINT IF EXISTS cases_outcome_at_stage,
  ADD CONSTRAINT cases_outcome_at_stage
    CHECK (outcome IS NULL OR stage = 'Closed' OR stage = outcome OR (stage = 'Funded' AND outcome = 'Approved')),
  DROP CONSTRAINT IF EXISTS cases_closed_when_final,
  ADD CONSTRAINT cases_closed_when_final
    CHECK ((closed_at IS NOT NULL) = (stage IN ('Funded', 'Unfunded', 'Declined', 'Withdrawn', 'Closed')
                                      OR (stage = 'Approved' AND outcome IS NOT DISTINCT FROM 'Approved')));

-- ---------- 2. Stage and outcome rules ----------

CREATE OR REPLACE FUNCTION public.case_stage_is_final(p_stage text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$ SELECT coalesce(p_stage IN ('Funded', 'Unfunded', 'Declined', 'Withdrawn', 'Closed'), false) $$;

COMMENT ON FUNCTION public.case_stage_is_final(text) IS
  'A stage that closes its case: Funded, Unfunded, Declined, Withdrawn, Closed. Approved is open (a legacy closed approval aside). Mirrored by FINAL_STAGES in src/lib/cases/types.ts. Migration 423.';

CREATE OR REPLACE FUNCTION public.case_outcome_for_stage(p_stage text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE p_stage
           WHEN 'Funded'    THEN 'Approved'
           WHEN 'Unfunded'  THEN 'Unfunded'
           WHEN 'Declined'  THEN 'Declined'
           WHEN 'Withdrawn' THEN 'Withdrawn'
         END
$$;

COMMENT ON FUNCTION public.case_outcome_for_stage(text) IS
  'The outcome closing at a stage sets (Funded -> Approved, Unfunded, Declined, Withdrawn), else NULL (Closed keeps the previous one). Mirrored by STAGE_OUTCOMES in src/lib/cases/types.ts. Migration 423.';

-- The final stage and outcome a Compass status closes its case at, read
-- through 151's case_status_key; both NULL for a status that is not final.
CREATE OR REPLACE FUNCTION public.case_final_result_for_status(p text, OUT stage text, OUT outcome text)
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT m.s, public.case_outcome_for_stage(m.s)
    FROM (SELECT CASE public.case_status_key(p)
                   WHEN 'FUNDED'             THEN 'Funded'
                   WHEN 'UNFUNDED'           THEN 'Unfunded'
                   WHEN 'DECLINED'           THEN 'Declined'
                   WHEN 'WITHDRAWN'          THEN 'Withdrawn'
                   WHEN 'CUSTOMER WITHDRAWN' THEN 'Withdrawn'
                   WHEN 'AGENCY WITHDRAWN'   THEN 'Withdrawn'
                   WHEN 'TERMINATED'         THEN 'Withdrawn'
                   WHEN 'CLOSED'             THEN 'Closed'
                 END AS s) m
$$;

COMMENT ON FUNCTION public.case_final_result_for_status(text) IS
  'The final stage and outcome a Compass submission status closes its case at (FUNDED, UNFUNDED, DECLINED, WITHDRAWN, CUSTOMER/AGENCY WITHDRAWN, TERMINATED, CLOSED), else NULLs. APPROVED is not final. Mirrored by DEFAULT_FINAL_STATUSES / FINAL_STATUS_STAGES in src/lib/submission-groups/rules.ts. Migration 423.';

-- 166's function, kept for any caller: now this file's map.
CREATE OR REPLACE FUNCTION public.case_final_stage_for_status(p text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$ SELECT r.stage FROM public.case_final_result_for_status(p) r $$;

COMMENT ON FUNCTION public.case_final_stage_for_status(text) IS
  'The final stage of case_final_result_for_status (423), else NULL. Migration 166, restated by 423.';

-- Called only inside the SECURITY DEFINER case functions: no client grant
-- (verify-case-sla.sql lists what authenticated may run).
REVOKE ALL ON FUNCTION public.case_stage_is_final(text), public.case_outcome_for_stage(text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.case_final_result_for_status(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.case_final_result_for_status(text) TO service_role;

-- ---------- 3. Stage lists ----------

CREATE OR REPLACE FUNCTION public.case_default_stages()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$ SELECT ARRAY['Interested', 'Data collection', 'Review', 'Submitted', 'Bank acknowledged',
  'Documents requested', 'Documents received', 'Under review', 'Query raised', 'Query answered',
  'Approved', 'Funded', 'Unfunded', 'Declined', 'Withdrawn', 'Closed']::text[] $$;

-- Every list carries Funded and Unfunded right after Approved. A list
-- already holding both (a re-run) is left alone; section 0 refused any
-- other spelling. A function so that verify-case-funded-unfunded.sql runs
-- this very step (CI has no bank lists when 423 runs), and called BEFORE
-- the new case_bank_stages_check body below: should the step fail, the
-- check stays 130's and admins can still save their lists. The deferred
-- check runs at commit, under whichever body is installed then. Answers
-- the number of lists changed.
CREATE OR REPLACE FUNCTION private.case_funded_add_bank_stages()
RETURNS integer
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  r     record;
  v_pos integer;
  v_n   integer := 0;
BEGIN
  FOR r IN SELECT s.account_id, s.bank_code FROM public.case_bank_stages s
            GROUP BY s.account_id, s.bank_code
           HAVING count(*) FILTER (WHERE s.stage IN ('Funded', 'Unfunded')) = 0 LOOP
    SELECT s.position INTO v_pos FROM public.case_bank_stages s
     WHERE s.account_id = r.account_id AND s.bank_code = r.bank_code AND s.stage = 'Approved';
    -- Two steps: case_bank_stages_position_uq is checked per row.
    UPDATE public.case_bank_stages s SET position = s.position + 1000000
     WHERE s.account_id = r.account_id AND s.bank_code = r.bank_code AND s.position > v_pos;
    UPDATE public.case_bank_stages s SET position = s.position - 1000000 + 2
     WHERE s.account_id = r.account_id AND s.bank_code = r.bank_code AND s.position > 1000000;
    INSERT INTO public.case_bank_stages (account_id, bank_code, position, stage)
    VALUES (r.account_id, r.bank_code, v_pos + 1, 'Funded'), (r.account_id, r.bank_code, v_pos + 2, 'Unfunded');
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;

COMMENT ON FUNCTION private.case_funded_add_bank_stages() IS
  'Adds Funded and Unfunded right after Approved to every bank stage list missing both; answers the number of lists changed. 423''s data step, run by 423 and by verify-case-funded-unfunded.sql. Migration 423.';

REVOKE ALL ON FUNCTION private.case_funded_add_bank_stages() FROM PUBLIC, anon, authenticated, service_role;

SELECT private.case_funded_add_bank_stages();

-- 130's check with 423's final stages, installed after the data step.
CREATE OR REPLACE FUNCTION public.case_bank_stages_check()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_account uuid;
  v_bank    text;
  v_stages  text[];
  f         text;
  i         integer;
BEGIN
  FOR i IN 1 .. 2 LOOP
    IF i = 1 THEN
      CONTINUE WHEN TG_OP = 'INSERT';
      v_account := OLD.account_id; v_bank := OLD.bank_code;
    ELSE
      CONTINUE WHEN TG_OP = 'DELETE';
      v_account := NEW.account_id; v_bank := NEW.bank_code;
    END IF;
    SELECT array_agg(s.stage ORDER BY s.position) INTO v_stages FROM public.case_bank_stages s
     WHERE s.account_id = v_account AND s.bank_code = v_bank;
    CONTINUE WHEN v_stages IS NULL;  -- no rows: the default list
    -- 130: the three pre-submission stages first, in order, and only there.
    IF v_stages[1:3] IS DISTINCT FROM public.case_presub_stages()
       OR EXISTS (SELECT 1 FROM unnest(v_stages[4:]) x WHERE lower(x) IN ('interested', 'data collection', 'review')) THEN
      RAISE EXCEPTION 'bank %: the list must start with Interested, Data collection, Review (in that order, once)', v_bank
        USING ERRCODE = 'check_violation', HINT = 'PRESUB_STAGES_REQUIRED';
    END IF;
    IF lower(v_stages[4]) IN ('approved', 'funded', 'unfunded', 'declined', 'withdrawn', 'closed') THEN
      RAISE EXCEPTION 'bank %: the first submission stage % is a final stage', v_bank, v_stages[4]
        USING ERRCODE = 'check_violation', HINT = 'BANK_STAGES_FIRST_FINAL';
    END IF;
    FOREACH f IN ARRAY ARRAY['Approved', 'Funded', 'Unfunded', 'Declined', 'Withdrawn', 'Closed'] LOOP   -- 423
      IF NOT (f = ANY (v_stages)) THEN
        IF EXISTS (SELECT 1 FROM unnest(v_stages) x WHERE lower(x) = lower(f)) THEN
          RAISE EXCEPTION 'bank %: final stage % must be spelled %', v_bank, f, f
            USING ERRCODE = 'check_violation', HINT = 'BANK_STAGES_FINAL_SPELLING';
        END IF;
        RAISE EXCEPTION 'bank %: final stage % is missing', v_bank, f
          USING ERRCODE = 'check_violation', HINT = 'BANK_STAGES_MISSING_FINAL';
      END IF;
    END LOOP;
  END LOOP;
  RETURN NULL;
END;
$function$
;

-- ---------- 4. Compass status -> case ----------

-- 166's body; the final branch asks case_final_result_for_status, and
-- APPROVED moves an open case to Approved (an open stage).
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
  IF public.case_status_key(p_status) = 'APPROVED' THEN
    -- 423: Approved is in every list (case_bank_stages_check).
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
  'Applies a Compass submission status to its case as the API (actor NULL, role api): a final status (case_final_result_for_status, 423) closes it; APPROVED moves an open case to Approved; another moves it to the account''s mapped stage when that is in the case''s bank list (151), else to the stage of the same name (137), never away from Approved. Migration 423.';

-- ---------- 5. People, the sync and the group end ----------

CREATE OR REPLACE FUNCTION public.case_set_stage(p_case uuid, p_actor uuid, p_to_stage text, p_outcome text DEFAULT NULL::text, p_claim boolean DEFAULT true)
 RETURNS TABLE(moved boolean, from_stage text, to_stage text, outcome text, end_group boolean, claim_token timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  c         public.cases%ROWTYPE;
  v_role    text;
  v_final   boolean;
  v_outcome text;
  v_claim   boolean;
  v_token   timestamptz;
BEGIN
  SELECT * INTO c FROM public.cases x WHERE x.id = p_case FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'case % not found', p_case USING ERRCODE = 'no_data_found', HINT = 'CASE_NOT_FOUND';
  END IF;
  v_role := public.case_role(p_case, p_actor);
  IF NOT public.case_rule_can_write(v_role) THEN
    RAISE EXCEPTION 'case %: % may not change the stage', p_case, p_actor
      USING ERRCODE = 'insufficient_privilege', HINT = 'NOT_ALLOWED';
  END IF;
  -- 134: a submitted case of an account managed in Compass is edited there.
  IF c.group_id IS NOT NULL AND public.case_managed_externally(c.account_id) THEN
    RAISE EXCEPTION 'MANAGED_EXTERNALLY: case % is managed in the submission app', p_case
      USING ERRCODE = 'object_not_in_prerequisite_state', HINT = 'MANAGED_EXTERNALLY';
  END IF;
  IF c.bank_code IS NOT NULL THEN
    -- Holds off case_bank_stages_set until this move commits.
    PERFORM 1 FROM public.case_banks b WHERE b.account_id = c.account_id AND b.code = c.bank_code FOR SHARE;
  END IF;
  IF p_to_stage IS NULL OR NOT (p_to_stage = ANY (public.case_stages_for_bank(c.account_id, c.bank_code))) THEN
    RAISE EXCEPTION 'stage % is not configured for bank %', p_to_stage, coalesce(c.bank_code, '(default)')
      USING ERRCODE = 'check_violation', HINT = 'STAGE_NOT_CONFIGURED';
  END IF;
  IF p_outcome IS NOT NULL AND p_outcome NOT IN ('Approved', 'Declined', 'Withdrawn', 'Unfunded') THEN  -- 423: Unfunded
    RAISE EXCEPTION 'outcome % is not an outcome', p_outcome USING ERRCODE = 'check_violation', HINT = 'OUTCOME_INVALID';
  END IF;
  -- 423: Funded's outcome is Approved; Approved itself is open and sets none.
  IF p_outcome IS NOT NULL AND p_outcome IS DISTINCT FROM public.case_outcome_for_stage(p_to_stage) THEN
    RAISE EXCEPTION 'outcome % does not go with stage %', p_outcome, p_to_stage
      USING ERRCODE = 'check_violation', HINT = 'OUTCOME_STAGE_MISMATCH';
  END IF;
  IF p_to_stage = c.stage THEN
    RETURN QUERY SELECT false, c.stage, c.stage, c.outcome, false, NULL::timestamptz;
    RETURN;
  END IF;
  IF c.stage = 'Closed' THEN
    RAISE EXCEPTION 'case % is closed', p_case USING ERRCODE = 'check_violation', HINT = 'CASE_CLOSED';
  END IF;
  -- 423: a closed case at a final stage other than Closed (a legacy approval too).
  IF c.closed_at IS NOT NULL AND p_to_stage <> 'Closed' THEN
    RAISE EXCEPTION 'case % is at final stage %', p_case, c.stage USING ERRCODE = 'check_violation', HINT = 'FINAL_STAGE';
  END IF;
  -- 130: pre-submission stages move freely among themselves and are
  -- never re-entered once submitted; a lead leaves them only to
  -- Withdrawn (the submission is attached by case_open), and a Withdrawn
  -- lead may then go to Closed, as a Withdrawn submission case may.
  IF public.case_stage_is_presub(p_to_stage) AND NOT public.case_stage_is_presub(c.stage) THEN
    RAISE EXCEPTION 'case %: pre-submission stage % cannot be re-entered after submission', p_case, p_to_stage
      USING ERRCODE = 'check_violation', HINT = 'PRESUB_REENTRY';
  END IF;
  IF c.group_id IS NULL AND NOT public.case_stage_is_presub(p_to_stage) AND p_to_stage <> 'Withdrawn'
     AND NOT (c.stage = 'Withdrawn' AND p_to_stage = 'Closed') THEN
    RAISE EXCEPTION 'case %: stage % needs a submission', p_case, p_to_stage
      USING ERRCODE = 'check_violation', HINT = 'SUBMISSION_REQUIRED';
  END IF;
  v_final := public.case_stage_is_final(p_to_stage);   -- 423
  v_outcome := coalesce(public.case_outcome_for_stage(p_to_stage), c.outcome);
  v_claim := v_final AND coalesce(p_claim, true) AND c.group_end_claimed_at IS NULL AND c.group_ended_at IS NULL
             AND c.group_id IS NOT NULL;  -- 130: a lead has no group to end
  v_token := CASE WHEN v_claim THEN now() END;
  UPDATE public.cases x
     SET stage = p_to_stage,
         outcome = v_outcome,
         closed_at = CASE WHEN v_final THEN coalesce(x.closed_at, now()) ELSE NULL END,
         group_end_claimed_at = CASE WHEN v_claim THEN v_token ELSE x.group_end_claimed_at END
   WHERE x.id = p_case;
  INSERT INTO public.case_stage_history (case_id, account_id, from_stage, to_stage, outcome, actor_id, actor_role)
  VALUES (p_case, c.account_id, c.stage, p_to_stage, v_outcome, p_actor, v_role);
  RETURN QUERY SELECT true, c.stage, p_to_stage, v_outcome, v_claim, v_token;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.case_sync_from_submission(p_group uuid, p_changed_at timestamp with time zone, p_patch jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  c          public.cases%ROWTYPE;
  v_patch    jsonb := coalesce(p_patch, '{}'::jsonb);
  v_bank     text;
  v_product  text;
  v_amount   numeric;
  v_url      text;
  v_stage    text;
  v_target   text;
  v_final    boolean := false;
  v_outcome  text;
  v_code     text;
  v_text     text;
  v_changes  text[] := '{}';
  v_rejected jsonb := '[]'::jsonb;
  d          jsonb;
  v_key      text;
  v_status   text;
  v_file     text;
  v_at       timestamptz;
  v_old      public.case_documents%ROWTYPE;
  v_ended    timestamptz;
  v_claim    boolean := false;
  v_token    timestamptz;
BEGIN
  SELECT * INTO c FROM public.cases x WHERE x.group_id = p_group FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('applied', false, 'reason', 'no_case');
  END IF;
  -- Validated before the stale comparison, so an invalid changed_at is
  -- refused even when it would also be stale.
  IF p_changed_at IN ('infinity'::timestamptz, '-infinity'::timestamptz) THEN
    RAISE EXCEPTION 'CHANGED_AT_INVALID: changed_at % is not a date', p_changed_at
      USING ERRCODE = 'P0001', HINT = 'CHANGED_AT_INVALID';
  END IF;
  IF p_changed_at IS NOT NULL AND c.external_changed_at IS NOT NULL AND p_changed_at < c.external_changed_at THEN
    RETURN jsonb_build_object('applied', false, 'reason', 'stale');
  END IF;

  -- Validate every scalar before the first write.
  v_bank := nullif(v_patch->>'bank', '');
  IF v_bank IS NOT NULL AND v_bank !~ '^[A-Z0-9_]{2,32}$' THEN
    RAISE EXCEPTION 'BANK_INVALID: bank % is not a bank code', v_bank USING ERRCODE = 'P0001', HINT = 'BANK_INVALID';
  END IF;
  v_product := v_patch->>'product';
  IF v_product IS NOT NULL AND (v_product ~ '^[[:space:]]*$' OR char_length(v_product) > 200) THEN
    RAISE EXCEPTION 'PRODUCT_INVALID: product must be 1-200 characters' USING ERRCODE = 'P0001', HINT = 'PRODUCT_INVALID';
  END IF;
  IF v_patch ? 'amount' AND jsonb_typeof(v_patch->'amount') <> 'null' THEN
    BEGIN
      v_amount := (v_patch->>'amount')::numeric;
    EXCEPTION WHEN OTHERS THEN
      v_amount := NULL;
    END;
    IF v_amount IS NULL OR v_amount < 0 OR v_amount = 'NaN'::numeric OR round(v_amount, 2) >= 1e16 THEN
      RAISE EXCEPTION 'AMOUNT_INVALID: amount % is not an amount', v_patch->>'amount'
        USING ERRCODE = 'P0001', HINT = 'AMOUNT_INVALID';
    END IF;
  END IF;
  v_url := v_patch->>'external_url';
  IF v_url IS NOT NULL AND (v_url !~ '^https://[^[:space:]]+$' OR char_length(v_url) > 2048) THEN
    RAISE EXCEPTION 'EXTERNAL_URL_INVALID: external_url must be an https URL of at most 2048 characters'
      USING ERRCODE = 'P0001', HINT = 'EXTERNAL_URL_INVALID';
  END IF;
  v_stage := v_patch->>'stage';

  -- Details. The stage the case will be at decides the bank check.
  IF v_bank IS NOT NULL AND v_bank IS DISTINCT FROM c.bank_code THEN
    INSERT INTO public.case_banks (account_id, code, name) VALUES (c.account_id, v_bank, v_bank)
    ON CONFLICT ON CONSTRAINT case_banks_pkey DO NOTHING;
    PERFORM 1 FROM public.case_banks b WHERE b.account_id = c.account_id AND b.code = v_bank FOR SHARE;
    v_target := coalesce(v_stage, c.stage);
    IF NOT (v_target = ANY (public.case_stages_for_bank(c.account_id, v_bank))) THEN
      RAISE EXCEPTION 'STAGE_NOT_IN_BANK: stage % is not in bank %''s list', v_target, v_bank
        USING ERRCODE = 'P0001', HINT = 'STAGE_NOT_IN_BANK';
    END IF;
    UPDATE public.cases SET bank_code = v_bank WHERE id = c.id;
    INSERT INTO public.case_detail_log (case_id, account_id, field, from_value, to_value, actor_id, actor_role)
    VALUES (c.id, c.account_id, 'bank_code', c.bank_code, v_bank, NULL, 'api');
    v_changes := v_changes || 'bank_code'::text;
    c.bank_code := v_bank;
  ELSIF c.bank_code IS NOT NULL THEN
    PERFORM 1 FROM public.case_banks b WHERE b.account_id = c.account_id AND b.code = c.bank_code FOR SHARE;
  END IF;
  IF v_product IS NOT NULL AND v_product IS DISTINCT FROM c.product THEN
    UPDATE public.cases SET product = v_product WHERE id = c.id;
    INSERT INTO public.case_detail_log (case_id, account_id, field, from_value, to_value, actor_id, actor_role)
    VALUES (c.id, c.account_id, 'product', c.product, v_product, NULL, 'api');
    v_changes := v_changes || 'product'::text;
    c.product := v_product;
  END IF;
  IF v_amount IS NOT NULL AND round(v_amount, 2) IS DISTINCT FROM c.amount THEN
    UPDATE public.cases SET amount = v_amount WHERE id = c.id;
    INSERT INTO public.case_detail_log (case_id, account_id, field, from_value, to_value, actor_id, actor_role)
    VALUES (c.id, c.account_id, 'amount', c.amount::text, round(v_amount, 2)::text, NULL, 'api');
    v_changes := v_changes || 'amount'::text;
  END IF;
  IF v_url IS NOT NULL AND v_url IS DISTINCT FROM c.external_url THEN
    UPDATE public.cases SET external_url = v_url WHERE id = c.id;
    v_changes := v_changes || 'external_url'::text;
  END IF;

  -- Stage (122/130's move rules, the API's actor).
  IF v_stage IS NOT NULL AND v_stage IS DISTINCT FROM c.stage THEN
    IF NOT (v_stage = ANY (public.case_stages_for_bank(c.account_id, c.bank_code))) THEN
      RAISE EXCEPTION 'UNKNOWN_STAGE: stage % is not configured for bank %', v_stage, coalesce(c.bank_code, '(default)')
        USING ERRCODE = 'P0001', HINT = 'UNKNOWN_STAGE';
    END IF;
    IF public.case_stage_is_presub(v_stage) THEN
      RAISE EXCEPTION 'PRESUB_REENTRY: pre-submission stage % cannot be re-entered after submission', v_stage
        USING ERRCODE = 'P0001', HINT = 'PRESUB_REENTRY';
    END IF;
    IF c.stage = 'Closed' THEN
      RAISE EXCEPTION 'CASE_CLOSED: case % is closed', c.id USING ERRCODE = 'P0001', HINT = 'CASE_CLOSED';
    END IF;
    -- 423: a closed case at a final stage other than Closed (a legacy approval too).
    IF c.closed_at IS NOT NULL AND v_stage <> 'Closed' THEN
      RAISE EXCEPTION 'FINAL_STAGE: case % is at final stage %', c.id, c.stage
        USING ERRCODE = 'P0001', HINT = 'FINAL_STAGE';
    END IF;
    v_final := public.case_stage_is_final(v_stage);   -- 423
    v_outcome := coalesce(public.case_outcome_for_stage(v_stage), c.outcome);
    SELECT g.ended_at INTO v_ended FROM public.submission_groups g
     WHERE g.id = c.group_id AND g.status = 'ENDED';
    -- case_set_stage's claim: a final move on a group not yet ended takes
    -- the group-end claim in this locked update, so the case sweeper
    -- (case_pending_group_end) never ends the same group concurrently.
    -- The route ends it with the returned token (CaseStore.endClaimedGroup).
    v_claim := v_final AND c.group_end_claimed_at IS NULL AND c.group_ended_at IS NULL AND v_ended IS NULL;
    v_token := CASE WHEN v_claim THEN now() END;
    UPDATE public.cases x
       SET stage = v_stage,
           outcome = v_outcome,
           closed_at = CASE WHEN v_final THEN coalesce(x.closed_at, now()) ELSE NULL END,
           group_ended_at = CASE WHEN v_final THEN coalesce(x.group_ended_at, v_ended) ELSE x.group_ended_at END,
           group_end_claimed_at = CASE WHEN v_claim THEN v_token ELSE x.group_end_claimed_at END
     WHERE x.id = c.id;
    INSERT INTO public.case_stage_history (case_id, account_id, from_stage, to_stage, outcome, actor_id, actor_role)
    VALUES (c.id, c.account_id, c.stage, v_stage, v_outcome, NULL, 'api');
    v_changes := v_changes || 'stage'::text;
    c.stage := v_stage;
    c.outcome := v_outcome;
  END IF;

  -- Outcome reason: once, 127/130's rules; refusals are reported.
  v_code := v_patch->>'outcome_code';
  IF v_code IS NOT NULL THEN
    v_text := CASE WHEN v_patch->>'outcome_text' ~ '^[[:space:]]*$' THEN NULL ELSE v_patch->>'outcome_text' END;
    IF v_code NOT IN ('INCOMPLETE_DOCS', 'CREDIT_POLICY', 'INCOME_INSUFFICIENT', 'KYC_AML',
                      'CUSTOMER_WITHDREW', 'OTHER', 'NO_RESPONSE') THEN
      v_rejected := v_rejected || jsonb_build_object('key', 'outcome_reason', 'error', 'REASON_INVALID');
    ELSIF char_length(v_text) > 500 THEN
      v_rejected := v_rejected || jsonb_build_object('key', 'outcome_reason', 'error', 'REASON_TEXT_TOO_LONG');
    ELSIF c.outcome IS NULL OR c.outcome NOT IN ('Declined', 'Withdrawn') THEN
      v_rejected := v_rejected || jsonb_build_object('key', 'outcome_reason', 'error', 'OUTCOME_NOT_DECLINED');
    ELSIF v_code = 'NO_RESPONSE' AND c.outcome <> 'Withdrawn' THEN
      v_rejected := v_rejected || jsonb_build_object('key', 'outcome_reason', 'error', 'OUTCOME_REASON');
    ELSE
      INSERT INTO public.case_outcome_reasons (case_id, account_id, reason_code, reason_text, outcome, actor_id, actor_role)
      VALUES (c.id, c.account_id, v_code, v_text, c.outcome, NULL, 'api')
      ON CONFLICT (case_id) DO NOTHING;
      IF FOUND THEN
        v_changes := v_changes || 'outcome_reason'::text;
      ELSE
        v_rejected := v_rejected || jsonb_build_object('key', 'outcome_reason', 'error', 'REASON_ALREADY_SET');
      END IF;
    END IF;
  END IF;

  -- Documents.
  IF jsonb_typeof(v_patch->'documents') = 'array' THEN
    FOR d IN SELECT x FROM jsonb_array_elements(v_patch->'documents') x LOOP
      v_key := CASE WHEN jsonb_typeof(d) = 'object' THEN d->>'key' END;
      v_status := CASE WHEN jsonb_typeof(d) = 'object' THEN d->>'status' END;
      v_file := CASE WHEN jsonb_typeof(d) = 'object' THEN nullif(d->>'file_ref', '') END;
      IF v_key IS NULL OR v_key !~ '^[a-z0-9_]{1,64}$' THEN
        v_rejected := v_rejected || jsonb_build_object('key', v_key, 'error', 'DOC_KEY_INVALID');
        CONTINUE;
      END IF;
      IF v_status IS NULL OR v_status NOT IN ('requested', 'received', 'rejected') THEN
        v_rejected := v_rejected || jsonb_build_object('key', v_key, 'error', 'STATUS_INVALID');
        CONTINUE;
      END IF;
      SELECT * INTO v_old FROM public.case_documents o WHERE o.case_id = c.id AND o.doc_key = v_key;
      IF NOT FOUND AND NOT EXISTS (
           SELECT 1 FROM public.case_doc_requirements r
            WHERE r.account_id = c.account_id AND r.bank_code = c.bank_code
              AND lower(btrim(r.product)) = lower(btrim(c.product)) AND r.doc_key = v_key) THEN
        v_rejected := v_rejected || jsonb_build_object('key', v_key, 'error', 'DOC_NOT_REQUIRED');
        CONTINUE;
      END IF;
      IF v_status = 'received' THEN
        v_file := coalesce(v_file, 'external');
      ELSE
        v_file := NULL;
      END IF;
      IF v_file IS NOT NULL AND v_file !~ '^[A-Za-z0-9_:-][A-Za-z0-9._:-]{0,127}$' THEN
        v_rejected := v_rejected || jsonb_build_object('key', v_key, 'error', 'FILE_REF_INVALID');
        CONTINUE;
      END IF;
      v_at := NULL;
      IF d ? 'received_at' AND jsonb_typeof(d->'received_at') = 'string' THEN
        BEGIN
          v_at := (d->>'received_at')::timestamptz;
        EXCEPTION WHEN OTHERS THEN
          v_at := NULL;
        END;
        IF v_at IS NULL OR v_at IN ('infinity'::timestamptz, '-infinity'::timestamptz) THEN
          v_rejected := v_rejected || jsonb_build_object('key', v_key, 'error', 'RECEIVED_AT_INVALID');
          CONTINUE;
        END IF;
      END IF;
      IF v_old.case_id IS NOT NULL AND v_old.status = v_status AND v_old.file_ref IS NOT DISTINCT FROM v_file THEN
        CONTINUE;  -- same status: no-op
      END IF;
      INSERT INTO public.case_documents AS o (case_id, account_id, doc_key, status, file_ref, updated_by, updated_at)
      VALUES (c.id, c.account_id, v_key, v_status, v_file, NULL, coalesce(v_at, now()))
      ON CONFLICT ON CONSTRAINT case_documents_pkey DO UPDATE
        SET status = EXCLUDED.status, file_ref = EXCLUDED.file_ref,
            updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at;
      v_changes := v_changes || ('document:' || v_key);
    END LOOP;
  END IF;

  IF p_changed_at IS NOT NULL THEN
    UPDATE public.cases x SET external_changed_at = greatest(x.external_changed_at, p_changed_at) WHERE x.id = c.id;
  END IF;

  RETURN jsonb_build_object('applied', true, 'case_id', c.id, 'stage', c.stage, 'outcome', c.outcome, 'final', v_final,
                            'group_end_token', v_token, 'rejected', v_rejected, 'changes', to_jsonb(v_changes));
END;
$function$
;

CREATE OR REPLACE FUNCTION public.case_claim_group_end_system(p_case uuid, p_stale_after interval DEFAULT '00:15:00'::interval)
 RETURNS TABLE(claimed boolean, stage text, state text, claim_token timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  c public.cases%ROWTYPE;
BEGIN
  SELECT * INTO c FROM public.cases x WHERE x.id = p_case FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'case % not found', p_case USING ERRCODE = 'no_data_found', HINT = 'CASE_NOT_FOUND';
  END IF;
  IF c.group_id IS NULL THEN
    RETURN QUERY SELECT false, c.stage, 'NO_GROUP'::text, NULL::timestamptz;
    RETURN;
  END IF;
  -- 423: only a case closed at a final stage ends its group. Approved is
  -- open, and a legacy closed approval (closed at Approved before 423) is
  -- NOT_FINAL too, its group left as it is. The tried_at stamp keeps such a
  -- case out of case_pending_group_end for 30 minutes (303).
  IF c.closed_at IS NULL OR NOT public.case_stage_is_final(c.stage) THEN
    UPDATE public.cases x SET group_end_tried_at = now() WHERE x.id = p_case;   -- 303
    RETURN QUERY SELECT false, c.stage, 'NOT_FINAL'::text, NULL::timestamptz;
    RETURN;
  END IF;
  IF c.group_ended_at IS NOT NULL THEN
    RETURN QUERY SELECT false, c.stage, 'ALREADY_ENDED'::text, NULL::timestamptz;
    RETURN;
  END IF;
  IF c.group_end_claimed_at IS NOT NULL
     AND c.group_end_claimed_at >= now() - coalesce(p_stale_after, interval '15 minutes') THEN
    RETURN QUERY SELECT false, c.stage, 'CLAIM_HELD'::text, NULL::timestamptz;
    RETURN;
  END IF;
  UPDATE public.cases x SET group_end_claimed_at = now(), group_end_tried_at = now() WHERE x.id = p_case;
  RETURN QUERY SELECT true, c.stage, 'CLAIMED'::text, now();
END;
$function$
;

RESET lock_timeout;
