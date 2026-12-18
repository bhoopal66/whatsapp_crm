-- ============================================================
-- 454_case_coordinator_reminders.sql — the coordinator's reminders
-- ============================================================
--
-- Bhoopal's ask (2026-12-15): the case's coordinator is chased by an
-- agent until the case is submitted to the bank, asked every day why it
-- is not submitted yet; and while the case is in bank fulfilment, asked
-- every third day whether they discussed it with the bank and what the
-- bank's feedback is.
--
-- Both are read from the status Compass last sent for the case's
-- submission (submission_groups.submission_status). The CRM case starts at
-- its bank's first submission stage when the submission arrives, so its
-- stage cannot tell whether the bank has it yet. A case is chased when it
-- is open (closed_at NULL), has a submission group, has no live withdrawal
-- request (left to that flow, as 429's case_followup_due) and the status's
-- key (case_status_key, 151) is on one of the workspace's two lists:
--
--   not_submitted  submit_statuses, default TO SUBMIT (bhoopal, 2026-12-15:
--                  only Compass's "To Submit" step). Asked every day the
--                  case waits.
--   bank_feedback  bank_statuses, default BANK FULFILLMENT, BANK FULFILMENT.
--                  Asked when bank_every_days (default 3) Dubai days have
--                  passed since the later of: the day the status arrived
--                  (submission_status_at, else the group's created_at) and
--                  the day of the case's last bank_feedback question.
--
-- A status on both lists counts as not_submitted. A case with no status
-- yet, or any other status, is not chased.
--
-- It rides on 429's daily follow-up run (same switch, run time, number
-- and digest). The run (lib/withdrawals/run.ts) asks the case's
-- coordinator through 429's case_followup_record (one check per case and
-- day, idempotent; merged with the idle questions when a case is due for
-- both), and the notifier WhatsApps it as any other question. The
-- question is asked again on schedule, answered or not;
-- case_coordinator_reminder_sweep then supersedes the older open one of
-- the same kind, so the coordinator has one open question per case and
-- kind, every open one whose person is no longer the case's coordinator
-- (changed or removed), and every open one whose case is no longer in
-- that state (submitted, closed, status changed, a live withdrawal, the
-- reminders switched off). The sweep runs only inside the daily run,
-- which runs only while the follow-up is on: with the follow-up off, open
-- reminders stay as they are until it is on again.
--
-- The coordinator is asked only when they are a live member of the
-- workspace who can read the case (the rule 429's case_followup_record
-- applies to every person it asks); otherwise the due row names nobody
-- and the digest flags the case 'no coordinator named'.
--
-- New here:
--   * case_agent_questions.purpose gains 'not_submitted' and
--     'bank_feedback' (the CHECK restated).
--   * case_followup_settings gains coordinator_reminders (on by default:
--     it acts only when the follow-up itself is switched on),
--     submit_statuses, bank_statuses (status keys, 1-30 of 1-64
--     characters each) and bank_every_days (1-30).
--   * private.ccr_kind(status, submit list, bank list): the one rule.
--   * case_coordinator_reminders_due(account, today): the cases to ask
--     today, with the kind, the coordinator and the days in that state.
--   * case_coordinator_reminder_sweep(account, today): supersedes as above.
--   * case_coordinator_reminder_settings_set(actor, account, on, submit
--     list, bank list, every): owner/admin; 429's
--     case_followup_settings_get returns the new columns as they are.
--
-- Nothing of 429 is restated except the purpose CHECK, so re-running 429
-- does not undo this file (429 creates its tables only if missing). The
-- lists are mirrored in src/lib/withdrawals/questions.ts
-- (QUESTION_PURPOSES, DEFAULT_SUBMIT_STATUSES, DEFAULT_BANK_STATUSES,
-- BANK_EVERY_DAYS_DEFAULT), pinned by questions.test.ts.
-- supabase/ci/verify-case-coordinator-reminders.sql.
-- ============================================================

-- ------------------------------------------------------------
-- The purposes.
-- ------------------------------------------------------------
ALTER TABLE public.case_agent_questions DROP CONSTRAINT IF EXISTS case_agent_questions_purpose_check;
ALTER TABLE public.case_agent_questions ADD CONSTRAINT case_agent_questions_purpose_check
  CHECK (purpose IN ('withdrawal_interview', 'withdrawal_feedback',
                     'daily_followup', 'no_contact', 'abroad_return', 'not_submitted', 'bank_feedback'));

-- The due query and the sweep read the reminders by case.
CREATE INDEX IF NOT EXISTS case_agent_questions_reminder_idx
  ON public.case_agent_questions (case_id, purpose, created_at)
  WHERE purpose IN ('not_submitted', 'bank_feedback');

-- ------------------------------------------------------------
-- Settings.
-- ------------------------------------------------------------
ALTER TABLE public.case_followup_settings
  ADD COLUMN IF NOT EXISTS coordinator_reminders boolean NOT NULL DEFAULT true;
ALTER TABLE public.case_followup_settings
  ADD COLUMN IF NOT EXISTS submit_statuses text[] NOT NULL
    DEFAULT ARRAY['TO SUBMIT']::text[];
ALTER TABLE public.case_followup_settings
  ADD COLUMN IF NOT EXISTS bank_statuses text[] NOT NULL
    DEFAULT ARRAY['BANK FULFILLMENT', 'BANK FULFILMENT']::text[];
ALTER TABLE public.case_followup_settings
  ADD COLUMN IF NOT EXISTS bank_every_days integer NOT NULL DEFAULT 3;
ALTER TABLE public.case_followup_settings DROP CONSTRAINT IF EXISTS case_followup_settings_reminder_lists_check;
ALTER TABLE public.case_followup_settings ADD CONSTRAINT case_followup_settings_reminder_lists_check
  CHECK (cardinality(submit_statuses) BETWEEN 1 AND 30 AND cardinality(bank_statuses) BETWEEN 1 AND 30
         AND bank_every_days BETWEEN 1 AND 30);

CREATE SCHEMA IF NOT EXISTS private;

-- The one rule: which reminder a status calls for, or NULL.
CREATE OR REPLACE FUNCTION private.ccr_kind(p_status text, p_submit text[], p_bank text[])
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE
           WHEN p_status IS NULL THEN NULL
           WHEN public.case_status_key(p_status) = ANY (coalesce(p_submit, '{}'::text[])) THEN 'not_submitted'
           WHEN public.case_status_key(p_status) = ANY (coalesce(p_bank, '{}'::text[])) THEN 'bank_feedback'
         END
$$;
REVOKE ALL ON FUNCTION private.ccr_kind(text, text[], text[]) FROM PUBLIC, anon, authenticated, service_role;

-- The open cases of p_account in a reminder state, whether or not they are
-- due today (the sweep needs them all). since_day = the Dubai day the
-- status arrived; last_asked_day = the Dubai day of the case's newest
-- question of that kind, or NULL.
CREATE OR REPLACE FUNCTION private.ccr_cases(p_account uuid)
RETURNS TABLE (case_id uuid, kind text, coordinator_id uuid, submission_ref text, bank_code text,
               submission_status text, since_day date, last_asked_day date, every_days integer)
LANGUAGE sql STABLE SET search_path = '' AS $$
  SELECT x.id, x.kind, x.coordinator_id, x.submission_ref, x.bank_code, x.submission_status,
         x.since_day,
         (SELECT max((q.created_at AT TIME ZONE 'Asia/Dubai')::date)
            FROM public.case_agent_questions q
           WHERE q.case_id = x.id AND q.purpose = x.kind),
         x.every_days
    FROM (
      SELECT c.id, c.coordinator_id, g.submission_ref, c.bank_code, g.submission_status,
             private.ccr_kind(g.submission_status, s.submit_statuses, s.bank_statuses) AS kind,
             (coalesce(g.submission_status_at, g.created_at) AT TIME ZONE 'Asia/Dubai')::date AS since_day,
             s.bank_every_days AS every_days
        FROM public.case_followup_settings s
        JOIN public.cases c ON c.account_id = s.account_id
        JOIN public.submission_groups g ON g.id = c.group_id
       WHERE s.account_id = p_account AND s.coordinator_reminders
         AND c.closed_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM public.case_withdrawal_requests r WHERE r.case_id = c.id
                          AND r.state IN ('interview', 'feedback', 'awaiting_leader', 'approved', 'submitted'))
    ) x
   WHERE x.kind IS NOT NULL
$$;
REVOKE ALL ON FUNCTION private.ccr_cases(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- ------------------------------------------------------------
-- The run's side (service role only).
-- ------------------------------------------------------------

-- The cases whose coordinator is to be asked on p_today, oldest first:
-- every not_submitted case; a bank_feedback case once every_days have
-- passed since the later of since_day and last_asked_day. coordinator_id
-- is NULL when the case names nobody, or names someone
-- case_followup_record would not ask (not a live member of p_account, or
-- unable to read the case: 429's rule, restated here): nobody to ask, the
-- digest still counts it. days = Dubai days since the status arrived.
CREATE OR REPLACE FUNCTION public.case_coordinator_reminders_due(p_account uuid, p_today date)
RETURNS TABLE (case_id uuid, kind text, coordinator_id uuid, submission_ref text, bank_code text,
               submission_status text, days integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT r.case_id, r.kind,
         CASE WHEN EXISTS (SELECT 1 FROM public.profiles p WHERE p.user_id = r.coordinator_id
                             AND p.account_id = p_account AND p.deactivated_at IS NULL)
                   AND coalesce(public.case_can_read(r.case_id, r.coordinator_id), false)
              THEN r.coordinator_id END,
         r.submission_ref, r.bank_code, r.submission_status,
         greatest(p_today - r.since_day, 0)::integer
    FROM private.ccr_cases(p_account) r
   WHERE r.kind = 'not_submitted'
      OR p_today - greatest(r.since_day, coalesce(r.last_asked_day, r.since_day)) >= r.every_days
   ORDER BY r.since_day, r.case_id
   LIMIT 2000
$$;

-- After the day's questions are recorded: an open reminder question is
-- superseded when the same person has a newer one of the same kind on the
-- case, when its person is no longer the case's coordinator (the case
-- names someone else or nobody), or when its case is no longer in that
-- kind's state. Returns how many were superseded.
CREATE OR REPLACE FUNCTION public.case_coordinator_reminder_sweep(p_account uuid)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_n integer;
BEGIN
  WITH live AS MATERIALIZED (
    SELECT r.case_id, r.kind FROM private.ccr_cases(p_account) r
  ), stale AS (
    SELECT q.id
      FROM public.case_agent_questions q
     WHERE q.account_id = p_account AND q.purpose IN ('not_submitted', 'bank_feedback')
       AND q.answered_at IS NULL AND q.superseded_at IS NULL
       AND (NOT EXISTS (SELECT 1 FROM live l WHERE l.case_id = q.case_id AND l.kind = q.purpose)
            OR NOT EXISTS (SELECT 1 FROM public.cases c
                            WHERE c.id = q.case_id AND c.coordinator_id = q.asked_user)
            OR EXISTS (SELECT 1 FROM public.case_agent_questions n
                        WHERE n.case_id = q.case_id AND n.purpose = q.purpose
                          AND n.asked_user = q.asked_user AND n.superseded_at IS NULL
                          AND n.created_at > q.created_at))
     FOR UPDATE OF q SKIP LOCKED
  )
  UPDATE public.case_agent_questions q SET superseded_at = now()
    FROM stale WHERE q.id = stale.id;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END $$;

-- A status list as stored: keys (case_status_key), blanks and repeats
-- dropped, first order kept. NULL when not 1-30 keys of 1-64 characters.
CREATE OR REPLACE FUNCTION private.ccr_status_list(p text[])
RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT CASE WHEN count(*) BETWEEN 1 AND 30 AND coalesce(max(char_length(t.k)), 0) <= 64
              THEN array_agg(t.k ORDER BY t.first_at) END
    FROM (SELECT public.case_status_key(u.x) AS k, min(u.o) AS first_at
            FROM unnest(coalesce(p, '{}'::text[])) WITH ORDINALITY AS u(x, o)
           WHERE u.x IS NOT NULL AND u.x !~ '^[[:space:]]*$'
           GROUP BY 1) t
$$;
REVOKE ALL ON FUNCTION private.ccr_status_list(text[]) FROM PUBLIC, anon, authenticated, service_role;

-- Owner/admin of the account: the switch, the two lists and the bank
-- interval. The row is created (follow-up still off) if missing.
CREATE OR REPLACE FUNCTION public.case_coordinator_reminder_settings_set(
  p_actor uuid, p_account uuid, p_enabled boolean, p_submit text[], p_bank text[], p_every integer)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_submit text[] := private.ccr_status_list(p_submit);
  v_bank   text[] := private.ccr_status_list(p_bank);
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.user_id = p_actor AND p.account_id = p_account
                    AND p.deactivated_at IS NULL AND p.account_role IN ('owner', 'admin')) THEN
    PERFORM private.cwa_refuse('NOT_ALLOWED');
  END IF;
  IF v_submit IS NULL OR v_bank IS NULL THEN
    PERFORM private.cwa_refuse('INVALID', 'each status list: 1-30 statuses of 1-64 characters');
  END IF;
  IF p_every IS NULL OR p_every NOT BETWEEN 1 AND 30 THEN
    PERFORM private.cwa_refuse('INVALID', 'bank feedback every 1-30 days');
  END IF;
  INSERT INTO public.case_followup_settings AS s
         (account_id, coordinator_reminders, submit_statuses, bank_statuses, bank_every_days, updated_by, updated_at)
  VALUES (p_account, coalesce(p_enabled, true), v_submit, v_bank, p_every, p_actor, now())
  ON CONFLICT (account_id) DO UPDATE
     SET coordinator_reminders = EXCLUDED.coordinator_reminders,
         submit_statuses = EXCLUDED.submit_statuses, bank_statuses = EXCLUDED.bank_statuses,
         bank_every_days = EXCLUDED.bank_every_days,
         updated_by = p_actor, updated_at = now();
END $$;

REVOKE ALL ON FUNCTION
  public.case_coordinator_reminders_due(uuid, date),
  public.case_coordinator_reminder_sweep(uuid),
  public.case_coordinator_reminder_settings_set(uuid, uuid, boolean, text[], text[], integer)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.case_coordinator_reminders_due(uuid, date),
  public.case_coordinator_reminder_sweep(uuid),
  public.case_coordinator_reminder_settings_set(uuid, uuid, boolean, text[], text[], integer)
TO service_role;
