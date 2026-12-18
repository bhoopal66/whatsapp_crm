-- ============================================================
-- 453_morning_brief.sql: the daily morning brief
--
-- Every staff member of a workspace gets one brief a day, at the send
-- time (09:00 workspace time by default): the chats assigned to them, of
-- customers under their name, and where a colleague mentioned them in a
-- note, sorted into Urgent / High / Regular, with today's meetings and
-- reminders. The app builds it (lib/morning-brief/*), keeps it in
-- morning_briefs for the worklist, and sends a short version to the
-- person's own WhatsApp number from the number for automatic messages,
-- as a row of 415's staff_alert_sends.
--
--  1. morning_brief_settings, one row per workspace, OFF until an owner or
--     admin switches it on (Settings -> Staff alerts). No table grants:
--     morning_brief_settings_get / _save, and for the server
--     morning_brief_enabled.
--  2. morning_briefs: one brief per person and workspace day. A person
--     reads only their own, in their active workspace; nobody but the
--     service role writes one, except the state of an item the person
--     worked through (morning_brief_item_set). Kept 14 days.
--  3. staff_alert_sends.automation gains 'morning_brief'.
--  4. morning_brief_claim(now): the next person due, their send row
--     marked 'sending' (or 'skipped' without a number: the brief is still
--     built for the worklist). Service role only.
--  5. morning_brief_chats(account, user, since): the facts of a person's
--     chats, never message text. Only chats the person can open
--     (conversation_note_user_can_see, 241/260), and a mentioner's name
--     only when 449's people_visible_to shows them. Service role only.
--  6. ai_usage_log mode 'morning_brief', appended while missing (as 436).
--  7. Privacy: a brief names customers and holds AI lines read from
--     their messages, so erasing a customer deletes the briefs that name
--     them, and the export lists those lines (229's privacy_extensions).
--
-- Needs 241, 260, 414, 415, 438, 443 and 449. Apply as a superuser or a
-- BYPASSRLS role. Safe to run twice. Asserted by
-- supabase/ci/verify-morning-brief.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles r
     WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)
  ) THEN
    RAISE EXCEPTION '453 must be applied by a superuser or a BYPASSRLS role';
  END IF;
  IF to_regclass('public.conversation_notes') IS NULL
     OR to_regclass('public.member_whatsapp_numbers') IS NULL
     OR to_regclass('public.staff_alert_sends') IS NULL
     OR to_regclass('public.privacy_extensions') IS NULL
     OR to_regprocedure('public.conversation_note_user_can_see(uuid,uuid)') IS NULL
     OR to_regprocedure('private.staff_alert_tz(uuid)') IS NULL
     OR to_regprocedure('private.people_visible_to(uuid,uuid)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.staff_alert_sends'::regclass
                     AND conname = 'staff_alert_sends_automation_check')
     OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.ai_usage_log'::regclass
                     AND conname = 'ai_usage_log_mode_check') THEN
    RAISE EXCEPTION '453 needs 241, 260, 414, 415, 438, 443 and 449';
  END IF;
END $$;

-- ---------- 1. The settings, one row per workspace ----------

CREATE TABLE IF NOT EXISTS public.morning_brief_settings (
  account_id  uuid        PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  enabled     boolean     NOT NULL DEFAULT false,
  -- Workspace time (private.staff_alert_tz); every day of the week.
  send_time   time        NOT NULL DEFAULT '09:00',
  -- A customer still waiting 4 hours or more at leader_time: the agent's
  -- team leader gets one WhatsApp (bhoopal, 2026-12-18).
  leader_alert boolean    NOT NULL DEFAULT true,
  leader_time time        NOT NULL DEFAULT '12:00',
  updated_by  uuid        NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT morning_brief_settings_time_check CHECK (
    send_time >= '05:00' AND send_time <= '12:00' AND extract(second FROM send_time) = 0),
  CONSTRAINT morning_brief_settings_leader_time_check CHECK (
    leader_time > send_time AND leader_time <= '20:00' AND extract(second FROM leader_time) = 0)
);

ALTER TABLE public.morning_brief_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.morning_brief_settings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.morning_brief_settings FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE public.morning_brief_settings IS
  'Whether a workspace sends the daily morning brief, and when (workspace time). Off by default. Read and written only through morning_brief_settings_get/_save, the service role''s claim and morning_brief_enabled. Migration 453.';

-- The active workspace's settings, for its owners and admins.
CREATE OR REPLACE FUNCTION public.morning_brief_settings_get()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_acc uuid := public.current_account_id();
  s     public.morning_brief_settings;
BEGIN
  IF v_acc IS NULL OR NOT public.is_account_member(v_acc, 'admin') THEN
    RAISE EXCEPTION 'Only a Superadmin or admin can see the morning brief settings' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO s FROM public.morning_brief_settings x WHERE x.account_id = v_acc;
  RETURN jsonb_build_object(
    'enabled', coalesce(s.enabled, false),
    'send_time', to_char(coalesce(s.send_time, '09:00'::time), 'HH24:MI'),
    'leader_alert', coalesce(s.leader_alert, true),
    'leader_time', to_char(coalesce(s.leader_time, '12:00'::time), 'HH24:MI'),
    'time_zone', private.staff_alert_tz(v_acc),
    'updated_at', s.updated_at);
END;
$$;

CREATE OR REPLACE FUNCTION public.morning_brief_settings_save(
  p_enabled boolean, p_send_time time,
  p_leader_alert boolean DEFAULT true, p_leader_time time DEFAULT '12:00')
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_acc uuid := public.current_account_id();
BEGIN
  IF v_acc IS NULL OR NOT public.is_account_member(v_acc, 'admin') THEN
    RAISE EXCEPTION 'Only a Superadmin or admin can change the morning brief settings' USING ERRCODE = '42501';
  END IF;
  IF p_enabled IS NULL OR p_send_time IS NULL OR p_leader_alert IS NULL OR p_leader_time IS NULL THEN
    RAISE EXCEPTION 'enabled, send_time, leader_alert and leader_time are required' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.morning_brief_settings AS x
    (account_id, enabled, send_time, leader_alert, leader_time, updated_by, updated_at)
  VALUES (v_acc, p_enabled, p_send_time, p_leader_alert, p_leader_time, auth.uid(), now())
  ON CONFLICT (account_id) DO UPDATE
    SET enabled = excluded.enabled, send_time = excluded.send_time,
        leader_alert = excluded.leader_alert, leader_time = excluded.leader_time,
        updated_by = excluded.updated_by, updated_at = excluded.updated_at;
  RETURN public.morning_brief_settings_get();
END;
$$;

REVOKE ALL ON FUNCTION public.morning_brief_settings_get(), public.morning_brief_settings_save(boolean, time, boolean, time)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.morning_brief_settings_get(), public.morning_brief_settings_save(boolean, time, boolean, time)
  TO authenticated;

-- Whether the brief is on in a workspace, for the server's own checks
-- (voice notes in Draft a reply, "Make my brief now"; review of 453): the
-- service role has no grant on the table, so it asks here. A missing row
-- is off.
CREATE OR REPLACE FUNCTION public.morning_brief_enabled(p_account uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(
    (SELECT x.enabled FROM public.morning_brief_settings x WHERE x.account_id = p_account),
    false);
$$;

REVOKE ALL ON FUNCTION public.morning_brief_enabled(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.morning_brief_enabled(uuid) TO service_role;

-- ---------- 2. The briefs ----------

CREATE TABLE IF NOT EXISTS public.morning_briefs (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid        NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  user_id      uuid        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  -- The workspace day the brief is for.
  local_date   date        NOT NULL,
  built_at     timestamptz NOT NULL DEFAULT now(),
  -- lib/morning-brief/types.ts MorningBriefItem[], Urgent first.
  items        jsonb       NOT NULL DEFAULT '[]'::jsonb,
  -- Today's meetings, events and reminders (TodayEntry[]).
  today        jsonb       NOT NULL DEFAULT '[]'::jsonb,
  -- The customers the brief names, for erasure (section 7).
  contact_ids  uuid[]      NOT NULL DEFAULT '{}',
  -- Whether the AI wrote the summaries (false: the rules' lines only).
  ai_used      boolean     NOT NULL DEFAULT false,
  -- {item id: {state, at}}, written by morning_brief_item_set.
  item_states  jsonb       NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT morning_briefs_once UNIQUE (account_id, user_id, local_date),
  CONSTRAINT morning_briefs_items_check CHECK (
    jsonb_typeof(items) = 'array' AND jsonb_typeof(today) = 'array'
    AND jsonb_typeof(item_states) = 'object'
    AND octet_length(items::text) <= 262144
    AND octet_length(today::text) <= 32768
    AND octet_length(item_states::text) <= 32768)
);

CREATE INDEX IF NOT EXISTS morning_briefs_local_date_idx ON public.morning_briefs (local_date);
CREATE INDEX IF NOT EXISTS morning_briefs_contacts_idx ON public.morning_briefs USING gin (contact_ids);

ALTER TABLE public.morning_briefs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.morning_briefs FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.morning_briefs FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.morning_briefs TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.morning_briefs TO service_role;

DROP POLICY IF EXISTS morning_briefs_select_own ON public.morning_briefs;
CREATE POLICY morning_briefs_select_own ON public.morning_briefs
  FOR SELECT TO authenticated
  USING (user_id = auth.uid() AND account_id = public.current_account_id());

DROP POLICY IF EXISTS morning_briefs_service ON public.morning_briefs;
CREATE POLICY morning_briefs_service ON public.morning_briefs
  FOR ALL TO service_role USING (true) WITH CHECK (true);

COMMENT ON TABLE public.morning_briefs IS
  'One morning brief per person and workspace day: their chats sorted by priority with an AI line each, and today''s meetings and reminders. Each person reads only their own; written by the service role, kept 14 days. Migration 453.';

-- The person's answer to one item as they work through the brief.
CREATE OR REPLACE FUNCTION public.morning_brief_item_set(p_brief uuid, p_item text, p_state text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_states jsonb;
BEGIN
  IF p_state IS NULL OR p_state NOT IN ('done', 'later', 'drafted', 'opened') THEN
    RAISE EXCEPTION 'Unknown state' USING ERRCODE = '22023';
  END IF;
  IF p_item IS NULL OR p_item !~ '^(chat|task|event|meeting):[0-9a-f-]{36}$' THEN
    RAISE EXCEPTION 'Unknown item' USING ERRCODE = '22023';
  END IF;
  UPDATE public.morning_briefs b
     SET item_states = b.item_states || jsonb_build_object(p_item, jsonb_build_object('state', p_state, 'at', now()))
   WHERE b.id = p_brief
     AND b.user_id = auth.uid()
     AND b.account_id = public.current_account_id()
     AND b.items @> jsonb_build_array(jsonb_build_object('id', p_item))
  RETURNING b.item_states INTO v_states;
  IF v_states IS NULL THEN
    RAISE EXCEPTION 'Brief not found' USING ERRCODE = 'P0002';
  END IF;
  RETURN v_states;
END;
$$;

REVOKE ALL ON FUNCTION public.morning_brief_item_set(uuid, text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.morning_brief_item_set(uuid, text, text) TO authenticated;

-- ---------- 3. The WhatsApp brief is a row of 415's log ----------

DO $$
DECLARE
  v_def  text := (SELECT pg_get_constraintdef(oid) FROM pg_constraint
                   WHERE conrelid = 'public.staff_alert_sends'::regclass
                     AND conname = 'staff_alert_sends_automation_check');
  v_list text;
BEGIN
  IF position('''morning_brief''' IN v_def) = 0 OR position('''morning_brief_leader''' IN v_def) = 0 THEN
    SELECT string_agg(quote_literal(x), ', ') INTO v_list
      FROM (SELECT DISTINCT q.m[1] AS x FROM regexp_matches(v_def, '''([^'']+)''', 'g') AS q(m)
            UNION SELECT 'morning_brief' UNION SELECT 'morning_brief_leader') vals;
    ALTER TABLE public.staff_alert_sends DROP CONSTRAINT staff_alert_sends_automation_check;
    EXECUTE format('ALTER TABLE public.staff_alert_sends ADD CONSTRAINT staff_alert_sends_automation_check '
                   'CHECK (automation IS NULL OR (automation IN (%s) AND rule_id IS NULL))', v_list);
  END IF;
END $$;

-- ---------- 4. Claiming the next brief ----------

-- The next person whose brief is due, or NULL. Their row of
-- staff_alert_sends is 'sending' with a number, else 'skipped'
-- (no_number): the brief is still built and kept for the worklist. A run
-- passes one p_now to all its claims, so a row it tried is not handed out
-- twice. A failed try is handed out again only after a code of
-- NOTHING_SENT (any-number.ts), an hour later, three times at most.
-- Finished with staff_alert_finish (415). Also deletes briefs older than
-- 14 days.
CREATE OR REPLACE FUNCTION public.morning_brief_claim(p_now timestamptz DEFAULT now())
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  s      public.morning_brief_settings;
  a      record;
  v_tz   text;
  v_day  date;
  v_at   timestamptz;
  v_id   uuid;
BEGIN
  p_now := coalesce(p_now, now());
  DELETE FROM public.morning_briefs b WHERE b.local_date < (p_now AT TIME ZONE 'UTC')::date - 14;

  FOR s IN SELECT * FROM public.morning_brief_settings x WHERE x.enabled ORDER BY x.account_id LOOP
    v_tz := private.staff_alert_tz(s.account_id);
    v_day := (p_now AT TIME ZONE v_tz)::date;
    v_at := (v_day + s.send_time) AT TIME ZONE v_tz;
    -- From the send time until three hours later, and not on a day whose
    -- send time passed before the switch was saved.
    CONTINUE WHEN p_now < v_at OR p_now >= v_at + interval '3 hours' OR s.updated_at > v_at;

    FOR a IN
      SELECT p.user_id, p.full_name, mw.phone
        FROM public.profiles p
        LEFT JOIN public.member_whatsapp_numbers mw ON mw.account_id = p.account_id AND mw.user_id = p.user_id
       WHERE p.account_id = s.account_id
         AND p.deactivated_at IS NULL
         AND p.account_role::text <> 'bank_guest'
       ORDER BY p.user_id
    LOOP
      v_id := NULL;
      INSERT INTO public.staff_alert_sends AS x
        (account_id, automation, rule_name, user_id, local_date, observed_count,
         status, attempts, claimed_at, error)
      VALUES
        (s.account_id, 'morning_brief', 'Morning brief', a.user_id, v_day, 0,
         CASE WHEN a.phone IS NULL THEN 'skipped' ELSE 'sending' END,
         CASE WHEN a.phone IS NULL THEN 0 ELSE 1 END,
         p_now,
         CASE WHEN a.phone IS NULL THEN 'no_number' END)
      ON CONFLICT (account_id, automation, user_id, local_date) WHERE automation IS NOT NULL
      DO UPDATE
        SET status = 'sending', attempts = x.attempts + 1, claimed_at = excluded.claimed_at, error = NULL
        WHERE excluded.status = 'sending'
          AND x.status IN ('failed', 'skipped')
          AND split_part(x.error, ':', 1) = ANY ('{number_disconnected,number_daily_limit,gateway_refused}')
          AND x.attempts < 3
          AND x.claimed_at <= p_now - interval '1 hour'
      RETURNING x.id INTO v_id;
      CONTINUE WHEN v_id IS NULL;

      RETURN jsonb_build_object(
        'send_id', v_id, 'account_id', s.account_id, 'user_id', a.user_id,
        'full_name', a.full_name, 'phone', a.phone,
        'local_date', v_day, 'time_zone', v_tz);
    END LOOP;
  END LOOP;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.morning_brief_claim(timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.morning_brief_claim(timestamptz) TO service_role;

COMMENT ON FUNCTION public.morning_brief_claim(timestamptz) IS
  'The next person whose morning brief is due, their staff_alert_sends row marked sending (skipped without a number), or NULL. Deletes briefs older than 14 days. Service role only. Migration 453.';

-- ---------- 4b. The team leader's noon alert ----------

-- The next team leader with customers of their team still waiting 4 hours
-- or more, or reminders of their team 3 days or more overdue, at the
-- workspace's leader_time, or NULL. Only chats assigned to
-- a live member of a team they lead (never themselves, never a personal
-- chat) that they can open. One staff_alert_sends row per leader and day
-- (automation morning_brief_leader), 'sending' with a number, else
-- 'skipped'; retried as morning_brief_claim does. Hands out the chats so
-- the run writes the message; their names never reach the log.
CREATE OR REPLACE FUNCTION public.morning_brief_leader_claim(p_now timestamptz DEFAULT now())
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  s      public.morning_brief_settings;
  l      record;
  v_tz   text;
  v_day  date;
  v_at   timestamptz;
  v_id   uuid;
  v_chats jsonb;
  v_tasks jsonb;
BEGIN
  p_now := coalesce(p_now, now());
  FOR s IN SELECT * FROM public.morning_brief_settings x
            WHERE x.enabled AND x.leader_alert ORDER BY x.account_id LOOP
    v_tz := private.staff_alert_tz(s.account_id);
    v_day := (p_now AT TIME ZONE v_tz)::date;
    v_at := (v_day + s.leader_time) AT TIME ZONE v_tz;
    CONTINUE WHEN p_now < v_at OR p_now >= v_at + interval '3 hours' OR s.updated_at > v_at;

    FOR l IN
      SELECT DISTINCT p.user_id, p.full_name, mw.phone
        FROM public.teams t
        JOIN public.profiles p ON p.account_id = t.account_id AND p.user_id = t.leader_user_id
        LEFT JOIN public.member_whatsapp_numbers mw ON mw.account_id = p.account_id AND mw.user_id = p.user_id
       WHERE t.account_id = s.account_id
         AND p.deactivated_at IS NULL
         AND p.account_role::text <> 'bank_guest'
       ORDER BY p.user_id
    LOOP
      SELECT jsonb_agg(jsonb_build_object(
               'conversation_id', c.id,
               'contact_name', nullif(btrim(ct.name), ''),
               'agent_name', coalesce(nullif(btrim(ap.full_name), ''), 'Colleague'),
               'waiting_since', c.customer_waiting_since)
             ORDER BY c.customer_waiting_since, c.id)
        INTO v_chats
        FROM public.teams t
        JOIN public.team_members tm ON tm.team_id = t.id AND tm.account_id = t.account_id
        JOIN public.profiles ap ON ap.account_id = t.account_id AND ap.user_id = tm.user_id
        JOIN public.conversations c ON c.account_id = t.account_id AND c.assigned_agent_id = tm.user_id
        JOIN public.contacts ct ON ct.id = c.contact_id
       WHERE t.account_id = s.account_id
         AND t.leader_user_id = l.user_id
         AND tm.user_id <> l.user_id
         AND ap.deactivated_at IS NULL
         AND c.personal_owner_id IS NULL
         AND c.customer_waiting_since IS NOT NULL
         AND c.customer_waiting_since <= v_at - interval '4 hours'
         AND public.conversation_note_user_can_see(l.user_id, c.id);

      -- Reminders of the team 3 days or more overdue (bhoopal, 2026-12-18):
      -- tasks_select shows a leader every task assigned to their team.
      SELECT jsonb_agg(jsonb_build_object(
               'task_id', k.id,
               'title', left(k.title, 120),
               -- The name only of a customer the leader may see (contacts_select
               -- asked for them, 308); the reminder's title stays.
               'contact_name', CASE WHEN public.sg_user_sees_contact(s.account_id, l.user_id, ct.id)
                                    THEN nullif(btrim(ct.name), '') END,
               'agent_name', coalesce(nullif(btrim(ap.full_name), ''), 'Colleague'),
               'due_at', k.due_at)
             ORDER BY k.due_at, k.id)
        INTO v_tasks
        FROM public.teams t
        JOIN public.team_members tm ON tm.team_id = t.id AND tm.account_id = t.account_id
        JOIN public.profiles ap ON ap.account_id = t.account_id AND ap.user_id = tm.user_id
        JOIN public.tasks k ON k.account_id = t.account_id AND k.assigned_to = tm.user_id
        LEFT JOIN public.contacts ct ON ct.id = k.contact_id
       WHERE t.account_id = s.account_id
         AND t.leader_user_id = l.user_id
         AND tm.user_id <> l.user_id
         AND ap.deactivated_at IS NULL
         AND k.status = 'open'
         AND k.due_at IS NOT NULL
         AND k.due_at <= v_at - interval '3 days';
      CONTINUE WHEN v_chats IS NULL AND v_tasks IS NULL;

      v_id := NULL;
      INSERT INTO public.staff_alert_sends AS x
        (account_id, automation, rule_name, user_id, local_date, observed_count,
         status, attempts, claimed_at, error)
      VALUES
        (s.account_id, 'morning_brief_leader', 'Customers still waiting', l.user_id, v_day,
         coalesce(jsonb_array_length(v_chats), 0) + coalesce(jsonb_array_length(v_tasks), 0),
         CASE WHEN l.phone IS NULL THEN 'skipped' ELSE 'sending' END,
         CASE WHEN l.phone IS NULL THEN 0 ELSE 1 END,
         p_now,
         CASE WHEN l.phone IS NULL THEN 'no_number' END)
      ON CONFLICT (account_id, automation, user_id, local_date) WHERE automation IS NOT NULL
      DO UPDATE
        SET status = 'sending', attempts = x.attempts + 1, claimed_at = excluded.claimed_at, error = NULL
        WHERE excluded.status = 'sending'
          AND x.status IN ('failed', 'skipped')
          AND split_part(x.error, ':', 1) = ANY ('{number_disconnected,number_daily_limit,gateway_refused}')
          AND x.attempts < 3
          AND x.claimed_at <= p_now - interval '1 hour'
      RETURNING x.id INTO v_id;
      CONTINUE WHEN v_id IS NULL;

      RETURN jsonb_build_object(
        'send_id', v_id, 'account_id', s.account_id, 'user_id', l.user_id,
        'full_name', l.full_name, 'phone', l.phone,
        'local_date', v_day, 'time_zone', v_tz,
        'chats', coalesce(v_chats, '[]'::jsonb), 'tasks', coalesce(v_tasks, '[]'::jsonb));
    END LOOP;
  END LOOP;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.morning_brief_leader_claim(timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.morning_brief_leader_claim(timestamptz) TO service_role;

COMMENT ON FUNCTION public.morning_brief_leader_claim(timestamptz) IS
  'The next team leader with customers of their team waiting 4 hours or more, or reminders 3 days or more overdue, at leader_time, their staff_alert_sends row (morning_brief_leader) marked sending (skipped without a number), or NULL. Service role only. Migration 453.';

-- ---------- 4c. Unanswered mentions: a bell to who wrote the note ----------

-- At the workspace's noon check (leader_alert, leader_time), the writer of
-- a note gets one bell for each person they mentioned 4 to 28 hours before
-- who has not answered: no note of theirs in that chat since, and no
-- staff message (bhoopal, 2026-12-18). The bell reuses chat_note_mention
-- (it opens the chat, and 241 keeps it in step with the note), told apart
-- by meta.unanswered_by. Once per note and person. Returns how many rang.
CREATE OR REPLACE FUNCTION public.morning_brief_mention_bells(p_now timestamptz DEFAULT now())
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  s     public.morning_brief_settings;
  v_tz  text;
  v_at  timestamptz;
  v_n   integer := 0;
  v_add integer;
BEGIN
  p_now := coalesce(p_now, now());
  FOR s IN SELECT * FROM public.morning_brief_settings x
            WHERE x.enabled AND x.leader_alert ORDER BY x.account_id LOOP
    v_tz := private.staff_alert_tz(s.account_id);
    v_at := ((p_now AT TIME ZONE v_tz)::date + s.leader_time) AT TIME ZONE v_tz;
    CONTINUE WHEN p_now < v_at OR p_now >= v_at + interval '3 hours' OR s.updated_at > v_at;

    INSERT INTO public.notifications
      (account_id, user_id, type, conversation_id, contact_id, actor_user_id, title, body, meta)
    SELECT n.account_id, n.author_id, 'chat_note_mention', n.conversation_id, c.contact_id, m.uid,
           -- Named only to a writer who may see them (449), as morning_brief_chats.
           CASE WHEN m.uid = ANY (private.people_visible_to(n.account_id, n.author_id))
                THEN coalesce(nullif(btrim(mp.full_name), ''), 'A teammate')
                ELSE 'Colleague' END || ' has not answered your note yet',
           left(n.body, 140),
           jsonb_build_object('note_id', n.id, 'author', n.author_id, 'unanswered_by', m.uid)
      FROM public.conversation_notes n
      JOIN public.conversations c ON c.id = n.conversation_id
      CROSS JOIN LATERAL unnest(n.mention_ids) AS m(uid)
      JOIN public.profiles ap ON ap.account_id = n.account_id AND ap.user_id = n.author_id
      JOIN public.profiles mp ON mp.account_id = n.account_id AND mp.user_id = m.uid
     WHERE n.account_id = s.account_id
       AND n.author_id IS NOT NULL
       AND m.uid <> n.author_id
       AND n.created_at >= v_at - interval '28 hours'
       AND n.created_at <= v_at - interval '4 hours'
       AND ap.deactivated_at IS NULL AND mp.deactivated_at IS NULL
       -- Only a writer who can still open the chat (it may have moved away).
       AND public.conversation_note_user_can_see(n.author_id, n.conversation_id)
       AND NOT EXISTS (SELECT 1 FROM public.conversation_notes r
                        WHERE r.conversation_id = n.conversation_id
                          AND r.author_id = m.uid AND r.created_at > n.created_at)
       AND NOT EXISTS (SELECT 1 FROM public.messages x
                        WHERE x.conversation_id = n.conversation_id
                          AND x.sender_type = 'agent' AND x.created_at > n.created_at)
       AND NOT EXISTS (SELECT 1 FROM public.notifications b
                        WHERE b.account_id = n.account_id AND b.user_id = n.author_id
                          AND b.type = 'chat_note_mention'
                          AND b.meta ->> 'note_id' = n.id::text
                          AND b.meta ->> 'unanswered_by' = m.uid::text);
    GET DIAGNOSTICS v_add = ROW_COUNT;
    v_n := v_n + v_add;
  END LOOP;
  RETURN v_n;
END;
$$;

REVOKE ALL ON FUNCTION public.morning_brief_mention_bells(timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.morning_brief_mention_bells(timestamptz) TO service_role;

COMMENT ON FUNCTION public.morning_brief_mention_bells(timestamptz) IS
  'At the noon check, a chat_note_mention bell to the writer of a note for each person mentioned 4 to 28 hours before who has not answered (meta.unanswered_by); once per note and person. Service role only. Migration 453.';

-- ---------- 4d. 15 minutes before each meeting of the brief ----------

-- bhoopal (2026-12-18): each meeting and timed calendar event listed in
-- today's brief rings a bell 15 minutes before it starts. The calendar's
-- own dedupe (calendar_reminders_sent, offset 15) keys it, so a person
-- whose event already reminds them at 15 minutes hears it once. Only an
-- event still confirmed (a one-off one at the same time) or a meeting
-- still scheduled at the same time; only a live staff member. A 5-minute
-- window, as 108's sweep. Service role only.
CREATE OR REPLACE FUNCTION public.morning_brief_meeting_bells(p_now timestamptz DEFAULT now())
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_n integer;
BEGIN
  p_now := coalesce(p_now, now());
  WITH due AS (
    SELECT b.account_id, b.user_id, x ->> 'kind' AS kind,
           CASE WHEN substring(x ->> 'id' FROM '^(?:event|meeting):(.*)$')
                     ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                THEN substring(x ->> 'id' FROM '^(?:event|meeting):(.*)$')::uuid END AS ref,
           (x ->> 'start')::timestamptz AS start_at,
           left(coalesce(nullif(btrim(x ->> 'title'), ''), 'Meeting'), 200) AS title
      FROM public.morning_briefs b
      JOIN public.morning_brief_settings s ON s.account_id = b.account_id AND s.enabled
      CROSS JOIN LATERAL jsonb_array_elements(b.today) AS x
     WHERE b.local_date = (p_now AT TIME ZONE private.staff_alert_tz(b.account_id))::date
       AND x ->> 'kind' IN ('event', 'meeting')
       AND NOT coalesce((x ->> 'allDay')::boolean, false)
       AND (x ->> 'start')::timestamptz - interval '15 minutes' <= p_now
       AND p_now < (x ->> 'start')::timestamptz - interval '10 minutes'
  ),
  live AS (
    SELECT d.account_id, d.user_id, d.title, d.start_at, 'event_reminder'::text AS type,
           'ev:' || d.ref || ':' || floor(extract(epoch FROM d.start_at))::bigint || ':15:' || d.user_id AS key,
           jsonb_build_object('event_id', d.ref, 'occurrence_start', d.start_at, 'offset', 15) AS meta
      FROM due d
      JOIN public.calendar_events e ON e.id = d.ref AND e.account_id = d.account_id
     WHERE d.kind = 'event' AND e.status = 'confirmed'
       AND (e.rrule IS NOT NULL OR e.start_at = d.start_at)
    UNION ALL
    SELECT d.account_id, d.user_id, d.title, d.start_at, 'meeting_reminder',
           'mt:' || d.ref || ':' || floor(extract(epoch FROM d.start_at))::bigint || ':15:' || d.user_id,
           jsonb_build_object('meeting_id', d.ref)
      FROM due d
      JOIN public.meetings m ON m.id = d.ref AND m.account_id = d.account_id
     WHERE d.kind = 'meeting' AND m.status = 'scheduled' AND m.scheduled_start = d.start_at
  ),
  claimed AS (
    INSERT INTO public.calendar_reminders_sent (key, user_id)
    SELECT l.key, l.user_id FROM live l
     WHERE public.calendar_is_live_staff(l.user_id, l.account_id)
    ON CONFLICT (key) DO NOTHING
    RETURNING key
  )
  INSERT INTO public.notifications (account_id, user_id, type, title, body, meta)
  SELECT l.account_id, l.user_id, l.type, l.title,
         public.calendar_offset_label(15) || ' · ' || public.calendar_time_label(l.account_id, l.start_at),
         l.meta
    FROM live l
    JOIN claimed c ON c.key = l.key;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

REVOKE ALL ON FUNCTION public.morning_brief_meeting_bells(timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.morning_brief_meeting_bells(timestamptz) TO service_role;

COMMENT ON FUNCTION public.morning_brief_meeting_bells(timestamptz) IS
  'A bell 15 minutes before each timed meeting or event in today''s morning brief, deduped with the calendar''s own reminders (calendar_reminders_sent, offset 15). Service role only. Migration 453.';

-- ---------- 5. A person's chats, as facts ----------

-- Chats the person can open that are theirs (assigned, or the customer
-- is under their name) or where a colleague mentioned them in a note
-- since p_since, and that had a message since p_since or have a customer
-- waiting. Facts only: never a message's or a note's text. At most 200,
-- newest first.
CREATE OR REPLACE FUNCTION public.morning_brief_chats(p_account uuid, p_user uuid, p_since timestamptz)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH seen AS MATERIALIZED (
    SELECT private.people_visible_to(p_account, p_user) AS ids
  ),
  mentions AS MATERIALIZED (
    SELECT DISTINCT ON (n.conversation_id)
           n.conversation_id, n.id, n.author_id, n.created_at
      FROM public.conversation_notes n
     WHERE n.account_id = p_account
       AND p_user = ANY (n.mention_ids)
       AND n.created_at >= p_since
     ORDER BY n.conversation_id, n.created_at DESC
  ),
  mine AS MATERIALIZED (
    SELECT c.id
      FROM public.conversations c
      JOIN public.contacts ct ON ct.id = c.contact_id
     WHERE c.account_id = p_account
       AND (c.assigned_agent_id = p_user OR ct.user_id = p_user)
       AND (c.last_message_at >= p_since OR c.customer_waiting_since IS NOT NULL)
    UNION
    SELECT m.conversation_id FROM mentions m
    UNION
    -- Gone quiet (bhoopal, 2026-12-18): an own open chat with no message
    -- for 3 to 14 days, for a check-in draft. The 20 most recent.
    (SELECT c.id
       FROM public.conversations c
       JOIN public.contacts ct ON ct.id = c.contact_id
      WHERE c.account_id = p_account
        AND (c.assigned_agent_id = p_user OR ct.user_id = p_user)
        AND c.status <> 'closed'
        AND c.personal_owner_id IS NULL
        AND ct.opted_out_at IS NULL
        AND c.customer_waiting_since IS NULL
        AND c.last_message_at <  p_since - interval '2 days'
        AND c.last_message_at >= p_since - interval '13 days'
      ORDER BY c.last_message_at DESC
      LIMIT 20)
  ),
  picked AS MATERIALIZED (
    SELECT c.*, ct.name AS contact_name, ct.user_id AS contact_owner,
           ct.opted_out_at IS NOT NULL AS opted_out
      FROM mine
      JOIN public.conversations c ON c.id = mine.id AND c.account_id = p_account
      JOIN public.contacts ct ON ct.id = c.contact_id
     WHERE public.conversation_note_user_can_see(p_user, c.id)
     ORDER BY c.last_message_at DESC NULLS LAST
     LIMIT 200
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'conversation_id', p.id,
           'contact_id', p.contact_id,
           'contact_name', nullif(btrim(p.contact_name), ''),
           'assigned', coalesce(p.assigned_agent_id = p_user, false),
           'owner', coalesce(p.contact_owner = p_user, false),
           'personal', p.personal_owner_id IS NOT NULL,
           'opted_out', p.opted_out,
           'status', p.status,
           'unread', coalesce(p.unread_count, 0),
           'waiting_since', p.customer_waiting_since,
           'last_message_at', p.last_message_at,
           'tag', t.name,
           'customer_messages', coalesce(st.customer_n, 0),
           'voice_notes', coalesce(st.voice_n, 0),
           'last_staff_at', st.last_staff_at,
           'mentioned_at', m.created_at,
           'mention_note_id', m.id,
           'mentioned_by', CASE WHEN m.author_id IS NULL THEN NULL
                                WHEN (SELECT m.author_id = ANY (s.ids) FROM seen s)
                                THEN coalesce(nullif(btrim(ap.full_name), ''), 'Colleague')
                                ELSE 'Colleague' END,
           'answered_mention', coalesce(m.created_at IS NOT NULL AND st.last_staff_at > m.created_at, false)
         ) ORDER BY p.last_message_at DESC NULLS LAST), '[]'::jsonb)
    FROM picked p
    LEFT JOIN public.chat_tags t ON t.id = p.chat_tag_id AND t.account_id = p_account
    LEFT JOIN mentions m ON m.conversation_id = p.id
    LEFT JOIN public.profiles ap ON ap.account_id = p_account AND ap.user_id = m.author_id
    LEFT JOIN LATERAL (
      SELECT count(*) FILTER (WHERE x.sender_type = 'customer') AS customer_n,
             count(*) FILTER (WHERE x.sender_type = 'customer' AND x.content_type = 'audio') AS voice_n,
             max(x.created_at) FILTER (WHERE x.sender_type = 'agent') AS last_staff_at
        FROM public.messages x
       WHERE x.conversation_id = p.id
         AND x.created_at >= least(p_since, coalesce(m.created_at, p_since))
    ) st ON true
$$;

REVOKE ALL ON FUNCTION public.morning_brief_chats(uuid, uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.morning_brief_chats(uuid, uuid, timestamptz) TO service_role;

COMMENT ON FUNCTION public.morning_brief_chats(uuid, uuid, timestamptz) IS
  'Facts (no text) of the chats a person''s morning brief covers: assigned, under their name, or mentioning them since p_since; only chats they can open. Service role only. Migration 453.';

-- ---------- 6. The usage mode ----------

-- Added to the list ai_usage_log_mode_check has now, only while it is
-- missing (as 290 / 429 / 432 / 436).
DO $$
DECLARE
  v_def text := (SELECT pg_get_constraintdef(oid) FROM pg_constraint
                  WHERE conrelid = 'public.ai_usage_log'::regclass
                    AND conname = 'ai_usage_log_mode_check');
  v_modes text;
BEGIN
  IF v_def LIKE '%''morning_brief''%' THEN
    RETURN;
  END IF;
  SELECT string_agg(quote_literal(x.mode), ', ' ORDER BY x.n) INTO v_modes
    FROM (SELECT m[1] AS mode, n
            FROM regexp_matches(v_def, '''([^'']+)''', 'g') WITH ORDINALITY AS r(m, n)
          UNION ALL SELECT 'morning_brief', 1000000) x;
  EXECUTE format('ALTER TABLE public.ai_usage_log
    DROP CONSTRAINT ai_usage_log_mode_check,
    ADD CONSTRAINT ai_usage_log_mode_check CHECK (mode IN (%s)) NOT VALID', v_modes);
END $$;
ALTER TABLE public.ai_usage_log VALIDATE CONSTRAINT ai_usage_log_mode_check;

-- ---------- 7. Privacy ----------

CREATE OR REPLACE FUNCTION public.privacy_morning_brief_export(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'date', b.local_date, 'summary', i.x ->> 'summary', 'next_step', i.x ->> 'next')
           ORDER BY b.local_date), '[]'::jsonb)
    FROM public.morning_briefs b
    CROSS JOIN LATERAL jsonb_array_elements(b.items) AS i(x)
   WHERE b.account_id = p_account
     AND p_contact = ANY (b.contact_ids)
     AND i.x ->> 'contact_id' = p_contact::text
     AND i.x ->> 'summary' IS NOT NULL
$$;

CREATE OR REPLACE FUNCTION public.privacy_morning_brief_erase(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_n integer;
BEGIN
  DELETE FROM public.morning_briefs b
   WHERE b.account_id = p_account AND p_contact = ANY (b.contact_ids);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN jsonb_build_object('counts', jsonb_build_object('morning_briefs', v_n), 'objects', '[]'::jsonb);
END;
$$;

INSERT INTO public.privacy_extensions (name, export_fn, erase_fn, added_in)
VALUES ('morning_brief', 'privacy_morning_brief_export', 'privacy_morning_brief_erase', '453')
ON CONFLICT (name) DO UPDATE SET export_fn = excluded.export_fn, erase_fn = excluded.erase_fn;

REVOKE ALL ON FUNCTION
  public.privacy_morning_brief_export(uuid, uuid),
  public.privacy_morning_brief_erase(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.privacy_morning_brief_export(uuid, uuid),
  public.privacy_morning_brief_erase(uuid, uuid)
  TO service_role;

-- ---------- 9. Customer voice notes as text ----------

-- What a customer said in a voice note, as the workspace's own speech
-- service (CALL_TRANSCRIBE_URL, 357, only when it is on the operator's own
-- network) heard it (bhoopal, 2026-12-18). Read only by the service role:
-- the brief's summary and the draft route, after the person's own RLS read
-- of the message. Gone with its message; erased and exported with the
-- customer (privacy_voice_notes_*). One try per call that reads it, three
-- at most.
CREATE TABLE IF NOT EXISTS public.voice_note_transcripts (
  message_id      uuid        PRIMARY KEY REFERENCES public.messages(id) ON DELETE CASCADE,
  account_id      uuid        NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  conversation_id uuid        NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  status          text        NOT NULL,
  text            text        NULL,
  language        text        NULL,
  error           text        NULL,
  attempts        smallint    NOT NULL DEFAULT 1,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT voice_note_transcripts_check CHECK (
    status IN ('done', 'failed')
    AND (status = 'done') = (text IS NOT NULL)
    AND char_length(coalesce(text, '')) <= 20000
    AND char_length(coalesce(language, '')) <= 16
    AND char_length(coalesce(error, '')) <= 40
    AND attempts BETWEEN 1 AND 10)
);

CREATE INDEX IF NOT EXISTS voice_note_transcripts_conversation_idx
  ON public.voice_note_transcripts (conversation_id);

ALTER TABLE public.voice_note_transcripts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.voice_note_transcripts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.voice_note_transcripts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.voice_note_transcripts TO service_role;
DROP POLICY IF EXISTS voice_note_transcripts_service ON public.voice_note_transcripts;
CREATE POLICY voice_note_transcripts_service ON public.voice_note_transcripts
  FOR ALL TO service_role USING (true) WITH CHECK (true);

COMMENT ON TABLE public.voice_note_transcripts IS
  'The text of a customer''s voice note, from the operator''s own speech service, for the morning brief''s summary and AI drafts. Service role only; gone with its message. Migration 453.';

CREATE OR REPLACE FUNCTION public.privacy_voice_notes_export(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('message_id', t.message_id, 'text', t.text)
           ORDER BY t.created_at), '[]'::jsonb)
    FROM public.voice_note_transcripts t
    JOIN public.conversations c ON c.id = t.conversation_id
   WHERE t.account_id = p_account AND c.contact_id = p_contact AND t.status = 'done'
$$;

CREATE OR REPLACE FUNCTION public.privacy_voice_notes_erase(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_n integer;
BEGIN
  DELETE FROM public.voice_note_transcripts t
   USING public.conversations c
   WHERE c.id = t.conversation_id AND t.account_id = p_account AND c.contact_id = p_contact;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN jsonb_build_object('counts', jsonb_build_object('voice_note_transcripts', v_n), 'objects', '[]'::jsonb);
END;
$$;

INSERT INTO public.privacy_extensions (name, export_fn, erase_fn, added_in)
VALUES ('voice_notes', 'privacy_voice_notes_export', 'privacy_voice_notes_erase', '453')
ON CONFLICT (name) DO UPDATE SET export_fn = excluded.export_fn, erase_fn = excluded.erase_fn;

REVOKE ALL ON FUNCTION
  public.privacy_voice_notes_export(uuid, uuid),
  public.privacy_voice_notes_erase(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.privacy_voice_notes_export(uuid, uuid),
  public.privacy_voice_notes_erase(uuid, uuid)
  TO service_role;

RESET lock_timeout;
