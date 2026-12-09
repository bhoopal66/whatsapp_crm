-- ============================================================
-- 409_funnel_report_amounts.sql — money on the funnel report (254, 261).
--
-- Every row of funnel_report (totals, by_source, by_agent, by_number,
-- by_bank) gains two keys:
--
--   approved_amount          sum of cases.amount (AED) over the cohort's
--                            Approved cases, as numeric(18,2)::text (the
--                            way 127 returns amount_in_pipeline); '0.00'
--                            when there are none.
--   approved_without_amount  how many of those cases have no amount
--                            (NULL or 0), so the page can say the sum is
--                            incomplete.
--
-- The cases are exactly 261's `kase` (cases of a base contact opened at
-- or after the chat began, narrowed by p_bank) with outcome 'Approved'.
-- Unlike the stage counts (one per chat), money sums per CASE: a
-- customer with two approved cases contributes both amounts, and each
-- case counts once in the totals and once in each row it falls in.
--
-- RESTATES 261's body: apply in order, once (re-applying 261 after this
-- file removes the two keys; the app then hides the column).
--
-- 411 restates this body in turn (adding the commission keys), so once
-- 411 is applied this file REFUSES to run again: re-applying it would
-- silently drop expected_commission and approved_without_rate.
--
-- Apply as a superuser or BYPASSRLS role (the function reads RLS-forced
-- tables as its owner). Re-runnable until 411 is applied. Asserted by
-- verify-funnel-report.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '409 must be applied by a superuser or BYPASSRLS role';
  END IF;
  IF to_regprocedure('public.funnel_report(timestamptz, timestamptz, text, text, uuid, text, uuid)') IS NULL
     OR to_regprocedure('public.funnel_chat_reached_tag(uuid, uuid)') IS NOT NULL THEN
    RAISE EXCEPTION '409: apply 254_funnel_report.sql and 261_report_counting.sql first';
  END IF;
  IF pg_get_functiondef(to_regprocedure('public.funnel_report(timestamptz, timestamptz, text, text, uuid, text, uuid)'))
       LIKE '%expected_commission%' THEN
    RAISE EXCEPTION '409: funnel_report already carries 411''s commission keys; re-applying 409 would remove them (apply in order, once)';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.funnel_report(
  p_from        timestamptz,
  p_to          timestamptz,
  p_tz          text DEFAULT 'UTC',
  p_lead_source text DEFAULT NULL,
  p_agent       uuid DEFAULT NULL,
  p_bank        text DEFAULT NULL,
  p_channel     uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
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
             OR k.outcome IN ('Approved', 'Declined')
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
  approved AS (
    SELECT DISTINCT k.conversation_id, k.case_id, k.bank_code, k.amount
      FROM kase k
     WHERE k.outcome = 'Approved'
  ),
  -- Each case once per group; a NULL key (no agent, no number, no bank)
  -- is a group of its own, so the joins below use IS NOT DISTINCT FROM.
  money_source AS (
    SELECT m.lead_source AS key,
           coalesce(sum(m.amount), 0)::numeric(18, 2)::text AS amt,
           count(*) FILTER (WHERE coalesce(m.amount, 0) = 0) AS nz
      FROM (SELECT DISTINCT st.lead_source, a.case_id, a.amount
              FROM approved a JOIN staged st ON st.conversation_id = a.conversation_id) m
     GROUP BY m.lead_source
  ),
  money_agent AS (
    SELECT m.agent AS key,
           coalesce(sum(m.amount), 0)::numeric(18, 2)::text AS amt,
           count(*) FILTER (WHERE coalesce(m.amount, 0) = 0) AS nz
      FROM (SELECT DISTINCT st.assigned_agent_id AS agent, a.case_id, a.amount
              FROM approved a JOIN staged st ON st.conversation_id = a.conversation_id) m
     GROUP BY m.agent
  ),
  money_number AS (
    SELECT m.channel AS key,
           coalesce(sum(m.amount), 0)::numeric(18, 2)::text AS amt,
           count(*) FILTER (WHERE coalesce(m.amount, 0) = 0) AS nz
      FROM (SELECT DISTINCT st.channel_id AS channel, a.case_id, a.amount
              FROM approved a JOIN staged st ON st.conversation_id = a.conversation_id) m
     GROUP BY m.channel
  ),
  money_bank AS (
    SELECT m.bank_code AS key,
           coalesce(sum(m.amount), 0)::numeric(18, 2)::text AS amt,
           count(*) FILTER (WHERE coalesce(m.amount, 0) = 0) AS nz
      FROM (SELECT DISTINCT a.bank_code, a.case_id, a.amount FROM approved a) m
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
        'withdrawn',   count(*) FILTER (WHERE is_withdrawn))
      || (SELECT jsonb_build_object(
            'approved_amount', coalesce(sum(m.amount), 0)::numeric(18, 2)::text,
            'approved_without_amount', count(*) FILTER (WHERE coalesce(m.amount, 0) = 0))
            FROM (SELECT DISTINCT a.case_id, a.amount FROM approved a) m)
      FROM staged),
    'by_source', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'key', s.lead_source,
               'new_chats', s.n, 'interested', s.i, 'case_opened', s.c,
               'submitted', s.s, 'approved', s.a, 'declined', s.d,
               'withdrawn', s.w,
               'approved_amount', coalesce(mo.amt, '0.00'),
               'approved_without_amount', coalesce(mo.nz, 0)) ORDER BY s.n DESC, s.lead_source)
        FROM (SELECT lead_source, count(*) n,
                     count(*) FILTER (WHERE is_interested) i,
                     count(*) FILTER (WHERE has_case) c,
                     count(*) FILTER (WHERE is_submitted) s,
                     count(*) FILTER (WHERE is_approved) a,
                     count(*) FILTER (WHERE is_declined) d,
                     count(*) FILTER (WHERE is_withdrawn) w
                FROM staged GROUP BY lead_source) s
        LEFT JOIN money_source mo ON mo.key IS NOT DISTINCT FROM s.lead_source), '[]'::jsonb),
    'by_agent', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'key', s.agent, 'name', s.name,
               'new_chats', s.n, 'interested', s.i, 'case_opened', s.c,
               'submitted', s.s, 'approved', s.a, 'declined', s.d,
               'withdrawn', s.w,
               'approved_amount', coalesce(mo.amt, '0.00'),
               'approved_without_amount', coalesce(mo.nz, 0)) ORDER BY s.n DESC, s.name NULLS LAST)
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
                     count(*) FILTER (WHERE is_withdrawn) w
                FROM staged st GROUP BY st.assigned_agent_id) s
        LEFT JOIN money_agent mo ON mo.key IS NOT DISTINCT FROM s.agent), '[]'::jsonb),
    'by_number', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'key', s.channel, 'name', s.name,
               'new_chats', s.n, 'interested', s.i, 'case_opened', s.c,
               'submitted', s.s, 'approved', s.a, 'declined', s.d,
               'withdrawn', s.w,
               'approved_amount', coalesce(mo.amt, '0.00'),
               'approved_without_amount', coalesce(mo.nz, 0)) ORDER BY s.n DESC, s.name NULLS LAST)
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
                     count(*) FILTER (WHERE is_withdrawn) w
                FROM staged st GROUP BY st.channel_id) s
        LEFT JOIN money_number mo ON mo.key IS NOT DISTINCT FROM s.channel), '[]'::jsonb),
    'by_bank', coalesce((
      -- Case stages only, per bank; a contact counts once per bank.
      SELECT jsonb_agg(jsonb_build_object(
               'key', s.bank_code, 'name', s.name,
               'case_opened', s.c, 'submitted', s.s, 'approved', s.a,
               'declined', s.d, 'withdrawn', s.w,
               'approved_amount', coalesce(mo.amt, '0.00'),
               'approved_without_amount', coalesce(mo.nz, 0)) ORDER BY s.c DESC, s.bank_code NULLS LAST)
        FROM (SELECT k.bank_code,
                     (SELECT cb.name FROM public.case_banks cb
                       WHERE cb.account_id = v_account AND cb.code = k.bank_code) AS name,
                     count(DISTINCT k.conversation_id) c,
                     count(DISTINCT k.conversation_id) FILTER (WHERE k.submitted) s,
                     count(DISTINCT k.conversation_id) FILTER (WHERE k.outcome = 'Approved') a,
                     count(DISTINCT k.conversation_id) FILTER (WHERE k.outcome = 'Declined') d,
                     count(DISTINCT k.conversation_id) FILTER (WHERE k.outcome = 'Withdrawn') w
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
$$;


REVOKE ALL ON FUNCTION public.funnel_report(timestamptz, timestamptz, text, text, uuid, text, uuid)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.funnel_report(timestamptz, timestamptz, text, text, uuid, text, uuid)
  TO authenticated;
