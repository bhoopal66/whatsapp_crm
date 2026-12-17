-- ============================================================
-- 447 — first and last calls: calls with outside numbers only.
--
-- The Call report counts calls with phone numbers outside, never calls
-- from extension to extension (the product owner, 2026-12-17). Its
-- section "First and last calls" (397) counted those too. Restates
-- pbx_call_work_times with three changes: internal calls are left out, as
-- in pbx_call_matrix (340) and pbx_call_stats (198); the people in
-- meta.answered_user_ids count only on a call somebody outside picked up
-- (a three-way call's colleagues may have spoken only to each other); and
-- a day has no seventh entry (how many of its calls were internal).
-- Everything else, whose rows and who counts on a call, is 397's.
--
-- What an internal call is, is decided when a call ends
-- (src/lib/pbx/call-legs.ts), which since this release also keeps the
-- colleagues' part of a three-way call out of talk_seconds. Calls stored
-- before are put right by the release's own data script.
--
-- Re-running 397 brings the internal calls back: apply 447 after it.
-- Works with the previous build. Safe to run twice.
-- Asserted by supabase/ci/verify-call-work-times.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$
BEGIN
  IF to_regprocedure('public.pbx_call_work_times(timestamptz,timestamptz,text)') IS NULL THEN
    RAISE EXCEPTION '447 needs 397 (pbx_call_work_times)';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.pbx_call_work_times(
  p_from timestamptz,
  p_to   timestamptz,
  p_tz   text
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
DECLARE
  v_uid     uuid := auth.uid();
  v_account uuid := current_account_id();
  v_rank    integer := coalesce(current_role_rank(), 0);
  -- Owner/admin, or a call reviewer (198): everyone.
  v_all     boolean := pbx_sees_all_calls();
  -- The people whose calls count; NULL for the whole workspace.
  v_scope   uuid[];
  v_result  jsonb;
BEGIN
  IF v_uid IS NULL OR v_account IS NULL OR v_rank < 1 THEN
    RAISE EXCEPTION 'Only members of a workspace can view call statistics'
      USING ERRCODE = '42501';
  END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_to <= p_from
     OR p_to - p_from > interval '100 days' THEN
    RAISE EXCEPTION 'The period must end after it starts and span at most 100 days'
      USING ERRCODE = '22023';
  END IF;
  -- As 119: asking Postgres to convert is the check.
  IF p_tz IS NULL THEN
    RAISE EXCEPTION 'Unknown time zone: NULL' USING ERRCODE = '22023';
  END IF;
  BEGIN
    PERFORM now() AT TIME ZONE p_tz;
  EXCEPTION WHEN invalid_parameter_value THEN
    RAISE EXCEPTION 'Unknown time zone: %', p_tz USING ERRCODE = '22023';
  END;

  IF NOT v_all THEN
    v_scope := pbx_visible_user_ids();
  END IF;

  WITH took AS (
    SELECT k.id, k.started_at, w.u,
           coalesce(k.ended_at, k.started_at) AS ended
      FROM calls k
     CROSS JOIN LATERAL (
       -- UNION: one row per person, however many ways they took part.
       SELECT k.user_id AS u
        WHERE k.direction = 'outbound'
           OR k.status = 'answered'
           OR (k.status = 'in_progress' AND k.answered_at IS NOT NULL)
       UNION
       -- The others on it, once somebody outside had picked up: in a
       -- three-way call colleagues may have spoken only to each other.
       SELECT a.id::uuid
         FROM jsonb_array_elements_text(
                CASE WHEN jsonb_typeof(k.meta -> 'answered_user_ids') = 'array'
                     THEN k.meta -> 'answered_user_ids'
                     ELSE '[]'::jsonb END) a(id)
        -- Only an id: anything else in the list would stop the report.
        WHERE a.id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          AND (k.status = 'answered'
               OR (k.status = 'in_progress' AND k.answered_at IS NOT NULL))
     ) w
     WHERE k.account_id = v_account
       AND k.started_at >= p_from AND k.started_at < p_to
       AND k.direction IN ('inbound', 'outbound')
       AND w.u IS NOT NULL
       AND (v_scope IS NULL OR w.u = ANY (v_scope))
  ),
  per_day AS (
    SELECT t.u, (t.started_at AT TIME ZONE p_tz)::date AS day,
           min(t.started_at) AS first_at,
           max(t.started_at) AS last_at,
           max(t.ended) AS last_end,
           count(*) AS calls
      FROM took t
     GROUP BY 1, 2
  )
  SELECT jsonb_build_object(
    'scope', CASE WHEN v_all THEN 'workspace' WHEN v_rank = 3 THEN 'team' ELSE 'self' END,
    'days', coalesce((
      SELECT jsonb_agg(jsonb_build_array(
               d.u, to_char(d.day, 'YYYY-MM-DD'), d.first_at, d.last_at,
               d.last_end, d.calls)
               ORDER BY d.u, d.day)
        FROM per_day d), '[]'::jsonb))
  INTO v_result;

  RETURN v_result;
END;
$$;

COMMENT ON FUNCTION public.pbx_call_work_times(timestamptz, timestamptz, text) IS
  'The Call report''s first and last calls: per person and local day (p_tz) of [p_from, p_to), at most 100 days, the start of the first and last call with an outside number they placed, answered or took part in (a call between colleagues, or one that only rang them, does not count), the latest end, and how many calls. Scope as pbx_call_matrix (340): owners/admins and call reviewers everyone, a team leader their teams plus themselves, everyone else themselves. Migrations 397, 447.';

REVOKE ALL ON FUNCTION public.pbx_call_work_times(timestamptz, timestamptz, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.pbx_call_work_times(timestamptz, timestamptz, text)
  TO authenticated, service_role;
