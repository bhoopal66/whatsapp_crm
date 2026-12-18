-- ============================================================
-- 459_call_quality_report.sql — call quality per person, from the
-- saved call analyses (402).
--
-- Every analysed call already keeps its coaching score (out of 10) and
-- the customer's mood and engagement, but each report could only be
-- read one call at a time. This adds them up per person, so a leader
-- sees who handles calls well, who needs coaching, and whether it is
-- getting better.
--
--   call_quality_report(p_from, p_to, p_tz DEFAULT 'UTC') -> jsonb
--     { "rows":   [ { user_id, name, role, transcribed, analysed,
--                     scored, avg_score, low, mid, high,
--                     positive, neutral, negative, mixed,
--                     engaged, prev_scored, prev_avg_score } ... ],
--       "totals": { the same keys without user_id, name, role } }
--
-- Definitions (the contract; the period is [p_from, p_to)):
--   a call           a PBX call of the account whose started_at is in
--                    the period and whose user_id (the person credited,
--                    as the Call report does) is set. Calls with no
--                    person are left out of the rows and the totals.
--   transcribed      the person's calls with a finished transcript
--                    (call_transcripts.status 'done').
--   analysed         the person's calls with a saved analysis.
--   scored           analysed calls with a coaching score (a voicemail
--                    or a garbled call has none).
--   avg_score        the mean score over those, one decimal, as text;
--                    null when none.
--   low / mid / high scores 1-5 / 6-7 / 8-10 (402's scale: 6-7 is
--                    "polite and clear, the basics covered", 8 and up
--                    also found the need, answered objections and
--                    agreed a next step).
--   positive, neutral, negative, mixed
--                    analysed calls by the customer's overall mood.
--   engaged          analysed calls where the customer's engagement
--                    was high.
--   prev_scored, prev_avg_score
--                    the same as scored and avg_score over the period
--                    of the same length just before, for the trend.
--   people           everyone with an analysed call in either period;
--                    never a viewer or bank guest (as 419). Ordered by
--                    avg_score ascending (who needs coaching first),
--                    people without a score last, then name.
--   totals           over the rows' calls; avg_score is the mean of
--                    every scored call, not of the people's means.
--
-- Only scores and fixed words are read (the numeric score, and
-- insights' sentiment.overall and engagement.level, each one of a
-- fixed list): no text the customer said and no coaching advice leaves
-- the table, so opening the report reads no transcript and writes no
-- call_access_log row.
--
-- Access: owners and admins of the ACTIVE account only (rank < 4 ->
-- 42501 NOT_ALLOWED), as the Agent results report (419); a bad or
-- longer than 400 days range -> 22023 BAD_RANGE. SECURITY DEFINER
-- (call_analyses has no client grant), every read filtered by
-- current_account_id(). p_tz is accepted for the shared report
-- signature; every figure counts over the instant range.
--
-- Requires 402 (call_analyses). Apply as a superuser or BYPASSRLS
-- role. Re-runnable. Asserted by verify-call-quality.sql.
-- ============================================================

SET lock_timeout = '5s';

-- A plain `psql -f` carries on after an error, so a refusal also makes
-- the rest of the session read-only (as 130 and 419 do), then raises in
-- its own statement: nothing below runs.
DO $$
DECLARE
  v_refusal text := '';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    v_refusal := '459 must be applied by a superuser or BYPASSRLS role';
  ELSIF to_regclass('public.call_analyses') IS NULL THEN
    v_refusal := '459: apply 402_call_analyses.sql first';
  END IF;
  PERFORM set_config('cq459.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('cq459.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '%', current_setting('cq459.refusal');
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.call_quality_report(
  p_from timestamptz,
  p_to   timestamptz,
  p_tz   text DEFAULT 'UTC'
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_account   uuid := public.current_account_id();
  v_prev_from timestamptz;
  v_result    jsonb;
BEGIN
  IF v_account IS NULL OR public.current_role_rank() < 4 THEN
    RAISE EXCEPTION 'Only owners and admins can open the call quality report'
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
  v_prev_from := p_from - (p_to - p_from);

  WITH calls_in AS (
    -- Both periods at once; `cur` says which.
    SELECT c.id, c.user_id, c.started_at >= p_from AS cur
      FROM public.calls c
     WHERE c.account_id = v_account
       AND c.started_at >= v_prev_from
       AND c.started_at <  p_to
       AND c.user_id IS NOT NULL
  ),
  facts AS (
    SELECT ci.user_id, ci.cur,
           (t.call_id IS NOT NULL)            AS transcribed,
           (a.call_id IS NOT NULL)            AS analysed,
           a.agent_score                      AS score,
           a.insights -> 'sentiment' ->> 'overall' AS mood,
           a.insights -> 'engagement' ->> 'level'  AS engagement
      FROM calls_in ci
      LEFT JOIN public.call_transcripts t
        ON t.call_id = ci.id AND t.account_id = v_account AND t.status = 'done'
      LEFT JOIN public.call_analyses a
        ON a.call_id = ci.id AND a.account_id = v_account
  ),
  per_person AS (
    SELECT f.user_id,
           count(*) FILTER (WHERE f.cur AND f.transcribed)::int            AS transcribed,
           count(*) FILTER (WHERE f.cur AND f.analysed)::int               AS analysed,
           count(f.score) FILTER (WHERE f.cur)::int                        AS scored,
           sum(f.score) FILTER (WHERE f.cur)                               AS score_sum,
           count(*) FILTER (WHERE f.cur AND f.score BETWEEN 1 AND 5)::int  AS low,
           count(*) FILTER (WHERE f.cur AND f.score BETWEEN 6 AND 7)::int  AS mid,
           count(*) FILTER (WHERE f.cur AND f.score BETWEEN 8 AND 10)::int AS high,
           count(*) FILTER (WHERE f.cur AND f.mood = 'positive')::int      AS positive,
           count(*) FILTER (WHERE f.cur AND f.mood = 'neutral')::int       AS neutral,
           count(*) FILTER (WHERE f.cur AND f.mood = 'negative')::int      AS negative,
           count(*) FILTER (WHERE f.cur AND f.mood = 'mixed')::int         AS mixed,
           count(*) FILTER (WHERE f.cur AND f.engagement = 'high')::int    AS engaged,
           count(f.score) FILTER (WHERE NOT f.cur)::int                    AS prev_scored,
           sum(f.score) FILTER (WHERE NOT f.cur)                           AS prev_sum
      FROM facts f
     GROUP BY f.user_id
    HAVING count(*) FILTER (WHERE f.analysed) > 0
  ),
  people AS (
    SELECT pp.*, pr.full_name AS name, pr.account_role::text AS role
      FROM per_person pp
      LEFT JOIN public.profiles pr
        ON pr.user_id = pp.user_id
       AND pr.account_id = v_account
     WHERE pr.account_role IS NULL
        OR pr.account_role NOT IN ('viewer', 'bank_guest')
  ),
  shaped AS (
    SELECT p.*,
           CASE WHEN p.scored > 0
                THEN round(p.score_sum::numeric / p.scored, 1) END      AS avg_score,
           CASE WHEN p.prev_scored > 0
                THEN round(p.prev_sum::numeric / p.prev_scored, 1) END  AS prev_avg
      FROM people p
  )
  SELECT jsonb_build_object(
    'rows', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'user_id', s.user_id, 'name', s.name, 'role', s.role,
               'transcribed', s.transcribed, 'analysed', s.analysed,
               'scored', s.scored, 'avg_score', s.avg_score::text,
               'low', s.low, 'mid', s.mid, 'high', s.high,
               'positive', s.positive, 'neutral', s.neutral,
               'negative', s.negative, 'mixed', s.mixed,
               'engaged', s.engaged,
               'prev_scored', s.prev_scored,
               'prev_avg_score', s.prev_avg::text)
             ORDER BY s.avg_score ASC NULLS LAST, s.name NULLS LAST, s.user_id)
        FROM shaped s), '[]'::jsonb),
    'totals', (
      SELECT jsonb_build_object(
               'transcribed', coalesce(sum(s.transcribed), 0)::int,
               'analysed', coalesce(sum(s.analysed), 0)::int,
               'scored', coalesce(sum(s.scored), 0)::int,
               'avg_score', CASE WHEN sum(s.scored) > 0
                                 THEN round(sum(s.score_sum)::numeric / sum(s.scored), 1)::text END,
               'low', coalesce(sum(s.low), 0)::int,
               'mid', coalesce(sum(s.mid), 0)::int,
               'high', coalesce(sum(s.high), 0)::int,
               'positive', coalesce(sum(s.positive), 0)::int,
               'neutral', coalesce(sum(s.neutral), 0)::int,
               'negative', coalesce(sum(s.negative), 0)::int,
               'mixed', coalesce(sum(s.mixed), 0)::int,
               'engaged', coalesce(sum(s.engaged), 0)::int,
               'prev_scored', coalesce(sum(s.prev_scored), 0)::int,
               'prev_avg_score', CASE WHEN sum(s.prev_scored) > 0
                                      THEN round(sum(s.prev_sum)::numeric / sum(s.prev_scored), 1)::text END)
        FROM shaped s)
  ) INTO v_result;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.call_quality_report(timestamptz, timestamptz, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.call_quality_report(timestamptz, timestamptz, text) TO authenticated;
