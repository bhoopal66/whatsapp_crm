-- ============================================================
-- 437_agent_run_lost.sql — Agent work: a run that never finished no
-- longer blocks its record for good.
--
-- Running an approved proposal claims it (428: approved -> running) and
-- marks the outcome at the end (executed or failed). A run cut off in
-- between (the app restarted, or the database did not answer the mark)
-- left the proposal 'running' for ever: nothing ended that status, so
-- the one-open indexes (431's for a case, 436's for a room) refused
-- every later proposal of the same action on that record, and the screen
-- said "Running" without end.
--
--  1. agent_proposals.claimed_at: when its run claimed it.
--  2. agent_proposal_claim (428's body) also sets it. A run going on
--     while this file is applied gets the time of that: its approval may
--     be days old, and the next sweep would end it while it runs.
--  3. agent_proposal_expire (428's body; the automations cron's sweep,
--     every 5 minutes) also ends a proposal still 'running' an hour after
--     its claim (after its decision, when claimed_at is NULL: a claim by
--     a re-applied 428): 'failed' with the code RUN_LOST. An hour is far
--     past the longest run, which is one web request. It is never given
--     back to run again: the action may have been done, so a person looks
--     first (AgentWork.failures says so). The record can then be proposed
--     on again. It answers how many it ended, expired and lost together.
--
-- Restates 428's agent_proposal_claim and agent_proposal_expire: apply
-- in order, once. Re-running 428 after this file puts its bodies back (a
-- lost run then stays 'running' again, nothing else changes); re-run 437
-- after it.
--
-- Apply after 436. Additive for the previous build, which calls both
-- functions already. Re-runnable.
-- docs/agents/agent-work.md, verify-agent-run-lost.sql.
-- ============================================================

SET lock_timeout = '5s';

ALTER TABLE public.agent_proposals ADD COLUMN IF NOT EXISTS claimed_at timestamptz NULL;

COMMENT ON COLUMN public.agent_proposals.claimed_at IS
  'When its run claimed it (agent_proposal_claim). A proposal still running an hour later ends as failed, RUN_LOST (agent_proposal_expire).';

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
  UPDATE public.agent_proposals SET status = 'running', claimed_at = now() WHERE id = v_row.id;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION public.agent_proposal_claim(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.agent_proposal_claim(uuid) TO service_role;

UPDATE public.agent_proposals SET claimed_at = now() WHERE status = 'running' AND claimed_at IS NULL;

CREATE OR REPLACE FUNCTION public.agent_proposal_expire()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_n    integer;
  v_lost integer;
BEGIN
  UPDATE public.agent_proposals
     SET status = 'expired'
   WHERE status IN ('proposed', 'approved') AND expires_at <= now();
  GET DIAGNOSTICS v_n = ROW_COUNT;
  -- 437: a run nobody will finish. decided_at is set on every running row.
  UPDATE public.agent_proposals
     SET status = 'failed', executed_at = now(), error_code = 'RUN_LOST'
   WHERE status = 'running' AND coalesce(claimed_at, decided_at) <= now() - interval '1 hour';
  GET DIAGNOSTICS v_lost = ROW_COUNT;
  RETURN v_n + v_lost;
END $$;

REVOKE ALL ON FUNCTION public.agent_proposal_expire() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.agent_proposal_expire() TO service_role;

RESET lock_timeout;

NOTIFY pgrst, 'reload schema';
