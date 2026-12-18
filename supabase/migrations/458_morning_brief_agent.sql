-- ============================================================
-- 458: the morning brief acts (bhoopal, 2026-12-18: "All three, with
-- daily caps"). Three switches, each off until an admin turns it on,
-- each with its own daily limit:
--
--  1. Drafts approved on WhatsApp. The 9:00 brief carries numbered AI
--     drafts for the chats that need a reply; the person answers the
--     number for automatic messages with "1", "1 3" or "all" and those
--     drafts go to the customers. A draft whose customer wrote again,
--     or that somebody answered meanwhile, is not sent.
--  2. Internal work. A reminder 2 days or more overdue is moved to
--     today; a customer waiting 4 hours or more on somebody who is away
--     is handed to a free teammate of theirs (the customer follows the
--     chat, 169). Reported in the brief and with bells.
--  3. Holding replies. A customer waiting an hour (the workspace's
--     choice) gets one short message from the company number, between
--     08:00 and 20:00. It does not count as an answer: the chat stays
--     waiting for the brief, the noon alert and the escalation.
--
-- Every action is a row of morning_brief_agent_actions (ids and codes
-- only), which the caps count. Needs 237, 414, 443, 451 and 453. Apply
-- as a superuser or BYPASSRLS role. Safe to run twice. Asserted by
-- supabase/ci/verify-morning-brief-agent.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles r
     WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)
  ) THEN
    RAISE EXCEPTION '458 must be applied by a superuser or a BYPASSRLS role';
  END IF;
  IF to_regclass('public.morning_brief_settings') IS NULL
     OR to_regclass('public.member_whatsapp_numbers') IS NULL
     OR to_regclass('public.member_presence') IS NULL
     OR to_regprocedure('public.automated_sends_today(uuid,uuid,timestamptz,text)') IS NULL
     OR to_regprocedure('private.staff_alert_tz(uuid)') IS NULL
     OR to_regprocedure('public.conversation_note_user_can_see(uuid,uuid)') IS NULL THEN
    RAISE EXCEPTION '458 needs 237, 414, 443, 451 and 453';
  END IF;
END $$;

-- ---------- 1. The switches and caps, one row per workspace ----------

CREATE TABLE IF NOT EXISTS public.morning_brief_agent_settings (
  account_id      uuid        PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  -- Drafts approved by a WhatsApp answer; at most reply_cap a person a day.
  reply_approve   boolean     NOT NULL DEFAULT false,
  reply_cap       integer     NOT NULL DEFAULT 20,
  -- Reminders moved and chats handed over; at most internal_cap a
  -- workspace a day.
  internal_work   boolean     NOT NULL DEFAULT false,
  internal_cap    integer     NOT NULL DEFAULT 30,
  -- Holding replies after holding_minutes; at most holding_cap a
  -- workspace a day. NULL text: the built-in one (holding.ts).
  holding_reply   boolean     NOT NULL DEFAULT false,
  holding_minutes integer     NOT NULL DEFAULT 60,
  holding_cap     integer     NOT NULL DEFAULT 100,
  holding_text    text        NULL,
  updated_by      uuid        NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT morning_brief_agent_caps_check CHECK (
    reply_cap BETWEEN 1 AND 100 AND internal_cap BETWEEN 1 AND 300
    AND holding_cap BETWEEN 1 AND 1000 AND holding_minutes BETWEEN 15 AND 240),
  CONSTRAINT morning_brief_agent_text_check CHECK (
    holding_text IS NULL OR char_length(btrim(holding_text)) BETWEEN 1 AND 500)
);

ALTER TABLE public.morning_brief_agent_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.morning_brief_agent_settings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.morning_brief_agent_settings FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE public.morning_brief_agent_settings IS
  'What the morning brief may do by itself: drafts approved on WhatsApp, internal work, holding replies. Each off by default, each with a daily cap. Read and written only through morning_brief_agent_settings_get/_save and the service-role functions of 458.';

CREATE OR REPLACE FUNCTION public.morning_brief_agent_settings_get()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_acc uuid := public.current_account_id();
  s     public.morning_brief_agent_settings;
BEGIN
  IF v_acc IS NULL OR NOT public.is_account_member(v_acc, 'admin') THEN
    RAISE EXCEPTION 'Only a Superadmin or admin can see what the morning brief may do' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO s FROM public.morning_brief_agent_settings x WHERE x.account_id = v_acc;
  RETURN jsonb_build_object(
    'reply_approve', coalesce(s.reply_approve, false),
    'reply_cap', coalesce(s.reply_cap, 20),
    'internal_work', coalesce(s.internal_work, false),
    'internal_cap', coalesce(s.internal_cap, 30),
    'holding_reply', coalesce(s.holding_reply, false),
    'holding_minutes', coalesce(s.holding_minutes, 60),
    'holding_cap', coalesce(s.holding_cap, 100),
    'holding_text', s.holding_text,
    'updated_at', s.updated_at);
END;
$$;

CREATE OR REPLACE FUNCTION public.morning_brief_agent_settings_save(
  p_reply_approve boolean, p_reply_cap integer,
  p_internal_work boolean, p_internal_cap integer,
  p_holding_reply boolean, p_holding_minutes integer, p_holding_cap integer,
  p_holding_text text)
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
    RAISE EXCEPTION 'Only a Superadmin or admin can change what the morning brief may do' USING ERRCODE = '42501';
  END IF;
  IF p_reply_approve IS NULL OR p_reply_cap IS NULL OR p_internal_work IS NULL
     OR p_internal_cap IS NULL OR p_holding_reply IS NULL OR p_holding_minutes IS NULL
     OR p_holding_cap IS NULL THEN
    RAISE EXCEPTION 'Every switch and cap is required' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.morning_brief_agent_settings AS x
    (account_id, reply_approve, reply_cap, internal_work, internal_cap,
     holding_reply, holding_minutes, holding_cap, holding_text, updated_by, updated_at)
  VALUES (v_acc, p_reply_approve, p_reply_cap, p_internal_work, p_internal_cap,
          p_holding_reply, p_holding_minutes, p_holding_cap,
          nullif(btrim(p_holding_text), ''), auth.uid(), now())
  ON CONFLICT (account_id) DO UPDATE
    SET reply_approve = excluded.reply_approve, reply_cap = excluded.reply_cap,
        internal_work = excluded.internal_work, internal_cap = excluded.internal_cap,
        holding_reply = excluded.holding_reply, holding_minutes = excluded.holding_minutes,
        holding_cap = excluded.holding_cap, holding_text = excluded.holding_text,
        updated_by = excluded.updated_by, updated_at = excluded.updated_at;
  RETURN public.morning_brief_agent_settings_get();
END;
$$;

REVOKE ALL ON FUNCTION public.morning_brief_agent_settings_get(),
  public.morning_brief_agent_settings_save(boolean, integer, boolean, integer, boolean, integer, integer, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.morning_brief_agent_settings_get(),
  public.morning_brief_agent_settings_save(boolean, integer, boolean, integer, boolean, integer, integer, text)
  TO authenticated;

-- ---------- 2. What the brief did, for the caps and the report ----------

CREATE TABLE IF NOT EXISTS public.morning_brief_agent_actions (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      uuid        NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  -- Whose work it was: the person who approved a draft, whose reminder
  -- moved, whose chat was handed over. NULL for a holding reply.
  user_id         uuid        NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  kind            text        NOT NULL,
  conversation_id uuid        NULL REFERENCES public.conversations(id) ON DELETE SET NULL,
  task_id         uuid        NULL REFERENCES public.tasks(id) ON DELETE SET NULL,
  -- Ids and codes only: who took a chat over, a reminder's old due time.
  detail          jsonb       NOT NULL DEFAULT '{}'::jsonb,
  local_date      date        NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT morning_brief_agent_actions_kind_check CHECK (
    kind IN ('draft_sent', 'reminder_moved', 'chat_handed', 'holding_reply')),
  CONSTRAINT morning_brief_agent_actions_detail_check CHECK (
    jsonb_typeof(detail) = 'object' AND octet_length(detail::text) <= 1024)
);

CREATE INDEX IF NOT EXISTS morning_brief_agent_actions_day_idx
  ON public.morning_brief_agent_actions (account_id, local_date, kind);
CREATE INDEX IF NOT EXISTS morning_brief_agent_actions_user_idx
  ON public.morning_brief_agent_actions (user_id, local_date);

ALTER TABLE public.morning_brief_agent_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.morning_brief_agent_actions FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.morning_brief_agent_actions FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.morning_brief_agent_actions TO authenticated;
GRANT SELECT ON public.morning_brief_agent_actions TO service_role;

-- A person reads what was done with their own work; admins all of it.
DROP POLICY IF EXISTS morning_brief_agent_actions_select ON public.morning_brief_agent_actions;
CREATE POLICY morning_brief_agent_actions_select ON public.morning_brief_agent_actions
  FOR SELECT TO authenticated
  USING (account_id = public.current_account_id()
         AND (user_id = auth.uid() OR public.is_account_member(account_id, 'admin')));

COMMENT ON TABLE public.morning_brief_agent_actions IS
  'What the morning brief did by itself (458): a draft sent on a WhatsApp answer, a reminder moved, a chat handed over, a holding reply. Ids and codes only. Written only by the service-role functions of 458; the daily caps count it. Kept 30 days.';

-- ---------- 3. Drafts approved on WhatsApp ----------

CREATE TABLE IF NOT EXISTS public.morning_brief_drafts (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      uuid        NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  user_id         uuid        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  local_date      date        NOT NULL,
  -- The number in the WhatsApp brief.
  n               smallint    NOT NULL,
  conversation_id uuid        NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  contact_id      uuid        NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  text            text        NOT NULL,
  made_at         timestamptz NOT NULL DEFAULT now(),
  status          text        NOT NULL DEFAULT 'ready',
  -- A code: customer_wrote_again, already_answered, opted_out, daily_cap,
  -- expired, or the send's own.
  reason          text        NULL,
  claimed_at      timestamptz NULL,
  decided_at      timestamptz NULL,
  CONSTRAINT morning_brief_drafts_n_check CHECK (n BETWEEN 1 AND 9),
  CONSTRAINT morning_brief_drafts_text_check CHECK (char_length(text) BETWEEN 1 AND 1000),
  CONSTRAINT morning_brief_drafts_status_check CHECK (
    status IN ('ready', 'sending', 'sent', 'held', 'failed', 'skipped', 'unconfirmed')),
  CONSTRAINT morning_brief_drafts_reason_check CHECK (
    reason IS NULL OR reason ~ '^[a-z0-9_]{1,64}$'),
  CONSTRAINT morning_brief_drafts_number_key UNIQUE (account_id, user_id, local_date, n)
);

CREATE INDEX IF NOT EXISTS morning_brief_drafts_contact_idx
  ON public.morning_brief_drafts (account_id, contact_id);

ALTER TABLE public.morning_brief_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.morning_brief_drafts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.morning_brief_drafts FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.morning_brief_drafts TO authenticated;
GRANT SELECT, INSERT, DELETE ON public.morning_brief_drafts TO service_role;

DROP POLICY IF EXISTS morning_brief_drafts_select ON public.morning_brief_drafts;
CREATE POLICY morning_brief_drafts_select ON public.morning_brief_drafts
  FOR SELECT TO authenticated
  USING (account_id = public.current_account_id() AND user_id = auth.uid());

DROP POLICY IF EXISTS morning_brief_drafts_service ON public.morning_brief_drafts;
CREATE POLICY morning_brief_drafts_service ON public.morning_brief_drafts
  FOR ALL TO service_role USING (true) WITH CHECK (true);

COMMENT ON TABLE public.morning_brief_drafts IS
  'The numbered AI drafts of a person''s WhatsApp brief (458). Sent only on the person''s own answer from their own number, through morning_brief_draft_claim/_finish. The person reads their own; the service role writes. Erased with the customer; kept 14 days.';

-- The person whose number wrote to the workspace's number for automatic
-- messages: digits matched against 414's numbers. Live staff only.
CREATE OR REPLACE FUNCTION public.morning_brief_member_by_phone(p_account uuid, p_digits text[])
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object('user_id', p.user_id, 'full_name', p.full_name,
                            'time_zone', private.staff_alert_tz(p_account))
    FROM public.member_whatsapp_numbers mw
    JOIN public.profiles p ON p.account_id = mw.account_id AND p.user_id = mw.user_id
   WHERE mw.account_id = p_account
     AND mw.phone = ANY (p_digits)
     AND p.deactivated_at IS NULL
     AND p.account_role::text <> 'bank_guest'
   ORDER BY p.user_id
   LIMIT 1
$$;

-- The drafts a person's answer names, each decided here: the ones to send
-- come back 'sending'; the rest are settled with their reason. Only
-- today's drafts (the person's day), only while the switch is on, at most
-- reply_cap sent a person a day. A customer who wrote again after the
-- draft, a chat answered since, an opted-out customer: not sent.
CREATE OR REPLACE FUNCTION public.morning_brief_draft_claim(
  p_account uuid, p_user uuid, p_ns integer[], p_now timestamptz DEFAULT now())
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  s      public.morning_brief_agent_settings;
  v_tz   text := private.staff_alert_tz(p_account);
  v_day  date;
  v_left integer;
  d      record;
  v_why  text;
  v_out  jsonb := '[]'::jsonb;
BEGIN
  p_now := coalesce(p_now, now());
  v_day := (p_now AT TIME ZONE v_tz)::date;
  SELECT * INTO s FROM public.morning_brief_agent_settings x WHERE x.account_id = p_account;
  IF NOT coalesce(s.reply_approve, false) THEN
    RETURN jsonb_build_object('off', true, 'drafts', '[]'::jsonb);
  END IF;
  -- One answer at a time per person: two answers in a row never send twice.
  PERFORM pg_advisory_xact_lock(hashtextextended('morning_brief_draft:' || p_user::text, 0));
  SELECT s.reply_cap - count(*) INTO v_left
    FROM public.morning_brief_agent_actions a
   WHERE a.account_id = p_account AND a.user_id = p_user
     AND a.kind = 'draft_sent' AND a.local_date = v_day;

  FOR d IN
    SELECT r.*, c.customer_waiting_since, ct.opted_out_at,
           EXISTS (SELECT 1 FROM public.messages m
                    WHERE m.conversation_id = r.conversation_id
                      AND m.sender_type = 'customer' AND m.created_at > r.made_at) AS wrote_again,
           EXISTS (SELECT 1 FROM public.messages m
                    WHERE m.conversation_id = r.conversation_id
                      AND m.sender_type IN ('agent', 'bot') AND m.created_at > r.made_at
                      AND coalesce(m.status, '') <> 'failed') AS answered
      FROM public.morning_brief_drafts r
      JOIN public.conversations c ON c.id = r.conversation_id AND c.account_id = r.account_id
      JOIN public.contacts ct ON ct.id = r.contact_id
     WHERE r.account_id = p_account AND r.user_id = p_user AND r.local_date = v_day
       AND r.status = 'ready'
       AND (p_ns IS NULL OR r.n = ANY (p_ns))
     ORDER BY r.n
     FOR UPDATE OF r
  LOOP
    v_why := CASE
      WHEN d.opted_out_at IS NOT NULL THEN 'opted_out'
      WHEN d.wrote_again THEN 'customer_wrote_again'
      WHEN d.answered THEN 'already_answered'
      WHEN v_left <= 0 THEN 'daily_cap'
    END;
    IF v_why IS NOT NULL THEN
      UPDATE public.morning_brief_drafts SET status = 'skipped', reason = v_why, decided_at = p_now
       WHERE id = d.id;
    ELSE
      UPDATE public.morning_brief_drafts SET status = 'sending', claimed_at = p_now
       WHERE id = d.id;
      v_left := v_left - 1;
    END IF;
    v_out := v_out || jsonb_build_object(
      'id', d.id, 'n', d.n, 'conversation_id', d.conversation_id,
      'contact_id', d.contact_id, 'text', CASE WHEN v_why IS NULL THEN d.text END,
      'claimed_at', CASE WHEN v_why IS NULL THEN p_now END,
      'status', CASE WHEN v_why IS NULL THEN 'sending' ELSE 'skipped' END,
      'reason', v_why);
  END LOOP;
  RETURN jsonb_build_object('off', false, 'drafts', v_out);
END;
$$;

-- The send's outcome. 'sent' counts against the cap and is logged.
CREATE OR REPLACE FUNCTION public.morning_brief_draft_finish(
  p_id uuid, p_claimed_at timestamptz, p_outcome text, p_reason text DEFAULT NULL)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  d public.morning_brief_drafts;
BEGIN
  IF p_outcome NOT IN ('sent', 'held', 'failed', 'unconfirmed') THEN
    RAISE EXCEPTION 'Unknown outcome' USING ERRCODE = '22023';
  END IF;
  UPDATE public.morning_brief_drafts x
     SET status = p_outcome,
         reason = CASE WHEN p_reason ~ '^[a-z0-9_]{1,64}$' THEN p_reason END,
         decided_at = now()
   WHERE x.id = p_id AND x.status = 'sending' AND x.claimed_at = p_claimed_at
  RETURNING * INTO d;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  -- An unclear send may have gone out: it counts too.
  IF p_outcome IN ('sent', 'unconfirmed') THEN
    INSERT INTO public.morning_brief_agent_actions
      (account_id, user_id, kind, conversation_id, detail, local_date)
    VALUES (d.account_id, d.user_id, 'draft_sent', d.conversation_id,
            jsonb_build_object('draft', d.id, 'n', d.n, 'outcome', p_outcome), d.local_date);
  END IF;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION
  public.morning_brief_member_by_phone(uuid, text[]),
  public.morning_brief_draft_claim(uuid, uuid, integer[], timestamptz),
  public.morning_brief_draft_finish(uuid, timestamptz, text, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.morning_brief_member_by_phone(uuid, text[]),
  public.morning_brief_draft_claim(uuid, uuid, integer[], timestamptz),
  public.morning_brief_draft_finish(uuid, timestamptz, text, text)
  TO service_role;

-- Whether a workspace's brief carries drafts to approve: the brief's own
-- switch and this one.
CREATE OR REPLACE FUNCTION public.morning_brief_agent_switches(p_account uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'reply_approve', coalesce(b.enabled, false) AND coalesce(s.reply_approve, false),
    'internal_work', coalesce(b.enabled, false) AND coalesce(s.internal_work, false),
    'holding_reply', coalesce(s.holding_reply, false))
    FROM (SELECT p_account AS account_id) a
    LEFT JOIN public.morning_brief_settings b ON b.account_id = a.account_id
    LEFT JOIN public.morning_brief_agent_settings s ON s.account_id = a.account_id
$$;

REVOKE ALL ON FUNCTION public.morning_brief_agent_switches(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.morning_brief_agent_switches(uuid) TO service_role;

-- ---------- 4. Internal work ----------

-- A person's open reminders 2 days or more overdue move to today: 11:00
-- workspace time, or half an hour from now when that has passed. Within
-- the workspace's internal_cap for the day. Returns how many moved.
CREATE OR REPLACE FUNCTION public.morning_brief_move_reminders(
  p_account uuid, p_user uuid, p_now timestamptz DEFAULT now())
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  s     public.morning_brief_agent_settings;
  v_tz  text := private.staff_alert_tz(p_account);
  v_day date;
  v_to  timestamptz;
  v_left integer;
  k     record;
  v_n   integer := 0;
BEGIN
  p_now := coalesce(p_now, now());
  v_day := (p_now AT TIME ZONE v_tz)::date;
  SELECT * INTO s FROM public.morning_brief_agent_settings x WHERE x.account_id = p_account;
  IF NOT coalesce(s.internal_work, false) THEN
    RETURN 0;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('morning_brief_internal:' || p_account::text, 0));
  SELECT s.internal_cap - count(*) INTO v_left
    FROM public.morning_brief_agent_actions a
   WHERE a.account_id = p_account AND a.local_date = v_day
     AND a.kind IN ('reminder_moved', 'chat_handed');
  v_to := greatest((v_day + time '11:00') AT TIME ZONE v_tz, p_now + interval '30 minutes');
  FOR k IN
    SELECT t.id, t.due_at, t.conversation_id
      FROM public.tasks t
     WHERE t.account_id = p_account AND t.assigned_to = p_user
       AND t.status = 'open' AND t.due_at IS NOT NULL
       AND t.due_at <= p_now - interval '2 days'
     ORDER BY t.due_at, t.id
     LIMIT greatest(v_left, 0)
     FOR UPDATE OF t
  LOOP
    UPDATE public.tasks SET due_at = v_to WHERE id = k.id;
    INSERT INTO public.morning_brief_agent_actions
      (account_id, user_id, kind, conversation_id, task_id, detail, local_date)
    VALUES (p_account, p_user, 'reminder_moved', k.conversation_id, k.id,
            jsonb_build_object('from', k.due_at, 'to', v_to), v_day);
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;

-- A customer waiting 4 hours or more on somebody away (no sign of them
-- in the CRM for 30 minutes, or marked away) is handed to a teammate who
-- is online now: in a team with them, a live agent or team leader who can
-- open the chat, the one with the fewest open chats. Between 08:00 and
-- 20:00 workspace time, within internal_cap. The customer follows the
-- chat (169). Both people get a bell. Returns how many were handed over.
-- The run also drops what is past its keeping time.
CREATE OR REPLACE FUNCTION public.morning_brief_hand_over(p_now timestamptz DEFAULT now())
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  s      public.morning_brief_agent_settings;
  v_tz   text;
  v_day  date;
  v_hour integer;
  v_left integer;
  c      record;
  v_pick uuid;
  v_n    integer := 0;
BEGIN
  p_now := coalesce(p_now, now());
  -- Retention, on every run (each minute) whatever the switches: drafts
  -- 14 days, holding replies and the action log 30.
  DELETE FROM public.morning_brief_drafts d WHERE d.local_date < (p_now AT TIME ZONE 'UTC')::date - 14;
  DELETE FROM public.morning_brief_holding h WHERE h.local_date < (p_now AT TIME ZONE 'UTC')::date - 30;
  DELETE FROM public.morning_brief_agent_actions a WHERE a.local_date < (p_now AT TIME ZONE 'UTC')::date - 30;

  FOR s IN
    SELECT x.* FROM public.morning_brief_agent_settings x
      JOIN public.morning_brief_settings b ON b.account_id = x.account_id AND b.enabled
     WHERE x.internal_work ORDER BY x.account_id
  LOOP
    v_tz := private.staff_alert_tz(s.account_id);
    v_day := (p_now AT TIME ZONE v_tz)::date;
    v_hour := extract(hour FROM (p_now AT TIME ZONE v_tz))::integer;
    CONTINUE WHEN v_hour < 8 OR v_hour >= 20;
    PERFORM pg_advisory_xact_lock(hashtextextended('morning_brief_internal:' || s.account_id::text, 0));
    SELECT s.internal_cap - count(*) INTO v_left
      FROM public.morning_brief_agent_actions a
     WHERE a.account_id = s.account_id AND a.local_date = v_day
       AND a.kind IN ('reminder_moved', 'chat_handed');
    CONTINUE WHEN v_left <= 0;

    FOR c IN
      SELECT cv.id, cv.contact_id, cv.assigned_agent_id AS agent
        FROM public.conversations cv
        LEFT JOIN public.member_presence mp ON mp.user_id = cv.assigned_agent_id
                                           AND mp.account_id = cv.account_id
       WHERE cv.account_id = s.account_id
         AND cv.assigned_agent_id IS NOT NULL
         AND cv.personal_owner_id IS NULL
         AND cv.status <> 'closed'
         AND cv.customer_waiting_since IS NOT NULL
         AND cv.customer_waiting_since <= p_now - interval '4 hours'
         AND (mp.user_id IS NULL OR mp.status = 'away'
              OR mp.last_seen_at < p_now - interval '30 minutes')
       ORDER BY cv.customer_waiting_since, cv.id
       LIMIT v_left
       FOR UPDATE OF cv SKIP LOCKED
    LOOP
      SELECT tm2.user_id INTO v_pick
        FROM public.team_members tm1
        JOIN public.team_members tm2 ON tm2.team_id = tm1.team_id AND tm2.user_id <> c.agent
        JOIN public.profiles p ON p.account_id = s.account_id AND p.user_id = tm2.user_id
        JOIN public.member_presence mp ON mp.user_id = tm2.user_id AND mp.account_id = s.account_id
       WHERE tm1.user_id = c.agent AND tm1.account_id = s.account_id
         AND p.deactivated_at IS NULL
         AND p.account_role::text IN ('agent', 'team_leader')
         AND mp.status = 'online' AND mp.last_seen_at >= p_now - interval '5 minutes'
         AND public.conversation_note_user_can_see(tm2.user_id, c.id)
       GROUP BY tm2.user_id
       ORDER BY (SELECT count(*) FROM public.conversations o
                  WHERE o.account_id = s.account_id AND o.assigned_agent_id = tm2.user_id
                    AND o.status <> 'closed'), tm2.user_id
       LIMIT 1;
      CONTINUE WHEN v_pick IS NULL;

      UPDATE public.conversations SET assigned_agent_id = v_pick WHERE id = c.id;
      INSERT INTO public.morning_brief_agent_actions
        (account_id, user_id, kind, conversation_id, detail, local_date)
      VALUES (s.account_id, c.agent, 'chat_handed', c.id,
              jsonb_build_object('to', v_pick), v_day);
      INSERT INTO public.notifications
        (account_id, user_id, type, conversation_id, contact_id, title, body, meta)
      VALUES
        (s.account_id, v_pick, 'conversation_assigned', c.id, c.contact_id,
         'A waiting customer was handed to you',
         'Their colleague is away and the customer has waited 4 hours or more.',
         jsonb_build_object('handed_by', 'morning_brief', 'from', c.agent)),
        (s.account_id, c.agent, 'conversation_assigned', c.id, c.contact_id,
         'A waiting customer of yours was handed over',
         'You were away and the customer had waited 4 hours or more.',
         jsonb_build_object('handed_by', 'morning_brief', 'to', v_pick));
      v_n := v_n + 1;
    END LOOP;
  END LOOP;
  RETURN v_n;
END;
$$;

REVOKE ALL ON FUNCTION
  public.morning_brief_move_reminders(uuid, uuid, timestamptz),
  public.morning_brief_hand_over(timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.morning_brief_move_reminders(uuid, uuid, timestamptz),
  public.morning_brief_hand_over(timestamptz)
  TO service_role;

-- ---------- 5. Holding replies ----------

-- One row per waiting episode (the chat and its customer_waiting_since):
-- never two holding replies for one wait.
CREATE TABLE IF NOT EXISTS public.morning_brief_holding (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      uuid        NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  conversation_id uuid        NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  contact_id      uuid        NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  waiting_since   timestamptz NOT NULL,
  status          text        NOT NULL DEFAULT 'sending',
  reason          text        NULL,
  claimed_at      timestamptz NOT NULL DEFAULT now(),
  local_date      date        NOT NULL,
  CONSTRAINT morning_brief_holding_status_check CHECK (
    status IN ('sending', 'sent', 'held', 'failed', 'unconfirmed')),
  CONSTRAINT morning_brief_holding_reason_check CHECK (
    reason IS NULL OR reason ~ '^[a-z0-9_]{1,64}$'),
  CONSTRAINT morning_brief_holding_episode_key UNIQUE (conversation_id, waiting_since)
);

CREATE INDEX IF NOT EXISTS morning_brief_holding_day_idx
  ON public.morning_brief_holding (account_id, local_date);
CREATE INDEX IF NOT EXISTS morning_brief_holding_contact_idx
  ON public.morning_brief_holding (account_id, contact_id);

ALTER TABLE public.morning_brief_holding ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.morning_brief_holding FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.morning_brief_holding FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE public.morning_brief_holding IS
  'Holding replies of the morning brief (458): one per waiting episode of a chat. No client grant; written only by morning_brief_holding_claim/_finish. Erased with the customer; kept 30 days.';

-- The next chat due a holding reply, its row 'sending'. NULL: none.
CREATE OR REPLACE FUNCTION public.morning_brief_holding_claim(p_now timestamptz DEFAULT now())
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  s      public.morning_brief_agent_settings;
  v_tz   text;
  v_day  date;
  v_hour integer;
  c      record;
  v_id   uuid;
BEGIN
  p_now := coalesce(p_now, now());
  FOR s IN SELECT x.* FROM public.morning_brief_agent_settings x
            WHERE x.holding_reply ORDER BY x.account_id LOOP
    v_tz := private.staff_alert_tz(s.account_id);
    v_day := (p_now AT TIME ZONE v_tz)::date;
    v_hour := extract(hour FROM (p_now AT TIME ZONE v_tz))::integer;
    CONTINUE WHEN v_hour < 8 OR v_hour >= 20;
    PERFORM pg_advisory_xact_lock(hashtextextended('morning_brief_holding:' || s.account_id::text, 0));
    CONTINUE WHEN (SELECT count(*) FROM public.morning_brief_holding h
                    WHERE h.account_id = s.account_id AND h.local_date = v_day
                      AND h.status IN ('sending', 'sent', 'unconfirmed')) >= s.holding_cap;

    SELECT cv.id, cv.contact_id, cv.customer_waiting_since INTO c
      FROM public.conversations cv
      JOIN public.contacts ct ON ct.id = cv.contact_id
     WHERE cv.account_id = s.account_id
       AND cv.personal_owner_id IS NULL
       AND cv.status <> 'closed'
       AND cv.customer_waiting_since IS NOT NULL
       AND cv.customer_waiting_since <= p_now - make_interval(mins => s.holding_minutes)
       AND cv.customer_waiting_since >= p_now - interval '24 hours'
       AND ct.opted_out_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM public.morning_brief_holding h
                        WHERE h.conversation_id = cv.id
                          AND h.waiting_since = cv.customer_waiting_since)
       -- The shared daily cap of automatic messages (346, 451).
       AND public.automated_sends_today(s.account_id, cv.contact_id, p_now, v_tz) < 3
     ORDER BY cv.customer_waiting_since, cv.id
     LIMIT 1
     FOR UPDATE OF cv SKIP LOCKED;
    CONTINUE WHEN c.id IS NULL;

    INSERT INTO public.morning_brief_holding
      (account_id, conversation_id, contact_id, waiting_since, claimed_at, local_date)
    VALUES (s.account_id, c.id, c.contact_id, c.customer_waiting_since, p_now, v_day)
    ON CONFLICT (conversation_id, waiting_since) DO NOTHING
    RETURNING id INTO v_id;
    CONTINUE WHEN v_id IS NULL;
    RETURN jsonb_build_object(
      'id', v_id, 'account_id', s.account_id, 'conversation_id', c.id,
      'contact_id', c.contact_id, 'claimed_at', p_now, 'text', s.holding_text);
  END LOOP;
  RETURN NULL;
END;
$$;

-- The send's outcome. A holding reply is not an answer: the bot message
-- cleared the chat's waiting time (237), so it is put back while nobody
-- of the business has written since the claim.
CREATE OR REPLACE FUNCTION public.morning_brief_holding_finish(
  p_id uuid, p_claimed_at timestamptz, p_outcome text, p_reason text DEFAULT NULL)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  h public.morning_brief_holding;
BEGIN
  IF p_outcome NOT IN ('sent', 'held', 'failed', 'unconfirmed') THEN
    RAISE EXCEPTION 'Unknown outcome' USING ERRCODE = '22023';
  END IF;
  UPDATE public.morning_brief_holding x
     SET status = p_outcome,
         reason = CASE WHEN p_reason ~ '^[a-z0-9_]{1,64}$' THEN p_reason END
   WHERE x.id = p_id AND x.status = 'sending' AND x.claimed_at = p_claimed_at
  RETURNING * INTO h;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF p_outcome IN ('sent', 'unconfirmed') THEN
    PERFORM set_config('app.response_waiting', 'on', true);
    UPDATE public.conversations cv
       SET customer_waiting_since = h.waiting_since
     WHERE cv.id = h.conversation_id
       AND cv.customer_waiting_since IS NULL
       AND cv.status <> 'closed'
       AND NOT EXISTS (SELECT 1 FROM public.messages m
                        WHERE m.conversation_id = cv.id
                          AND m.sender_type = 'agent'
                          AND m.created_at >= h.claimed_at);
    PERFORM set_config('app.response_waiting', '', true);
    INSERT INTO public.morning_brief_agent_actions
      (account_id, kind, conversation_id, detail, local_date)
    VALUES (h.account_id, 'holding_reply', h.conversation_id,
            jsonb_build_object('holding', h.id, 'outcome', p_outcome), h.local_date);
  END IF;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION
  public.morning_brief_holding_claim(timestamptz),
  public.morning_brief_holding_finish(uuid, timestamptz, text, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.morning_brief_holding_claim(timestamptz),
  public.morning_brief_holding_finish(uuid, timestamptz, text, text)
  TO service_role;

-- ---------- 6. Privacy ----------

-- Drafts are AI text written for a customer: exported and erased with them.
CREATE OR REPLACE FUNCTION public.privacy_morning_brief_agent_export(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'drafts', coalesce((SELECT jsonb_agg(jsonb_build_object(
                'date', d.local_date, 'text', d.text, 'status', d.status) ORDER BY d.made_at)
              FROM public.morning_brief_drafts d
             WHERE d.account_id = p_account AND d.contact_id = p_contact), '[]'::jsonb),
    'holding_replies', coalesce((SELECT jsonb_agg(jsonb_build_object(
                'date', h.local_date, 'status', h.status) ORDER BY h.claimed_at)
              FROM public.morning_brief_holding h
             WHERE h.account_id = p_account AND h.contact_id = p_contact), '[]'::jsonb))
$$;

CREATE OR REPLACE FUNCTION public.privacy_morning_brief_agent_erase(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_d integer;
  v_h integer;
BEGIN
  DELETE FROM public.morning_brief_drafts d WHERE d.account_id = p_account AND d.contact_id = p_contact;
  GET DIAGNOSTICS v_d = ROW_COUNT;
  DELETE FROM public.morning_brief_holding h WHERE h.account_id = p_account AND h.contact_id = p_contact;
  GET DIAGNOSTICS v_h = ROW_COUNT;
  RETURN jsonb_build_object('counts', jsonb_build_object(
    'morning_brief_drafts', v_d, 'morning_brief_holding', v_h), 'objects', '[]'::jsonb);
END;
$$;

INSERT INTO public.privacy_extensions (name, export_fn, erase_fn, added_in)
VALUES ('morning_brief_agent', 'privacy_morning_brief_agent_export', 'privacy_morning_brief_agent_erase', '458')
ON CONFLICT (name) DO UPDATE SET export_fn = excluded.export_fn, erase_fn = excluded.erase_fn;

REVOKE ALL ON FUNCTION
  public.privacy_morning_brief_agent_export(uuid, uuid),
  public.privacy_morning_brief_agent_erase(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.privacy_morning_brief_agent_export(uuid, uuid),
  public.privacy_morning_brief_agent_erase(uuid, uuid)
  TO service_role;
