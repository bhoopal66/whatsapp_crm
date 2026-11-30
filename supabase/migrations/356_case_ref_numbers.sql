-- ============================================================
-- 356: every case gets a number that says whether it is new or submitted
--
-- The owner asked for new cases to be numbered, renumbered in another
-- pattern once submitted, and counted per team member on the dashboard.
--
--  1. cases.ref_seq / ref_year / ref_number / submitted_at.
--       NEW-YY-NNNNN  a case with no submission yet (a lead, migration 130)
--       SUB-YY-NNNNN  once the submission app attached its group
--     The running number NNNNN is the same in both, so a case is traced
--     from new to submitted; only the prefix moves. One counter per
--     workspace (case_ref_counters) that never restarts by year; YY is
--     the opening year in Asia/Dubai, display only (the desk's rule,
--     220). Five digits at least, more once 99999 is passed.
--     The desk number (cases.case_number, TC-YY-NNNNN-BBB) and its
--     caption codes are NOT touched: staff keep filing documents with
--     them as before.
--  2. cases_ref_number (BEFORE INSERT OR UPDATE): numbers a new case,
--     stamps submitted_at the first time group_id is set (never cleared,
--     so a case stays SUB- even if its group is deleted), keeps
--     ref_seq / ref_year / submitted_at frozen, and always rebuilds
--     ref_number from them, so nobody can write a number of their own.
--  3. Existing cases are numbered once, in opening order per workspace;
--     a case that already has a group counts as submitted from the
--     group's creation (else its opening).
--  4. cases_team_counts(p_since): per agent, cases opened and cases
--     submitted since p_since, and open cases now, new and submitted.
--     SECURITY INVOKER over cases, so cases_select (case_role) decides
--     what is counted: an agent counts their own, a team leader their
--     team's, an admin the workspace.
--
-- cases is RLS-forced with no UPDATE policy: the backfill needs a
-- superuser or BYPASSRLS role (checked first). Re-runnable: IF NOT
-- EXISTS, CREATE OR REPLACE, and the backfill only numbers cases that
-- have no number yet. Asserted by supabase/ci/verify-case-ref-numbers.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$
DECLARE
  v_refusal text := '';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    v_refusal := '356 must be applied by a superuser or BYPASSRLS role (it numbers existing cases, which RLS guards)';
  ELSIF to_regclass('public.cases') IS NULL OR to_regprocedure('public.case_role(uuid, uuid)') IS NULL THEN
    v_refusal := '356: apply the cases migrations (122-130) first';
  END IF;
  PERFORM set_config('cr356.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('cr356.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '%', current_setting('cr356.refusal');
  END IF;
END $$;

-- ------------------------------------------------------------
-- 1. Counter and columns
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.case_ref_counters (
  account_id uuid PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  last_seq   integer NOT NULL DEFAULT 0 CHECK (last_seq >= 0)
);
COMMENT ON TABLE public.case_ref_counters IS
  'The running case number per workspace (356). Written only by the cases_ref_number trigger.';
ALTER TABLE public.case_ref_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.case_ref_counters FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.case_ref_counters FROM PUBLIC, anon, authenticated, service_role;

ALTER TABLE public.cases ADD COLUMN IF NOT EXISTS ref_seq integer NULL;
ALTER TABLE public.cases ADD COLUMN IF NOT EXISTS ref_year smallint NULL;
ALTER TABLE public.cases ADD COLUMN IF NOT EXISTS ref_number text NULL;
ALTER TABLE public.cases ADD COLUMN IF NOT EXISTS submitted_at timestamptz NULL;

ALTER TABLE public.cases DROP CONSTRAINT IF EXISTS cases_ref_number_format;
ALTER TABLE public.cases ADD CONSTRAINT cases_ref_number_format CHECK (
  ref_number IS NULL OR ref_number ~ '^(NEW|SUB)-[0-9]{2}-[0-9]{5,}$');

CREATE UNIQUE INDEX IF NOT EXISTS cases_account_ref_seq
  ON public.cases (account_id, ref_seq) WHERE ref_seq IS NOT NULL;
CREATE INDEX IF NOT EXISTS cases_account_opened_idx
  ON public.cases (account_id, opened_at);
CREATE INDEX IF NOT EXISTS cases_account_submitted_idx
  ON public.cases (account_id, submitted_at) WHERE submitted_at IS NOT NULL;

COMMENT ON COLUMN public.cases.ref_number IS
  'NEW-YY-NNNNN before submission, SUB-YY-NNNNN after (356). Built by the cases_ref_number trigger from ref_seq, ref_year and submitted_at.';
COMMENT ON COLUMN public.cases.submitted_at IS
  'When the submission first attached (group_id first set), 356. Never cleared.';

-- ------------------------------------------------------------
-- 2. The label and the trigger
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cases_ref_label(p_submitted boolean, p_year integer, p_seq integer)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN p_submitted THEN 'SUB' ELSE 'NEW' END
         || '-' || lpad((p_year % 100)::text, 2, '0')
         || '-' || lpad(p_seq::text, 5, '0')
$$;

-- Named cases_* (not case_*): verify-cases.sql pins the exact case_*
-- functions each API role may run, and these are not case tools.
REVOKE ALL ON FUNCTION public.cases_ref_label(boolean, integer, integer) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.cases_ref_number()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.case_ref_counters AS k (account_id, last_seq)
    VALUES (NEW.account_id, 1)
    ON CONFLICT (account_id) DO UPDATE SET last_seq = k.last_seq + 1
    RETURNING k.last_seq INTO NEW.ref_seq;
    NEW.ref_year := extract(year FROM (coalesce(NEW.opened_at, now()) AT TIME ZONE 'Asia/Dubai'))::smallint;
    NEW.submitted_at := CASE WHEN NEW.group_id IS NOT NULL THEN coalesce(NEW.opened_at, now()) END;
  ELSE
    -- Frozen once given; the backfill below is the one writer of an
    -- unnumbered row's number.
    IF OLD.ref_seq IS NOT NULL THEN
      NEW.ref_seq := OLD.ref_seq;
      NEW.ref_year := OLD.ref_year;
    END IF;
    NEW.submitted_at := CASE
      WHEN OLD.submitted_at IS NOT NULL THEN OLD.submitted_at
      WHEN OLD.ref_seq IS NULL THEN NEW.submitted_at          -- backfill
      WHEN NEW.group_id IS NOT NULL THEN now()                 -- submitted now
    END;
  END IF;
  NEW.ref_number := CASE WHEN NEW.ref_seq IS NOT NULL AND NEW.ref_year IS NOT NULL THEN
    public.cases_ref_label(NEW.submitted_at IS NOT NULL, NEW.ref_year, NEW.ref_seq) END;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION public.cases_ref_number() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS cases_ref_number ON public.cases;
CREATE TRIGGER cases_ref_number
  BEFORE INSERT OR UPDATE ON public.cases
  FOR EACH ROW EXECUTE FUNCTION public.cases_ref_number();

-- ------------------------------------------------------------
-- 3. Number the cases that have none, in opening order
-- ------------------------------------------------------------
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT DISTINCT account_id FROM public.cases WHERE ref_seq IS NULL LOOP
    PERFORM 1 FROM public.case_ref_counters WHERE account_id = r.account_id FOR UPDATE;
    WITH base AS (
      SELECT coalesce((SELECT last_seq FROM public.case_ref_counters WHERE account_id = r.account_id), 0) AS n
    ), todo AS (
      SELECT c.id,
             (SELECT n FROM base) + row_number() OVER (ORDER BY c.opened_at, c.id) AS seq,
             extract(year FROM (c.opened_at AT TIME ZONE 'Asia/Dubai'))::smallint AS yr,
             CASE WHEN c.group_id IS NOT NULL
                  THEN coalesce((SELECT g.created_at FROM public.submission_groups g WHERE g.id = c.group_id), c.opened_at)
             END AS sub_at
        FROM public.cases c
       WHERE c.account_id = r.account_id AND c.ref_seq IS NULL
    )
    UPDATE public.cases c
       SET ref_seq = t.seq, ref_year = t.yr, submitted_at = t.sub_at
      FROM todo t
     WHERE c.id = t.id;
    INSERT INTO public.case_ref_counters AS k (account_id, last_seq)
    SELECT r.account_id, coalesce(max(ref_seq), 0) FROM public.cases WHERE account_id = r.account_id
    ON CONFLICT (account_id) DO UPDATE SET last_seq = greatest(k.last_seq, EXCLUDED.last_seq);
  END LOOP;
END $$;

-- ------------------------------------------------------------
-- 4. Per-agent counts for the dashboard, as the caller sees cases
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cases_team_counts(p_since timestamptz)
RETURNS TABLE (agent_id uuid, opened integer, submitted integer, open_new integer, open_submitted integer)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT c.agent_id,
         count(*) FILTER (WHERE c.opened_at >= p_since)::integer,
         count(*) FILTER (WHERE c.submitted_at >= p_since)::integer,
         count(*) FILTER (WHERE c.closed_at IS NULL AND c.submitted_at IS NULL)::integer,
         count(*) FILTER (WHERE c.closed_at IS NULL AND c.submitted_at IS NOT NULL)::integer
    FROM public.cases c
   WHERE c.account_id = public.current_account_id()
     AND (c.opened_at >= p_since OR c.submitted_at >= p_since OR c.closed_at IS NULL)
   GROUP BY c.agent_id
$$;

REVOKE ALL ON FUNCTION public.cases_team_counts(timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cases_team_counts(timestamptz) TO authenticated;
