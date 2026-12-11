-- ============================================================
-- 419_agent_results_report.sql — results per person: outcomes first,
-- activity only as context.
--
-- "Real progress, not activity": one row per person of the ACTIVE
-- account, leading with what they achieved in the period (cases
-- submitted, approved, declined, money), with messages and calls only
-- beside it.
--
--   agent_results_report(p_from, p_to, p_tz DEFAULT 'UTC') -> jsonb
--     { "rows":   [ { user_id, name, role, submitted, approved,
--                     declined, approved_amount, expected_commission,
--                     messages_sent, calls_made } ... ],
--       "totals": { the same keys without user_id, name, role } }
--
-- Definitions (the contract; the period is [p_from, p_to)):
--   people           every live staff profile of the account (owner,
--                    admin, team_leader, agent; deactivated_at IS NULL),
--                    plus anyone credited with an outcome in the period
--                    even if deactivated. Viewers and bank guests never
--                    appear (a credited person whose role is now viewer
--                    or bank_guest is left out). Ordered by
--                    approved_amount desc, approved desc, name.
--   credit           a case's agent_id (an auth user id, as
--                    profiles.user_id), at the time of the report.
--   submitted        cases whose FIRST move out of the pre-submission
--                    stages (a case_stage_history row into a stage that
--                    is not case_stage_is_presub and not Withdrawn or
--                    Closed; narrower than funnel_report, 411, which
--                    also counts a case with a group or an outcome) falls
--                    in the period. Each case once, at that first move;
--                    a case first submitted before the period never
--                    counts again.
--   approved         cases with outcome 'Approved' and closed_at in the
--   declined         period; likewise 'Declined'.
--   approved_amount  sum of amount over those Approved cases, as
--                    numeric(18,2)::text ('0.00' when none).
--   expected_commission  sum of round(amount * rate_percent / 100, 2)
--                    over those Approved cases with amount > 0 whose
--                    bank has a rate in case_bank_commission (411), per
--                    case as 411 rounds it; '0.00' when none.
--   messages_sent    messages a person sent themselves in the period:
--                    sender_type 'agent' with sender_id = their auth id
--                    (bot sends are 'bot'; API and automation sends
--                    carry no sender_id), not failed, in a company chat
--                    (personal_owner_id IS NULL) on no is_personal
--                    number (268's two filters).
--   calls_made       outbound PBX calls (calls.direction 'outbound')
--                    whose user_id is the person, started_at in the
--                    period.
--   totals           the sum of the rows.
--
-- p_tz is accepted for the same signature as funnel_report (an unknown
-- zone falls back to UTC); every figure is a count over the instant
-- range, so it changes nothing today.
--
-- Access: owners and admins of the ACTIVE account only (rank < 4 ->
-- 42501 NOT_ALLOWED); a bad or longer than 400 days range -> 22023
-- BAD_RANGE. SECURITY DEFINER (reads RLS-forced tables as its owner),
-- every read filtered by current_account_id().
--
-- Requires 411 (case_bank_commission). Apply as a superuser or
-- BYPASSRLS role. Re-runnable. Asserted by verify-agent-results.sql.
-- ============================================================

SET lock_timeout = '5s';

-- A plain `psql -f` carries on after an error, so a refusal also makes
-- the rest of the session read-only (as 130 and 418 do), then raises in
-- its own statement: nothing below runs.
DO $$
DECLARE
  v_refusal text := '';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    v_refusal := '419 must be applied by a superuser or BYPASSRLS role';
  ELSIF to_regclass('public.case_bank_commission') IS NULL THEN
    v_refusal := '419: apply 411_bank_commission_rates.sql first';
  END IF;
  PERFORM set_config('ar419.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('ar419.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '%', current_setting('ar419.refusal');
  END IF;
END $$;

-- "Submitted in the period" reads the account's stage moves by date;
-- case_stage_history had only (case_id, id), so every run scanned the
-- whole table across all workspaces. The table takes a handful of rows
-- per case, so a plain build is short.
CREATE INDEX IF NOT EXISTS case_stage_history_account_changed_idx
  ON public.case_stage_history (account_id, changed_at);

CREATE OR REPLACE FUNCTION public.agent_results_report(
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
  v_account uuid := public.current_account_id();
  v_tz      text := coalesce(nullif(p_tz, ''), 'UTC');
  v_result  jsonb;
BEGIN
  IF v_account IS NULL OR public.current_role_rank() < 4 THEN
    RAISE EXCEPTION 'Only owners and admins can open the results report'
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
  IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = v_tz) THEN
    v_tz := 'UTC';
  END IF;

  WITH submitted AS (
    -- A case's first move out of the pre-submission stages, if it is in
    -- the period: no qualifying move of the same case comes before it
    -- (ties broken by id, so one row per case).
    SELECT k.agent_id, count(DISTINCT k.id) AS n
      FROM public.case_stage_history h
      JOIN public.cases k ON k.id = h.case_id AND k.account_id = v_account
     WHERE h.account_id = v_account
       AND h.changed_at >= p_from
       AND h.changed_at <  p_to
       AND NOT public.case_stage_is_presub(h.to_stage)
       AND h.to_stage NOT IN ('Withdrawn', 'Closed')
       AND NOT EXISTS (
         SELECT 1 FROM public.case_stage_history e
          WHERE e.case_id = h.case_id
            AND e.account_id = v_account
            AND NOT public.case_stage_is_presub(e.to_stage)
            AND e.to_stage NOT IN ('Withdrawn', 'Closed')
            AND (e.changed_at < h.changed_at
                 OR (e.changed_at = h.changed_at AND e.id < h.id)))
     GROUP BY k.agent_id
  ),
  outcomes AS (
    SELECT k.agent_id,
           count(*) FILTER (WHERE k.outcome = 'Approved') AS approved,
           count(*) FILTER (WHERE k.outcome = 'Declined') AS declined,
           coalesce(sum(k.amount) FILTER (WHERE k.outcome = 'Approved'), 0) AS amount,
           coalesce(sum(round(k.amount * r.rate_percent / 100, 2))
                      FILTER (WHERE k.outcome = 'Approved' AND k.amount > 0), 0) AS commission
      FROM public.cases k
      LEFT JOIN public.case_bank_commission r
        ON r.account_id = v_account
       AND r.bank_code = k.bank_code
     WHERE k.account_id = v_account
       AND k.outcome IN ('Approved', 'Declined')
       AND k.closed_at >= p_from
       AND k.closed_at <  p_to
     GROUP BY k.agent_id
  ),
  people AS (
    -- Live staff, plus anyone credited with an outcome (a deactivated
    -- or departed person included); never a viewer or bank guest.
    SELECT x.user_id, pr.full_name AS name, pr.account_role::text AS role
      FROM (SELECT p.user_id
              FROM public.profiles p
             WHERE p.account_id = v_account
               AND p.deactivated_at IS NULL
               AND p.account_role IN ('owner', 'admin', 'team_leader', 'agent')
            UNION
            SELECT s.agent_id FROM submitted s
            UNION
            SELECT o.agent_id FROM outcomes o) x
      LEFT JOIN public.profiles pr
        ON pr.user_id = x.user_id
       AND pr.account_id = v_account
     WHERE pr.account_role IS NULL
        OR pr.account_role NOT IN ('viewer', 'bank_guest')
  ),
  sent AS (
    SELECT m.sender_id AS user_id, count(*) AS n
      FROM public.messages m
      JOIN public.conversations c ON c.id = m.conversation_id
     WHERE m.sender_id IN (SELECT pe.user_id FROM people pe)
       AND m.sender_type = 'agent'
       AND m.created_at >= p_from
       AND m.created_at <  p_to
       AND m.status <> 'failed'
       AND c.account_id = v_account
       AND c.personal_owner_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM public.whatsapp_config w
          WHERE w.id IN (c.channel_id, m.channel_id)
            AND coalesce(w.is_personal, false))
     GROUP BY m.sender_id
  ),
  called AS (
    SELECT cl.user_id, count(*) AS n
      FROM public.calls cl
     WHERE cl.account_id = v_account
       AND cl.started_at >= p_from
       AND cl.started_at <  p_to
       AND cl.direction = 'outbound'
       AND cl.user_id IN (SELECT pe.user_id FROM people pe)
     GROUP BY cl.user_id
  ),
  per_person AS (
    SELECT pe.user_id, pe.name, pe.role,
           coalesce(s.n, 0)::int          AS submitted,
           coalesce(o.approved, 0)::int   AS approved,
           coalesce(o.declined, 0)::int   AS declined,
           coalesce(o.amount, 0)          AS amount,
           coalesce(o.commission, 0)      AS commission,
           coalesce(se.n, 0)::int         AS messages_sent,
           coalesce(ca.n, 0)::int         AS calls_made
      FROM people pe
      LEFT JOIN submitted s ON s.agent_id = pe.user_id
      LEFT JOIN outcomes o  ON o.agent_id = pe.user_id
      LEFT JOIN sent se     ON se.user_id = pe.user_id
      LEFT JOIN called ca   ON ca.user_id = pe.user_id
  )
  SELECT jsonb_build_object(
    'rows', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'user_id', r.user_id, 'name', r.name, 'role', r.role,
               'submitted', r.submitted, 'approved', r.approved,
               'declined', r.declined,
               'approved_amount', r.amount::numeric(18, 2)::text,
               'expected_commission', r.commission::numeric(18, 2)::text,
               'messages_sent', r.messages_sent, 'calls_made', r.calls_made)
             ORDER BY r.amount DESC, r.approved DESC, r.name NULLS LAST, r.user_id)
        FROM per_person r), '[]'::jsonb),
    'totals', (
      SELECT jsonb_build_object(
               'submitted', coalesce(sum(r.submitted), 0)::int,
               'approved', coalesce(sum(r.approved), 0)::int,
               'declined', coalesce(sum(r.declined), 0)::int,
               'approved_amount', coalesce(sum(r.amount), 0)::numeric(18, 2)::text,
               'expected_commission', coalesce(sum(r.commission), 0)::numeric(18, 2)::text,
               'messages_sent', coalesce(sum(r.messages_sent), 0)::int,
               'calls_made', coalesce(sum(r.calls_made), 0)::int)
        FROM per_person r)
  ) INTO v_result;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.agent_results_report(timestamptz, timestamptz, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.agent_results_report(timestamptz, timestamptz, text) TO authenticated;
