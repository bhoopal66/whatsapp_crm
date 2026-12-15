-- ============================================================
-- 433_bank_pack_agent.sql — Agent work, phase 3a: the bank pack agent
-- (bank_pack). A rule-based agent that runs from the automations cron
-- with the case agents (431) as the service role and only PROPOSES
-- (428's agent_proposals) the queue tool case_file_build: build the
-- case's bank file (182's one PDF), as the person who approves it. The
-- build is stored and recorded, never sent anywhere: Compass and the
-- coordinator still submit. A person approves each proposal on
-- /agent-work.
--
--  1. agent_keys() and agent_settings_agent_check gain 'bank_pack' (431's
--     switch: ON by default, the product owner's call 2026-12-14, since
--     an agent only proposes; a missing row is on). The keys are still
--     listed twice; verify-case-agents.sql compares them, and AGENT_KEYS
--     in src/lib/agent-work/agents/keys.ts restates them (keys.test.ts
--     reads this file).
--  2. agent_bank_pack_cases(account, now, limit): one workspace's open
--     cases in stage Review that could be built now and have no ready
--     build yet: 181's case_file_ready (every required document has a
--     passed file) and 366/376's Ready check (desk_case_ready_eval:
--     validity for the bank's minimum, and the reviewer's sign-off when
--     the workspace's reviewer is on) both pass, no case_file_builds row
--     is 'ready', and no withdrawal request is in a live state (429).
--     Each row names the person who would build it: the case's
--     coordinator while they still hold the case's bank (161's
--     case_holds_bank over 133's coordinator_banks) and 182 lets them
--     build (case_role coordinator, team_lead, admin or super_admin),
--     else the leader of a team the case's agent is in who could build
--     it (lowest user id first, so the choice is stable); a case with
--     neither is left out. A case with a bank_pack proposal that is open
--     (proposed, approved, running) or made at or after its `since` is
--     left out too, so the limit is spent on cases the app could still
--     propose (the app screens again). `since`
--     is when the case last entered its stage or a file last passed,
--     whichever is later: the agent proposes once per such window, so a
--     rejected build comes back only once the case has changed. Oldest
--     case first, at most p_limit (1 .. 2000), per workspace so one busy
--     workspace cannot use up the cron run's read for the others. No
--     customer text: ids, the bank code and times. Service role only.
--
-- Restates 431's agent_keys(): apply in order, once. Re-running 431
-- after this file takes bank_pack out of agent_keys() again, which
-- turns the agent off (agent_enabled reads an unknown key as off) and
-- refuses its switch; re-run 433 after it. The CHECK is not touched by
-- a re-run of 431 (431 creates the table only if it is missing).
--
-- Apply after 431, as a superuser or BYPASSRLS role (the function reads
-- RLS-forced tables, as 366's do). Additive for the previous build
-- (an older app never asks for bank_pack). Re-runnable.
-- docs/agents/agent-work.md, verify-bank-pack-agent.sql.
-- ============================================================

SET lock_timeout = '5s';

-- Precondition, before any change. As 431: the check stores the refusal
-- and makes the session read-only without raising (so it persists under
-- autocommit), the next statement raises it; a plain `psql -f` carries
-- on and the read-only session refuses every later statement. Widening
-- the CHECK cannot fail on existing rows (every stored key is still
-- listed), so nothing else is scanned.
DO $$
DECLARE
  v_refusal text := '';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    v_refusal := '433 must be applied by a superuser or BYPASSRLS role (agent_bank_pack_cases reads RLS-forced tables)';
  -- to_regclass / to_regprocedure, not casts: a cast to a missing object
  -- throws while the statement is planned, before the refusal is stored.
  ELSIF to_regclass('public.agent_settings') IS NULL
     OR to_regprocedure('public.agent_keys()') IS NULL
     OR to_regclass('public.cases') IS NULL
     OR to_regclass('public.case_file_builds') IS NULL
     OR to_regclass('public.case_document_files') IS NULL
     OR to_regclass('public.case_stage_history') IS NULL
     OR to_regclass('public.case_withdrawal_requests') IS NULL
     OR to_regclass('public.teams') IS NULL
     OR to_regclass('public.team_members') IS NULL
     OR to_regprocedure('public.case_file_ready(uuid)') IS NULL
     OR to_regprocedure('public.desk_case_ready_eval(uuid, timestamp with time zone)') IS NULL
     OR to_regprocedure('public.case_holds_bank(uuid, uuid, text)') IS NULL
     OR to_regprocedure('public.case_role(uuid, uuid)') IS NULL THEN
    v_refusal := '433: agent_settings and agent_keys (431), cases, case_file_builds (182), case_document_files, case_stage_history, case_withdrawal_requests (429), teams, team_members, case_file_ready (181), desk_case_ready_eval (366), case_holds_bank or case_role (161) is missing';
  END IF;
  PERFORM set_config('bp433.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('bp433.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '433 refused, nothing changed (this session is now read-only; reconnect): %',
      current_setting('bp433.refusal')
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;

-- ---------- 1: the switch ----------

-- The agents, sorted (431's list and bank_pack). Also in
-- agent_settings_agent_check; AGENT_KEYS in TS.
CREATE OR REPLACE FUNCTION public.agent_keys()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$ SELECT ARRAY['bank_pack', 'missing_docs', 'sla_risk']::text[] $$;

REVOKE ALL ON FUNCTION public.agent_keys() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.agent_keys() TO authenticated, service_role;

-- One statement, so the table is never without its CHECK.
ALTER TABLE public.agent_settings
  DROP CONSTRAINT IF EXISTS agent_settings_agent_check,
  ADD CONSTRAINT agent_settings_agent_check CHECK (agent IN ('bank_pack', 'missing_docs', 'sla_risk'));

COMMENT ON TABLE public.agent_settings IS
  'Agent work: one on/off switch per case agent per workspace; a missing row is on. Written only by agent_set_enabled. Migrations 431, 433.';

-- ---------- 2: the cases ready to build ----------

CREATE OR REPLACE FUNCTION public.agent_bank_pack_cases(p_account_id uuid, p_now timestamptz,
  p_limit integer DEFAULT 100)
RETURNS TABLE (account_id uuid, case_id uuid, bank_code text, since timestamptz, assignee uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH review AS MATERIALIZED (
    -- The cheap filters first: open, in Review, no ready build, no live
    -- withdrawal request.
    SELECT c.id, c.account_id, c.bank_code, c.stage, c.opened_at, c.agent_id, c.coordinator_id
      FROM public.cases c
     WHERE c.account_id = p_account_id
       AND p_now IS NOT NULL
       AND c.closed_at IS NULL
       AND c.stage = 'Review'
       AND NOT EXISTS (SELECT 1 FROM public.case_file_builds b
                        WHERE b.case_id = c.id AND b.account_id = c.account_id AND b.status = 'ready')
       AND NOT EXISTS (SELECT 1 FROM public.case_withdrawal_requests w
                        WHERE w.case_id = c.id AND w.account_id = c.account_id
                          AND w.state IN ('interview', 'feedback', 'awaiting_leader', 'approved', 'submitted'))
  ), ready AS MATERIALIZED (
    SELECT r.*
      FROM review r
     WHERE public.case_file_ready(r.id)
       AND coalesce((public.desk_case_ready_eval(r.id, p_now) ->> 'ready')::boolean, false)
  ), cand AS MATERIALIZED (
    SELECT r.account_id,
           r.id AS case_id,
           r.bank_code,
           r.opened_at,
           greatest(r.opened_at,
                    (SELECT max(h.changed_at) FROM public.case_stage_history h
                      WHERE h.case_id = r.id AND h.to_stage = r.stage),
                    (SELECT max(coalesce(f.passed_at, f.classified_at)) FROM public.case_document_files f
                      WHERE f.case_id = r.id AND f.status = 'passed')) AS since,
           CASE
             WHEN r.coordinator_id IS NOT NULL
                  AND public.case_holds_bank(r.account_id, r.coordinator_id, r.bank_code)
                  AND coalesce(public.case_role(r.id, r.coordinator_id)
                                 IN ('coordinator', 'team_lead', 'admin', 'super_admin'), false)
               THEN r.coordinator_id
             ELSE (SELECT t.leader_user_id
                     FROM public.teams t
                     JOIN public.team_members m ON m.team_id = t.id AND m.account_id = t.account_id
                    WHERE t.account_id = r.account_id AND m.account_id = r.account_id
                      AND m.user_id = r.agent_id AND t.leader_user_id IS NOT NULL
                      AND coalesce(public.case_role(r.id, t.leader_user_id)
                                     IN ('team_lead', 'admin', 'super_admin'), false)
                    ORDER BY t.leader_user_id
                    LIMIT 1)
           END AS assignee
      FROM ready r
  )
  -- The limit is taken after what the app would drop anyway, so the
  -- oldest cases cannot starve the rest: a case nobody could build, one
  -- with an open bank_pack proposal, one already proposed since `since`.
  SELECT c.account_id, c.case_id, c.bank_code, c.since, c.assignee
    FROM cand c
   WHERE c.assignee IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.agent_proposals p
                      WHERE p.case_id = c.case_id AND p.account_id = c.account_id
                        AND p.agent = 'bank_pack'
                        AND (p.status IN ('proposed', 'approved', 'running')
                             OR p.created_at >= c.since))
   ORDER BY c.opened_at, c.case_id
   LIMIT least(greatest(coalesce(p_limit, 100), 1), 2000)
$$;

REVOKE ALL ON FUNCTION public.agent_bank_pack_cases(uuid, timestamptz, integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.agent_bank_pack_cases(uuid, timestamptz, integer)
  TO service_role;

RESET lock_timeout;

NOTIFY pgrst, 'reload schema';
