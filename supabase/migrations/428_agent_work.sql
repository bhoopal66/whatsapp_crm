-- ============================================================
-- 428_agent_work.sql — Agent work, phase 1: the rails that let agents
-- do CRM work with a person in the loop. Agents run server-side (the
-- service role) and PROPOSE one exact action; a person approves or
-- rejects it; nothing here executes anything.
--
--  1. agent_tool_trust: per workspace, per tool, how far an agent tool
--     is trusted: 'suggest' (shown only; the person makes the change by
--     hand), 'ask' (a person approves the exact action) or 'auto'. A
--     missing row is 'ask' (agent_tool_trust_level). Members of the
--     ACTIVE workspace read their rows; only agent_tool_trust_set
--     writes. Nothing executes on 'auto' in phase 1: the app treats it
--     as 'ask' until an executor with a named actor exists.
--  2. agent_tool_never_auto(): the tools that can never be 'auto' (the
--     assistant registry's DANGEROUS defaults plus everything that
--     sends). agent_tool_trust_level never answers 'auto' for one, and
--     agent_tool_trust_set refuses to store it. A tool the TS catalogue
--     does not know is refused by the API, not here.
--  3. agent_trust_raise_rule(): the one place the 'auto' raise rule's
--     numbers live (20 decided proposals, 95% approved, last 90 days).
--     agent_tool_trust_set (owner/admin of the ACTIVE workspace) always
--     lets a tool be lowered ('ask', 'suggest'); 'auto' needs the track
--     record. Refusals carry a code in the message and the HINT:
--     AGENT_TRUST_INVALID, AGENT_TRUST_ROLE, AGENT_TRUST_NEVER_AUTO,
--     AGENT_TRUST_TRACK_RECORD.
--  4. agent_proposals: one exact {tool, args} an agent proposes (bound
--     by the assistant gate's action_hash), on a record, with a short
--     reason (at most 280 characters, redacted by the app before it is
--     stored), for one assignee. proposed -> approved -> running ->
--     executed | failed; proposed -> rejected | expired, and approved
--     -> expired (an approval that never ran, past its time: 7 days at
--     most). Read by the assignee (while they can still read the case),
--     owners/admins and anyone who can read the case
--     (case_rls_can_read), in the ACTIVE workspace only; no client
--     writes the table. agent_proposal_create, agent_proposal_claim,
--     agent_proposal_release, agent_proposal_mark and
--     agent_proposal_expire are the service role's: a run claims the
--     proposal (approved -> running, once, so a second run of the same
--     proposal never reaches the handler), gives it back on a gate
--     refusal before the handler ran (running -> approved), and marks
--     the outcome (running -> executed | failed). People decide only
--     through agent_proposal_decide (the assignee while they can read
--     the case, an owner/admin, or a team leader and up who can read
--     the case; never approve on a
--     'suggest' tool). Refusal codes: AGENT_PROPOSAL_INVALID,
--     AGENT_PROPOSAL_NOT_ALLOWED, AGENT_PROPOSAL_DECIDED,
--     AGENT_PROPOSAL_EXPIRED, AGENT_TRUST_SUGGEST (on approval, and
--     again in the claim: a tool lowered to 'suggest' after the
--     approval never runs), AGENT_PROPOSAL_NOT_APPROVED.
--  5. A customer's access request exports the proposals on their cases
--     (privacy_agent_proposals_export, registered in
--     privacy_extensions).
--
-- Bank guests see nothing: current_account_id() is NULL for them and
-- is_account_member() never counts them. Apply after 427. Additive for
-- the previous build. Re-runnable.
-- TS mirrors: src/lib/agent-work/trust.ts (TRUST_LEVELS, DEFAULT_TRUST,
-- RAISE_RULE, NEVER_AUTO, canSetTrust; trust.test.ts reads this file).
-- docs/agents/agent-work.md, verify-agent-work.sql.
-- ============================================================

SET lock_timeout = '5s';

-- Precondition, before any change. As 130 / 391 / 427: the check stores
-- the refusal and makes the session read-only without raising (so it
-- persists under autocommit), the next statement raises it; a plain
-- `psql -f` carries on and the read-only session refuses every later
-- statement.
DO $$
DECLARE
  v_refusal text := '';
BEGIN
  -- to_regclass / to_regprocedure, not casts: a cast to a missing object
  -- throws while the statement is planned, before the refusal is stored.
  IF to_regclass('public.accounts') IS NULL
     OR to_regclass('public.profiles') IS NULL
     OR to_regclass('public.cases') IS NULL
     OR to_regprocedure('public.current_account_id()') IS NULL
     OR to_regprocedure('public.is_account_member(uuid, public.account_role_enum)') IS NULL
     OR to_regprocedure('public.case_rls_can_read(uuid)') IS NULL
     OR to_regclass('public.privacy_extensions') IS NULL
     OR to_regprocedure('public.privacy_strip(jsonb)') IS NULL THEN
    v_refusal := '428: accounts, profiles, cases, current_account_id, is_account_member, case_rls_can_read, privacy_extensions or privacy_strip is missing';
  END IF;
  PERFORM set_config('aw428.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('aw428.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '428 refused, nothing changed (this session is now read-only; reconnect): %',
      current_setting('aw428.refusal')
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;

-- ---------- 1: the tools that are never 'auto', and the raise rule ----------

-- The assistant registry's DANGEROUS defaults (src/lib/assist/registry.ts
-- DEFAULT_TOOL_RISKS: no assistant registry has a DANGEROUS tool of its
-- own) plus send_message, the one send-like tool that is not DANGEROUS.
-- Sorted. NEVER_AUTO in src/lib/agent-work/trust.ts; trust.test.ts
-- compares them.
CREATE OR REPLACE FUNCTION public.agent_tool_never_auto()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$ SELECT ARRAY['bulk_send', 'change_role', 'delete_contact', 'end_group',
                   'export_contacts', 'send_message']::text[] $$;

REVOKE ALL ON FUNCTION public.agent_tool_never_auto() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.agent_tool_never_auto() TO authenticated, service_role;

-- The numbers of the 'auto' raise rule, here only. RAISE_RULE in
-- src/lib/agent-work/trust.ts; trust.test.ts compares them. ("window" is
-- a reserved word, hence window_length.)
CREATE OR REPLACE FUNCTION public.agent_trust_raise_rule(
  OUT min_decided integer, OUT min_approved_ratio numeric, OUT window_length interval)
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$ SELECT 20, 0.95::numeric, interval '90 days' $$;

REVOKE ALL ON FUNCTION public.agent_trust_raise_rule() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.agent_trust_raise_rule() TO authenticated, service_role;

-- ---------- 2: trust per tool per workspace ----------

CREATE TABLE IF NOT EXISTS public.agent_tool_trust (
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  tool       text NOT NULL,
  level      text NOT NULL,
  -- Who set it last (auth user id).
  set_by     uuid NULL,
  set_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, tool),
  CONSTRAINT agent_tool_trust_tool_check CHECK (tool ~ '^[a-z][a-z0-9_]{0,63}$'),
  CONSTRAINT agent_tool_trust_level_check CHECK (level IN ('suggest', 'ask', 'auto'))
);

COMMENT ON TABLE public.agent_tool_trust IS
  'Agent work: how far each agent tool is trusted per workspace (suggest, ask, auto); a missing row is ask. Written only by agent_tool_trust_set. Migration 428.';

ALTER TABLE public.agent_tool_trust ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.agent_tool_trust FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.agent_tool_trust TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.agent_tool_trust TO service_role;

DROP POLICY IF EXISTS agent_tool_trust_select ON public.agent_tool_trust;
CREATE POLICY agent_tool_trust_select ON public.agent_tool_trust FOR SELECT TO authenticated
  USING (public.is_account_member(account_id, 'viewer'));

-- A tool's level in a workspace: a missing row is 'ask', and a tool in
-- agent_tool_never_auto() is never 'auto' whatever is stored. Invoker's
-- rights: a client asking about another workspace reads no row ('ask').
CREATE OR REPLACE FUNCTION public.agent_tool_trust_level(p_account uuid, p_tool text)
RETURNS text
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN s.lvl = 'auto' AND p_tool = ANY (public.agent_tool_never_auto()) THEN 'ask'
              ELSE s.lvl END
    FROM (SELECT coalesce((SELECT t.level FROM public.agent_tool_trust t
                            WHERE t.account_id = p_account AND t.tool = p_tool), 'ask') AS lvl) s
$$;

REVOKE ALL ON FUNCTION public.agent_tool_trust_level(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.agent_tool_trust_level(uuid, text) TO authenticated, service_role;

-- ---------- 3: proposals ----------

CREATE TABLE IF NOT EXISTS public.agent_proposals (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  -- The agent's key and the tool, both catalogue names.
  agent            text NOT NULL,
  tool             text NOT NULL,
  -- The exact arguments the person approves, and the assistant gate's
  -- hash of {tool, args}. Approval never takes new arguments.
  args             jsonb NOT NULL DEFAULT '{}'::jsonb,
  action_hash      text NOT NULL,
  -- The record the action is on: its ontology concept and id.
  concept          text NOT NULL,
  record_id        uuid NOT NULL,
  case_id          uuid NULL,
  -- Why the agent proposes it: short and redacted by the app, never
  -- message or document text.
  reason           text NOT NULL,
  -- Who decides it (auth user id): the case's agent, else its coordinator.
  assignee_user_id uuid NOT NULL,
  status           text NOT NULL DEFAULT 'proposed',
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL DEFAULT now() + interval '7 days',
  decided_by       uuid NULL,
  decided_at       timestamptz NULL,
  executed_at      timestamptz NULL,
  error_code       text NULL,
  -- The row the executed action produced: its table and id as text.
  result_table     text NULL,
  result_id        text NULL,
  CONSTRAINT agent_proposals_case_fkey FOREIGN KEY (case_id, account_id)
    REFERENCES public.cases (id, account_id),
  CONSTRAINT agent_proposals_agent_check CHECK (agent ~ '^[a-z][a-z0-9_]{0,63}$'),
  CONSTRAINT agent_proposals_tool_check CHECK (tool ~ '^[a-z][a-z0-9_]{0,63}$'),
  CONSTRAINT agent_proposals_concept_check CHECK (concept ~ '^[a-z][a-z0-9_]{0,63}$'),
  CONSTRAINT agent_proposals_hash_check CHECK (action_hash ~ '^[0-9a-f]{64}$'),
  -- An object of a few ids and short fields; the size cap keeps text out.
  CONSTRAINT agent_proposals_args_check CHECK (
    jsonb_typeof(args) = 'object' AND octet_length(args::text) <= 4000),
  CONSTRAINT agent_proposals_reason_check CHECK (
    char_length(btrim(reason)) >= 1 AND char_length(reason) <= 280),
  CONSTRAINT agent_proposals_status_check CHECK (
    status IN ('proposed', 'approved', 'running', 'rejected', 'expired', 'executed', 'failed')),
  CONSTRAINT agent_proposals_expiry_check CHECK (
    expires_at > created_at AND expires_at <= created_at + interval '7 days'),
  -- Decided by a person exactly when it left 'proposed' other than by
  -- expiry. An expired one may have been decided first: approved, never
  -- run, then swept past its time (agent_proposal_expire).
  CONSTRAINT agent_proposals_decided_check CHECK (
    (CASE status WHEN 'proposed' THEN decided_at IS NULL
                 WHEN 'expired' THEN true
                 ELSE decided_at IS NOT NULL END)
    AND (decided_by IS NULL) = (decided_at IS NULL)),
  -- Ran exactly when executed or failed; an error code exactly when failed.
  CONSTRAINT agent_proposals_executed_check CHECK (
    (status IN ('executed', 'failed')) = (executed_at IS NOT NULL)),
  CONSTRAINT agent_proposals_error_check CHECK (
    (status = 'failed') = (error_code IS NOT NULL)
    AND (error_code IS NULL OR error_code ~ '^[A-Z][A-Z0-9_]{0,63}$')),
  -- The produced row: both or neither, only once executed (as 427's source).
  CONSTRAINT agent_proposals_result_check CHECK (
    (result_table IS NULL) = (result_id IS NULL)
    AND (result_table IS NULL OR (status = 'executed'
         AND result_table ~ '^[a-z_][a-z0-9_]{0,62}$' AND char_length(result_id) BETWEEN 1 AND 200)))
);

COMMENT ON TABLE public.agent_proposals IS
  'Agent work: one exact action an agent proposes for a person to approve or reject; ids, codes, the tool arguments and a short redacted reason. Written by the service role (agent_proposal_create / _claim / _release / _mark / _expire) and agent_proposal_decide. Migration 428.';

CREATE INDEX IF NOT EXISTS agent_proposals_assignee_idx
  ON public.agent_proposals (assignee_user_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS agent_proposals_track_idx
  ON public.agent_proposals (account_id, tool, decided_at) WHERE decided_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS agent_proposals_case_idx
  ON public.agent_proposals (case_id, created_at DESC) WHERE case_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS agent_proposals_open_idx
  ON public.agent_proposals (expires_at) WHERE status IN ('proposed', 'approved');

ALTER TABLE public.agent_proposals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.agent_proposals FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.agent_proposals TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.agent_proposals TO service_role;

-- Active workspace only; then the assignee (only while they can still
-- read the case: an assignee moved off it sees it no more), an
-- owner/admin, or a reader of the case (case_rls_can_read, the
-- case_notes / change-check rule).
DROP POLICY IF EXISTS agent_proposals_select ON public.agent_proposals;
CREATE POLICY agent_proposals_select ON public.agent_proposals FOR SELECT TO authenticated
  USING (account_id = (SELECT public.current_account_id())
         AND ((assignee_user_id = (SELECT auth.uid())
               AND (case_id IS NULL OR public.case_rls_can_read(case_id)))
              OR public.is_account_member(account_id, 'admin')
              OR (case_id IS NOT NULL AND public.case_rls_can_read(case_id))));

-- An agent proposes (service role). The assignee must be a live staff
-- member of the workspace; the case, when given, must be the
-- workspace's. Returns the new proposal's id.
CREATE OR REPLACE FUNCTION public.agent_proposal_create(
  p_account uuid, p_agent text, p_tool text, p_args jsonb, p_action_hash text,
  p_concept text, p_record_id uuid, p_case_id uuid, p_reason text, p_assignee uuid,
  p_expires_at timestamptz DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_account IS NULL OR p_agent IS NULL OR p_tool IS NULL OR p_args IS NULL
     OR p_action_hash IS NULL OR p_concept IS NULL OR p_record_id IS NULL
     OR p_reason IS NULL OR p_assignee IS NULL THEN
    RAISE EXCEPTION 'AGENT_PROPOSAL_INVALID: a required field is missing'
      USING ERRCODE = '22023', HINT = 'AGENT_PROPOSAL_INVALID';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.profiles p
                  WHERE p.user_id = p_assignee AND p.account_id = p_account
                    AND p.deactivated_at IS NULL AND p.account_role <> 'bank_guest') THEN
    RAISE EXCEPTION 'AGENT_PROPOSAL_INVALID: the assignee is not an active member of the workspace'
      USING ERRCODE = '22023', HINT = 'AGENT_PROPOSAL_INVALID';
  END IF;
  IF p_case_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.cases c WHERE c.id = p_case_id AND c.account_id = p_account) THEN
    RAISE EXCEPTION 'AGENT_PROPOSAL_INVALID: the case is not in the workspace'
      USING ERRCODE = '22023', HINT = 'AGENT_PROPOSAL_INVALID';
  END IF;
  -- The CHECKs refuse the rest (23514): names, hash, args, reason, expiry.
  INSERT INTO public.agent_proposals (account_id, agent, tool, args, action_hash, concept,
                                      record_id, case_id, reason, assignee_user_id, expires_at)
  VALUES (p_account, p_agent, p_tool, p_args, p_action_hash, p_concept,
          p_record_id, p_case_id, p_reason, p_assignee,
          coalesce(p_expires_at, now() + interval '7 days'))
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;

REVOKE ALL ON FUNCTION public.agent_proposal_create(uuid, text, text, jsonb, text, text, uuid, uuid, text, uuid, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.agent_proposal_create(uuid, text, text, jsonb, text, text, uuid, uuid, text, uuid, timestamptz)
  TO service_role;

-- A person approves or rejects a proposal: its assignee (while they can
-- still read its case), an owner/admin, or a team leader and up who can
-- read its case; in the caller's ACTIVE
-- workspace. Only from 'proposed' and before it expires; never approve
-- on a 'suggest' tool. A proposal the caller may not decide, or that is
-- not in their active workspace, is 42501 either way, so the answer
-- never says whether it exists. Returns the new status.
CREATE OR REPLACE FUNCTION public.agent_proposal_decide(p_id uuid, p_approve boolean)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_account uuid := current_account_id();
  v_uid     uuid := auth.uid();
  v_row     public.agent_proposals;
BEGIN
  IF p_id IS NULL OR p_approve IS NULL THEN
    RAISE EXCEPTION 'AGENT_PROPOSAL_INVALID: id and decision are required'
      USING ERRCODE = '22023', HINT = 'AGENT_PROPOSAL_INVALID';
  END IF;
  SELECT * INTO v_row FROM public.agent_proposals p
   WHERE p.id = p_id AND p.account_id = v_account
   FOR UPDATE;
  IF v_account IS NULL OR v_uid IS NULL OR NOT FOUND
     OR NOT ((v_row.assignee_user_id = v_uid
              AND (v_row.case_id IS NULL
                   OR coalesce(case_rls_can_read(v_row.case_id), false)))
             OR coalesce(is_account_member(v_account, 'admin'), false)
             OR (v_row.case_id IS NOT NULL
                 AND coalesce(is_account_member(v_account, 'team_leader'), false)
                 AND coalesce(case_rls_can_read(v_row.case_id), false))) THEN
    RAISE EXCEPTION 'AGENT_PROPOSAL_NOT_ALLOWED: not allowed'
      USING ERRCODE = '42501', HINT = 'AGENT_PROPOSAL_NOT_ALLOWED';
  END IF;
  IF v_row.status <> 'proposed' THEN
    RAISE EXCEPTION 'AGENT_PROPOSAL_DECIDED: the proposal is %', v_row.status
      USING ERRCODE = '55000', HINT = 'AGENT_PROPOSAL_DECIDED';
  END IF;
  IF v_row.expires_at <= now() THEN
    RAISE EXCEPTION 'AGENT_PROPOSAL_EXPIRED: the proposal has expired'
      USING ERRCODE = '55000', HINT = 'AGENT_PROPOSAL_EXPIRED';
  END IF;
  IF p_approve AND agent_tool_trust_level(v_row.account_id, v_row.tool) = 'suggest' THEN
    RAISE EXCEPTION 'AGENT_TRUST_SUGGEST: this tool is set to suggest; make the change by hand'
      USING ERRCODE = '55000', HINT = 'AGENT_TRUST_SUGGEST';
  END IF;
  UPDATE public.agent_proposals
     SET status = CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END,
         decided_by = v_uid, decided_at = now()
   WHERE id = p_id
   RETURNING * INTO v_row;
  RETURN v_row.status;
END $$;

REVOKE ALL ON FUNCTION public.agent_proposal_decide(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.agent_proposal_decide(uuid, boolean) TO authenticated;

-- The executor claims an approved proposal before it runs anything
-- (service role): approved -> running in one statement, so of two runs
-- of the same proposal only one is answered true and reaches the gate.
-- Never one past its time (the sweep expires it), and never while its
-- tool is at 'suggest': a tool lowered after the approval stops the run
-- here, in the claim's own locked read (AGENT_TRUST_SUGGEST; the
-- proposal stays 'approved', so it runs again only if the tool is
-- raised before it expires). Returns whether this call claimed it.
CREATE OR REPLACE FUNCTION public.agent_proposal_claim(p_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row public.agent_proposals;
BEGIN
  SELECT * INTO v_row FROM public.agent_proposals p
   WHERE p.id = p_id AND p.status = 'approved' AND p.expires_at > now()
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF agent_tool_trust_level(v_row.account_id, v_row.tool) = 'suggest' THEN
    RAISE EXCEPTION 'AGENT_TRUST_SUGGEST: this tool is set to suggest; make the change by hand'
      USING ERRCODE = '55000', HINT = 'AGENT_TRUST_SUGGEST';
  END IF;
  UPDATE public.agent_proposals SET status = 'running' WHERE id = v_row.id;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION public.agent_proposal_claim(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.agent_proposal_claim(uuid) TO service_role;

-- The executor gives a claimed proposal back when the gate refused
-- before the handler ran (service role): running -> approved, so the
-- decider can try again. Returns whether it was given back.
CREATE OR REPLACE FUNCTION public.agent_proposal_release(p_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id uuid;
BEGIN
  UPDATE public.agent_proposals
     SET status = 'approved'
   WHERE id = p_id AND status = 'running'
   RETURNING id INTO v_id;
  RETURN v_id IS NOT NULL;
END $$;

REVOKE ALL ON FUNCTION public.agent_proposal_release(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.agent_proposal_release(uuid) TO service_role;

-- The executor records the outcome of a claimed proposal (service
-- role): executed (with the row it produced, when there is one) or
-- failed (with an error code). Only from 'running'. Returns the status.
CREATE OR REPLACE FUNCTION public.agent_proposal_mark(
  p_id uuid, p_status text, p_error_code text, p_result_table text, p_result_id text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row public.agent_proposals;
BEGIN
  IF p_id IS NULL OR p_status IS NULL OR p_status NOT IN ('executed', 'failed') THEN
    RAISE EXCEPTION 'AGENT_PROPOSAL_INVALID: status must be executed or failed'
      USING ERRCODE = '22023', HINT = 'AGENT_PROPOSAL_INVALID';
  END IF;
  SELECT * INTO v_row FROM public.agent_proposals p WHERE p.id = p_id FOR UPDATE;
  IF NOT FOUND OR v_row.status <> 'running' THEN
    RAISE EXCEPTION 'AGENT_PROPOSAL_NOT_APPROVED: only a claimed (running) proposal is marked'
      USING ERRCODE = '55000', HINT = 'AGENT_PROPOSAL_NOT_APPROVED';
  END IF;
  -- The CHECKs refuse a failed run without a code, an executed one with
  -- a code, and a malformed result (23514).
  UPDATE public.agent_proposals
     SET status = p_status, executed_at = now(), error_code = p_error_code,
         result_table = p_result_table, result_id = p_result_id
   WHERE id = p_id
   RETURNING * INTO v_row;
  RETURN v_row.status;
END $$;

REVOKE ALL ON FUNCTION public.agent_proposal_mark(uuid, text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.agent_proposal_mark(uuid, text, text, text, text) TO service_role;

-- The automations cron's sweep (service role): every proposal still
-- 'proposed' at its expiry becomes 'expired', and so does one still
-- 'approved' (approved, but the gate refused its run and nobody ran it
-- again): it never runs after its time. Returns how many.
CREATE OR REPLACE FUNCTION public.agent_proposal_expire()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_n integer;
BEGIN
  UPDATE public.agent_proposals
     SET status = 'expired'
   WHERE status IN ('proposed', 'approved') AND expires_at <= now();
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END $$;

REVOKE ALL ON FUNCTION public.agent_proposal_expire() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.agent_proposal_expire() TO service_role;

-- ---------- 4: setting a tool's trust ----------

-- The one writer of agent_tool_trust: an owner or admin of the caller's
-- ACTIVE workspace (current_account_id), never another workspace's row.
-- 'ask' and 'suggest' are always allowed. 'auto' never for a tool in
-- agent_tool_never_auto(), and otherwise only with the track record of
-- agent_trust_raise_rule(): over its window, at least min_decided
-- proposals of the tool with a settled outcome (rejected, executed,
-- failed) and at least min_approved_ratio of them approved (executed,
-- failed: a failed run was still approved). An approval that has not
-- run yet (approved, running) or never ran (expired) counts neither
-- way.
CREATE OR REPLACE FUNCTION public.agent_tool_trust_set(p_tool text, p_level text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_account  uuid := current_account_id();
  v_rule     record;
  v_decided  integer;
  v_approved integer;
  v_row      public.agent_tool_trust;
BEGIN
  IF p_tool IS NULL OR p_tool !~ '^[a-z][a-z0-9_]{0,63}$'
     OR p_level IS NULL OR p_level NOT IN ('suggest', 'ask', 'auto') THEN
    RAISE EXCEPTION 'AGENT_TRUST_INVALID: unknown tool name or level'
      USING ERRCODE = '22023', HINT = 'AGENT_TRUST_INVALID';
  END IF;
  IF v_account IS NULL OR NOT coalesce(is_account_member(v_account, 'admin'), false) THEN
    RAISE EXCEPTION 'AGENT_TRUST_ROLE: only a Superadmin or an admin sets a tool''s trust'
      USING ERRCODE = '42501', HINT = 'AGENT_TRUST_ROLE';
  END IF;
  IF p_level = 'auto' THEN
    IF p_tool = ANY (agent_tool_never_auto()) THEN
      RAISE EXCEPTION 'AGENT_TRUST_NEVER_AUTO: this tool always waits for a person'
        USING ERRCODE = '55000', HINT = 'AGENT_TRUST_NEVER_AUTO';
    END IF;
    SELECT * INTO v_rule FROM agent_trust_raise_rule();
    SELECT count(*) FILTER (WHERE p.status IN ('rejected', 'executed', 'failed')),
           count(*) FILTER (WHERE p.status IN ('executed', 'failed'))
      INTO v_decided, v_approved
      FROM public.agent_proposals p
     WHERE p.account_id = v_account AND p.tool = p_tool
       AND p.decided_at IS NOT NULL
       AND p.decided_at >= now() - v_rule.window_length;
    IF v_decided < v_rule.min_decided
       OR v_approved::numeric / NULLIF(v_decided, 0) < v_rule.min_approved_ratio THEN
      RAISE EXCEPTION 'AGENT_TRUST_TRACK_RECORD: % decided, % approved; auto needs % decided and % approved',
        v_decided, v_approved, v_rule.min_decided, v_rule.min_approved_ratio
        USING ERRCODE = '55000', HINT = 'AGENT_TRUST_TRACK_RECORD';
    END IF;
  END IF;
  INSERT INTO public.agent_tool_trust AS t (account_id, tool, level, set_by, set_at)
  VALUES (v_account, p_tool, p_level, auth.uid(), now())
  ON CONFLICT (account_id, tool) DO UPDATE
    SET level = EXCLUDED.level, set_by = EXCLUDED.set_by, set_at = now()
  RETURNING * INTO v_row;
  RETURN jsonb_build_object('tool', v_row.tool, 'level', v_row.level, 'set_at', v_row.set_at);
END $$;

REVOKE ALL ON FUNCTION public.agent_tool_trust_set(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.agent_tool_trust_set(text, text) TO authenticated;

-- ---------- 5: a customer's access request ----------

-- What agents proposed on the customer's cases, with the proposed note
-- text (redacted before it was stored) and the reason: content about
-- the customer, so it goes out on an access request as case_notes do
-- (221). Kept on erasure with the case (no erase function). Staff ids
-- and the hash are stripped (privacy_strip).
CREATE OR REPLACE FUNCTION public.privacy_agent_proposals_export(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(jsonb_agg(public.privacy_strip(to_jsonb(p)) ORDER BY p.created_at), '[]'::jsonb)
    FROM public.agent_proposals p
    JOIN public.cases k ON k.id = p.case_id AND k.account_id = p.account_id
   WHERE p.account_id = p_account AND k.contact_id = p_contact
$$;

REVOKE ALL ON FUNCTION public.privacy_agent_proposals_export(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.privacy_agent_proposals_export(uuid, uuid) TO service_role;

INSERT INTO public.privacy_extensions (name, export_fn, erase_fn, added_in)
VALUES ('agent_proposals', 'privacy_agent_proposals_export', NULL, '428')
ON CONFLICT (name) DO UPDATE SET export_fn = excluded.export_fn, erase_fn = excluded.erase_fn;

RESET lock_timeout;

NOTIFY pgrst, 'reload schema';
