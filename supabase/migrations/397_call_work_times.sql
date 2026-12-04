-- ============================================================
-- 397 — first and last calls per person and day (module 015).
--
-- pbx_call_work_times(p_from, p_to, p_tz) returns, as one JSON object,
-- when each person made or took their first and their last call on each
-- local day of [p_from, p_to): the Call report's "First and last calls"
-- section, which shows when people start and finish their working day.
-- src/lib/pbx/call-work-times.ts is the app's side of it. Needs 198
-- (pbx_sees_all_calls) and 294 (calls.meta.answered_user_ids).
--
-- Whose rows, as pbx_call_matrix (340) and pbx_call_stats (198),
-- decided here and never in the app:
--   * owner, admin, call reviewer (pbx_sees_all_calls): everyone;
--   * team leader: pbx_visible_user_ids() (113), themselves and the
--     people of the teams they lead;
--   * anyone else: themselves;
--   * a bank guest or a caller with no active workspace: 42501.
-- Change one, change the others.
--
-- Unlike the report's figures, every kind of call counts, calls between
-- colleagues too, and a call counts for each person who took part in it:
--   * the call's person (user_id) on an outgoing or internal call: they
--     placed it, answered or not (an internal call's own extension is
--     its caller's: legOf, mergeCallLegs);
--   * the call's person on an incoming call that was answered (098's
--     rule: answered, or answered_at on a call still in progress);
--   * the other colleague (peer_user_id) on an internal call that was
--     answered;
--   * everyone who answered a leg of it (meta.answered_user_ids, 294).
-- A call that only rang somebody's phone does not count for them: it
-- says nothing about whether they were at work.
--
-- A call belongs to the local day (p_tz) it STARTED on.
--
-- The JSON (snake_case):
--   scope  'workspace', 'team' or 'self'
--   days   [user_id, day, first_at, last_at, last_end, calls, internal],
--          one per person and local day with a call, by user and day:
--          day 'YYYY-MM-DD'; first_at and last_at the start of the first
--          and of the last call; last_end the latest end of a call that
--          started that day (a call still going counts as its start);
--          calls the calls they took part in, internal those of them
--          between colleagues.
--
-- SECURITY DEFINER, as 340: every read is filtered by
-- current_account_id() and the scope by hand. At most 100 days. Nothing
-- but reads.
--
-- Re-runnable: CREATE OR REPLACE, then the grants.
-- ============================================================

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
           k.direction = 'internal' AS internal,
           coalesce(k.ended_at, k.started_at) AS ended
      FROM calls k
     CROSS JOIN LATERAL (
       -- UNION: one row per person, however many ways they took part.
       SELECT k.user_id AS u
        WHERE k.direction IN ('outbound', 'internal')
           OR k.status = 'answered'
           OR (k.status = 'in_progress' AND k.answered_at IS NOT NULL)
       UNION
       SELECT k.peer_user_id
        WHERE k.direction = 'internal'
          AND (k.status = 'answered'
               OR (k.status = 'in_progress' AND k.answered_at IS NOT NULL))
       UNION
       SELECT a.id::uuid
         FROM jsonb_array_elements_text(
                CASE WHEN jsonb_typeof(k.meta -> 'answered_user_ids') = 'array'
                     THEN k.meta -> 'answered_user_ids'
                     ELSE '[]'::jsonb END) a(id)
        -- Only an id: anything else in the list would stop the report.
        WHERE a.id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     ) w
     WHERE k.account_id = v_account
       AND k.started_at >= p_from AND k.started_at < p_to
       AND w.u IS NOT NULL
       AND (v_scope IS NULL OR w.u = ANY (v_scope))
  ),
  per_day AS (
    SELECT t.u, (t.started_at AT TIME ZONE p_tz)::date AS day,
           min(t.started_at) AS first_at,
           max(t.started_at) AS last_at,
           max(t.ended) AS last_end,
           count(*) AS calls,
           count(*) FILTER (WHERE t.internal) AS internal
      FROM took t
     GROUP BY 1, 2
  )
  SELECT jsonb_build_object(
    'scope', CASE WHEN v_all THEN 'workspace' WHEN v_rank = 3 THEN 'team' ELSE 'self' END,
    'days', coalesce((
      SELECT jsonb_agg(jsonb_build_array(
               d.u, to_char(d.day, 'YYYY-MM-DD'), d.first_at, d.last_at,
               d.last_end, d.calls, d.internal)
               ORDER BY d.u, d.day)
        FROM per_day d), '[]'::jsonb))
  INTO v_result;

  RETURN v_result;
END;
$$;

COMMENT ON FUNCTION public.pbx_call_work_times(timestamptz, timestamptz, text) IS
  'The Call report''s first and last calls: per person and local day (p_tz) of [p_from, p_to), at most 100 days, the start of the first and last call they placed, answered or took part in (internal calls too; a call that only rang them does not count), the latest end, and how many calls. Scope as pbx_call_matrix (340): owners/admins and call reviewers everyone, a team leader their teams plus themselves, everyone else themselves. Migration 397.';

REVOKE ALL ON FUNCTION public.pbx_call_work_times(timestamptz, timestamptz, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.pbx_call_work_times(timestamptz, timestamptz, text)
  TO authenticated, service_role;
