-- ============================================================
-- 452_meeting_flow_agents.sql — Agent work, phase 4a: meeting follow-ups
-- (meeting_tasks) and failed flows (flow_failures). Two rule-based
-- agents, run from the automations cron after the deal room summary
-- (436) as the service role, that only PROPOSE (428's agent_proposals)
-- the queue tools meeting_action_task {sessionId, itemIndex} and
-- flow_failure_task {flowId, since}: one task, made by the person who
-- approves it, as their own. Nothing is sent to anyone; no AI.
--
--  1. agent_keys() and agent_settings_agent_check gain 'flow_failures'
--     and 'meeting_tasks' (431's switch: ON by default, the product
--     owner's call for every agent, since an agent only proposes; a
--     missing row is on). AGENT_KEYS in
--     src/lib/agent-work/agents/keys.ts restates them (keys.test.ts reads
--     this file); verify-case-agents.sql compares the two lists here.
--  2. agent_meeting_task_items(account, now, limit): one row per action
--     item still to propose. A note taker session (359) of the workspace
--     whose notes are 'ready', that ended in the last 7 days
--     (MEETING_LOOKBACK_DAYS) and holds at least one action item (an
--     object whose `task` is a string with a non-blank character: the
--     items notes-format.ts reads, in the same order, so an index means
--     the same item to the handler); its first 10 items
--     (MEETING_ITEMS_MAX), each index only while no meeting_tasks
--     proposal ever named it (any status: a rejected item is never asked
--     again). The assignee is the session's requested_by while their
--     profile in that workspace is live staff (not deactivated, not a
--     bank guest), at least an agent; else the session is left out
--     (nobody else is asked). Oldest meeting first, then by index, at
--     most p_limit (1 .. 2000) items. Ids, an index, a count and a time.
--  3. agent_flow_failure_flows(account, now, min, limit): an active flow
--     of the workspace with at least p_min failed runs that ended after
--     the later of now - 7 days (FLOW_LOOKBACK_DAYS) and the newest
--     created_at, decided_at or executed_at of the flow's flow_failures
--     proposals (any status: the task counts every failure since its
--     `since` up to its run, so one that ended before the decision is
--     already counted), and no open one (proposed, approved, running).
--     `since` is the first of those failures, to the millisecond (as toISOString writes it), so
--     the proposal's args are the same on every run until it is decided
--     and 436's agent_proposals_one_open_record refuses a racing second
--     one; the task counts the failures from it (>=). The assignee is
--     the flow's user_id while their profile in the workspace is an
--     owner/admin and live (flows are admin-only in the app), else the
--     workspace's live owner/admin with the lowest user id; nobody: left
--     out. Oldest failure first, at most p_limit (1 .. 2000). Ids, a count and a time.
--  4. agent_proposals_record_idx: the agent's proposals on one record with
--     no case, newest first; (2) and (3) ask it for every row.
--
-- Assignees are auth user ids (profiles.user_id, agent_proposals.
-- assignee_user_id, as 433 and 436), each checked against the profile in
-- that workspace; the app checks them again (proposals.ts liveStaff).
-- 428's agent_proposals_concept_check (a name pattern) already takes the
-- two records, 'notetaker_session' and 'flow': no CHECK changes there.
-- Both functions are the service role's only.
--
-- Restates 436's agent_keys() and the CHECK: apply in order, once.
-- Re-running 431, 433 or 436 after this file takes the two keys out of
-- agent_keys() again (both agents then off, their switches refused); and
-- once a workspace has stored a switch for either, that re-run's CHECK
-- fails on the row. Re-run 452 after it.
--
-- Apply after 451, as a superuser or BYPASSRLS role (the functions read
-- RLS-forced tables: notetaker_sessions, agent_proposals). Additive for
-- the previous build (it never asks for the new keys). Re-runnable.
-- docs/agents/agent-work.md, verify-meeting-flow-agents.sql.
-- ============================================================

SET lock_timeout = '5s';

-- Precondition, before any change (as 431 / 433 / 436): the refusal is
-- stored and the session made read-only, the next statement raises it.
-- Widening the CHECK cannot fail on existing rows (every stored key is
-- still listed) and the index is not unique, so nothing else is scanned.
DO $$
DECLARE
  v_refusal text := '';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    v_refusal := '452 must be applied by a superuser or BYPASSRLS role (its functions read RLS-forced tables)';
  -- to_regclass / to_regprocedure, not casts: a cast to a missing object
  -- throws while the statement is planned, before the refusal is stored.
  ELSIF to_regclass('public.agent_settings') IS NULL
     OR to_regprocedure('public.agent_keys()') IS NULL
     OR to_regclass('public.agent_proposals') IS NULL
     OR to_regclass('public.agent_proposals_one_open_record') IS NULL
     OR to_regclass('public.notetaker_sessions') IS NULL
     OR to_regclass('public.flows') IS NULL
     OR to_regclass('public.flow_runs') IS NULL
     OR to_regclass('public.profiles') IS NULL THEN
    v_refusal := '452: agent_settings and agent_keys (431), agent_proposals (428) and its one-open-record index (436), notetaker_sessions (359), flows, flow_runs (010) or profiles is missing';
  END IF;
  PERFORM set_config('mf452.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('mf452.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '452 refused, nothing changed (this session is now read-only; reconnect): %',
      current_setting('mf452.refusal')
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;

-- ---------- 1: the switches ----------

-- The agents, sorted. Also in agent_settings_agent_check; AGENT_KEYS in TS.
CREATE OR REPLACE FUNCTION public.agent_keys()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$ SELECT ARRAY['bank_pack', 'deal_room_summary', 'flow_failures', 'meeting_tasks', 'missing_docs', 'sla_risk']::text[] $$;

REVOKE ALL ON FUNCTION public.agent_keys() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.agent_keys() TO authenticated, service_role;

-- One statement, so the table is never without its CHECK.
ALTER TABLE public.agent_settings
  DROP CONSTRAINT IF EXISTS agent_settings_agent_check,
  ADD CONSTRAINT agent_settings_agent_check CHECK (agent IN ('bank_pack', 'deal_room_summary', 'flow_failures', 'meeting_tasks', 'missing_docs', 'sla_risk'));

COMMENT ON TABLE public.agent_settings IS
  'Agent work: one on/off switch per agent per workspace; a missing row is on. Written only by agent_set_enabled. Migrations 431, 433, 436, 452.';

-- ---------- 4 (first, for 2 and 3): an agent's proposals on a record ----------

-- The functions below ask, per session or flow, for the agent's proposals
-- on it whatever their status; 436's unique index covers open ones only.
CREATE INDEX IF NOT EXISTS agent_proposals_record_idx
  ON public.agent_proposals (account_id, agent, record_id, created_at DESC)
  WHERE case_id IS NULL;

-- ---------- 2: the meeting action items still to propose ----------

CREATE OR REPLACE FUNCTION public.agent_meeting_task_items(p_account_id uuid, p_now timestamptz,
  p_limit integer DEFAULT 100)
RETURNS TABLE (account_id uuid, session_id uuid, item_index integer, item_count integer,
  ended_at timestamptz, assignee uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH sessions AS MATERIALIZED (
    SELECT s.id, s.account_id, s.ended_at, s.requested_by,
           -- The items notes-format.ts reads: an object with a task that
           -- is not blank. Its index among those is the handler's index.
           (SELECT count(*)::integer
              FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.notes -> 'action_items') = 'array'
                                             THEN s.notes -> 'action_items'
                                             ELSE '[]'::jsonb END) e
             WHERE jsonb_typeof(e) = 'object'
               AND jsonb_typeof(e -> 'task') = 'string'
               AND (e ->> 'task') ~ '\S') AS item_count
      FROM public.notetaker_sessions s
     WHERE s.account_id = p_account_id
       AND p_now IS NOT NULL
       AND s.notes_status = 'ready'
       AND s.ended_at > p_now - interval '7 days'
       AND s.ended_at <= p_now
       AND s.requested_by IS NOT NULL
       -- Whoever sent the bot, while they are live staff of this
       -- workspace and at least an agent. Nobody else is asked.
       AND EXISTS (SELECT 1 FROM public.profiles p
                    WHERE p.user_id = s.requested_by AND p.account_id = s.account_id
                      AND p.deactivated_at IS NULL
                      AND p.account_role IN ('owner', 'admin', 'team_leader', 'agent'))
  )
  SELECT x.account_id, x.id AS session_id, i.n AS item_index, x.item_count, x.ended_at,
         x.requested_by AS assignee
    FROM sessions x
    CROSS JOIN LATERAL generate_series(0, least(x.item_count, 10) - 1) AS i(n)
   WHERE x.item_count > 0
     -- Ever proposed, in any status: a rejected item is never asked again.
     -- Compared as JSON, so a stray value can never make a cast throw.
     AND NOT EXISTS (SELECT 1 FROM public.agent_proposals p
                      WHERE p.account_id = x.account_id
                        AND p.agent = 'meeting_tasks'
                        AND p.case_id IS NULL
                        AND p.record_id = x.id
                        AND p.concept = 'notetaker_session'
                        AND p.args -> 'itemIndex' = to_jsonb(i.n))
   ORDER BY x.ended_at, x.id, i.n
   LIMIT least(greatest(coalesce(p_limit, 100), 1), 2000)
$$;

REVOKE ALL ON FUNCTION public.agent_meeting_task_items(uuid, timestamptz, integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.agent_meeting_task_items(uuid, timestamptz, integer)
  TO service_role;

-- ---------- 3: the active flows that failed ----------

CREATE OR REPLACE FUNCTION public.agent_flow_failure_flows(p_account_id uuid, p_now timestamptz,
  p_min_failures integer, p_limit integer DEFAULT 100)
RETURNS TABLE (account_id uuid, flow_id uuid, since timestamptz, failed_runs integer, assignee uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH active AS MATERIALIZED (
    SELECT f.id, f.account_id, f.user_id,
           -- After the newest thing that happened to a proposal on it (any
           -- status): its creation, its decision or its run. The handler
           -- counts every failure ended since `since` with no upper bound,
           -- so a failure between a proposal's creation and its decision
           -- is already in that task's count and is not proposed again.
           greatest(p_now - interval '7 days',
                    (SELECT max(greatest(p.created_at,
                                         coalesce(p.decided_at, p.created_at),
                                         coalesce(p.executed_at, p.created_at)))
                       FROM public.agent_proposals p
                      WHERE p.account_id = f.account_id
                        AND p.agent = 'flow_failures'
                        AND p.case_id IS NULL
                        AND p.record_id = f.id
                        AND p.concept = 'flow')) AS after
      FROM public.flows f
     WHERE f.account_id = p_account_id
       AND p_now IS NOT NULL
       AND f.status = 'active'
       -- Open: wait for it.
       AND NOT EXISTS (SELECT 1 FROM public.agent_proposals p
                        WHERE p.account_id = f.account_id
                          AND p.agent = 'flow_failures'
                          AND p.case_id IS NULL
                          AND p.record_id = f.id
                          AND p.concept = 'flow'
                          AND p.status IN ('proposed', 'approved', 'running'))
  ), failed AS MATERIALIZED (
    SELECT a.id, a.account_id, a.user_id, r.first_at, r.n
      FROM active a
      CROSS JOIN LATERAL (
        SELECT min(fr.ended_at) AS first_at, count(*)::integer AS n
          FROM public.flow_runs fr
         WHERE fr.flow_id = a.id AND fr.account_id = a.account_id
           AND fr.status = 'failed'
           AND fr.ended_at > a.after AND fr.ended_at <= p_now) r
     WHERE r.n >= greatest(coalesce(p_min_failures, 1), 1)
  ), cand AS MATERIALIZED (
    SELECT x.account_id, x.id AS flow_id, x.first_at, x.n,
           coalesce(
             -- The flow's own author, while an owner/admin here (flows are
             -- admin-only in the app) and live staff.
             (SELECT p.user_id FROM public.profiles p
               WHERE p.user_id = x.user_id AND p.account_id = x.account_id
                 AND p.deactivated_at IS NULL
                 AND p.account_role IN ('owner', 'admin')
               LIMIT 1),
             -- Else an owner/admin: the lowest user id, so the choice is stable.
             (SELECT p.user_id FROM public.profiles p
               WHERE p.account_id = x.account_id
                 AND p.deactivated_at IS NULL
                 AND p.account_role IN ('owner', 'admin')
               ORDER BY p.user_id
               LIMIT 1)) AS assignee
      FROM failed x
  )
  SELECT c.account_id, c.flow_id, date_trunc('milliseconds', c.first_at) AS since,
         c.n AS failed_runs, c.assignee
    FROM cand c
   WHERE c.assignee IS NOT NULL
   ORDER BY c.first_at, c.flow_id
   LIMIT least(greatest(coalesce(p_limit, 100), 1), 2000)
$$;

REVOKE ALL ON FUNCTION public.agent_flow_failure_flows(uuid, timestamptz, integer, integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.agent_flow_failure_flows(uuid, timestamptz, integer, integer)
  TO service_role;

RESET lock_timeout;

NOTIFY pgrst, 'reload schema';
