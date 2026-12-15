-- ============================================================
-- 434_case_live_withdrawals.sql — which of these cases have a live
-- withdrawal request, for the service role.
--
-- 429 leaves its tables with no direct grant for anyone, the service role
-- included: they are reached through functions only. The case agents
-- (431, 433) and the case Assistant's task and build tools read
-- case_withdrawal_requests directly all the same, so against a real
-- database every agent run with something to propose failed ("permission
-- denied for table case_withdrawal_requests"), and so did every approved
-- task or build. Found by the bank pack agent's first end-to-end run
-- (2026-12-15): the unit tests' stand-in databases refused nothing, and
-- production had no finding or timer for an agent to act on yet.
--
-- case_live_withdrawals(account, cases) answers the one question they ask:
-- the cases among `cases`, in that workspace, whose request is in a live
-- state (429's case_withdrawal_requests_one_live, so at most one row per
-- case). Ids and the state only, never the reason or a note. Service role
-- only: the caller has checked the workspace. The states are also
-- LIVE_WITHDRAWAL_STATES in TS (keys.test.ts reads 429 and this file).
--
-- Apply after 429, as a superuser or BYPASSRLS role: the table is FORCE
-- RLS with no policy, so owned by anyone else the function would answer
-- "no withdrawal" for every case. Additive for the previous build.
-- Re-runnable, in any order with 431 and 433.
-- docs/agents/agent-work.md, verify-case-agents.sql.
-- ============================================================

SET lock_timeout = '5s';

-- As 433: the refusal is stored and the session made read-only without
-- raising (so it holds under autocommit), and the next statement raises.
DO $$
DECLARE
  v_refusal text := '';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    v_refusal := '434 must be applied by a superuser or BYPASSRLS role (case_live_withdrawals reads an RLS-forced table)';
  ELSIF to_regclass('public.case_withdrawal_requests') IS NULL THEN
    v_refusal := '434: case_withdrawal_requests (429) is missing';
  END IF;
  PERFORM set_config('lw434.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('lw434.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '434 refused, nothing changed (this session is now read-only; reconnect): %',
      current_setting('lw434.refusal')
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.case_live_withdrawals(p_account_id uuid, p_case_ids uuid[])
RETURNS TABLE (account_id uuid, case_id uuid, state text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT w.account_id, w.case_id, w.state
    FROM public.case_withdrawal_requests w
   WHERE w.account_id = p_account_id
     AND w.case_id = ANY (p_case_ids)
     AND w.state IN ('interview', 'feedback', 'awaiting_leader', 'approved', 'submitted')
$$;

REVOKE ALL ON FUNCTION public.case_live_withdrawals(uuid, uuid[])
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.case_live_withdrawals(uuid, uuid[]) TO service_role;

RESET lock_timeout;

NOTIFY pgrst, 'reload schema';
