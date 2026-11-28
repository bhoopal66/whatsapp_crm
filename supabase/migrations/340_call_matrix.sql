-- ============================================================
-- 340 — the call report by hour and day, per person (module 015).
--
-- pbx_call_matrix(p_from, p_to, p_tz, p_bucket, p_prev_from, p_prev_to)
-- returns, as one JSON object, what each person did in [p_from, p_to):
-- their figures, the same for the previous period, and a sparse grid of
-- cells, one per local hour (p_bucket 'hour') or local day ('day').
-- src/lib/pbx/call-matrix.ts is the app's side of it. Needs 198.
--
-- Whose calls, as pbx_call_stats (198), decided here and never in the
-- app:
--   * owner, admin, call reviewer (pbx_sees_all_calls): the workspace,
--     every team, and the calls with no person ('unassigned');
--   * team leader: pbx_visible_user_ids() (113), themselves and the
--     people of the teams they lead, and those teams;
--   * anyone else: their own calls, no team;
--   * a bank guest or a caller with no active workspace: 42501.
--
-- The counting is 119's, so the figures equal pbx_call_stats' for the
-- same period: external calls only, filed under calls.user_id.
--   made        outgoing calls
--   connected   of those, answered, or answered_at on a call still in
--               progress, or carrying talk time whatever the status
--   inbound     incoming calls
--   answered    of those, answered, or answered_at on one in progress
--   missed      of those, ending no_answer, busy, abandoned, voicemail
--   talk_seconds, talk_calls, longest_seconds   the answered calls'
--   unique_numbers   distinct remote_number
--   first_at, last_at   started_at of the first and last call
--
-- Cells. A call counts in the bucket it STARTED in. Day cells carry the
-- talk time of the calls that started that day. Hour cells carry the
-- talk time SPOKEN in that hour: it runs for talk_seconds from
-- answered_at, else ended_at less the talk, else the start plus the
-- ring, else the start, and is cut at each local hour. What falls
-- before p_from is in the first bucket and what falls from p_to on in
-- the last, so a person's cells always add up to their talk_seconds:
-- the seconds are counted cumulatively from the start of the talk and
-- each piece is a difference, so rounding never loses one.
-- The cuts are at every quarter of an hour of real time, each piece
-- filed under its local hour. Every zone's offset is a multiple of a
-- quarter hour, so this is right on a day that changes the clocks too:
-- the repeated hour holds both, the skipped hour has no cell, and
-- nothing is lost.
--
-- The JSON (snake_case):
--   scope       'workspace', 'team' or 'self'
--   teams       id, name, leader_user_id, leader_name; by name
--   people      everyone in scope with an extension or a call in either
--               period: user_id, name, extension, team_id (a team of
--               the list above, else null), left (no profile here, or
--               deactivated), figures, previous; by lower(name)
--   unassigned  figures, previous; null below workspace scope
--   cells       [p, d, h, made, connected, inbound, answered, missed,
--               talk_seconds]: p the index into people (-1 unassigned),
--               d the local day counted from p_from's, h 0-23 or null
--               for day buckets. Cells with nothing are absent.
--
-- SECURITY DEFINER, as 119: every read is filtered by
-- current_account_id() and the scope by hand. Both periods at most 100
-- days; the previous one ends by p_from (with neither bound given, the
-- equally long period just before). Nothing but reads.
--
-- Re-runnable: CREATE OR REPLACE, then the grants.
-- ============================================================

CREATE OR REPLACE FUNCTION public.pbx_call_matrix(
  p_from      timestamptz,
  p_to        timestamptz,
  p_tz        text,
  p_bucket    text,
  p_prev_from timestamptz,
  p_prev_to   timestamptz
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
  -- Owner/admin, or a call reviewer (198): the whole workspace.
  v_all     boolean := pbx_sees_all_calls();
  -- The people whose calls count; NULL for the whole workspace.
  v_scope   uuid[];
  v_prev    timestamptz := coalesce(p_prev_from, p_from - (p_to - p_from));
  v_prev_to timestamptz := coalesce(p_prev_to, p_from);
  v_hours   boolean := p_bucket = 'hour';
  v_day0    date;
  -- The last instant of the period: what is later counts there.
  v_last    timestamptz := p_to - interval '1 microsecond';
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
  IF (p_prev_from IS NULL) <> (p_prev_to IS NULL) OR v_prev_to <= v_prev
     OR v_prev_to > p_from OR v_prev_to - v_prev > interval '100 days' THEN
    RAISE EXCEPTION 'The previous period must end by the start of this one, after it starts, and span at most 100 days'
      USING ERRCODE = '22023';
  END IF;
  IF p_bucket IS NULL OR p_bucket NOT IN ('hour', 'day') THEN
    RAISE EXCEPTION 'Unknown bucket: %', coalesce(p_bucket, 'NULL') USING ERRCODE = '22023';
  END IF;
  -- As 119: asking Postgres to convert is the check.
  IF p_tz IS NULL THEN
    RAISE EXCEPTION 'Unknown time zone: NULL' USING ERRCODE = '22023';
  END IF;
  BEGIN
    v_day0 := (p_from AT TIME ZONE p_tz)::date;
  EXCEPTION WHEN invalid_parameter_value THEN
    RAISE EXCEPTION 'Unknown time zone: %', p_tz USING ERRCODE = '22023';
  END;

  IF NOT v_all THEN
    v_scope := pbx_visible_user_ids();
  END IF;

  WITH base AS MATERIALIZED (
    SELECT k.user_id AS who,
           k.started_at >= p_from AS cur,
           k.started_at AS at,
           k.direction = 'outbound' AS outb,
           k.remote_number AS num,
           -- 098's answered and missed rules, as 119.
           (k.status = 'answered'
            OR (k.status = 'in_progress' AND k.answered_at IS NOT NULL)) AS ans,
           (k.status = 'answered'
            OR (k.status = 'in_progress' AND k.answered_at IS NOT NULL)
            OR (k.direction = 'outbound' AND coalesce(k.talk_seconds, 0) > 0)) AS conn,
           (k.direction = 'inbound'
            AND k.status IN ('no_answer', 'busy', 'abandoned', 'voicemail')) AS miss,
           k.talk_seconds AS talk,
           coalesce(k.answered_at,
                    k.ended_at - make_interval(secs => coalesce(k.talk_seconds, 0)),
                    k.started_at + make_interval(secs => k.ring_seconds),
                    k.started_at) AS spoke
      FROM calls k
     WHERE k.account_id = v_account
       -- This period and the previous one, which need not touch it.
       AND ((k.started_at >= p_from AND k.started_at < p_to)
            OR (k.started_at >= v_prev AND k.started_at < v_prev_to))
       AND k.direction IN ('inbound', 'outbound')
       AND (v_scope IS NULL OR k.user_id = ANY (v_scope))
  ),
  -- Per person, period and number first: the distinct numbers are then
  -- a plain count, where count(DISTINCT) would sort every call.
  by_number AS (
    SELECT b.who, b.cur, b.num,
           count(*) FILTER (WHERE b.outb) AS made,
           count(*) FILTER (WHERE b.outb AND b.conn) AS connected,
           count(*) FILTER (WHERE NOT b.outb) AS inbound,
           count(*) FILTER (WHERE NOT b.outb AND b.ans) AS answered,
           count(*) FILTER (WHERE b.miss) AS missed,
           sum(b.talk) FILTER (WHERE b.ans) AS talk,
           count(b.talk) FILTER (WHERE b.ans) AS talk_calls,
           max(b.talk) FILTER (WHERE b.ans) AS longest,
           min(b.at) AS first_at,
           max(b.at) AS last_at
      FROM base b
     GROUP BY b.who, b.cur, b.num
  ),
  people AS MATERIALIZED (
    SELECT x.u, pr.full_name, ex.extension, tm.team_id,
           (pr.user_id IS NULL OR pr.deactivated_at IS NOT NULL) AS gone,
           row_number() OVER (ORDER BY lower(pr.full_name) NULLS LAST, x.u) - 1 AS p
      FROM (SELECT n.who AS u FROM by_number n WHERE n.who IS NOT NULL
            UNION
            SELECT e.user_id FROM pbx_extensions e
             WHERE e.account_id = v_account AND e.user_id IS NOT NULL) x
      LEFT JOIN profiles pr ON pr.user_id = x.u AND pr.account_id = v_account
      LEFT JOIN pbx_extensions ex ON ex.user_id = x.u AND ex.account_id = v_account
      -- A team the caller is given; one per person and workspace.
      LEFT JOIN team_members tm ON tm.user_id = x.u AND tm.account_id = v_account
            AND EXISTS (SELECT 1 FROM teams t
                         WHERE t.id = tm.team_id AND t.account_id = v_account
                           AND (v_all OR (v_rank = 3 AND t.leader_user_id = v_uid)))
     WHERE v_scope IS NULL OR x.u = ANY (v_scope)
  ),
  figures AS (
    SELECT r.u, w.cur, jsonb_build_object(
             'made',            coalesce(sum(n.made), 0),
             'connected',       coalesce(sum(n.connected), 0),
             'inbound',         coalesce(sum(n.inbound), 0),
             'answered',        coalesce(sum(n.answered), 0),
             'missed',          coalesce(sum(n.missed), 0),
             'talk_seconds',    coalesce(sum(n.talk), 0),
             'talk_calls',      coalesce(sum(n.talk_calls), 0),
             'longest_seconds', coalesce(max(n.longest), 0),
             'unique_numbers',  count(n.num),
             'first_at',        min(n.first_at),
             'last_at',         max(n.last_at)) AS f
      -- Everyone listed and, for the workspace, nobody (u NULL).
      FROM (SELECT p.u FROM people p
            UNION ALL
            SELECT NULL WHERE v_all) r
     CROSS JOIN (VALUES (true), (false)) w(cur)
      -- The nil id for nobody: an OR here is a loop over every number.
      LEFT JOIN by_number n ON n.cur = w.cur
            AND coalesce(n.who, '00000000-0000-0000-0000-000000000000'::uuid)
              = coalesce(r.u, '00000000-0000-0000-0000-000000000000'::uuid)
     GROUP BY r.u, w.cur
  ),
  -- The talk of each call in hour buckets: a piece per quarter of an
  -- hour of real time, the first and last one open-ended.
  pieces AS (
    SELECT s.who, greatest(g.at, p_from) AS at,
           CASE WHEN g.at + interval '15 minutes' > s.b1 THEN s.talk
                ELSE least(greatest(floor(extract(epoch FROM g.at + interval '15 minutes' - s.spoke)), 0), s.talk) END
           - CASE WHEN g.at <= s.b0 THEN 0
                  ELSE least(greatest(floor(extract(epoch FROM g.at - s.spoke)), 0), s.talk) END AS secs
      FROM (SELECT b.who, b.spoke, b.talk,
                   date_bin('15 minutes', least(greatest(b.spoke, p_from), v_last),
                            '2000-01-01 00:00+00') AS b0,
                   date_bin('15 minutes',
                            least(greatest(b.spoke + make_interval(secs => b.talk)
                                           - interval '1 microsecond', p_from), v_last),
                            '2000-01-01 00:00+00') AS b1
              FROM base b
             WHERE v_hours AND b.cur AND b.ans AND b.talk > 0) s
     CROSS JOIN LATERAL generate_series(s.b0, s.b1, interval '15 minutes') g(at)
  ),
  marks AS (
    SELECT b.who, (b.at AT TIME ZONE p_tz) AS loc,
           b.outb::integer AS made,
           (b.outb AND b.conn)::integer AS connected,
           (NOT b.outb)::integer AS inbound,
           (NOT b.outb AND b.ans)::integer AS answered,
           b.miss::integer AS missed,
           CASE WHEN b.ans AND NOT v_hours THEN coalesce(b.talk, 0) ELSE 0 END AS talk
      FROM base b WHERE b.cur
    UNION ALL
    SELECT q.who, (q.at AT TIME ZONE p_tz), 0, 0, 0, 0, 0, q.secs
      FROM pieces q WHERE q.secs > 0
  ),
  cells AS (
    SELECT m.who, (m.loc::date - v_day0) AS d,
           CASE WHEN v_hours THEN extract(hour FROM m.loc)::integer END AS h,
           sum(m.made) AS made, sum(m.connected) AS connected, sum(m.inbound) AS inbound,
           sum(m.answered) AS answered, sum(m.missed) AS missed, sum(m.talk) AS talk
      FROM marks m
     GROUP BY 1, 2, 3
  )
  SELECT jsonb_build_object(
    'scope', CASE WHEN v_all THEN 'workspace' WHEN v_rank = 3 THEN 'team' ELSE 'self' END,
    'teams', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'id', t.id, 'name', t.name, 'leader_user_id', t.leader_user_id,
               'leader_name', pr.full_name) ORDER BY lower(t.name), t.id)
        FROM teams t
        LEFT JOIN profiles pr ON pr.user_id = t.leader_user_id AND pr.account_id = v_account
       WHERE t.account_id = v_account
         AND (v_all OR (v_rank = 3 AND t.leader_user_id = v_uid))), '[]'::jsonb),
    'people', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'user_id', p.u, 'name', p.full_name, 'extension', p.extension,
               'team_id', p.team_id, 'left', p.gone,
               'figures', c.f, 'previous', b.f) ORDER BY p.p)
        FROM people p
        JOIN figures c ON c.u = p.u AND c.cur
        JOIN figures b ON b.u = p.u AND NOT b.cur), '[]'::jsonb),
    'unassigned', CASE WHEN v_all THEN jsonb_build_object(
      'figures',  (SELECT f.f FROM figures f WHERE f.u IS NULL AND f.cur),
      'previous', (SELECT f.f FROM figures f WHERE f.u IS NULL AND NOT f.cur)) END,
    'cells', coalesce((
      SELECT jsonb_agg(jsonb_build_array(
               coalesce(p.p, -1), c.d, c.h, c.made, c.connected, c.inbound,
               c.answered, c.missed, c.talk)
               ORDER BY coalesce(p.p, -1), c.d, c.h)
        FROM cells c
        LEFT JOIN people p ON p.u = c.who), '[]'::jsonb))
  INTO v_result;

  RETURN v_result;
END;
$$;

COMMENT ON FUNCTION public.pbx_call_matrix(timestamptz, timestamptz, text, text, timestamptz, timestamptz) IS
  'The call report per person in [p_from, p_to), at most 100 days: figures, the previous period''s, and cells per local hour or day (p_bucket) in p_tz. A call counts in the bucket it started in; talk time in hour cells counts in the hours it was spoken in. Scope and counting as pbx_call_stats (198): owners/admins and call reviewers the workspace, a team leader their teams plus themselves, everyone else their own calls. Migration 340.';

REVOKE ALL ON FUNCTION public.pbx_call_matrix(timestamptz, timestamptz, text, text, timestamptz, timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.pbx_call_matrix(timestamptz, timestamptz, text, text, timestamptz, timestamptz)
  TO authenticated, service_role;
