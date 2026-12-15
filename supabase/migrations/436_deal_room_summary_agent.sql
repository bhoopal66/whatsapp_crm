-- ============================================================
-- 436_deal_room_summary_agent.sql — Agent work, phase 3b: deal room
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
--     of the room's contact, only if they can open the room (a member of
--     its channel, or a workspace owner/admin: 312's deal_room_access;
--     an approval by anyone else could never run); each a live staff
--     member of the workspace (not deactivated, not a bank guest) and at
--     least an agent; lowest user id first among the channel's admins,
--     so the choice is stable.
--     A room with nobody is left out, and so is one with a
--     deal_room_summary proposal open (proposed, approved, running), or
--     one that ended without a summary (rejected, failed, expired) in
--     the last 24 hours (the retry window: SUMMARY_RETRY_HOURS in
--     keys.ts restates it), before the limit is taken. An executed one
--     needs no rule: its note moves `since` past what it summarised.
--     Oldest `since` first, at most p_limit (1 .. 2000) per workspace.
--     Ids, counts and times only. Service role only.
--  4. ai_usage_log mode 'deal_room_summary', appended to the list the
--     CHECK has now (as 290 / 429 / 432), only while it is missing.
--  5. agent_proposals_one_open_record: at most one OPEN proposal of the
--     same action on a record with no case (431's agent_proposals_one_open
--     never collides there: its case_id is NULL), so two overlapping runs
--     cannot both propose one room's summary; the second insert fails
--     (23505, ALREADY_PROPOSED in the app). The precondition refuses the
--     file while duplicates exist, before any change.
--  6. Privacy (229's privacy_extensions): erasing a customer empties the
--     summary notes (body '[erased]', erased_at set, as chat_erase_person
--     does; the meta's `upto` stays, so no summary is proposed again for
--     what was summarised) in the Team notes of every room that is theirs
--     (deal_rooms.contact_id) or has them as a participant (not our
--     number's row). With each note go its forwarded copies, however
--     often one was passed on, the words the edit history keeps of a
--     deleted one (160), and the bells and queued pushes that quote them.
--     The export lists the notes of the customer's own rooms. Deleting a
--     customer deletes their (closed) rooms and leaves the Team notes
--     channels, where no later erase could find the summaries: a trigger
--     on deal_rooms empties them the same way (as 406 does for the chat
--     cards of a deleted chat).
--
-- Restates 433's agent_keys(): apply in order, once. Re-running 431 or
-- 433 after this file takes deal_room_summary out of agent_keys() again
-- (the agent is then off and its switch refused); re-run 436 after it.
--
-- Apply after 435, as a superuser or BYPASSRLS role (the functions read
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
  v_dup     boolean := false;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    v_refusal := '436 must be applied by a superuser or BYPASSRLS role (its functions read RLS-forced tables)';
  ELSIF to_regclass('public.agent_settings') IS NULL
     OR to_regprocedure('public.agent_keys()') IS NULL
     OR to_regclass('public.agent_proposals') IS NULL
     OR to_regclass('public.deal_rooms') IS NULL
     OR to_regclass('public.group_messages') IS NULL
     OR to_regclass('public.chat_channels') IS NULL
     OR to_regclass('public.chat_channel_members') IS NULL
     OR to_regclass('public.internal_messages') IS NULL
     OR to_regclass('public.internal_message_edits') IS NULL
     OR to_regclass('public.chat_notifications') IS NULL
     OR to_regclass('public.push_outbox') IS NULL
     OR to_regclass('public.contacts') IS NULL
     OR to_regclass('public.profiles') IS NULL
     OR to_regclass('public.deal_room_participants') IS NULL
     OR to_regclass('public.privacy_extensions') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_constraint
                     WHERE conrelid = to_regclass('public.ai_usage_log')
                       AND conname = 'ai_usage_log_mode_check') THEN
    v_refusal := '436: agent_settings and agent_keys (431), agent_proposals (428), deal_rooms, deal_room_participants, group_messages (088), chat_channels, chat_channel_members, internal_messages, internal_message_edits, chat_notifications (087), push_outbox (109), contacts, profiles, privacy_extensions (229) or ai_usage_log_mode_check is missing';
  END IF;
  -- Section 5's unique index would fail on existing duplicates: refuse
  -- before the first DDL, not half-way (as 431). EXECUTE, so the table
  -- is not planned before it is known to exist.
  -- Section 6 gives the erase to the owner of the edit history.
  IF v_refusal = '' AND NOT (SELECT pg_has_role(current_user, c.relowner, 'MEMBER') FROM pg_class c
                              WHERE c.oid = to_regclass('public.internal_message_edits')) THEN
    v_refusal := '436: the applying role is not a member of the role that owns internal_message_edits';
  END IF;
  IF v_refusal = '' THEN
    EXECUTE $q$
      SELECT EXISTS (
        SELECT 1 FROM public.agent_proposals p
         WHERE p.case_id IS NULL AND p.status IN ('proposed', 'approved', 'running')
         GROUP BY p.account_id, p.agent, p.record_id, p.action_hash
        HAVING count(*) > 1)
    $q$ INTO v_dup;
    IF v_dup THEN
      v_refusal := '436: agent_proposals holds two open proposals of the same action on one record with no case (same workspace, agent and action_hash); reject or expire the extra ones, then apply again';
    END IF;
  END IF;
  PERFORM set_config('drs436.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('drs436.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '436 refused, nothing changed (this session is now read-only; reconnect): %',
      current_setting('drs436.refusal')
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
  'Agent work: one on/off switch per agent per workspace; a missing row is on. Written only by agent_set_enabled. Migrations 431, 433, 436.';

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
                 -- Whoever approves runs it, and reads the room as
                 -- themselves: without this the owner of the customer who
                 -- is not in the room was asked, failed, and was asked
                 -- again every day.
                 AND (p.account_role IN ('owner', 'admin')
                      OR EXISTS (SELECT 1 FROM public.chat_channel_members m
                                  WHERE m.channel_id = c.channel_id AND m.user_id = k.user_id))
               LIMIT 1)) AS assignee
      FROM counted c
     WHERE c.new_messages >= greatest(coalesce(p_min_messages, 1), 1)
  )
  SELECT c.account_id, c.room_id, c.since, c.new_messages, c.assignee
    FROM cand c
   WHERE c.assignee IS NOT NULL
     -- Open: wait for it. Ended without a summary (rejected, failed,
     -- expired): not again for 24 hours (the retry window,
     -- SUMMARY_RETRY_HOURS) from when it ENDED, not from when it was
     -- proposed or, for an approval that never ran, approved: one that
     -- waited days would otherwise be asked again at once. An expired
     -- one ended at expires_at, whether or not it had been decided. So a
     -- no is not asked again at once and a failure is not retried every
     -- run; after that the room's count decides again. Executed: its
     -- note moved `since`.
     AND NOT EXISTS (SELECT 1 FROM public.agent_proposals p
                      WHERE p.account_id = c.account_id
                        AND p.agent = 'deal_room_summary'
                        AND p.concept = 'deal_room' AND p.record_id = c.room_id
                        AND (p.status IN ('proposed', 'approved', 'running')
                             OR (p.status IN ('rejected', 'failed', 'expired')
                                 AND CASE p.status WHEN 'expired' THEN p.expires_at
                                                   ELSE coalesce(p.executed_at, p.decided_at) END
                                     > p_now - interval '24 hours')))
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

-- ---------- 5: one open proposal per action on a record with no case ----------

-- 431's agent_proposals_one_open keys on case_id, and NULLs never
-- collide: a room's summary (no case) had no such guard. The cron reads
-- the open proposals and then inserts, so two overlapping runs could
-- both propose one room; this makes the second insert fail (23505).
-- Re-runnable; the precondition checked that no duplicate would break it.
CREATE UNIQUE INDEX IF NOT EXISTS agent_proposals_one_open_record
  ON public.agent_proposals (account_id, agent, record_id, action_hash)
  WHERE case_id IS NULL AND status IN ('proposed', 'approved', 'running');

-- ---------- 6: privacy ----------

-- The summary notes of the customer's rooms: a room that is theirs, or
-- one they are a participant of (not our number's row). Read before
-- 222's erase empties the participants (229's extensions run first).
-- Erase covers both; the export (below) only the room's own customer.
-- One deleted or already erased is listed too: the erase looks for its
-- copies and its history all the same.
CREATE OR REPLACE FUNCTION public.privacy_deal_room_summary_ids(p_account uuid, p_contact uuid)
RETURNS uuid[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(array_agg(m.id), '{}')
    FROM public.internal_messages m
    JOIN public.deal_rooms r ON r.channel_id = m.channel_id AND r.account_id = m.account_id
   WHERE p_account IS NOT NULL AND p_contact IS NOT NULL
     AND r.account_id = p_account
     AND (r.contact_id = p_contact
          OR EXISTS (SELECT 1 FROM public.deal_room_participants x
                      WHERE x.room_id = r.id AND x.account_id = p_account
                        AND x.contact_id = p_contact AND x.role IS DISTINCT FROM 'business'))
     AND m.author_kind = 'system'
     AND m.meta ->> 'source' = 'deal_room_summary'
$$;

-- A summary describes the room's own customer; another participant's
-- export gets none of it (it is not their record), though their erase
-- still empties the note.
CREATE OR REPLACE FUNCTION public.privacy_deal_room_summaries_export(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'room_id', r.id, 'body', m.body, 'created_at', m.created_at) ORDER BY m.created_at), '[]'::jsonb)
    FROM public.internal_messages m
    JOIN public.deal_rooms r ON r.channel_id = m.channel_id AND r.account_id = m.account_id
   WHERE m.id = ANY (public.privacy_deal_room_summary_ids(p_account, p_contact))
     AND r.contact_id = p_contact
     AND m.deleted_at IS NULL AND m.erased_at IS NULL
$$;

-- Empties these summary notes and answers the counts. Emptied, not
-- deleted: the meta's `upto` keeps where the summaries ended, so the
-- agent does not summarise again what was erased here. What
-- chat_erase_person (156) clears for a person's messages is cleared here
-- for the notes: a forward is a message of its own in any channel
-- (meta.forwarded names its source), and so is a forward of that one;
-- deleting a message moves its words into internal_message_edits (160);
-- a bell and a queued push quote the message they are about.
CREATE OR REPLACE FUNCTION public.privacy_deal_room_summaries_empty(p_account uuid, p_notes uuid[])
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_next uuid[] := p_notes;
  v_all  uuid[] := '{}';
  v_rows integer;
  v_n    integer := 0;
  v_c    integer := 0;
BEGIN
  -- The notes, then their copies, then the copies of those. Each round is
  -- emptied before its copies are looked for (156): the UPDATE waits for a
  -- change in flight, so a copy made meanwhile is found, and the history
  -- DELETE below sees what that change stored.
  WHILE cardinality(v_next) > 0 LOOP
    UPDATE public.internal_messages m SET body = '[erased]', erased_at = now()
     WHERE m.id = ANY (v_next) AND m.erased_at IS NULL;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF cardinality(v_all) = 0 THEN
      v_n := v_rows;
    ELSE
      v_c := v_c + v_rows;
    END IF;
    v_all := v_all || v_next;
    SELECT coalesce(array_agg(f.id), '{}') INTO v_next
      FROM public.internal_messages f
     WHERE f.account_id = p_account AND f.meta ? 'forwarded'
       AND f.meta -> 'forwarded' ->> 'message_id' = ANY (v_next::text[])
       AND f.id <> ALL (v_all);
  END LOOP;

  IF cardinality(v_all) > 0 THEN
    PERFORM set_config('chat.erase', 'on', true);
    DELETE FROM public.internal_message_edits x WHERE x.message_id = ANY (v_all);
    PERFORM set_config('chat.erase', 'off', true);

    DELETE FROM public.chat_notifications x WHERE x.account_id = p_account AND x.message_id = ANY (v_all);
    DELETE FROM public.notifications x
     WHERE x.account_id = p_account
       AND x.type IN ('chat_mention', 'chat_dm', 'chat_thread_reply', 'chat_broadcast')
       AND x.meta ->> 'message_id' = ANY (v_all::text[]);
    DELETE FROM public.push_outbox x
     WHERE x.account_id = p_account AND x.kind = 'chat_message' AND x.message_id = ANY (v_all);
  END IF;
  RETURN jsonb_build_object('deal_room_summaries', v_n, 'deal_room_summary_copies', v_c);
END;
$$;

-- chat_append_only_guard (087) lets only the table's owner delete edit
-- history, so this one runs as that role (as 172's chat_delete_channel).
DO $$
BEGIN
  EXECUTE format('ALTER FUNCTION public.privacy_deal_room_summaries_empty(uuid, uuid[]) OWNER TO %I',
    (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = 'public.internal_message_edits'::regclass));
END $$;

CREATE OR REPLACE FUNCTION public.privacy_deal_room_summaries_erase(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'counts', public.privacy_deal_room_summaries_empty(p_account, public.privacy_deal_room_summary_ids(p_account, p_contact)),
    'objects', '[]'::jsonb)
$$;

-- A deal room goes with its customer (088's cascade; 280 refuses the
-- delete while the room is open), its Team notes channel does not.
CREATE OR REPLACE FUNCTION public.privacy_deal_room_summaries_room_deleted()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT o.account_id, array_agg(m.id) AS notes
             FROM old_rooms o
             JOIN public.internal_messages m ON m.channel_id = o.channel_id AND m.account_id = o.account_id
            WHERE m.author_kind = 'system' AND m.meta ->> 'source' = 'deal_room_summary'
            GROUP BY o.account_id LOOP
    PERFORM public.privacy_deal_room_summaries_empty(r.account_id, r.notes);
  END LOOP;
  RETURN NULL;
END;
$$;
CREATE OR REPLACE TRIGGER deal_rooms_empty_summaries AFTER DELETE ON public.deal_rooms
  REFERENCING OLD TABLE AS old_rooms
  FOR EACH STATEMENT EXECUTE FUNCTION public.privacy_deal_room_summaries_room_deleted();

REVOKE ALL ON FUNCTION public.privacy_deal_room_summary_ids(uuid, uuid),
                       public.privacy_deal_room_summaries_export(uuid, uuid),
                       public.privacy_deal_room_summaries_empty(uuid, uuid[]),
                       public.privacy_deal_room_summaries_erase(uuid, uuid),
                       public.privacy_deal_room_summaries_room_deleted()
  FROM PUBLIC, anon, authenticated, service_role;

INSERT INTO public.privacy_extensions (name, export_fn, erase_fn, added_in)
VALUES ('deal_room_summaries', 'privacy_deal_room_summaries_export', 'privacy_deal_room_summaries_erase', '436')
ON CONFLICT (name) DO UPDATE SET export_fn = excluded.export_fn, erase_fn = excluded.erase_fn;

RESET lock_timeout;

NOTIFY pgrst, 'reload schema';
