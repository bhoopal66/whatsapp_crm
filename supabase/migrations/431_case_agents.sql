-- ============================================================
-- 431_case_agents.sql — Agent work, phase 2: the first case agents
-- (missing_docs, sla_risk). Rule-based agents that run from the
-- automations cron as the service role and only PROPOSE (428's
-- agent_proposals); a person approves each one on /agent-work.
--
--  1. agent_keys() and agent_settings: one switch per agent per
--     workspace. Every agent starts ON (the product owner's call,
--     2026-12-14: an agent only proposes): a missing row is on
--     (agent_enabled); an unknown key is off, so a misspelt key never
--     runs anything. Members of the workspace read its rows; only
--     agent_set_enabled writes, for an owner or admin of the caller's
--     ACTIVE workspace (427's change_check_settings pattern). The keys
--     are listed twice, in agent_keys() and the table's CHECK;
--     verify-case-agents.sql compares them, and AGENT_KEYS in
--     src/lib/agent-work/agents/keys.ts restates them (keys.test.ts
--     reads this file).
--  2. case_task_create_titled: the queue tool case_task_create's write.
--     An internal case task with a title of its own (case_task_create
--     takes only a bank's template), on 123's rules: the actor must be
--     able to write the case (case_tools_lock_for_write), the case is
--     open and has no withdrawal request in a live state (429; a
--     proposal made earlier may be approved later), the owner is the
--     case's agent while they can still write the case (not deactivated
--     or demoted below agent since), else the actor, and must be able
--     to write it too; a
--     due date, when given, is finite. Logged in
--     case_task_status_log as every task is. Never sends anything.
--     Service role only: the case Assistant's handler calls it as the
--     approving person (p_actor).
--  3. agent_sla_risk_timers(account, now, share, limit): the running SLA
--     timers of one workspace's open cases whose time left is under
--     `share` of the timer's budget and not yet out (service role; the
--     share is the app's one constant SLA_RISK_SHARE, passed in, never
--     restated here; per workspace, so one busy workspace cannot use up
--     the cron run's read for the others).
--  4. agent_proposals_one_open: at most one OPEN proposal (proposed,
--     approved, running) per workspace, agent, case and action hash, so
--     two runs of the cron can never propose the same action twice
--     (the app reads that as ALREADY_PROPOSED).
--
-- Since 432: apply 431 and 432 in order, once; re-running 431 after 432 drops bank_pack from agent_keys() (the agent reads as off) until 432 is applied again.
-- Apply after 430. Additive for the previous build. Re-runnable.
-- docs/agents/agent-work.md, verify-case-agents.sql.
-- ============================================================

SET lock_timeout = '5s';

-- Precondition, before any change. As 130 / 391 / 427 / 428: the check
-- stores the refusal and makes the session read-only without raising
-- (so it persists under autocommit), the next statement raises it; a
-- plain `psql -f` carries on and the read-only session refuses every
-- later statement.
DO $$
DECLARE
  v_refusal text := '';
  v_dup     boolean := false;
BEGIN
  -- to_regclass / to_regprocedure, not casts: a cast to a missing object
  -- throws while the statement is planned, before the refusal is stored.
  IF to_regclass('public.accounts') IS NULL
     OR to_regclass('public.cases') IS NULL
     OR to_regclass('public.case_tasks') IS NULL
     OR to_regclass('public.case_task_status_log') IS NULL
     OR to_regclass('public.case_sla_timers') IS NULL
     OR to_regclass('public.agent_proposals') IS NULL
     OR to_regclass('public.case_withdrawal_requests') IS NULL
     OR to_regprocedure('public.current_account_id()') IS NULL
     OR to_regprocedure('public.is_account_member(uuid, public.account_role_enum)') IS NULL
     OR to_regprocedure('public.case_tools_lock_for_write(uuid, uuid)') IS NULL
     OR to_regprocedure('public.case_can_write(uuid, uuid)') IS NULL THEN
    v_refusal := '431: accounts, cases, case_tasks, case_task_status_log, case_sla_timers, agent_proposals (428), case_withdrawal_requests (429), current_account_id, is_account_member, case_tools_lock_for_write or case_can_write is missing';
  END IF;
  -- Section 4's unique index would fail on existing duplicates: refuse
  -- before the first DDL, not half-way. (Read only once the table is
  -- known to exist; EXECUTE, so the table is not planned before that.)
  IF v_refusal = '' AND EXISTS (
       SELECT 1 FROM pg_attribute a
        WHERE a.attrelid = to_regclass('public.agent_proposals') AND a.attname = 'case_id' AND NOT a.attisdropped) THEN
    EXECUTE $q$
      SELECT EXISTS (
        SELECT 1 FROM public.agent_proposals p
         WHERE p.case_id IS NOT NULL AND p.status IN ('proposed', 'approved', 'running')
         GROUP BY p.account_id, p.agent, p.case_id, p.action_hash
        HAVING count(*) > 1)
    $q$ INTO v_dup;
    IF v_dup THEN
      v_refusal := '431: agent_proposals holds two open proposals of the same action on one case (same workspace, agent and action_hash); reject or expire the extra ones, then apply again';
    END IF;
  END IF;
  PERFORM set_config('ca431.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('ca431.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '431 refused, nothing changed (this session is now read-only; reconnect): %',
      current_setting('ca431.refusal')
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;

-- ---------- 1: the agents' switches ----------

-- The agents, sorted. Also in agent_settings_agent_check (a CHECK cannot
-- follow a function a later file replaces); AGENT_KEYS in TS.
CREATE OR REPLACE FUNCTION public.agent_keys()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$ SELECT ARRAY['missing_docs', 'sla_risk']::text[] $$;

REVOKE ALL ON FUNCTION public.agent_keys() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.agent_keys() TO authenticated, service_role;

CREATE TABLE IF NOT EXISTS public.agent_settings (
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  agent      text NOT NULL,
  enabled    boolean NOT NULL DEFAULT true,
  -- Who set it last (auth user id).
  set_by     uuid NULL,
  set_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, agent),
  CONSTRAINT agent_settings_agent_check CHECK (agent IN ('missing_docs', 'sla_risk'))
);

COMMENT ON TABLE public.agent_settings IS
  'Agent work: one on/off switch per case agent per workspace; a missing row is on. Written only by agent_set_enabled. Migration 431.';

ALTER TABLE public.agent_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.agent_settings FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.agent_settings TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.agent_settings TO service_role;

DROP POLICY IF EXISTS agent_settings_select ON public.agent_settings;
CREATE POLICY agent_settings_select ON public.agent_settings FOR SELECT TO authenticated
  USING (public.is_account_member(account_id, 'viewer'));

-- Is an agent on in a workspace? A missing row is on; a key that is not
-- an agent is off, so a misspelt key never runs anything.
CREATE OR REPLACE FUNCTION public.agent_enabled(p_account_id uuid, p_agent text)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT CASE
           WHEN p_agent IS NULL OR NOT (p_agent = ANY (public.agent_keys())) THEN false
           ELSE coalesce((SELECT s.enabled FROM public.agent_settings s
                           WHERE s.account_id = p_account_id AND s.agent = p_agent), true)
         END
$$;

REVOKE ALL ON FUNCTION public.agent_enabled(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.agent_enabled(uuid, text) TO authenticated, service_role;

-- The one writer of the switches: an owner or admin of the caller's
-- ACTIVE workspace (current_account_id), never another workspace's row.
CREATE OR REPLACE FUNCTION public.agent_set_enabled(p_agent text, p_enabled boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_account uuid := current_account_id();
  v_row     public.agent_settings;
BEGIN
  IF p_agent IS NULL OR NOT (p_agent = ANY (agent_keys())) OR p_enabled IS NULL THEN
    RAISE EXCEPTION 'AGENT_SETTING_INVALID: unknown agent, or enabled is not true or false'
      USING ERRCODE = '22023', HINT = 'AGENT_SETTING_INVALID';
  END IF;
  IF v_account IS NULL OR NOT coalesce(is_account_member(v_account, 'admin'), false) THEN
    RAISE EXCEPTION 'AGENT_SETTING_ROLE: only a Superadmin or an admin switches an agent'
      USING ERRCODE = '42501', HINT = 'AGENT_SETTING_ROLE';
  END IF;
  INSERT INTO public.agent_settings AS s (account_id, agent, enabled, set_by, set_at)
  VALUES (v_account, p_agent, p_enabled, auth.uid(), now())
  ON CONFLICT (account_id, agent) DO UPDATE
    SET enabled = EXCLUDED.enabled, set_by = EXCLUDED.set_by, set_at = now()
  RETURNING * INTO v_row;
  RETURN jsonb_build_object('agent', v_row.agent, 'enabled', v_row.enabled,
                            'set_at', v_row.set_at);
END $$;

REVOKE ALL ON FUNCTION public.agent_set_enabled(text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.agent_set_enabled(text, boolean) TO authenticated;

-- ---------- 2: a case task with its own title ----------

-- 123's case_task_create, with a title instead of a bank template
-- (template_key 'agent_task'). The actor must be able to write the case;
-- the owner is the case's agent while they can still write the case,
-- else the actor (an agent deactivated or demoted since the proposal:
-- it went to the coordinator, who then owns the task), and must be able
-- to write it; the title is 1-120 characters, trimmed, with no control
-- characters; a due date may be NULL, never infinite. The case must be
-- open (closed_at) and have no withdrawal request in a live state (429's
-- case_withdrawal_requests_one_live): a proposal made earlier may be
-- approved after either changed. Returns the id.
CREATE OR REPLACE FUNCTION public.case_task_create_titled(p_case uuid, p_actor uuid, p_title text,
  p_due_at timestamptz DEFAULT NULL, p_now timestamptz DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_role  text;
  c       public.cases%ROWTYPE;
  v_owner uuid;
  v_now   timestamptz := coalesce(p_now, now());
  v_id    uuid;
BEGIN
  IF p_title IS NULL OR p_title <> btrim(p_title) OR char_length(p_title) NOT BETWEEN 1 AND 120
     OR p_title ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'a task title is 1-120 characters, trimmed, on one line'
      USING ERRCODE = 'check_violation', HINT = 'TITLE_INVALID';
  END IF;
  IF p_due_at IS NOT NULL AND NOT isfinite(p_due_at) THEN
    RAISE EXCEPTION 'a task needs a finite due date' USING ERRCODE = 'check_violation', HINT = 'DUE_INVALID';
  END IF;
  v_role := public.case_tools_lock_for_write(p_case, p_actor);
  SELECT * INTO c FROM public.cases x WHERE x.id = p_case;
  IF c.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'CASE_CLOSED: case % is closed', p_case
      USING ERRCODE = 'check_violation', HINT = 'CASE_CLOSED';
  END IF;
  IF EXISTS (SELECT 1 FROM public.case_withdrawal_requests w
              WHERE w.case_id = p_case AND w.account_id = c.account_id
                AND w.state IN ('interview', 'feedback', 'awaiting_leader', 'approved', 'submitted')) THEN
    RAISE EXCEPTION 'WITHDRAWAL_LIVE: case % has a withdrawal request in progress', p_case
      USING ERRCODE = 'check_violation', HINT = 'WITHDRAWAL_LIVE';
  END IF;
  v_owner := CASE WHEN c.agent_id IS NOT NULL AND public.case_can_write(p_case, c.agent_id)
                  THEN c.agent_id ELSE p_actor END;
  IF NOT public.case_can_write(p_case, v_owner) THEN
    RAISE EXCEPTION 'user % may not own a task of case %', v_owner, p_case
      USING ERRCODE = 'check_violation', HINT = 'OWNER_INVALID';
  END IF;
  INSERT INTO public.case_tasks (case_id, account_id, template_key, title, owner_id, due_at, status,
                                 created_by, created_at, updated_at)
  VALUES (p_case, c.account_id, 'agent_task', p_title, v_owner, p_due_at, 'open', p_actor, v_now, v_now)
  RETURNING id INTO v_id;
  INSERT INTO public.case_task_status_log (task_id, case_id, account_id, from_status, to_status,
                                           actor_id, actor_role, changed_at)
  VALUES (v_id, p_case, c.account_id, NULL, 'open', p_actor, v_role, v_now);
  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.case_task_create_titled(uuid, uuid, text, timestamptz, timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.case_task_create_titled(uuid, uuid, text, timestamptz, timestamptz)
  TO service_role;

-- ---------- 3: SLA timers at risk ----------

-- The running SLA timers of one workspace's open cases with time left,
-- but less than p_share of the timer's budget (due_at - started_at),
-- soonest due first, at most p_limit (1 .. 2000). The share is the app's
-- SLA_RISK_SHARE.
CREATE OR REPLACE FUNCTION public.agent_sla_risk_timers(p_account_id uuid, p_now timestamptz,
  p_share numeric, p_limit integer DEFAULT 100)
RETURNS TABLE (account_id uuid, case_id uuid, timer text, started_at timestamptz, due_at timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT t.account_id, t.case_id, t.timer, t.started_at, t.due_at
    FROM public.case_sla_timers t
    JOIN public.cases c ON c.id = t.case_id AND c.account_id = t.account_id
   WHERE t.account_id = p_account_id
     AND t.stopped_at IS NULL
     AND c.closed_at IS NULL
     AND p_now IS NOT NULL AND p_share > 0 AND p_share < 1
     AND t.due_at > p_now
     AND t.due_at > t.started_at
     AND (t.due_at - p_now) < (t.due_at - t.started_at) * p_share
   ORDER BY t.due_at, t.case_id, t.timer
   LIMIT least(greatest(coalesce(p_limit, 100), 1), 2000)
$$;

REVOKE ALL ON FUNCTION public.agent_sla_risk_timers(uuid, timestamptz, numeric, integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.agent_sla_risk_timers(uuid, timestamptz, numeric, integer)
  TO service_role;

-- ---------- 4: one open proposal per action ----------

-- A partial unique index (case_id is NULL for a proposal on no case, and
-- NULLs never collide): the app's cron reads open proposals and then
-- inserts, so two overlapping runs could both propose the same action;
-- this makes the second insert fail (23505). Re-runnable; the refusal
-- scan above checked that no duplicate would break it.
CREATE UNIQUE INDEX IF NOT EXISTS agent_proposals_one_open
  ON public.agent_proposals (account_id, agent, case_id, action_hash)
  WHERE status IN ('proposed', 'approved', 'running');

RESET lock_timeout;

NOTIFY pgrst, 'reload schema';
