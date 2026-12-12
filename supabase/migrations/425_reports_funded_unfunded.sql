-- ============================================================
-- 425_reports_funded_unfunded.sql — the reports follow 423's case
-- model: Approved is open, Funded / Unfunded close a submission.
--
-- 423 (the product owner, 2026-12-12) made a bank Approved an OPEN
-- stage and added the final stages Funded (outcome Approved, the win)
-- and Unfunded (outcome Unfunded). Reports decision: the win figure
-- keeps counting outcome 'Approved' (the UI labels it "Funded": an
-- application waiting for funding is not won); Unfunded is a figure
-- of its own beside Declined; every "decided" set and rate denominator
-- includes it. Whether a case is open is read from closed_at IS NULL,
-- never from a stage list.
--
--  * funnel_report (411's body): totals and every row of by_source,
--    by_agent, by_number and by_bank gain `unfunded` (chats / contacts
--    with a case closed at outcome Unfunded, counted exactly as
--    `declined`). An Unfunded case counts as submitted. Money and
--    commission stay over outcome Approved only.
--  * agent_results_report (419's body): each row and the totals gain
--    `unfunded`; the decided-in-period set includes Unfunded.
--  * bank_ws_dashboard (162's body): `open` is closed_at IS NULL (an
--    open case at Approved is in the pipeline and its time at Approved
--    is a span); `approval` gains `unfunded` and its rate is
--    approved / (approved + declined + unfunded); avg_days_per_stage
--    leaves out the final stages (case_stage_is_final). A legacy closed
--    approval's span at Approved has no end and drops out by itself.
--
-- Every other line of the three bodies, their SECURITY, search_path and
-- grants are as on a replayed database (pg_get_functiondef).
--
-- Apply in order, once, after 423. Re-runnable on its own. Re-applying
-- 162, 411 or 419 afterwards restores an older body (silently dropping
-- `unfunded` or reading Approved as final): re-run 425 after it. 409
-- already refuses to re-apply over these bodies (they carry 411's keys).
-- Apply as a superuser or BYPASSRLS role (the functions read RLS-forced
-- tables as their owner).
-- Asserted by verify-funnel-report.sql, verify-bank-commission.sql,
-- verify-agent-results.sql and verify-bank-dashboard.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '425 must be applied by a superuser or BYPASSRLS role';
  END IF;
  IF to_regprocedure('public.case_stage_is_final(text)') IS NULL THEN
    RAISE EXCEPTION '425: apply 423_case_funded_unfunded.sql first';
  END IF;
  IF to_regclass('public.case_bank_commission') IS NULL
     OR to_regprocedure('public.agent_results_report(timestamptz, timestamptz, text)') IS NULL THEN
    RAISE EXCEPTION '425: apply 411_bank_commission_rates.sql and 419_agent_results_report.sql first';
  END IF;
END $$;

-- ---------- 1. funnel_report (411's body; only Unfunded added) ----------

CREATE OR REPLACE FUNCTION public.funnel_report(p_from timestamp with time zone, p_to timestamp with time zone, p_tz text DEFAULT 'UTC'::text, p_lead_source text DEFAULT NULL::text, p_agent uuid DEFAULT NULL::uuid, p_bank text DEFAULT NULL::text, p_channel uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_account    uuid := public.current_account_id();
  v_tz         text := coalesce(nullif(p_tz, ''), 'UTC');
  v_interested uuid;
  v_history    boolean := to_regclass('public.chat_tag_history') IS NOT NULL;
  v_reached    uuid[] := '{}';
  v_result     jsonb;
BEGIN
  IF v_account IS NULL OR public.current_role_rank() < 4 THEN
    RAISE EXCEPTION 'Only owners and admins can open the funnel report'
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
  IF p_lead_source IS NOT NULL AND p_lead_source NOT IN (
       'none', 'ad', 'web_form', 'broadcast', 'manual', 'import', 'compass', 'other') THEN
    RAISE EXCEPTION 'Unknown lead source'
      USING ERRCODE = '22023', HINT = 'BAD_FILTER';
  END IF;

  SELECT t.id INTO v_interested
    FROM public.chat_tags t
   WHERE t.account_id = v_account
     AND t.parent_id IS NULL
     AND lower(t.name) = 'interested'
   ORDER BY t.position, t.created_at
   LIMIT 1;

  -- Chats that ever arrived at the Interested tag since the period
  -- began, read once from 255's log behind a to_regclass guard
  -- (dynamic SQL), so 254 applies before 255 and works without it.
  IF v_history AND v_interested IS NOT NULL THEN
    EXECUTE 'SELECT coalesce(array_agg(DISTINCT h.conversation_id), ''{}'')
               FROM public.chat_tag_history h
              WHERE h.account_id = $1 AND h.to_tag_id = $2 AND h.changed_at >= $3'
       INTO v_reached USING v_account, v_interested, p_from;
  END IF;

  WITH base AS (
    SELECT c.id AS conversation_id,
           c.contact_id,
           c.created_at,
           c.channel_id,
           c.assigned_agent_id,
           c.chat_tag_id,
           coalesce(ct.lead_source, 'none') AS lead_source
      FROM public.conversations c
      JOIN public.contacts ct ON ct.id = c.contact_id
     WHERE c.account_id = v_account
       AND c.personal_owner_id IS NULL
       AND c.created_at >= p_from
       AND c.created_at <  p_to
       AND (p_channel IS NULL OR c.channel_id = p_channel)
       AND (p_agent IS NULL OR c.assigned_agent_id = p_agent)
       AND (p_lead_source IS NULL OR coalesce(ct.lead_source, 'none') = p_lead_source)
  ),
  kase AS (
    -- Every case of a base contact opened once its chat had begun.
    SELECT b.conversation_id,
           k.id AS case_id,
           k.amount,
           k.bank_code,
           k.outcome,
           (k.group_id IS NOT NULL
             OR k.outcome IN ('Approved', 'Declined', 'Unfunded')
             OR EXISTS (
               SELECT 1 FROM public.case_stage_history h
                WHERE h.case_id = k.id
                  AND h.account_id = v_account
                  AND NOT public.case_stage_is_presub(h.to_stage)
                  AND h.to_stage NOT IN ('Withdrawn', 'Closed'))) AS submitted
      FROM base b
      JOIN public.cases k
        ON k.account_id = v_account
       AND k.contact_id = b.contact_id
       AND k.opened_at >= b.created_at
     WHERE (p_bank IS NULL OR k.bank_code = p_bank)
  ),
  per_chat AS (
    SELECT b.*,
           EXISTS (SELECT 1 FROM kase k WHERE k.conversation_id = b.conversation_id) AS has_case,
           EXISTS (SELECT 1 FROM kase k WHERE k.conversation_id = b.conversation_id AND k.submitted) AS is_submitted,
           EXISTS (SELECT 1 FROM kase k WHERE k.conversation_id = b.conversation_id AND k.outcome = 'Approved') AS is_approved,
           EXISTS (SELECT 1 FROM kase k WHERE k.conversation_id = b.conversation_id AND k.outcome = 'Declined') AS is_declined,
           EXISTS (SELECT 1 FROM kase k WHERE k.conversation_id = b.conversation_id AND k.outcome = 'Withdrawn') AS is_withdrawn,
           EXISTS (SELECT 1 FROM kase k WHERE k.conversation_id = b.conversation_id AND k.outcome = 'Unfunded') AS is_unfunded,
           (v_interested IS NOT NULL AND b.chat_tag_id = v_interested) AS tagged_now,
           -- Interest ignores the bank filter: a case at any bank implies it.
           EXISTS (SELECT 1 FROM public.cases k2
                    WHERE k2.account_id = v_account
                      AND k2.contact_id = b.contact_id
                      AND k2.opened_at >= b.created_at) AS has_any_case
      FROM base b
  ),
  staged AS (
    SELECT p.*,
           (p.tagged_now OR p.has_any_case
            OR p.conversation_id = ANY (v_reached)) AS is_interested
      FROM per_chat p
  ),
  -- Money (409): the cohort's Approved cases, one row per chat and case.
  -- Commission (411): a case with an amount earns round(amount * rate
  -- / 100, 2) at its bank's rate; with an amount but no rate (or no
  -- bank) it is counted in no_rate instead. Both are per case, so the
  -- DISTINCTs below still keep each case once.
  approved AS (
    SELECT DISTINCT k.conversation_id, k.case_id, k.bank_code, k.amount,
           CASE WHEN k.amount > 0 AND r.rate_percent IS NOT NULL
                THEN round(k.amount * r.rate_percent / 100, 2) END AS commission,
           (k.amount > 0 AND r.rate_percent IS NULL) AS no_rate
      FROM kase k
      LEFT JOIN public.case_bank_commission r
        ON r.account_id = v_account
       AND r.bank_code = k.bank_code
     WHERE k.outcome = 'Approved'
  ),
  -- Each case once per group; a NULL key (no agent, no number, no bank)
  -- is a group of its own, so the joins below use IS NOT DISTINCT FROM.
  money_source AS (
    SELECT m.lead_source AS key,
           coalesce(sum(m.amount), 0)::numeric(18, 2)::text AS amt,
           count(*) FILTER (WHERE coalesce(m.amount, 0) = 0) AS nz,
           coalesce(sum(m.commission), 0)::numeric(18, 2)::text AS com,
           count(*) FILTER (WHERE m.no_rate) AS nr
      FROM (SELECT DISTINCT st.lead_source, a.case_id, a.amount, a.commission, a.no_rate
              FROM approved a JOIN staged st ON st.conversation_id = a.conversation_id) m
     GROUP BY m.lead_source
  ),
  money_agent AS (
    SELECT m.agent AS key,
           coalesce(sum(m.amount), 0)::numeric(18, 2)::text AS amt,
           count(*) FILTER (WHERE coalesce(m.amount, 0) = 0) AS nz,
           coalesce(sum(m.commission), 0)::numeric(18, 2)::text AS com,
           count(*) FILTER (WHERE m.no_rate) AS nr
      FROM (SELECT DISTINCT st.assigned_agent_id AS agent, a.case_id, a.amount, a.commission, a.no_rate
              FROM approved a JOIN staged st ON st.conversation_id = a.conversation_id) m
     GROUP BY m.agent
  ),
  money_number AS (
    SELECT m.channel AS key,
           coalesce(sum(m.amount), 0)::numeric(18, 2)::text AS amt,
           count(*) FILTER (WHERE coalesce(m.amount, 0) = 0) AS nz,
           coalesce(sum(m.commission), 0)::numeric(18, 2)::text AS com,
           count(*) FILTER (WHERE m.no_rate) AS nr
      FROM (SELECT DISTINCT st.channel_id AS channel, a.case_id, a.amount, a.commission, a.no_rate
              FROM approved a JOIN staged st ON st.conversation_id = a.conversation_id) m
     GROUP BY m.channel
  ),
  money_bank AS (
    SELECT m.bank_code AS key,
           coalesce(sum(m.amount), 0)::numeric(18, 2)::text AS amt,
           count(*) FILTER (WHERE coalesce(m.amount, 0) = 0) AS nz,
           coalesce(sum(m.commission), 0)::numeric(18, 2)::text AS com,
           count(*) FILTER (WHERE m.no_rate) AS nr
      FROM (SELECT DISTINCT a.bank_code, a.case_id, a.amount, a.commission, a.no_rate FROM approved a) m
     GROUP BY m.bank_code
  )
  SELECT jsonb_build_object(
    'interested_tag_id', v_interested,
    'tag_history', v_history,
    'totals', (
      SELECT jsonb_build_object(
        'new_chats',   count(*),
        'interested',  count(*) FILTER (WHERE is_interested),
        'case_opened', count(*) FILTER (WHERE has_case),
        'submitted',   count(*) FILTER (WHERE is_submitted),
        'approved',    count(*) FILTER (WHERE is_approved),
        'declined',    count(*) FILTER (WHERE is_declined),
        'withdrawn',   count(*) FILTER (WHERE is_withdrawn),
        'unfunded',    count(*) FILTER (WHERE is_unfunded))
      || (SELECT jsonb_build_object(
            'approved_amount', coalesce(sum(m.amount), 0)::numeric(18, 2)::text,
            'approved_without_amount', count(*) FILTER (WHERE coalesce(m.amount, 0) = 0),
            'expected_commission', coalesce(sum(m.commission), 0)::numeric(18, 2)::text,
            'approved_without_rate', count(*) FILTER (WHERE m.no_rate))
            FROM (SELECT DISTINCT a.case_id, a.amount, a.commission, a.no_rate FROM approved a) m)
      FROM staged),
    'by_source', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'key', s.lead_source,
               'new_chats', s.n, 'interested', s.i, 'case_opened', s.c,
               'submitted', s.s, 'approved', s.a, 'declined', s.d,
               'withdrawn', s.w, 'unfunded', s.u,
               'approved_amount', coalesce(mo.amt, '0.00'),
               'approved_without_amount', coalesce(mo.nz, 0),
               'expected_commission', coalesce(mo.com, '0.00'),
               'approved_without_rate', coalesce(mo.nr, 0)) ORDER BY s.n DESC, s.lead_source)
        FROM (SELECT lead_source, count(*) n,
                     count(*) FILTER (WHERE is_interested) i,
                     count(*) FILTER (WHERE has_case) c,
                     count(*) FILTER (WHERE is_submitted) s,
                     count(*) FILTER (WHERE is_approved) a,
                     count(*) FILTER (WHERE is_declined) d,
                     count(*) FILTER (WHERE is_withdrawn) w,
                     count(*) FILTER (WHERE is_unfunded) u
                FROM staged GROUP BY lead_source) s
        LEFT JOIN money_source mo ON mo.key IS NOT DISTINCT FROM s.lead_source), '[]'::jsonb),
    'by_agent', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'key', s.agent, 'name', s.name,
               'new_chats', s.n, 'interested', s.i, 'case_opened', s.c,
               'submitted', s.s, 'approved', s.a, 'declined', s.d,
               'withdrawn', s.w, 'unfunded', s.u,
               'approved_amount', coalesce(mo.amt, '0.00'),
               'approved_without_amount', coalesce(mo.nz, 0),
               'expected_commission', coalesce(mo.com, '0.00'),
               'approved_without_rate', coalesce(mo.nr, 0)) ORDER BY s.n DESC, s.name NULLS LAST)
        FROM (SELECT st.assigned_agent_id AS agent,
                     (SELECT pr.full_name FROM public.profiles pr
                       WHERE pr.user_id = st.assigned_agent_id
                         AND pr.account_id = v_account) AS name,
                     count(*) n,
                     count(*) FILTER (WHERE is_interested) i,
                     count(*) FILTER (WHERE has_case) c,
                     count(*) FILTER (WHERE is_submitted) s,
                     count(*) FILTER (WHERE is_approved) a,
                     count(*) FILTER (WHERE is_declined) d,
                     count(*) FILTER (WHERE is_withdrawn) w,
                     count(*) FILTER (WHERE is_unfunded) u
                FROM staged st GROUP BY st.assigned_agent_id) s
        LEFT JOIN money_agent mo ON mo.key IS NOT DISTINCT FROM s.agent), '[]'::jsonb),
    'by_number', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'key', s.channel, 'name', s.name,
               'new_chats', s.n, 'interested', s.i, 'case_opened', s.c,
               'submitted', s.s, 'approved', s.a, 'declined', s.d,
               'withdrawn', s.w, 'unfunded', s.u,
               'approved_amount', coalesce(mo.amt, '0.00'),
               'approved_without_amount', coalesce(mo.nz, 0),
               'expected_commission', coalesce(mo.com, '0.00'),
               'approved_without_rate', coalesce(mo.nr, 0)) ORDER BY s.n DESC, s.name NULLS LAST)
        FROM (SELECT st.channel_id AS channel,
                     (SELECT coalesce(nullif(w.label, ''),
                                      CASE WHEN w.provider <> 'meta' THEN w.waba_id END)
                        FROM public.whatsapp_config w
                       WHERE w.id = st.channel_id
                         AND w.account_id = v_account) AS name,
                     count(*) n,
                     count(*) FILTER (WHERE is_interested) i,
                     count(*) FILTER (WHERE has_case) c,
                     count(*) FILTER (WHERE is_submitted) s,
                     count(*) FILTER (WHERE is_approved) a,
                     count(*) FILTER (WHERE is_declined) d,
                     count(*) FILTER (WHERE is_withdrawn) w,
                     count(*) FILTER (WHERE is_unfunded) u
                FROM staged st GROUP BY st.channel_id) s
        LEFT JOIN money_number mo ON mo.key IS NOT DISTINCT FROM s.channel), '[]'::jsonb),
    'by_bank', coalesce((
      -- Case stages only, per bank; a contact counts once per bank.
      SELECT jsonb_agg(jsonb_build_object(
               'key', s.bank_code, 'name', s.name,
               'case_opened', s.c, 'submitted', s.s, 'approved', s.a,
               'declined', s.d, 'withdrawn', s.w, 'unfunded', s.u,
               'approved_amount', coalesce(mo.amt, '0.00'),
               'approved_without_amount', coalesce(mo.nz, 0),
               'expected_commission', coalesce(mo.com, '0.00'),
               'approved_without_rate', coalesce(mo.nr, 0)) ORDER BY s.c DESC, s.bank_code NULLS LAST)
        FROM (SELECT k.bank_code,
                     (SELECT cb.name FROM public.case_banks cb
                       WHERE cb.account_id = v_account AND cb.code = k.bank_code) AS name,
                     count(DISTINCT k.conversation_id) c,
                     count(DISTINCT k.conversation_id) FILTER (WHERE k.submitted) s,
                     count(DISTINCT k.conversation_id) FILTER (WHERE k.outcome = 'Approved') a,
                     count(DISTINCT k.conversation_id) FILTER (WHERE k.outcome = 'Declined') d,
                     count(DISTINCT k.conversation_id) FILTER (WHERE k.outcome = 'Withdrawn') w,
                     count(DISTINCT k.conversation_id) FILTER (WHERE k.outcome = 'Unfunded') u
                FROM kase k GROUP BY k.bank_code) s
        LEFT JOIN money_bank mo ON mo.key IS NOT DISTINCT FROM s.bank_code), '[]'::jsonb),
    'daily', coalesce((
      SELECT jsonb_agg(jsonb_build_object('day', s.day, 'new_chats', s.n,
               'interested', s.i, 'case_opened', s.c) ORDER BY s.day)
        FROM (SELECT to_char((created_at AT TIME ZONE v_tz)::date, 'YYYY-MM-DD') AS day,
                     count(*) n,
                     count(*) FILTER (WHERE is_interested) i,
                     count(*) FILTER (WHERE has_case) c
                FROM staged GROUP BY 1) s), '[]'::jsonb),
    'options', jsonb_build_object(
      'agents', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', pr.user_id, 'name', pr.full_name)
                         ORDER BY pr.full_name)
          FROM public.profiles pr
         WHERE pr.account_id = v_account
           AND pr.deactivated_at IS NULL
           AND pr.account_role IN ('owner', 'admin', 'team_leader', 'agent')), '[]'::jsonb),
      'numbers', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', w.id,
                 'name', coalesce(nullif(w.label, ''),
                                  CASE WHEN w.provider <> 'meta' THEN w.waba_id END))
               ORDER BY w.created_at)
          FROM public.whatsapp_config w
         WHERE w.account_id = v_account
           AND NOT coalesce(w.is_personal, false)), '[]'::jsonb),
      'banks', coalesce((
        SELECT jsonb_agg(jsonb_build_object('id', cb.code, 'name', cb.name) ORDER BY cb.name)
          FROM public.case_banks cb
         WHERE cb.account_id = v_account), '[]'::jsonb))
  ) INTO v_result
  FROM (SELECT 1) one;

  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.funnel_report(timestamptz, timestamptz, text, text, uuid, text, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.funnel_report(timestamptz, timestamptz, text, text, uuid, text, uuid)
  TO authenticated;

-- ---------- 2. agent_results_report (419's body; only Unfunded added) ----------

CREATE OR REPLACE FUNCTION public.agent_results_report(p_from timestamp with time zone, p_to timestamp with time zone, p_tz text DEFAULT 'UTC'::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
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
           count(*) FILTER (WHERE k.outcome = 'Unfunded') AS unfunded,
           coalesce(sum(k.amount) FILTER (WHERE k.outcome = 'Approved'), 0) AS amount,
           coalesce(sum(round(k.amount * r.rate_percent / 100, 2))
                      FILTER (WHERE k.outcome = 'Approved' AND k.amount > 0), 0) AS commission
      FROM public.cases k
      LEFT JOIN public.case_bank_commission r
        ON r.account_id = v_account
       AND r.bank_code = k.bank_code
     WHERE k.account_id = v_account
       AND k.outcome IN ('Approved', 'Declined', 'Unfunded')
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
           coalesce(o.unfunded, 0)::int   AS unfunded,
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
               'declined', r.declined, 'unfunded', r.unfunded,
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
               'unfunded', coalesce(sum(r.unfunded), 0)::int,
               'approved_amount', coalesce(sum(r.amount), 0)::numeric(18, 2)::text,
               'expected_commission', coalesce(sum(r.commission), 0)::numeric(18, 2)::text,
               'messages_sent', coalesce(sum(r.messages_sent), 0)::int,
               'calls_made', coalesce(sum(r.calls_made), 0)::int)
        FROM per_person r)
  ) INTO v_result;

  RETURN v_result;
END;
$function$;

REVOKE ALL ON FUNCTION public.agent_results_report(timestamptz, timestamptz, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.agent_results_report(timestamptz, timestamptz, text) TO authenticated;

-- ---------- 3. bank_ws_dashboard (162's body; open, Unfunded, avg_days) ----------

CREATE OR REPLACE FUNCTION public.bank_ws_dashboard(p_actor uuid, p_bank_ws uuid, p_now timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  w     public.bank_workspaces%ROWTYPE;
  v     record;
  v_sub text;
  v_out jsonb;
BEGIN
  IF p_now IS NULL OR NOT isfinite(p_now) THEN
    RAISE EXCEPTION 'bank_ws_dashboard needs a finite clock' USING ERRCODE = 'invalid_parameter_value', HINT = 'NOW_REQUIRED';
  END IF;
  SELECT * INTO w FROM public.bank_workspaces x WHERE x.id = p_bank_ws;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'bank workspace % not found', p_bank_ws USING ERRCODE = 'no_data_found', HINT = 'BANK_WS_NOT_FOUND';
  END IF;
  IF p_actor IS NULL OR coalesce(public.bank_ws_access(w.id, p_actor) NOT IN ('admin', 'member'), true) THEN
    RAISE EXCEPTION 'bank workspace %: % has no access', w.id, p_actor
      USING ERRCODE = 'insufficient_privilege', HINT = 'NOT_ALLOWED';
  END IF;
  SELECT * INTO v FROM public.bank_ws_viewer(w.account_id, p_actor);
  v_sub := public.case_submitted_stage(w.account_id, w.bank_code);

  WITH bc AS (
    SELECT c.id, c.stage, c.outcome, c.amount,
           c.closed_at IS NULL AS open,  -- 425: Approved is open; closed = final (423)
           public.case_stage_is_presub(c.stage) AS pre
      FROM public.cases c
     WHERE c.account_id = w.account_id AND c.bank_code = w.bank_code
       AND v.role IS NOT NULL
       AND (v.role IN ('super_admin', 'admin') OR c.agent_id = p_actor OR c.coordinator_id = p_actor
            OR c.agent_id = ANY (v.team_agents)
            OR public.case_holds_bank(c.account_id, p_actor, c.bank_code))
  ), spans AS (
    SELECT h.to_stage AS stage,
           coalesce(lead(h.changed_at) OVER (PARTITION BY h.case_id ORDER BY h.changed_at, h.id),
                    CASE WHEN bc.open THEN p_now END)
             - h.changed_at AS spent
      FROM public.case_stage_history h JOIN bc ON bc.id = h.case_id
  ), overdue AS (
    SELECT bc.id FROM bc
     WHERE EXISTS (SELECT 1 FROM public.case_sla_timers t
                    WHERE t.case_id = bc.id AND t.stopped_at IS NULL
                      AND public.case_sla_state_at(t.due_soon_at, t.due_at, p_now) = 'overdue')
        OR EXISTS (SELECT 1 FROM public.case_tasks k
                    WHERE k.case_id = bc.id AND k.status <> 'done' AND k.due_at IS NOT NULL AND k.due_at < p_now)
  ), oc AS (
    SELECT count(*) FILTER (WHERE bc.outcome = 'Approved')  AS approved,
           count(*) FILTER (WHERE bc.outcome = 'Declined')  AS declined,
           count(*) FILTER (WHERE bc.outcome = 'Withdrawn') AS withdrawn,
           count(*) FILTER (WHERE bc.outcome = 'Unfunded')  AS unfunded
      FROM bc
  ), pl AS (
    SELECT count(*) FILTER (WHERE bc.open AND bc.pre) AS pre_submission,
           count(*) FILTER (WHERE bc.open AND NOT bc.pre) AS with_bank,
           count(*) FILTER (WHERE bc.open AND coalesce(bc.amount, 0) = 0) AS accounts,
           count(*) FILTER (WHERE bc.open AND bc.amount > 0) AS financing_cases,
           (coalesce(sum(bc.amount) FILTER (WHERE bc.open AND bc.amount > 0), 0))::numeric(18, 2)::text AS financing_amount
      FROM bc
  ), cv AS (
    SELECT count(*) AS leads,
           count(*) FILTER (WHERE EXISTS (SELECT 1 FROM public.case_stage_history h
                                           WHERE h.case_id = l.id AND h.to_stage = v_sub)) AS submitted
      FROM bc l
     WHERE EXISTS (SELECT 1 FROM public.case_stage_history h WHERE h.case_id = l.id AND h.to_stage = 'Interested')
  )
  SELECT jsonb_build_object(
    'scope', CASE WHEN v.role IN ('super_admin', 'admin') THEN 'all' ELSE 'own' END,
    'total_cases', (SELECT count(*) FROM bc),
    'cases_by_stage', coalesce((SELECT jsonb_object_agg(s.stage, s.n)
        FROM (SELECT bc.stage, count(*) AS n FROM bc GROUP BY bc.stage) s), '{}'::jsonb),
    'avg_days_per_stage', coalesce((SELECT jsonb_object_agg(a.stage, jsonb_build_object('avg_days', a.avg_days, 'intervals', a.n))
        FROM (SELECT sp.stage, round((avg(extract(epoch FROM sp.spent)) / 86400)::numeric, 2) AS avg_days, count(*) AS n
                FROM spans sp
               WHERE sp.spent IS NOT NULL AND NOT public.case_stage_is_final(sp.stage)
               GROUP BY sp.stage) a), '{}'::jsonb),
    'approval', (SELECT jsonb_build_object('approved', oc.approved, 'declined', oc.declined, 'withdrawn', oc.withdrawn,
        'unfunded', oc.unfunded,
        'rate', CASE WHEN oc.approved + oc.declined + oc.unfunded > 0
                     THEN round(oc.approved::numeric / (oc.approved + oc.declined + oc.unfunded), 4) END) FROM oc),
    'declined_reasons', coalesce((SELECT jsonb_object_agg(r.reason_code, r.n)
        FROM (SELECT x.reason_code, count(*) AS n FROM public.case_outcome_reasons x JOIN bc ON bc.id = x.case_id
               WHERE bc.outcome = 'Declined' GROUP BY x.reason_code) r), '{}'::jsonb),
    'withdrawn_reasons', coalesce((SELECT jsonb_object_agg(r.reason_code, r.n)
        FROM (SELECT x.reason_code, count(*) AS n FROM public.case_outcome_reasons x JOIN bc ON bc.id = x.case_id
               WHERE bc.outcome = 'Withdrawn' GROUP BY x.reason_code) r), '{}'::jsonb),
    'overdue_count', (SELECT count(*) FROM overdue),
    'pre_submission', (SELECT pl.pre_submission FROM pl),
    'with_bank', (SELECT pl.with_bank FROM pl),
    'pipeline', (SELECT jsonb_build_object('accounts', pl.accounts, 'financing_cases', pl.financing_cases,
        'financing_amount', pl.financing_amount) FROM pl),
    'conversion', (SELECT jsonb_build_object('leads', cv.leads, 'submitted', cv.submitted,
        'rate', CASE WHEN cv.leads > 0 THEN round(cv.submitted::numeric / cv.leads, 4) END) FROM cv),
    'amount_in_pipeline', (SELECT pl.financing_amount FROM pl)
  ) INTO v_out;
  RETURN v_out;
END;
$function$;

REVOKE ALL ON FUNCTION public.bank_ws_dashboard(uuid, uuid, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bank_ws_dashboard(uuid, uuid, timestamptz) TO service_role;
