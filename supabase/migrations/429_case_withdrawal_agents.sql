-- ============================================================
-- 429_case_withdrawal_agents.sql — customer withdrawals need an approval
-- in the CRM before Compass may record them, and a daily 9 o'clock follow-up
-- agent chases every open case that has not moved for 7 days
-- (Bhoopal, 2026-12-12; docs/agents/case-withdrawals.md, docs/case-withdrawals.md).
--
-- WITHDRAWAL (one live request per case):
--   interview        the coordinator asked; the interview agent reads the
--                    coordinator's chat with the customer and puts
--                    questions to the coordinator
--   feedback         the feedback agent asks the RO (the case's agent) and
--                    the agent's team leader
--   awaiting_leader  every question answered; the team leader decides
--   approved / rejected
--   submitted        the coordinator pressed Submit in the CRM
--   applied          Compass recorded Customer Withdrawn (taamul-connect
--                    pulls submitted requests through the v1 API and acks)
--   cancelled
-- Agency withdrawals are not covered (Compass decides those alone).
--
-- FOLLOW-UP (one check per case per day): an open case whose last stage
-- change (or opening) is idle_days or more old gets a check: what contact
-- the CRM can see (an answered call, else a message from us, else none),
-- questions to the RO and the team leader, a "no contact" question to the
-- RO when there was none, a recording to verify by the team leader when
-- there was a call. "Customer abroad": the RO or leader gives the expected
-- return day; the case is not chased until then and is chased that day.
--
-- Tables are FORCE RLS with no client grant: every read and write is one of
-- the SECURITY DEFINER functions below, granted to service_role only, which
-- take the acting person (p_actor) and check case_role / case_can_read as
-- the API routes check the case's account first (TENANCY, lib/cases/http.ts).
-- Refusals: HINT = the code (lib/withdrawals/http.ts maps them).
-- Re-runnable (IF NOT EXISTS / OR REPLACE). Apply as a superuser or
-- BYPASSRLS role (the functions read RLS-forced case tables, as 225).
-- ============================================================

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '429 must be applied by a superuser or BYPASSRLS role';
  END IF;
END $$;

-- Usage mode 'case_withdrawal' (the interview agent's model call): added
-- to the list ai_usage_log_mode_check has now, only while it is missing
-- (as 290; never a restated list, so a re-run cannot narrow a later
-- file's). LogAiUsageArgs.mode and the usage route's byMode change with it.
DO $$
DECLARE
  v_def text := (SELECT pg_get_constraintdef(oid) FROM pg_constraint
                  WHERE conrelid = 'public.ai_usage_log'::regclass
                    AND conname = 'ai_usage_log_mode_check');
  v_modes text;
BEGIN
  IF v_def IS NULL THEN
    RAISE EXCEPTION '429: ai_usage_log_mode_check is missing; look at it first';
  END IF;
  IF v_def LIKE '%''case_withdrawal''%' THEN
    RETURN;
  END IF;
  SELECT string_agg(quote_literal(x.mode), ', ' ORDER BY x.n) INTO v_modes
    FROM (SELECT m[1] AS mode, n
            FROM regexp_matches(v_def, '''([^'']+)''', 'g') WITH ORDINALITY AS r(m, n)
          UNION ALL SELECT 'case_withdrawal', 1000000) x;
  EXECUTE format('ALTER TABLE public.ai_usage_log
    DROP CONSTRAINT ai_usage_log_mode_check,
    ADD CONSTRAINT ai_usage_log_mode_check CHECK (mode IN (%s)) NOT VALID', v_modes);
END $$;
ALTER TABLE public.ai_usage_log VALIDATE CONSTRAINT ai_usage_log_mode_check;

CREATE TABLE IF NOT EXISTS public.case_withdrawal_requests (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id     uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  case_id        uuid NOT NULL,
  state          text NOT NULL DEFAULT 'interview'
                 CHECK (state IN ('interview', 'feedback', 'awaiting_leader', 'approved', 'rejected',
                                  'submitted', 'applied', 'cancelled')),
  reason         text NOT NULL CHECK (char_length(reason) BETWEEN 10 AND 1000),
  requested_by   uuid NOT NULL REFERENCES auth.users(id),
  requested_at   timestamptz NOT NULL DEFAULT now(),
  decided_by     uuid NULL REFERENCES auth.users(id),
  decided_at     timestamptz NULL,
  decision_note  text NULL CHECK (decision_note IS NULL OR char_length(decision_note) <= 1000),
  submitted_by   uuid NULL REFERENCES auth.users(id),
  submitted_at   timestamptz NULL,
  applied_at     timestamptz NULL,
  sync_error     text NULL CHECK (sync_error IS NULL OR char_length(sync_error) <= 300),
  agent_error    text NULL CHECK (agent_error IS NULL OR char_length(agent_error) <= 300),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT case_withdrawal_requests_case_fkey FOREIGN KEY (case_id, account_id)
    REFERENCES public.cases (id, account_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS case_withdrawal_requests_one_live
  ON public.case_withdrawal_requests (case_id)
  WHERE state IN ('interview', 'feedback', 'awaiting_leader', 'approved', 'submitted');
CREATE INDEX IF NOT EXISTS case_withdrawal_requests_work_idx
  ON public.case_withdrawal_requests (state, updated_at)
  WHERE state IN ('interview', 'feedback', 'submitted');

CREATE TABLE IF NOT EXISTS public.case_followup_checks (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id         uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  case_id            uuid NOT NULL,
  check_date         date NOT NULL,
  idle_days          integer NOT NULL CHECK (idle_days >= 0),
  contact_kind       text NOT NULL CHECK (contact_kind IN ('call', 'chat', 'none')),
  call_id            uuid NULL,
  recording_state    text NOT NULL DEFAULT 'not_needed'
                     CHECK (recording_state IN ('not_needed', 'pending', 'verified', 'not_verified')),
  verified_by        uuid NULL REFERENCES auth.users(id),
  verified_at        timestamptz NULL,
  verify_note        text NULL CHECK (verify_note IS NULL OR char_length(verify_note) <= 1000),
  customer_abroad    boolean NOT NULL DEFAULT false,
  expected_return_on date NULL,
  abroad_by          uuid NULL REFERENCES auth.users(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT case_followup_checks_case_fkey FOREIGN KEY (case_id, account_id)
    REFERENCES public.cases (id, account_id) ON DELETE CASCADE,
  CONSTRAINT case_followup_checks_once UNIQUE (case_id, check_date),
  CONSTRAINT case_followup_checks_abroad CHECK (customer_abroad = (expected_return_on IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS case_followup_checks_return_idx
  ON public.case_followup_checks (account_id, expected_return_on) WHERE expected_return_on IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.case_agent_questions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  case_id       uuid NOT NULL,
  request_id    uuid NULL REFERENCES public.case_withdrawal_requests(id) ON DELETE CASCADE,
  check_id      uuid NULL REFERENCES public.case_followup_checks(id) ON DELETE CASCADE,
  purpose       text NOT NULL CHECK (purpose IN ('withdrawal_interview', 'withdrawal_feedback',
                                                 'daily_followup', 'no_contact', 'abroad_return')),
  asked_user    uuid NOT NULL REFERENCES auth.users(id),
  asked_role    text NOT NULL CHECK (asked_role IN ('coordinator', 'agent', 'team_lead')),
  question      text NOT NULL CHECK (char_length(question) BETWEEN 5 AND 1000),
  answer        text NULL CHECK (answer IS NULL OR char_length(answer) BETWEEN 2 AND 2000),
  answered_at   timestamptz NULL,
  notified_at   timestamptz NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT case_agent_questions_case_fkey FOREIGN KEY (case_id, account_id)
    REFERENCES public.cases (id, account_id) ON DELETE CASCADE,
  CONSTRAINT case_agent_questions_parent CHECK ((request_id IS NULL) <> (check_id IS NULL)),
  CONSTRAINT case_agent_questions_answered CHECK ((answer IS NULL) = (answered_at IS NULL))
);
CREATE INDEX IF NOT EXISTS case_agent_questions_open_idx
  ON public.case_agent_questions (account_id, asked_user) WHERE answered_at IS NULL;
CREATE INDEX IF NOT EXISTS case_agent_questions_request_idx ON public.case_agent_questions (request_id);
CREATE INDEX IF NOT EXISTS case_agent_questions_notify_idx
  ON public.case_agent_questions (created_at) WHERE notified_at IS NULL;
-- Sends that did not go out (gateway down, number refused): the notifier
-- gives the claim back and counts it; the claim skips a question after 5.
ALTER TABLE public.case_agent_questions
  ADD COLUMN IF NOT EXISTS notify_attempts integer NOT NULL DEFAULT 0;
-- A feedback question whose person can no longer read the case (moved off
-- it, or deactivated) is superseded by case_withdrawal_agent_work and put
-- to the case's current RO or team leader instead. An OPEN question is
-- one neither answered nor superseded, everywhere in this file.
ALTER TABLE public.case_agent_questions
  ADD COLUMN IF NOT EXISTS superseded_at timestamptz NULL;

-- Per workspace; off until an owner/admin switches it on.
CREATE TABLE IF NOT EXISTS public.case_followup_settings (
  account_id      uuid PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  enabled         boolean NOT NULL DEFAULT false,
  run_at          time NOT NULL DEFAULT '09:00',
  idle_days       integer NOT NULL DEFAULT 7 CHECK (idle_days BETWEEN 1 AND 60),
  channel_id      uuid NULL,       -- the number staff WhatsApps go out on (as staff alerts)
  digest_user_id  uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  last_run_on     date NULL,
  updated_by      uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
-- The daily run's lease: set by case_followup_claim_runs, cleared by
-- case_followup_finish_run (which also sets last_run_on). A claim older
-- than 30 minutes is taken as a crashed run and may be claimed again.
ALTER TABLE public.case_followup_settings ADD COLUMN IF NOT EXISTS claimed_at timestamptz NULL;

ALTER TABLE public.case_withdrawal_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.case_withdrawal_requests FORCE ROW LEVEL SECURITY;
ALTER TABLE public.case_followup_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.case_followup_checks FORCE ROW LEVEL SECURITY;
ALTER TABLE public.case_agent_questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.case_agent_questions FORCE ROW LEVEL SECURITY;
ALTER TABLE public.case_followup_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.case_followup_settings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.case_withdrawal_requests, public.case_followup_checks,
  public.case_agent_questions, public.case_followup_settings
  FROM PUBLIC, anon, authenticated, service_role;

-- ------------------------------------------------------------
-- Helpers (schema private: no client may call them).
-- ------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS private;

-- The team leader of the case's agent (first team, by name, whose leader
-- is a live member of the account: a deactivated leader is never asked),
-- or NULL.
CREATE OR REPLACE FUNCTION private.cwa_leader_of(p_account uuid, p_agent uuid)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT t.leader_user_id
    FROM public.team_members m JOIN public.teams t ON t.id = m.team_id
    JOIN public.profiles lp ON lp.user_id = t.leader_user_id AND lp.account_id = p_account
                           AND lp.deactivated_at IS NULL
   WHERE m.account_id = p_account AND t.account_id = p_account
     AND m.user_id = p_agent AND t.leader_user_id IS NOT NULL AND t.leader_user_id <> p_agent
   ORDER BY t.name LIMIT 1
$$;

CREATE OR REPLACE FUNCTION private.cwa_refuse(p_code text, p_detail text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '%: %', p_code, coalesce(p_detail, p_code) USING ERRCODE = 'check_violation', HINT = p_code;
END $$;

-- Workspaces with the follow-up switched on (the notifier's list).
CREATE OR REPLACE FUNCTION public.case_followup_enabled_accounts()
RETURNS TABLE (account_id uuid, channel_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT s.account_id, s.channel_id FROM public.case_followup_settings s WHERE s.enabled
$$;

-- One member's name and WhatsApp number (414), for the digest.
CREATE OR REPLACE FUNCTION public.case_followup_person(p_account uuid, p_user uuid)
RETURNS TABLE (full_name text, phone text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT p.full_name, w.phone
    FROM public.profiles p
    LEFT JOIN public.member_whatsapp_numbers w ON w.account_id = p.account_id AND w.user_id = p.user_id
   WHERE p.account_id = p_account AND p.user_id = p_user AND p.deactivated_at IS NULL
$$;

-- The account a request, question or check belongs to (route tenancy
-- check before any person-facing call: case_role ignores the active workspace).
CREATE OR REPLACE FUNCTION public.case_withdrawal_account(p_kind text, p_id uuid)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT CASE p_kind
           WHEN 'request' THEN (SELECT r.account_id FROM public.case_withdrawal_requests r WHERE r.id = p_id)
           WHEN 'question' THEN (SELECT q.account_id FROM public.case_agent_questions q WHERE q.id = p_id)
           WHEN 'check' THEN (SELECT f.account_id FROM public.case_followup_checks f WHERE f.id = p_id)
         END
$$;

REVOKE ALL ON FUNCTION private.cwa_leader_of(uuid, uuid), private.cwa_refuse(text, text) FROM PUBLIC, anon, authenticated;

-- ------------------------------------------------------------
-- People-facing (called by API routes with the caller as p_actor).
-- ------------------------------------------------------------

-- The coordinator (or an admin) asks to withdraw an open case.
CREATE OR REPLACE FUNCTION public.case_withdrawal_open(p_actor uuid, p_case uuid, p_reason text)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  c public.cases%ROWTYPE;
  v_role text;
  v_id uuid;
BEGIN
  IF NOT coalesce(public.case_can_read(p_case, p_actor), false) THEN
    RAISE EXCEPTION 'case % not found', p_case USING ERRCODE = 'no_data_found', HINT = 'CASE_NOT_FOUND';
  END IF;
  v_role := public.case_role(p_case, p_actor);
  IF v_role NOT IN ('coordinator', 'admin', 'super_admin') THEN
    PERFORM private.cwa_refuse('NOT_ALLOWED', 'only the coordinator or an admin asks for a withdrawal');
  END IF;
  SELECT * INTO c FROM public.cases x WHERE x.id = p_case FOR NO KEY UPDATE;
  IF c.closed_at IS NOT NULL THEN PERFORM private.cwa_refuse('CASE_CLOSED'); END IF;
  IF p_reason IS NULL OR char_length(btrim(p_reason)) NOT BETWEEN 10 AND 1000 THEN
    PERFORM private.cwa_refuse('REASON_LENGTH', 'the reason must be 10 to 1000 characters');
  END IF;
  IF EXISTS (SELECT 1 FROM public.case_withdrawal_requests r WHERE r.case_id = p_case
              AND r.state IN ('interview', 'feedback', 'awaiting_leader', 'approved', 'submitted')) THEN
    PERFORM private.cwa_refuse('ALREADY_OPEN', 'a withdrawal request is already open for this case');
  END IF;
  INSERT INTO public.case_withdrawal_requests (account_id, case_id, reason, requested_by)
  VALUES (c.account_id, p_case, btrim(p_reason), p_actor) RETURNING id INTO v_id;
  RETURN v_id;
END $$;

-- The case's latest request with its questions (and who answers), for any reader of the case.
CREATE OR REPLACE FUNCTION public.case_withdrawal_get(p_actor uuid, p_case uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  r public.case_withdrawal_requests%ROWTYPE;
BEGIN
  IF NOT coalesce(public.case_can_read(p_case, p_actor), false) THEN
    RAISE EXCEPTION 'case % not found', p_case USING ERRCODE = 'no_data_found', HINT = 'CASE_NOT_FOUND';
  END IF;
  SELECT * INTO r FROM public.case_withdrawal_requests x WHERE x.case_id = p_case
   ORDER BY x.requested_at DESC LIMIT 1;
  RETURN jsonb_build_object(
    'role', public.case_role(p_case, p_actor),
    'request', CASE WHEN r.id IS NULL THEN NULL ELSE to_jsonb(r) END,
    'questions', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'id', q.id, 'purpose', q.purpose, 'asked_role', q.asked_role,
               'asked_user', q.asked_user, 'asked_name', p.full_name,
               'question', q.question, 'answer', q.answer, 'answered_at', q.answered_at,
               'superseded_at', q.superseded_at, 'created_at', q.created_at) ORDER BY q.created_at)
        FROM public.case_agent_questions q
        LEFT JOIN public.profiles p ON p.user_id = q.asked_user AND p.account_id = q.account_id
       WHERE q.request_id = r.id), '[]'::jsonb),
    'followups', coalesce((
      SELECT jsonb_agg(to_jsonb(f) ORDER BY f.check_date DESC)
        FROM (SELECT * FROM public.case_followup_checks f WHERE f.case_id = p_case
               ORDER BY f.check_date DESC LIMIT 14) f), '[]'::jsonb));
END $$;

-- Every open question put to the caller in their active workspace.
CREATE OR REPLACE FUNCTION public.case_my_questions(p_actor uuid, p_account uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'id', q.id, 'case_id', q.case_id, 'purpose', q.purpose, 'asked_role', q.asked_role,
           'question', q.question, 'created_at', q.created_at,
           'check_id', q.check_id, 'request_id', q.request_id,
           'submission_ref', g.submission_ref, 'bank_code', c.bank_code,
           'recording_pending', f.recording_state = 'pending', 'call_id', f.call_id)
         ORDER BY q.created_at), '[]'::jsonb)
    FROM public.case_agent_questions q
    JOIN public.cases c ON c.id = q.case_id
    LEFT JOIN public.submission_groups g ON g.id = c.group_id
    LEFT JOIN public.case_followup_checks f ON f.id = q.check_id
   WHERE q.account_id = p_account AND q.asked_user = p_actor
     AND q.answered_at IS NULL AND q.superseded_at IS NULL
     AND coalesce(public.case_can_read(q.case_id, p_actor), false)
$$;

-- The person a question was put to answers it (once). Answering the last
-- open question of a stage moves the request on (interview -> feedback is
-- the agent's job: it must first write the feedback questions).
CREATE OR REPLACE FUNCTION public.case_question_answer(p_actor uuid, p_question uuid, p_answer text)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  q public.case_agent_questions%ROWTYPE;
  r public.case_withdrawal_requests%ROWTYPE;
BEGIN
  SELECT * INTO q FROM public.case_agent_questions x WHERE x.id = p_question FOR UPDATE;
  -- Asked, still able to read the case (someone taken off it cannot
  -- answer) and not superseded (put to someone else since).
  IF q.id IS NULL OR q.asked_user <> p_actor OR q.superseded_at IS NOT NULL
     OR NOT coalesce(public.case_can_read(q.case_id, p_actor), false) THEN
    RAISE EXCEPTION 'question % not found', p_question USING ERRCODE = 'no_data_found', HINT = 'QUESTION_NOT_FOUND';
  END IF;
  IF q.answered_at IS NOT NULL THEN PERFORM private.cwa_refuse('ALREADY_ANSWERED'); END IF;
  IF p_answer IS NULL OR char_length(btrim(p_answer)) NOT BETWEEN 2 AND 2000 THEN
    PERFORM private.cwa_refuse('ANSWER_LENGTH', 'the answer must be 2 to 2000 characters');
  END IF;
  IF q.request_id IS NOT NULL THEN
    SELECT * INTO r FROM public.case_withdrawal_requests x WHERE x.id = q.request_id FOR UPDATE;
    IF r.state NOT IN ('interview', 'feedback') THEN PERFORM private.cwa_refuse('REQUEST_MOVED_ON'); END IF;
  END IF;
  UPDATE public.case_agent_questions x SET answer = btrim(p_answer), answered_at = now() WHERE x.id = q.id;
  IF r.id IS NOT NULL AND r.state = 'feedback' AND NOT EXISTS (
       SELECT 1 FROM public.case_agent_questions y WHERE y.request_id = r.id
          AND y.answered_at IS NULL AND y.superseded_at IS NULL) THEN
    UPDATE public.case_withdrawal_requests x SET state = 'awaiting_leader', updated_at = now() WHERE x.id = r.id;
  END IF;
END $$;

-- The team leader of the case's agent (or an admin) approves or rejects.
-- Never the person who asked for the withdrawal, nor the case's own RO
-- (agent) or coordinator, whatever their role.
CREATE OR REPLACE FUNCTION public.case_withdrawal_decide(p_actor uuid, p_request uuid, p_approve boolean, p_note text)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  r public.case_withdrawal_requests%ROWTYPE;
  v_role text;
BEGIN
  SELECT * INTO r FROM public.case_withdrawal_requests x WHERE x.id = p_request FOR UPDATE;
  IF r.id IS NULL OR NOT coalesce(public.case_can_read(r.case_id, p_actor), false) THEN
    RAISE EXCEPTION 'request % not found', p_request USING ERRCODE = 'no_data_found', HINT = 'REQUEST_NOT_FOUND';
  END IF;
  v_role := public.case_role(r.case_id, p_actor);
  IF v_role NOT IN ('team_lead', 'admin', 'super_admin') THEN
    PERFORM private.cwa_refuse('NOT_ALLOWED', 'only the agent''s team leader or an admin decides');
  END IF;
  IF r.requested_by = p_actor THEN PERFORM private.cwa_refuse('SAME_PERSON', 'the person who asked cannot decide'); END IF;
  IF EXISTS (SELECT 1 FROM public.cases c WHERE c.id = r.case_id
              AND p_actor IN (c.agent_id, c.coordinator_id)) THEN
    PERFORM private.cwa_refuse('OWN_CASE', 'the case''s own RO or coordinator cannot decide');
  END IF;
  IF r.state <> 'awaiting_leader' THEN PERFORM private.cwa_refuse('NOT_READY', 'questions are still open'); END IF;
  IF p_approve IS NULL THEN PERFORM private.cwa_refuse('INVALID'); END IF;
  IF NOT p_approve AND char_length(btrim(coalesce(p_note, ''))) < 10 THEN
    PERFORM private.cwa_refuse('NOTE_REQUIRED', 'a rejection needs a note of 10+ characters');
  END IF;
  UPDATE public.case_withdrawal_requests x
     SET state = CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END,
         decided_by = p_actor, decided_at = now(),
         decision_note = nullif(btrim(coalesce(p_note, '')), ''), updated_at = now()
   WHERE x.id = r.id;
  RETURN CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END;
END $$;

-- The coordinator (or an admin) submits an approved request: Compass will
-- record Customer Withdrawn on its next pull.
CREATE OR REPLACE FUNCTION public.case_withdrawal_submit(p_actor uuid, p_request uuid)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  r public.case_withdrawal_requests%ROWTYPE;
  v_role text;
BEGIN
  SELECT * INTO r FROM public.case_withdrawal_requests x WHERE x.id = p_request FOR UPDATE;
  IF r.id IS NULL OR NOT coalesce(public.case_can_read(r.case_id, p_actor), false) THEN
    RAISE EXCEPTION 'request % not found', p_request USING ERRCODE = 'no_data_found', HINT = 'REQUEST_NOT_FOUND';
  END IF;
  v_role := public.case_role(r.case_id, p_actor);
  IF v_role NOT IN ('coordinator', 'admin', 'super_admin') THEN
    PERFORM private.cwa_refuse('NOT_ALLOWED', 'only the coordinator or an admin submits');
  END IF;
  IF r.state <> 'approved' THEN PERFORM private.cwa_refuse('NOT_APPROVED'); END IF;
  IF EXISTS (SELECT 1 FROM public.cases c WHERE c.id = r.case_id AND c.closed_at IS NOT NULL) THEN
    PERFORM private.cwa_refuse('CASE_CLOSED');
  END IF;
  UPDATE public.case_withdrawal_requests x
     SET state = 'submitted', submitted_by = p_actor, submitted_at = now(), updated_at = now()
   WHERE x.id = r.id;
END $$;

-- The asker or an admin cancels a request that has not been submitted.
CREATE OR REPLACE FUNCTION public.case_withdrawal_cancel(p_actor uuid, p_request uuid)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  r public.case_withdrawal_requests%ROWTYPE;
BEGIN
  SELECT * INTO r FROM public.case_withdrawal_requests x WHERE x.id = p_request FOR UPDATE;
  IF r.id IS NULL OR NOT coalesce(public.case_can_read(r.case_id, p_actor), false) THEN
    RAISE EXCEPTION 'request % not found', p_request USING ERRCODE = 'no_data_found', HINT = 'REQUEST_NOT_FOUND';
  END IF;
  IF r.requested_by <> p_actor AND public.case_role(r.case_id, p_actor) NOT IN ('admin', 'super_admin') THEN
    PERFORM private.cwa_refuse('NOT_ALLOWED');
  END IF;
  IF r.state NOT IN ('interview', 'feedback', 'awaiting_leader', 'approved') THEN
    PERFORM private.cwa_refuse('NOT_CANCELLABLE');
  END IF;
  UPDATE public.case_withdrawal_requests x SET state = 'cancelled', updated_at = now() WHERE x.id = r.id;
END $$;

-- "Customer is not in the country": the RO, the team leader or an admin
-- gives the expected return day (today .. +365). The case is not chased
-- before it and is chased on it.
CREATE OR REPLACE FUNCTION public.case_followup_report_abroad(p_actor uuid, p_check uuid, p_return_on date)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  f public.case_followup_checks%ROWTYPE;
  v_role text;
  v_today date := (now() AT TIME ZONE 'Asia/Dubai')::date;
BEGIN
  SELECT * INTO f FROM public.case_followup_checks x WHERE x.id = p_check FOR UPDATE;
  IF f.id IS NULL OR NOT coalesce(public.case_can_read(f.case_id, p_actor), false) THEN
    RAISE EXCEPTION 'check % not found', p_check USING ERRCODE = 'no_data_found', HINT = 'CHECK_NOT_FOUND';
  END IF;
  v_role := public.case_role(f.case_id, p_actor);
  IF v_role NOT IN ('agent', 'team_lead', 'admin', 'super_admin') THEN PERFORM private.cwa_refuse('NOT_ALLOWED'); END IF;
  IF p_return_on IS NULL OR p_return_on < v_today OR p_return_on > v_today + 365 THEN
    PERFORM private.cwa_refuse('RETURN_DATE_INVALID', 'the return date must be today or within a year');
  END IF;
  UPDATE public.case_followup_checks x
     SET customer_abroad = true, expected_return_on = p_return_on, abroad_by = p_actor
   WHERE x.id = f.id;
END $$;

-- The team leader (or an admin) listened to the call recording.
CREATE OR REPLACE FUNCTION public.case_followup_verify_call(p_actor uuid, p_check uuid, p_verified boolean, p_note text)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  f public.case_followup_checks%ROWTYPE;
BEGIN
  SELECT * INTO f FROM public.case_followup_checks x WHERE x.id = p_check FOR UPDATE;
  IF f.id IS NULL OR NOT coalesce(public.case_can_read(f.case_id, p_actor), false) THEN
    RAISE EXCEPTION 'check % not found', p_check USING ERRCODE = 'no_data_found', HINT = 'CHECK_NOT_FOUND';
  END IF;
  IF public.case_role(f.case_id, p_actor) NOT IN ('team_lead', 'admin', 'super_admin') THEN
    PERFORM private.cwa_refuse('NOT_ALLOWED', 'only the team leader or an admin verifies a call');
  END IF;
  IF f.recording_state <> 'pending' THEN PERFORM private.cwa_refuse('NOTHING_TO_VERIFY'); END IF;
  IF p_verified IS NULL THEN PERFORM private.cwa_refuse('INVALID'); END IF;
  IF NOT p_verified AND char_length(btrim(coalesce(p_note, ''))) < 10 THEN
    PERFORM private.cwa_refuse('NOTE_REQUIRED', 'say what the recording did not show (10+ characters)');
  END IF;
  UPDATE public.case_followup_checks x
     SET recording_state = CASE WHEN p_verified THEN 'verified' ELSE 'not_verified' END,
         verified_by = p_actor, verified_at = now(), verify_note = nullif(btrim(coalesce(p_note, '')), '')
   WHERE x.id = f.id;
END $$;

-- Settings (owner/admin of the account).
CREATE OR REPLACE FUNCTION public.case_followup_settings_set(
  p_actor uuid, p_account uuid, p_enabled boolean, p_run_at time, p_idle_days integer,
  p_channel uuid, p_digest_user uuid)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.user_id = p_actor AND p.account_id = p_account
                    AND p.deactivated_at IS NULL AND p.account_role IN ('owner', 'admin')) THEN
    PERFORM private.cwa_refuse('NOT_ALLOWED');
  END IF;
  IF p_idle_days IS NULL OR p_idle_days NOT BETWEEN 1 AND 60 THEN PERFORM private.cwa_refuse('INVALID', 'idle days 1-60'); END IF;
  -- The number staff WhatsApps go out on: this workspace's, a company
  -- number (never someone's personal one) and not Meta (staff messages
  -- here are free text; Meta would need an approved template).
  IF p_channel IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.whatsapp_config w WHERE w.id = p_channel
       AND w.account_id = p_account AND NOT coalesce(w.is_personal, false) AND w.provider <> 'meta') THEN
    PERFORM private.cwa_refuse('CHANNEL_NOT_USABLE', 'the number is not a company linked-device number of this workspace');
  END IF;
  IF p_digest_user IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.user_id = p_digest_user
       AND p.account_id = p_account AND p.deactivated_at IS NULL AND p.account_role::text <> 'bank_guest') THEN
    PERFORM private.cwa_refuse('DIGEST_NOT_MEMBER', 'the digest person is not a member of this workspace');
  END IF;
  INSERT INTO public.case_followup_settings AS s (account_id, enabled, run_at, idle_days, channel_id, digest_user_id, updated_by, updated_at)
  VALUES (p_account, coalesce(p_enabled, false), coalesce(p_run_at, '09:00'), p_idle_days, p_channel, p_digest_user, p_actor, now())
  ON CONFLICT (account_id) DO UPDATE
     SET enabled = EXCLUDED.enabled, run_at = EXCLUDED.run_at, idle_days = EXCLUDED.idle_days,
         channel_id = EXCLUDED.channel_id, digest_user_id = EXCLUDED.digest_user_id,
         updated_by = p_actor, updated_at = now();
END $$;

CREATE OR REPLACE FUNCTION public.case_followup_settings_get(p_account uuid)
RETURNS SETOF public.case_followup_settings LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT * FROM public.case_followup_settings s WHERE s.account_id = p_account
$$;

-- ------------------------------------------------------------
-- The agents' side (service role only; actor NULL = the agent).
-- ------------------------------------------------------------

-- Requests the agents still have to work on: interview without questions,
-- interview with every coordinator question answered, feedback without
-- questions.
--
-- First (the cron calls this every minute) the re-ask sweep: a feedback
-- question whose person can no longer read the case or is deactivated is
-- superseded and the same question put to the case's CURRENT RO (agent) or
-- team leader for that role, when there is one, it is someone else, and
-- they are a live member who can read the case. Then a feedback request
-- whose questions are all answered or superseded moves to awaiting_leader
-- (no answer would ever move it). Locks as case_question_answer: the
-- question, then its request; a row another transaction holds is left to
-- the next run (SKIP LOCKED), and each condition is read again under the
-- lock.
CREATE OR REPLACE FUNCTION public.case_withdrawal_agent_work(p_limit integer DEFAULT 20)
RETURNS TABLE (request_id uuid, account_id uuid, case_id uuid, state text, step text,
               reason text, agent_id uuid, coordinator_id uuid, leader_id uuid,
               requested_by uuid, contact_id uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
#variable_conflict use_column
DECLARE
  v_qid uuid;
  v_rid uuid;
  v_q public.case_agent_questions%ROWTYPE;
  v_c public.cases%ROWTYPE;
  v_new uuid;
BEGIN
  FOR v_qid IN
    SELECT x.id FROM public.case_agent_questions x
      JOIN public.case_withdrawal_requests y ON y.id = x.request_id
     WHERE y.state = 'feedback' AND x.purpose = 'withdrawal_feedback'
       AND x.answered_at IS NULL AND x.superseded_at IS NULL
       AND (NOT coalesce(public.case_can_read(x.case_id, x.asked_user), false)
            OR NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.user_id = x.asked_user
                            AND p.account_id = x.account_id AND p.deactivated_at IS NULL))
     ORDER BY x.created_at
     LIMIT 200
  LOOP
    SELECT * INTO v_q FROM public.case_agent_questions x WHERE x.id = v_qid FOR UPDATE SKIP LOCKED;
    CONTINUE WHEN v_q.id IS NULL OR v_q.answered_at IS NOT NULL OR v_q.superseded_at IS NOT NULL;
    PERFORM 1 FROM public.case_withdrawal_requests y
     WHERE y.id = v_q.request_id AND y.state = 'feedback' FOR UPDATE SKIP LOCKED;
    CONTINUE WHEN NOT FOUND;
    CONTINUE WHEN coalesce(public.case_can_read(v_q.case_id, v_q.asked_user), false)
              AND EXISTS (SELECT 1 FROM public.profiles p WHERE p.user_id = v_q.asked_user
                           AND p.account_id = v_q.account_id AND p.deactivated_at IS NULL);
    UPDATE public.case_agent_questions x SET superseded_at = now() WHERE x.id = v_q.id;
    SELECT * INTO v_c FROM public.cases x WHERE x.id = v_q.case_id;
    v_new := CASE v_q.asked_role
               WHEN 'agent' THEN v_c.agent_id
               WHEN 'team_lead' THEN private.cwa_leader_of(v_c.account_id, v_c.agent_id)
             END;
    IF v_new IS NOT NULL AND v_new <> v_q.asked_user
       AND coalesce(public.case_can_read(v_q.case_id, v_new), false)
       AND EXISTS (SELECT 1 FROM public.profiles p WHERE p.user_id = v_new
                    AND p.account_id = v_q.account_id AND p.deactivated_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM public.case_agent_questions o
                        WHERE o.request_id = v_q.request_id AND o.asked_user = v_new
                          AND o.asked_role = v_q.asked_role
                          AND o.answered_at IS NULL AND o.superseded_at IS NULL) THEN
      INSERT INTO public.case_agent_questions (account_id, case_id, request_id, purpose, asked_user, asked_role, question)
      VALUES (v_q.account_id, v_q.case_id, v_q.request_id, v_q.purpose, v_new, v_q.asked_role, v_q.question);
    END IF;
    UPDATE public.case_withdrawal_requests y SET updated_at = now() WHERE y.id = v_q.request_id;
  END LOOP;

  FOR v_rid IN
    SELECT y.id FROM public.case_withdrawal_requests y
     WHERE y.state = 'feedback'
       AND EXISTS (SELECT 1 FROM public.case_agent_questions x
                    WHERE x.request_id = y.id AND x.purpose = 'withdrawal_feedback')
       AND NOT EXISTS (SELECT 1 FROM public.case_agent_questions x
                        WHERE x.request_id = y.id AND x.answered_at IS NULL AND x.superseded_at IS NULL)
     LIMIT 200
  LOOP
    PERFORM 1 FROM public.case_withdrawal_requests y
     WHERE y.id = v_rid AND y.state = 'feedback' FOR UPDATE SKIP LOCKED;
    CONTINUE WHEN NOT FOUND;
    UPDATE public.case_withdrawal_requests y SET state = 'awaiting_leader', updated_at = now()
     WHERE y.id = v_rid AND y.state = 'feedback'
       AND NOT EXISTS (SELECT 1 FROM public.case_agent_questions x
                        WHERE x.request_id = y.id AND x.answered_at IS NULL AND x.superseded_at IS NULL);
  END LOOP;

  RETURN QUERY
  SELECT r.id, r.account_id, r.case_id, r.state,
         CASE
           WHEN r.state = 'interview' AND NOT EXISTS (SELECT 1 FROM public.case_agent_questions q WHERE q.request_id = r.id)
             THEN 'ask_coordinator'
           WHEN r.state = 'interview' THEN 'ask_feedback'
           ELSE 'ask_feedback'
         END,
         r.reason, c.agent_id, c.coordinator_id, private.cwa_leader_of(c.account_id, c.agent_id),
         r.requested_by, g.contact_id
    FROM public.case_withdrawal_requests r
    JOIN public.cases c ON c.id = r.case_id
    LEFT JOIN public.submission_groups g ON g.id = c.group_id
   WHERE (r.state = 'interview'
          AND (NOT EXISTS (SELECT 1 FROM public.case_agent_questions q WHERE q.request_id = r.id)
               OR NOT EXISTS (SELECT 1 FROM public.case_agent_questions q WHERE q.request_id = r.id
                               AND q.answered_at IS NULL AND q.superseded_at IS NULL)))
      OR (r.state = 'feedback' AND NOT EXISTS (SELECT 1 FROM public.case_agent_questions q
                                                WHERE q.request_id = r.id AND q.purpose = 'withdrawal_feedback'))
   ORDER BY r.updated_at
   LIMIT greatest(1, least(coalesce(p_limit, 20), 100));
END $$;

-- The coordinator's recent chat with the case's customer (text only, oldest
-- first, at most 60): messages in the contact's conversations, from the
-- customer or sent by the coordinator. Redacted in TS before any model.
-- Never a personal chat (191: personal_owner_id, or a conversation or
-- message on a whatsapp_config.is_personal number, 190) and never an HR
-- chat, by the rule the sales bot follows (lib/ai/not-sales-chat.ts): any
-- department inbox other than sales (inbox_department, 192), an
-- hr_conversations row (200), or a number that is an HR line (213).
CREATE OR REPLACE FUNCTION public.case_withdrawal_chat(p_request uuid, p_limit integer DEFAULT 60)
RETURNS TABLE (sender text, body text, sent_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT x.sender, x.body, x.sent_at FROM (
    SELECT CASE WHEN m.sender_type = 'customer' THEN 'customer' ELSE 'coordinator' END AS sender,
           left(m.content_text, 1000) AS body, m.created_at AS sent_at
      FROM public.case_withdrawal_requests r
      JOIN public.cases c ON c.id = r.case_id
      JOIN public.submission_groups g ON g.id = c.group_id
      JOIN public.conversations v ON v.contact_id = g.contact_id AND v.account_id = r.account_id
      JOIN public.messages m ON m.conversation_id = v.id
     WHERE r.id = p_request AND m.content_type = 'text' AND m.content_text IS NOT NULL
       AND (m.sender_type = 'customer' OR (m.sender_type = 'agent' AND m.sender_id = c.coordinator_id))
       AND v.personal_owner_id IS NULL
       AND coalesce(v.inbox_department, 'sales') = 'sales'
       AND NOT EXISTS (SELECT 1 FROM public.whatsapp_config w
                        WHERE w.id IN (v.channel_id, v.send_channel_id, m.channel_id) AND w.is_personal)
       AND NOT EXISTS (SELECT 1 FROM public.hr_conversations h WHERE h.conversation_id = v.id)
       AND NOT EXISTS (SELECT 1 FROM public.hr_lines l
                        WHERE l.channel_id IN (v.channel_id, v.send_channel_id, m.channel_id))
     ORDER BY m.created_at DESC
     LIMIT greatest(1, least(coalesce(p_limit, 60), 200))) x
  ORDER BY x.sent_at
$$;

-- Writes the agent's questions for one step and moves the request on.
-- p_questions: [{ "role": "coordinator"|"agent"|"team_lead", "user": uuid, "question": text }]
CREATE OR REPLACE FUNCTION public.case_withdrawal_agent_ask(p_request uuid, p_step text, p_questions jsonb)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  r public.case_withdrawal_requests%ROWTYPE;
  v_purpose text;
  v_n integer;
BEGIN
  SELECT * INTO r FROM public.case_withdrawal_requests x WHERE x.id = p_request FOR UPDATE;
  IF r.id IS NULL THEN PERFORM private.cwa_refuse('REQUEST_NOT_FOUND'); END IF;
  IF p_step = 'ask_coordinator' THEN
    IF r.state <> 'interview' OR EXISTS (SELECT 1 FROM public.case_agent_questions q WHERE q.request_id = r.id) THEN
      RETURN 0;  -- another run did it
    END IF;
    v_purpose := 'withdrawal_interview';
  ELSIF p_step = 'ask_feedback' THEN
    IF r.state NOT IN ('interview', 'feedback')
       OR EXISTS (SELECT 1 FROM public.case_agent_questions q WHERE q.request_id = r.id AND q.purpose = 'withdrawal_feedback')
       OR EXISTS (SELECT 1 FROM public.case_agent_questions q WHERE q.request_id = r.id
                   AND q.answered_at IS NULL AND q.superseded_at IS NULL) THEN
      RETURN 0;
    END IF;
    v_purpose := 'withdrawal_feedback';
  ELSE
    PERFORM private.cwa_refuse('INVALID', 'unknown step');
  END IF;
  INSERT INTO public.case_agent_questions (account_id, case_id, request_id, purpose, asked_user, asked_role, question)
  SELECT r.account_id, r.case_id, r.id, v_purpose, (e->>'user')::uuid, e->>'role', left(btrim(e->>'question'), 1000)
    FROM jsonb_array_elements(coalesce(p_questions, '[]'::jsonb)) e
   WHERE e->>'user' IS NOT NULL AND char_length(btrim(coalesce(e->>'question', ''))) >= 5;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n = 0 THEN PERFORM private.cwa_refuse('NO_QUESTIONS'); END IF;
  UPDATE public.case_withdrawal_requests x
     SET state = 'feedback', updated_at = now(), agent_error = NULL
   WHERE x.id = r.id AND v_purpose = 'withdrawal_feedback';
  UPDATE public.case_withdrawal_requests x SET updated_at = now(), agent_error = NULL
   WHERE x.id = r.id AND v_purpose = 'withdrawal_interview';
  RETURN v_n;
END $$;

CREATE OR REPLACE FUNCTION public.case_withdrawal_agent_error(p_request uuid, p_error text)
RETURNS void LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
  UPDATE public.case_withdrawal_requests x SET agent_error = left(p_error, 300), updated_at = now() WHERE x.id = p_request
$$;

-- The day a workspace's run is for, when it is due at p_local_now (Dubai
-- wall clock), else NULL. Pure, so verify-case-withdrawals.sql can try it
-- at any hour.
CREATE OR REPLACE FUNCTION private.cwa_run_day(p_local_now timestamp, p_run_at time, p_last_run_on date)
RETURNS date LANGUAGE sql IMMUTABLE SET search_path = '' AS $$
  SELECT d.run_day
    FROM (SELECT CASE WHEN p_local_now >= p_local_now::date + p_run_at
                      THEN p_local_now::date ELSE p_local_now::date - 1 END AS run_day) d
   WHERE p_local_now < d.run_day + p_run_at + interval '3 hours'
     AND (p_last_run_on IS NULL OR p_last_run_on < d.run_day)
$$;
REVOKE ALL ON FUNCTION private.cwa_run_day(timestamp, time, date) FROM PUBLIC, anon, authenticated, service_role;

-- Workspaces whose run is due now (Dubai) and not done for its day. The
-- run's day is today once run_at has passed, else yesterday (a 23:00 run
-- may still be running after midnight); due within 3 hours of that day's
-- run_at, compared as Dubai timestamps so a window past midnight works.
-- The claim is a lease (claimed_at): a workspace whose run is under way is
-- skipped for 30 minutes, after which a crashed run is claimed again.
-- case_followup_finish_run marks the day done after the loop;
-- case_followup_record is idempotent per case and day, so a re-run asks
-- nothing twice.
CREATE OR REPLACE FUNCTION public.case_followup_claim_runs()
RETURNS TABLE (account_id uuid, idle_days integer, channel_id uuid, digest_user_id uuid, run_on date)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
  WITH due AS (
    SELECT s.account_id,
           private.cwa_run_day(now() AT TIME ZONE 'Asia/Dubai', s.run_at, s.last_run_on) AS run_day
      FROM public.case_followup_settings s
     WHERE s.enabled
       AND private.cwa_run_day(now() AT TIME ZONE 'Asia/Dubai', s.run_at, s.last_run_on) IS NOT NULL
       AND (s.claimed_at IS NULL OR s.claimed_at < now() - interval '30 minutes')
     FOR UPDATE OF s SKIP LOCKED
  )
  UPDATE public.case_followup_settings s
     SET claimed_at = now()
    FROM due
   WHERE s.account_id = due.account_id
  RETURNING s.account_id, s.idle_days, s.channel_id, s.digest_user_id, due.run_day
$$;

-- The run for p_run_on finished: the day is done and the lease released.
-- True only for the call that marked the day: a run that outlived its
-- lease and was claimed again finishes twice, and run.ts sends the digest
-- only on true (the staff-alert key dedupes on OpenWA alone; Whapi and
-- Meta ignore it), so the digest goes at most once per workspace and day.
CREATE OR REPLACE FUNCTION public.case_followup_finish_run(p_account uuid, p_run_on date)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_last date;
BEGIN
  IF p_run_on IS NULL THEN RETURN false; END IF;
  SELECT s.last_run_on INTO v_last FROM public.case_followup_settings s
   WHERE s.account_id = p_account FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.case_followup_settings s
     SET last_run_on = greatest(coalesce(s.last_run_on, p_run_on), p_run_on), claimed_at = NULL
   WHERE s.account_id = p_account;
  RETURN v_last IS NULL OR v_last < p_run_on;
END $$;

-- Open cases to chase today: idle (no stage change since opening) for
-- p_idle_days or more and not paused by an expected return day in the
-- future; plus every open case whose expected return day is today. Cases
-- with a live withdrawal request are left to that flow.
CREATE OR REPLACE FUNCTION public.case_followup_due(p_account uuid, p_idle_days integer, p_today date)
RETURNS TABLE (case_id uuid, agent_id uuid, coordinator_id uuid, leader_id uuid, contact_id uuid,
               submission_ref text, bank_code text, last_activity timestamptz, idle_days integer,
               returning_today boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  WITH open_cases AS (
    SELECT c.*, g.contact_id AS g_contact, g.submission_ref AS g_ref,
           greatest(c.opened_at, coalesce((SELECT max(h.changed_at) FROM public.case_stage_history h
                                            WHERE h.case_id = c.id), c.opened_at)) AS last_act,
           (SELECT f.expected_return_on FROM public.case_followup_checks f
             WHERE f.case_id = c.id AND f.expected_return_on IS NOT NULL
             ORDER BY f.check_date DESC LIMIT 1) AS return_on
      FROM public.cases c
      LEFT JOIN public.submission_groups g ON g.id = c.group_id
     WHERE c.account_id = p_account AND c.closed_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.case_withdrawal_requests r WHERE r.case_id = c.id
                        AND r.state IN ('interview', 'feedback', 'awaiting_leader', 'approved', 'submitted'))
  )
  SELECT o.id, o.agent_id, o.coordinator_id, private.cwa_leader_of(o.account_id, o.agent_id),
         o.g_contact, o.g_ref, o.bank_code, o.last_act,
         (p_today - (o.last_act AT TIME ZONE 'Asia/Dubai')::date)::integer,
         coalesce(o.return_on = p_today, false)
    FROM open_cases o
   WHERE coalesce(o.return_on = p_today, false)
      OR ((p_today - (o.last_act AT TIME ZONE 'Asia/Dubai')::date) >= p_idle_days
          AND (o.return_on IS NULL OR o.return_on < p_today))
   ORDER BY o.last_act
   LIMIT 2000
$$;

-- What contact the CRM saw with the customer since p_since: an answered
-- call with a held recording (the latest), else a message from us, else none.
CREATE OR REPLACE FUNCTION public.case_followup_contact(p_account uuid, p_contact uuid, p_since timestamptz)
RETURNS TABLE (kind text, call_id uuid, at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT * FROM (
    SELECT 'call'::text, k.id, k.started_at
      FROM public.calls k
     WHERE k.account_id = p_account AND k.contact_id = p_contact AND p_contact IS NOT NULL
       AND k.started_at >= p_since AND k.direction <> 'internal' AND k.status = 'answered'
     ORDER BY k.started_at DESC LIMIT 1) a
  UNION ALL
  SELECT * FROM (
    SELECT 'chat'::text, NULL::uuid, m.created_at
      FROM public.conversations v JOIN public.messages m ON m.conversation_id = v.id
     WHERE v.account_id = p_account AND v.contact_id = p_contact AND p_contact IS NOT NULL
       AND m.created_at >= p_since AND m.sender_type = 'agent'
     ORDER BY m.created_at DESC LIMIT 1) b
  LIMIT 1
$$;

-- Records today's check of one case with its questions (idempotent: an
-- existing check for the day is returned untouched, questions included).
-- p_questions as case_withdrawal_agent_ask, plus "purpose".
CREATE OR REPLACE FUNCTION public.case_followup_record(
  p_account uuid, p_case uuid, p_day date, p_idle integer, p_kind text, p_call uuid, p_questions jsonb)
RETURNS TABLE (check_id uuid, created boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_id uuid;
BEGIN
  -- One recorder per case at a time, so the open-question test below holds.
  PERFORM pg_advisory_xact_lock(hashtext('case_followup_record'), hashtext(p_case::text));
  INSERT INTO public.case_followup_checks (account_id, case_id, check_date, idle_days, contact_kind, call_id, recording_state)
  VALUES (p_account, p_case, p_day, greatest(p_idle, 0), p_kind, p_call,
          CASE WHEN p_kind = 'call' THEN 'pending' ELSE 'not_needed' END)
  ON CONFLICT (case_id, check_date) DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NULL THEN
    SELECT f.id INTO v_id FROM public.case_followup_checks f WHERE f.case_id = p_case AND f.check_date = p_day;
    RETURN QUERY SELECT v_id, false;
    RETURN;
  END IF;
  INSERT INTO public.case_agent_questions (account_id, case_id, check_id, purpose, asked_user, asked_role, question)
  SELECT p_account, p_case, v_id, e->>'purpose', (e->>'user')::uuid, e->>'role', left(btrim(e->>'question'), 1000)
    FROM jsonb_array_elements(coalesce(p_questions, '[]'::jsonb)) e
   WHERE e->>'user' IS NOT NULL AND char_length(btrim(coalesce(e->>'question', ''))) >= 5
     -- Only a live member who can read the case is asked (a deactivated RO
     -- or leader gets no new question; their number is not removed).
     AND EXISTS (SELECT 1 FROM public.profiles p WHERE p.user_id = (e->>'user')::uuid
                  AND p.account_id = p_account AND p.deactivated_at IS NULL)
     AND coalesce(public.case_can_read(p_case, (e->>'user')::uuid), false)
     -- No pile-up: a person who still has an unanswered daily question on
     -- this case is not asked again until they answer it.
     AND NOT (e->>'purpose' IN ('daily_followup', 'no_contact') AND EXISTS (
           SELECT 1 FROM public.case_agent_questions o
            WHERE o.account_id = p_account AND o.case_id = p_case
              AND o.asked_user = (e->>'user')::uuid
              AND o.answered_at IS NULL AND o.superseded_at IS NULL
              AND o.purpose IN ('daily_followup', 'no_contact')));
  RETURN QUERY SELECT v_id, true;
END $$;

-- Questions not yet sent to their person's WhatsApp, with the number (414)
-- and the name; marked notified by the claim (at most once per question).
-- Only questions of the last 24 hours (switching the follow-up on later
-- does not send a backlog) and with fewer than 5 failed sends; a send that
-- did not go out is given back by case_questions_notify_failed. Never to a
-- deactivated member (414 numbers stay on deactivation) or someone who can
-- no longer read the case: such a question is not claimed (no WhatsApp; it
-- stays on screen), nor a superseded one.
CREATE OR REPLACE FUNCTION public.case_questions_claim_notify(p_account uuid, p_limit integer DEFAULT 50)
RETURNS TABLE (question_id uuid, asked_user uuid, full_name text, phone text, purpose text,
               question text, case_id uuid, submission_ref text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
  WITH picked AS (
    SELECT q.id FROM public.case_agent_questions q
     WHERE q.account_id = p_account AND q.notified_at IS NULL
       AND q.answered_at IS NULL AND q.superseded_at IS NULL
       AND q.created_at > now() - interval '24 hours' AND q.notify_attempts < 5
       AND EXISTS (SELECT 1 FROM public.profiles p WHERE p.user_id = q.asked_user
                    AND p.account_id = q.account_id AND p.deactivated_at IS NULL)
       AND coalesce(public.case_can_read(q.case_id, q.asked_user), false)
     ORDER BY q.created_at
     LIMIT greatest(1, least(coalesce(p_limit, 50), 200))
     FOR UPDATE OF q SKIP LOCKED
  ), marked AS (
    UPDATE public.case_agent_questions q SET notified_at = now()
      FROM picked WHERE q.id = picked.id
    RETURNING q.*
  )
  SELECT m.id, m.asked_user, p.full_name, w.phone, m.purpose, m.question, m.case_id, g.submission_ref
    FROM marked m
    JOIN public.cases c ON c.id = m.case_id
    LEFT JOIN public.submission_groups g ON g.id = c.group_id
    LEFT JOIN public.profiles p ON p.user_id = m.asked_user AND p.account_id = m.account_id
    LEFT JOIN public.member_whatsapp_numbers w ON w.user_id = m.asked_user AND w.account_id = m.account_id
$$;

-- A send that did not go out: the claim is given back (sent again on a
-- later run) and the attempt counted. Returns how many were given back.
CREATE OR REPLACE FUNCTION public.case_questions_notify_failed(p_account uuid, p_questions uuid[])
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_n integer;
BEGIN
  UPDATE public.case_agent_questions q
     SET notified_at = NULL, notify_attempts = q.notify_attempts + 1
   WHERE q.account_id = p_account AND q.id = ANY (coalesce(p_questions, '{}'))
     AND q.notified_at IS NOT NULL AND q.answered_at IS NULL;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END $$;

-- For the v1 pull (taamul-connect): submitted requests not yet applied,
-- with the Compass case id and the submitter's login e-mail (Compass maps
-- it to its own user, who becomes the actor of the status change).
CREATE OR REPLACE FUNCTION public.case_withdrawal_pending_sync(p_account uuid, p_limit integer DEFAULT 50)
RETURNS TABLE (request_id uuid, submission_ref text, reason text, submitted_at timestamptz,
               submitted_by_email text, approved_by_email text, sync_error text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT r.id, g.submission_ref, r.reason, r.submitted_at, us.email::text, ud.email::text, r.sync_error
    FROM public.case_withdrawal_requests r
    JOIN public.cases c ON c.id = r.case_id
    JOIN public.submission_groups g ON g.id = c.group_id
    LEFT JOIN auth.users us ON us.id = r.submitted_by
    LEFT JOIN auth.users ud ON ud.id = r.decided_by
   WHERE r.account_id = p_account AND r.state = 'submitted'
   ORDER BY r.submitted_at
   LIMIT greatest(1, least(coalesce(p_limit, 50), 200))
$$;

-- Compass's answer: applied (state applied) or refused (the error is kept,
-- the request stays submitted and is pulled again). A repeated "applied"
-- for a request already applied is a success (the ack is idempotent).
CREATE OR REPLACE FUNCTION public.case_withdrawal_mark_synced(p_account uuid, p_request uuid, p_ok boolean, p_error text)
RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_n integer;
BEGIN
  UPDATE public.case_withdrawal_requests x
     SET state = CASE WHEN p_ok THEN 'applied' ELSE x.state END,
         applied_at = CASE WHEN p_ok THEN now() ELSE x.applied_at END,
         sync_error = CASE WHEN p_ok THEN NULL ELSE left(coalesce(p_error, 'refused'), 300) END,
         updated_at = now()
   WHERE x.id = p_request AND x.account_id = p_account AND x.state = 'submitted';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n = 0 AND p_ok THEN
    RETURN EXISTS (SELECT 1 FROM public.case_withdrawal_requests x
                    WHERE x.id = p_request AND x.account_id = p_account AND x.state = 'applied');
  END IF;
  RETURN v_n = 1;
END $$;

REVOKE ALL ON FUNCTION
  public.case_withdrawal_open(uuid, uuid, text), public.case_withdrawal_get(uuid, uuid),
  public.case_my_questions(uuid, uuid), public.case_question_answer(uuid, uuid, text),
  public.case_withdrawal_decide(uuid, uuid, boolean, text), public.case_withdrawal_submit(uuid, uuid),
  public.case_withdrawal_cancel(uuid, uuid), public.case_followup_report_abroad(uuid, uuid, date),
  public.case_followup_verify_call(uuid, uuid, boolean, text),
  public.case_followup_settings_set(uuid, uuid, boolean, time, integer, uuid, uuid),
  public.case_followup_settings_get(uuid),
  public.case_withdrawal_agent_work(integer), public.case_withdrawal_chat(uuid, integer),
  public.case_withdrawal_agent_ask(uuid, text, jsonb), public.case_withdrawal_agent_error(uuid, text),
  public.case_followup_claim_runs(), public.case_followup_finish_run(uuid, date),
  public.case_followup_due(uuid, integer, date),
  public.case_followup_contact(uuid, uuid, timestamptz),
  public.case_followup_record(uuid, uuid, date, integer, text, uuid, jsonb),
  public.case_questions_claim_notify(uuid, integer), public.case_questions_notify_failed(uuid, uuid[]),
  public.case_withdrawal_pending_sync(uuid, integer), public.case_withdrawal_mark_synced(uuid, uuid, boolean, text),
  public.case_followup_enabled_accounts(), public.case_followup_person(uuid, uuid),
  public.case_withdrawal_account(text, uuid)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.case_withdrawal_open(uuid, uuid, text), public.case_withdrawal_get(uuid, uuid),
  public.case_my_questions(uuid, uuid), public.case_question_answer(uuid, uuid, text),
  public.case_withdrawal_decide(uuid, uuid, boolean, text), public.case_withdrawal_submit(uuid, uuid),
  public.case_withdrawal_cancel(uuid, uuid), public.case_followup_report_abroad(uuid, uuid, date),
  public.case_followup_verify_call(uuid, uuid, boolean, text),
  public.case_followup_settings_set(uuid, uuid, boolean, time, integer, uuid, uuid),
  public.case_followup_settings_get(uuid),
  public.case_withdrawal_agent_work(integer), public.case_withdrawal_chat(uuid, integer),
  public.case_withdrawal_agent_ask(uuid, text, jsonb), public.case_withdrawal_agent_error(uuid, text),
  public.case_followup_claim_runs(), public.case_followup_finish_run(uuid, date),
  public.case_followup_due(uuid, integer, date),
  public.case_followup_contact(uuid, uuid, timestamptz),
  public.case_followup_record(uuid, uuid, date, integer, text, uuid, jsonb),
  public.case_questions_claim_notify(uuid, integer), public.case_questions_notify_failed(uuid, uuid[]),
  public.case_withdrawal_pending_sync(uuid, integer), public.case_withdrawal_mark_synced(uuid, uuid, boolean, text),
  public.case_followup_enabled_accounts(), public.case_followup_person(uuid, uuid),
  public.case_withdrawal_account(text, uuid)
TO service_role;
