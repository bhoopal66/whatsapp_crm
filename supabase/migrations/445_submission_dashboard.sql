-- ============================================================
-- 445_submission_dashboard.sql — the Submissions report: where cases
-- stand in the submission tracker, how long submission to approval
-- takes, which cases are stuck with which coordinator, and what the
-- coordinators answered the reminders.
--
-- Asked by the product owner, 2026-12-16 ("Dashboard", for the goal of
-- halving submission-to-approval time).
--
--  1. public.submission_status_log: one row each time the tracker's
--     status of a submission group changes (`submission_status`, compared
--     by case_status_key, 151, so "To Submit" -> "TO_SUBMIT" is no
--     change). Before 445 only the current status and its time were kept
--     (`submission_status_at`, 267), so nothing could say when a case
--     left To Submit. Written only by the trigger
--     `submission_groups_status_log` (AFTER INSERT OR UPDATE OF
--     submission_status; its function in `private`, 407). A blank new
--     status is not logged. `changed_at` is the status's own time
--     (`submission_status_at`), else now(). No client reads the table:
--     submission_dashboard() does, as its owner.
--     Seeded once per group that has a status and no log row yet: one
--     row with `seeded` true, from_status NULL, at the current status's
--     time ("in this status since"). A re-run seeds nothing new.
--
--  2. public.submission_dashboard(p_from, p_to, p_tz, p_stuck_days)
--     -> jsonb, owners and admins of the ACTIVE account only (rank < 4:
--     42501 NOT_ALLOWED; bad or > 400-day range, or p_stuck_days outside
--     1..365: 22023 BAD_RANGE). The contract:
--
--     open case     cases.closed_at IS NULL with a submission group (a
--                   lead has none).
--     status        the tracker's word (submission_status, trimmed);
--                   NULL before the tracker sends one: then the case's
--                   stage stands in and `from_stage` is true. Grouped by
--                   case_status_key and from_stage (a stage named like a
--                   status is its own row).
--     since         coalesce(submission_status_at, group created_at):
--                   438's rule; days = now() - since, in days.
--     stuck         an open case whose days (not rounded) are at least
--                   p_stuck_days.
--     submitted     the first log row leaving To Submit (from key
--                   'TO SUBMIT' to any other non-blank status), for a
--                   case whose log begins in To Submit. One that was
--                   past it before the log began has no known time, also
--                   when it later goes back and leaves again: that would
--                   measure only the last leg.
--     approved      coalesce(submission_groups.approved_at (422), the
--                   case's first case_stage_history row into 'Approved',
--                   or into 'Funded' when the tracker never said
--                   Approved); "in the period" = [p_from, p_to).
--     submit_days   approved - submitted, for approved cases with a
--                   submitted time (the exact measure).
--     open_days     approved - cases.submitted_at (356: when the case got
--                   its group here), for every approved case (covers the
--                   history before 445; includes the To Submit wait). A
--                   case the tracker opened before it reached the CRM
--                   counts only from that day.
--     to_submit_days  for cases that LEFT To Submit in the period: that
--                   time minus when they entered To Submit (the log row
--                   into 'TO SUBMIT', else cases.submitted_at).
--     reminders     case_agent_questions with purpose 'not_submitted' or
--                   'bank_feedback' (the coordinator reminders; their
--                   purposes exist once that migration is applied —
--                   `reminders_installed` says whether the CHECK allows
--                   them). `answered` = answered_at in the period;
--                   `open` = unanswered now.
--
--     { "generated_at", "stuck_days", "reminders_installed",
--       "totals":  { open, to_submit, stuck, approved, avg_submit_days,
--                    median_submit_days, submit_measured, avg_open_days,
--                    median_open_days, avg_to_submit_days,
--                    to_submit_measured, open_amount },
--       "statuses": [ { status, from_stage, cases, stuck, avg_days,
--                       max_days, amount } ]          (cases desc),
--       "coordinators": [ { user_id, name, open, to_submit, stuck,
--                       oldest_days, approved, avg_open_days,
--                       open_reminders, answered_reminders } ]
--                     (stuck desc; user_id NULL = no coordinator),
--       "banks": [ { bank_code, bank_name, open, approved,
--                    avg_submit_days, avg_open_days } ],
--       "weeks": [ { week, approved, avg_submit_days, avg_open_days } ]
--                (approvals by week start, in p_tz),
--       "stuck": [ { case_id, ref_number, customer, bank_name, status,
--                    from_stage, since, days, coordinator_id,
--                    coordinator, amount, reminder } ]
--                (days desc, at most 200; reminder = the case's latest
--                 reminder question, answered or not, or null),
--       "replies": [ { case_id, ref_number, customer, coordinator,
--                      purpose, question, answer, asked_at,
--                      answered_at } ]  (answered in the period, newest
--                                        first, at most 200) }
--
--     Days are numeric rounded to one decimal; averages and medians are
--     null when nothing was measured; amounts numeric(18,2)::text.
--     SECURITY DEFINER (reads RLS-forced tables as its owner), every
--     read filtered by current_account_id(): an admin sees every case of
--     their active workspace, which they already may.
--
-- Additive: a new table, trigger and function; nothing restated.
-- SECURITY DEFINER over RLS-forced tables: apply as a superuser or
-- BYPASSRLS role, as 122-137. Re-runnable. Asserted by
-- supabase/ci/verify-submission-dashboard.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles r
     WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)
  ) THEN
    RAISE EXCEPTION '445 must be applied by a superuser or a BYPASSRLS role';
  END IF;
  IF to_regnamespace('private') IS NULL
     OR to_regprocedure('public.case_status_key(text)') IS NULL
     OR to_regclass('public.case_agent_questions') IS NULL
     OR (SELECT count(*) FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'submission_groups'
            AND column_name IN ('submission_status_at', 'approved_at')) <> 2 THEN
    RAISE EXCEPTION '445 needs 151, 267, 407, 422 and 429';
  END IF;
END $$;

-- ---------- 1. The status log ----------

CREATE TABLE IF NOT EXISTS public.submission_status_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id  uuid        NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  group_id    uuid        NOT NULL,
  from_status text        NULL,
  to_status   text        NOT NULL,
  changed_at  timestamptz NOT NULL,
  seeded      boolean     NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT submission_status_log_group_fkey FOREIGN KEY (group_id, account_id)
    REFERENCES public.submission_groups (id, account_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS submission_status_log_group_idx
  ON public.submission_status_log (group_id, changed_at, id);

COMMENT ON TABLE public.submission_status_log IS
  'Every change of a submission group''s tracker status (by case_status_key), at the status''s own time; seeded rows (seeded = true) mark the status a group already had when 445 was applied. Written only by the submission_groups_status_log trigger; read only by submission_dashboard(). Migration 445.';

ALTER TABLE public.submission_status_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.submission_status_log FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.submission_status_log FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON SEQUENCE public.submission_status_log_id_seq FROM PUBLIC, anon, authenticated, service_role;

-- The tracker's own write goes through whatever happens here: a status it
-- could not save would be lost, a missing log row costs one case its exact
-- time.
CREATE OR REPLACE FUNCTION private.submission_groups_status_log()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
-- A wait ends as an error the block below catches, as in 267; the caller's
-- statement timeout would end the tracker's write instead.
SET lock_timeout = '1s'
AS $$
BEGIN
  IF NEW.submission_status IS NULL OR NEW.submission_status ~ '^[[:space:]]*$' THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE'
     AND public.case_status_key(OLD.submission_status) IS NOT DISTINCT FROM public.case_status_key(NEW.submission_status) THEN
    RETURN NULL;
  END IF;
  BEGIN
    INSERT INTO public.submission_status_log (account_id, group_id, from_status, to_status, changed_at)
    VALUES (NEW.account_id, NEW.id,
            CASE WHEN TG_OP = 'UPDATE' THEN nullif(btrim(OLD.submission_status), '') END,
            btrim(NEW.submission_status),
            coalesce(NEW.submission_status_at, now()));
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'submission_status_log: the change of group % was not logged: % (%)', NEW.id, SQLERRM, SQLSTATE;
  END;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION private.submission_groups_status_log() FROM PUBLIC, anon, authenticated, service_role;

-- In one statement, so a second run leaves no moment without the trigger.
DO $$ BEGIN
  DROP TRIGGER IF EXISTS submission_groups_status_log ON public.submission_groups;
  CREATE TRIGGER submission_groups_status_log
    AFTER INSERT OR UPDATE OF submission_status ON public.submission_groups
    FOR EACH ROW EXECUTE FUNCTION private.submission_groups_status_log();
END $$;

-- The seed: the status each group already has, once.
INSERT INTO public.submission_status_log (account_id, group_id, from_status, to_status, changed_at, seeded)
SELECT g.account_id, g.id, NULL, btrim(g.submission_status),
       coalesce(g.submission_status_at, g.created_at), true
  FROM public.submission_groups g
 WHERE g.submission_status IS NOT NULL
   AND g.submission_status !~ '^[[:space:]]*$'
   AND NOT EXISTS (SELECT 1 FROM public.submission_status_log l WHERE l.group_id = g.id);

-- ---------- 2. The report ----------

CREATE OR REPLACE FUNCTION public.submission_dashboard(
  p_from       timestamptz,
  p_to         timestamptz,
  p_tz         text DEFAULT 'UTC',
  p_stuck_days integer DEFAULT 7
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_account uuid := public.current_account_id();
  v_tz      text := coalesce(nullif(p_tz, ''), 'UTC');
  v_now     timestamptz := now();
  v_rem     boolean;
  v_result  jsonb;
BEGIN
  IF v_account IS NULL OR public.current_role_rank() < 4 THEN
    RAISE EXCEPTION 'Only owners and admins can open the submissions report'
      USING ERRCODE = '42501', HINT = 'NOT_ALLOWED';
  END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_to <= p_from THEN
    RAISE EXCEPTION 'The period is not valid'
      USING ERRCODE = '22023', HINT = 'BAD_RANGE';
  END IF;
  IF p_to - p_from > interval '400 days' THEN
    RAISE EXCEPTION 'The period is longer than 400 days'
      USING ERRCODE = '22023', HINT = 'BAD_RANGE';
  END IF;
  IF p_stuck_days IS NULL OR p_stuck_days < 1 OR p_stuck_days > 365 THEN
    RAISE EXCEPTION 'The stuck threshold is not valid'
      USING ERRCODE = '22023', HINT = 'BAD_RANGE';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = v_tz) THEN
    v_tz := 'UTC';
  END IF;

  -- Whether the coordinator reminders' purposes exist yet.
  SELECT coalesce(bool_or(pg_get_constraintdef(c.oid) LIKE '%not_submitted%'), false) INTO v_rem
    FROM pg_constraint c
   WHERE c.conrelid = 'public.case_agent_questions'::regclass
     AND c.conname = 'case_agent_questions_purpose_check';

  WITH
  sub AS (
    -- Every case with a submission group, with its tracker facts.
    SELECT c.id, c.ref_number, c.bank_code, c.coordinator_id, c.amount,
           c.closed_at, c.stage, c.submitted_at AS opened_at,
           g.id AS group_id, g.customer_name,
           nullif(btrim(g.submission_status), '') AS status,
           coalesce(g.submission_status_at, g.created_at) AS since,
           coalesce(g.approved_at,
                    (SELECT min(h.changed_at) FROM public.case_stage_history h
                      WHERE h.case_id = c.id AND h.account_id = v_account
                        AND h.to_stage IN ('Approved', 'Funded'))) AS approved_at,
           (SELECT min(l.changed_at) FROM public.submission_status_log l
             WHERE l.group_id = g.id AND l.account_id = v_account
               AND public.case_status_key(l.from_status) = 'TO SUBMIT'
               AND public.case_status_key(l.to_status) <> 'TO SUBMIT'
               -- The log begins in To Submit, so this is the first exit.
               AND (SELECT public.case_status_key(coalesce(f.from_status, f.to_status)) = 'TO SUBMIT'
                      FROM public.submission_status_log f
                     WHERE f.group_id = g.id AND f.account_id = v_account
                     ORDER BY f.changed_at, f.id LIMIT 1)) AS left_at
      FROM public.cases c
      JOIN public.submission_groups g ON g.id = c.group_id AND g.account_id = v_account
     WHERE c.account_id = v_account
  ),
  open_cases AS (
    SELECT s.*,
           coalesce(s.status, s.stage) AS label,
           s.status IS NULL AS from_stage,
           public.case_status_key(coalesce(s.status, s.stage)) AS key,
           (extract(epoch FROM v_now - s.since) / 86400)::numeric AS days   -- rounded only when shown
      FROM sub s
     WHERE s.closed_at IS NULL
  ),
  approved AS (
    SELECT s.*,
           CASE WHEN s.left_at IS NOT NULL AND s.left_at <= s.approved_at
                THEN extract(epoch FROM s.approved_at - s.left_at) / 86400 END AS submit_days,
           CASE WHEN s.opened_at IS NOT NULL AND s.opened_at <= s.approved_at
                THEN extract(epoch FROM s.approved_at - s.opened_at) / 86400 END AS open_days
      FROM sub s
     WHERE s.approved_at >= p_from AND s.approved_at < p_to
  ),
  left_ts AS (
    -- Cases that left To Submit in the period, and how long they waited.
    SELECT s.id,
           extract(epoch FROM s.left_at - coalesce(
             (SELECT max(l.changed_at) FROM public.submission_status_log l
               WHERE l.group_id = s.group_id AND l.account_id = v_account
                 AND public.case_status_key(l.to_status) = 'TO SUBMIT'
                 AND l.changed_at <= s.left_at),
             s.opened_at)) / 86400 AS wait_days
      FROM sub s
     WHERE s.left_at >= p_from AND s.left_at < p_to
  ),
  reminders AS (
    SELECT q.id, q.case_id, q.asked_user, q.purpose, q.question, q.answer,
           q.created_at, q.answered_at
      FROM public.case_agent_questions q
     WHERE q.account_id = v_account
       AND q.purpose IN ('not_submitted', 'bank_feedback')
  ),
  names AS (
    SELECT p.user_id, p.full_name FROM public.profiles p WHERE p.account_id = v_account
  ),
  banks AS (
    SELECT b.code, b.name FROM public.case_banks b WHERE b.account_id = v_account
  ),
  coord AS (
    SELECT x.user_id,
           count(o.id)::int AS open,
           count(o.id) FILTER (WHERE o.key = 'TO SUBMIT')::int AS to_submit,
           count(o.id) FILTER (WHERE o.days >= p_stuck_days)::int AS stuck,
           round(max(o.days), 1) AS oldest_days
      FROM (SELECT DISTINCT o2.coordinator_id AS user_id FROM open_cases o2
            UNION SELECT a.coordinator_id FROM approved a
            UNION SELECT r.asked_user FROM reminders r
             WHERE r.answered_at IS NULL OR (r.answered_at >= p_from AND r.answered_at < p_to)) x
      LEFT JOIN open_cases o ON o.coordinator_id IS NOT DISTINCT FROM x.user_id
     GROUP BY x.user_id
  )
  SELECT jsonb_build_object(
    'generated_at', v_now,
    'stuck_days', p_stuck_days,
    'reminders_installed', v_rem,
    'totals', (
      SELECT jsonb_build_object(
        'open', (SELECT count(*) FROM open_cases)::int,
        'to_submit', (SELECT count(*) FROM open_cases WHERE key = 'TO SUBMIT')::int,
        'stuck', (SELECT count(*) FROM open_cases WHERE days >= p_stuck_days)::int,
        'open_amount', (SELECT coalesce(sum(amount), 0) FROM open_cases)::numeric(18, 2)::text,
        'approved', (SELECT count(*) FROM approved)::int,
        'avg_submit_days', (SELECT round(avg(submit_days)::numeric, 1) FROM approved),
        'median_submit_days', (SELECT round((percentile_cont(0.5) WITHIN GROUP (ORDER BY submit_days))::numeric, 1)
                                 FROM approved WHERE submit_days IS NOT NULL),
        'submit_measured', (SELECT count(submit_days) FROM approved)::int,
        'avg_open_days', (SELECT round(avg(open_days)::numeric, 1) FROM approved),
        'median_open_days', (SELECT round((percentile_cont(0.5) WITHIN GROUP (ORDER BY open_days))::numeric, 1)
                               FROM approved WHERE open_days IS NOT NULL),
        'avg_to_submit_days', (SELECT round(avg(wait_days)::numeric, 1) FROM left_ts WHERE wait_days >= 0),
        'to_submit_measured', (SELECT count(*) FROM left_ts WHERE wait_days >= 0)::int)),
    'statuses', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'status', t.label, 'from_stage', t.from_stage, 'cases', t.cases,
               'stuck', t.stuck, 'avg_days', t.avg_days, 'max_days', t.max_days,
               'amount', t.amount::numeric(18, 2)::text)
             ORDER BY t.cases DESC, t.label, t.from_stage)
        FROM (SELECT min(o.label) AS label, o.from_stage,
                     count(*)::int AS cases,
                     count(*) FILTER (WHERE o.days >= p_stuck_days)::int AS stuck,
                     round(avg(o.days), 1) AS avg_days, round(max(o.days), 1) AS max_days,
                     coalesce(sum(o.amount), 0) AS amount
                FROM open_cases o GROUP BY o.key, o.from_stage) t), '[]'::jsonb),
    'coordinators', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'user_id', k.user_id, 'name', n.full_name,
               'open', k.open, 'to_submit', k.to_submit, 'stuck', k.stuck,
               'oldest_days', k.oldest_days,
               'approved', (SELECT count(*) FROM approved a
                             WHERE a.coordinator_id IS NOT DISTINCT FROM k.user_id)::int,
               'avg_open_days', (SELECT round(avg(a.open_days)::numeric, 1) FROM approved a
                                  WHERE a.coordinator_id IS NOT DISTINCT FROM k.user_id),
               'open_reminders', (SELECT count(*) FROM reminders r
                                   WHERE r.asked_user = k.user_id AND r.answered_at IS NULL)::int,
               'answered_reminders', (SELECT count(*) FROM reminders r
                                       WHERE r.asked_user = k.user_id
                                         AND r.answered_at >= p_from AND r.answered_at < p_to)::int)
             ORDER BY k.stuck DESC, k.open DESC, (k.user_id IS NULL), n.full_name NULLS LAST, k.user_id)
        FROM coord k LEFT JOIN names n ON n.user_id = k.user_id), '[]'::jsonb),
    'banks', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'bank_code', z.bank_code, 'bank_name', bk.name,
               'open', z.open, 'approved', z.approved,
               'avg_submit_days', z.avg_submit_days, 'avg_open_days', z.avg_open_days)
             ORDER BY z.open + z.approved DESC, bk.name NULLS LAST, z.bank_code NULLS LAST)
        FROM (SELECT y.bank_code,
                     (SELECT count(*) FROM open_cases o WHERE o.bank_code IS NOT DISTINCT FROM y.bank_code)::int AS open,
                     (SELECT count(*) FROM approved a WHERE a.bank_code IS NOT DISTINCT FROM y.bank_code)::int AS approved,
                     (SELECT round(avg(a.submit_days)::numeric, 1) FROM approved a
                       WHERE a.bank_code IS NOT DISTINCT FROM y.bank_code) AS avg_submit_days,
                     (SELECT round(avg(a.open_days)::numeric, 1) FROM approved a
                       WHERE a.bank_code IS NOT DISTINCT FROM y.bank_code) AS avg_open_days
                FROM (SELECT o.bank_code FROM open_cases o
                      UNION SELECT a.bank_code FROM approved a) y) z
        LEFT JOIN banks bk ON bk.code = z.bank_code), '[]'::jsonb),
    'weeks', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'week', w.week, 'approved', w.approved,
               'avg_submit_days', w.avg_submit_days, 'avg_open_days', w.avg_open_days)
             ORDER BY w.week)
        FROM (SELECT to_char(date_trunc('week', a.approved_at AT TIME ZONE v_tz), 'YYYY-MM-DD') AS week,
                     count(*)::int AS approved,
                     round(avg(a.submit_days)::numeric, 1) AS avg_submit_days,
                     round(avg(a.open_days)::numeric, 1) AS avg_open_days
                FROM approved a GROUP BY 1) w), '[]'::jsonb),
    'stuck', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'case_id', o.id, 'ref_number', o.ref_number, 'customer', o.customer_name,
               'bank_name', coalesce(bk.name, o.bank_code), 'status', o.label,
               'from_stage', o.from_stage, 'since', o.since, 'days', round(o.days, 1),
               'coordinator_id', o.coordinator_id, 'coordinator', n.full_name,
               'amount', o.amount::numeric(18, 2)::text,
               'reminder', (SELECT jsonb_build_object(
                                     'purpose', r.purpose, 'question', r.question,
                                     'answer', r.answer, 'asked_at', r.created_at,
                                     'answered_at', r.answered_at)
                              FROM reminders r WHERE r.case_id = o.id
                             ORDER BY r.created_at DESC, r.id LIMIT 1))
             ORDER BY o.days DESC, o.id)
        FROM (SELECT * FROM open_cases WHERE days >= p_stuck_days
               ORDER BY days DESC, id LIMIT 200) o
        LEFT JOIN banks bk ON bk.code = o.bank_code
        LEFT JOIN names n ON n.user_id = o.coordinator_id), '[]'::jsonb),
    'replies', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'case_id', r.case_id, 'ref_number', s.ref_number, 'customer', s.customer_name,
               'coordinator', n.full_name, 'purpose', r.purpose, 'question', r.question,
               'answer', r.answer, 'asked_at', r.created_at, 'answered_at', r.answered_at)
             ORDER BY r.answered_at DESC, r.id)
        FROM (SELECT * FROM reminders
               WHERE answered_at >= p_from AND answered_at < p_to
               ORDER BY answered_at DESC, id LIMIT 200) r
        LEFT JOIN sub s ON s.id = r.case_id
        LEFT JOIN names n ON n.user_id = r.asked_user), '[]'::jsonb)
  ) INTO v_result;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.submission_dashboard(timestamptz, timestamptz, text, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submission_dashboard(timestamptz, timestamptz, text, integer) TO authenticated;
