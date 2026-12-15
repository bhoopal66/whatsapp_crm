-- ============================================================
-- 435_deal_room_summary_agent.sql — Agent work, phase 3b: deal room
-- summaries (deal_room_summary). A rule-based trigger, run from the
-- automations cron with the case agents (431, 433) as the service role,
-- that only PROPOSES (428's agent_proposals) the queue tool
-- deal_room_summarise: summarise the room's new group messages into its
-- Team notes (the room's `deal_room` kind chat channel, whose messages a
-- bank guest never reads). The AI is called only when a person approves,
-- as that person, after masking; nothing reaches a guest or a customer.
--
--  1. agent_keys() and agent_settings_agent_check gain
--     'deal_room_summary' (431's switch: ON by default, as every agent:
--     an agent only proposes; a missing row is on). AGENT_KEYS in
--     src/lib/agent-work/agents/keys.ts restates them (keys.test.ts
--     reads this file).
--  2. agent_deal_room_summary_since(account, room): when the room's last
--     summary ends: the `upto` of the newest summary note in its Team
--     notes (a system post whose meta source is 'deal_room_summary'),
--     else the room's opening (opened_at, else created_at). Service role
--     only; a time, never text. The app's handler and (3) both ask it.
--  3. agent_deal_room_summary_rooms(account, now, min, limit): one
--     workspace's open rooms with at least p_min group messages (not
--     'system') after their `since`, and the room's assignee: a staff
--     manager of the room as 088/312's deal_room_can_manage counts one
--     without a session: an admin of the room's channel, else the owner
--     of the room's contact; each a live staff member of the workspace
--     (not deactivated, not a bank guest) and at least an agent; lowest
--     user id first among the channel's admins, so the choice is stable.
--     A room with nobody is left out, and so is one with a
--     deal_room_summary proposal open (proposed, approved, running) or
--     made at or after its `since`, before the limit is taken. Oldest
--     `since` first, at most p_limit (1 .. 2000) per workspace. Ids,
--     counts and times only. Service role only.
--  4. ai_usage_log mode 'deal_room_summary', appended to the list the
--     CHECK has now (as 290 / 429 / 432), only while it is missing.
--
-- Restates 433's agent_keys(): apply in order, once. Re-running 431 or
-- 433 after this file takes deal_room_summary out of agent_keys() again
-- (the agent is then off and its switch refused); re-run 435 after it.
--
-- Apply after 434, as a superuser or BYPASSRLS role (the functions read
-- RLS-forced tables: internal_messages, chat_channel_members). Additive
-- for the previous build. Re-runnable.
-- docs/agents/agent-work.md, verify-deal-room-summary-agent.sql.
-- ============================================================

SET lock_timeout = '5s';

-- Precondition, before any change (as 431 / 433): the refusal is stored
-- and the session made read-only, the next statement raises it.
DO $$
DECLARE
  v_refusal text := '';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    v_refusal := '435 must be applied by a superuser or BYPASSRLS role (its functions read RLS-forced tables)';
  ELSIF to_regclass('public.agent_settings') IS NULL
     OR to_regprocedure('public.agent_keys()') IS NULL
     OR to_regclass('public.agent_proposals') IS NULL
     OR to_regclass('public.deal_rooms') IS NULL
     OR to_regclass('public.group_messages') IS NULL
     OR to_regclass('public.chat_channels') IS NULL
     OR to_regclass('public.chat_channel_members') IS NULL
     OR to_regclass('public.internal_messages') IS NULL
     OR to_regclass('public.contacts') IS NULL
     OR to_regclass('public.profiles') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_constraint
                     WHERE conrelid = to_regclass('public.ai_usage_log')
                       AND conname = 'ai_usage_log_mode_check') THEN
    v_refusal := '435: agent_settings and agent_keys (431), agent_proposals (428), deal_rooms, group_messages (088), chat_channels, chat_channel_members, internal_messages (087), contacts, profiles or ai_usage_log_mode_check is missing';
  END IF;
  PERFORM set_config('drs435.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('drs435.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '435 refused, nothing changed (this session is now read-only; reconnect): %',
      current_setting('drs435.refusal')
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;

-- ---------- 1: the switch ----------

-- The agents, sorted. Also in agent_settings_agent_check; AGENT_KEYS in TS.
CREATE OR REPLACE FUNCTION public.agent_keys()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$ SELECT ARRAY['bank_pack', 'deal_room_summary', 'missing_docs', 'sla_risk']::text[] $$;

REVOKE ALL ON FUNCTION public.agent_keys() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.agent_keys() TO authenticated, service_role;

-- One statement, so the table is never without its CHECK.
ALTER TABLE public.agent_settings
  DROP CONSTRAINT IF EXISTS agent_settings_agent_check,
  ADD CONSTRAINT agent_settings_agent_check CHECK (agent IN ('bank_pack', 'deal_room_summary', 'missing_docs', 'sla_risk'));

COMMENT ON TABLE public.agent_settings IS
  'Agent work: one on/off switch per agent per workspace; a missing row is on. Written only by agent_set_enabled. Migrations 431, 433, 435.';

-- ---------- 2: where the last summary ends ----------

-- The meta's `upto` is the created_at of the newest group message the
-- summary read, as PostgREST wrote it; read only when it looks like a
-- time, so a stray value can never make the cast throw.
CREATE OR REPLACE FUNCTION public.agent_deal_room_summary_since(p_account_id uuid, p_room_id uuid)
RETURNS timestamptz
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT greatest(
           coalesce(r.opened_at, r.created_at),
           (SELECT max(CASE WHEN m.meta ->> 'upto' ~ '^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d{1,6})?(Z|[+-]\d\d(:?\d\d)?)$'
                            THEN (m.meta ->> 'upto')::timestamptz
                            ELSE m.created_at END)
              FROM public.internal_messages m
             WHERE m.channel_id = r.channel_id
               AND m.account_id = r.account_id
               AND m.author_kind = 'system'
               AND m.meta ->> 'source' = 'deal_room_summary'))
    FROM public.deal_rooms r
   WHERE r.id = p_room_id AND r.account_id = p_account_id
$$;

REVOKE ALL ON FUNCTION public.agent_deal_room_summary_since(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.agent_deal_room_summary_since(uuid, uuid) TO service_role;

-- ---------- 3: the rooms with enough new messages ----------

CREATE OR REPLACE FUNCTION public.agent_deal_room_summary_rooms(p_account_id uuid, p_now timestamptz,
  p_min_messages integer, p_limit integer DEFAULT 100)
RETURNS TABLE (account_id uuid, room_id uuid, since timestamptz, new_messages integer, assignee uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH rooms AS MATERIALIZED (
    SELECT r.id, r.account_id, r.channel_id, r.contact_id,
           public.agent_deal_room_summary_since(r.account_id, r.id) AS since
      FROM public.deal_rooms r
     WHERE r.account_id = p_account_id
       AND p_now IS NOT NULL
       AND r.status = 'open'
  ), counted AS MATERIALIZED (
    SELECT x.*,
           (SELECT count(*)::integer FROM public.group_messages g
             WHERE g.room_id = x.id AND g.account_id = x.account_id
               AND g.type <> 'system'
               AND g.created_at > x.since AND g.created_at <= p_now) AS new_messages
      FROM rooms x
  ), cand AS MATERIALIZED (
    SELECT c.account_id, c.id AS room_id, c.since, c.new_messages,
           coalesce(
             (SELECT m.user_id
                FROM public.chat_channel_members m
                JOIN public.profiles p ON p.user_id = m.user_id AND p.account_id = c.account_id
               WHERE m.channel_id = c.channel_id AND m.role = 'admin'
                 AND p.deactivated_at IS NULL
                 AND p.account_role IN ('owner', 'admin', 'team_leader', 'agent')
               ORDER BY m.user_id
               LIMIT 1),
             (SELECT p.user_id
                FROM public.contacts k
                JOIN public.profiles p ON p.user_id = k.user_id AND p.account_id = k.account_id
               WHERE k.id = c.contact_id AND k.account_id = c.account_id
                 AND p.deactivated_at IS NULL
                 AND p.account_role IN ('owner', 'admin', 'team_leader', 'agent')
               LIMIT 1)) AS assignee
      FROM counted c
     WHERE c.new_messages >= greatest(coalesce(p_min_messages, 1), 1)
  )
  SELECT c.account_id, c.room_id, c.since, c.new_messages, c.assignee
    FROM cand c
   WHERE c.assignee IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.agent_proposals p
                      WHERE p.account_id = c.account_id
                        AND p.agent = 'deal_room_summary'
                        AND p.concept = 'deal_room' AND p.record_id = c.room_id
                        AND (p.status IN ('proposed', 'approved', 'running')
                             OR p.created_at >= c.since))
   ORDER BY c.since, c.room_id
   LIMIT least(greatest(coalesce(p_limit, 100), 1), 2000)
$$;

REVOKE ALL ON FUNCTION public.agent_deal_room_summary_rooms(uuid, timestamptz, integer, integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.agent_deal_room_summary_rooms(uuid, timestamptz, integer, integer)
  TO service_role;

-- ---------- 4: the usage mode ----------

-- Added to the list ai_usage_log_mode_check has now, only while it is
-- missing (as 290 / 429 / 432).
DO $$
DECLARE
  v_def text := (SELECT pg_get_constraintdef(oid) FROM pg_constraint
                  WHERE conrelid = 'public.ai_usage_log'::regclass
                    AND conname = 'ai_usage_log_mode_check');
  v_modes text;
BEGIN
  IF v_def LIKE '%''deal_room_summary''%' THEN
    RETURN;
  END IF;
  SELECT string_agg(quote_literal(x.mode), ', ' ORDER BY x.n) INTO v_modes
    FROM (SELECT m[1] AS mode, n
            FROM regexp_matches(v_def, '''([^'']+)''', 'g') WITH ORDINALITY AS r(m, n)
          UNION ALL SELECT 'deal_room_summary', 1000000) x;
  EXECUTE format('ALTER TABLE public.ai_usage_log
    DROP CONSTRAINT ai_usage_log_mode_check,
    ADD CONSTRAINT ai_usage_log_mode_check CHECK (mode IN (%s)) NOT VALID', v_modes);
END $$;
ALTER TABLE public.ai_usage_log VALIDATE CONSTRAINT ai_usage_log_mode_check;

RESET lock_timeout;

NOTIFY pgrst, 'reload schema';
