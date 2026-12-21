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
--     chat, 169), at most once a day. Reported in the brief and with a bell.
--     The 4 hours are business minutes (237, 334).
--  3. Holding replies. A customer waiting an hour (the workspace's
--     choice) gets one short message from the company number, between
--     08:00 and 20:00. It does not count as an answer: the chat stays
--     waiting for the brief, the noon alert and the escalation. Sales
--     chats only, once a customer a day, one a minute per number.
--
-- Every action is a row of morning_brief_agent_actions (ids and codes
-- only), which the caps count.
--
-- RESTATES four functions of earlier files, each with one addition:
--   automated_sends_today (451, first 346 and 362): counts the holding
--     replies too. Re-applying 346, 362 or 451 undoes it.
--   response_note_waiting (237), response_reply_status_changed (345) and
--     ai_owner_draft_clear_on_reply (432): a holding reply is not an
--     answer. Re-applying 237, 345 or 432 undoes it: the first holding
--     reply would then hide its waiting customer.
-- After re-applying any of those, apply 458 again. While no holding reply
-- was ever sent (the switch is off), all four do what they did before.
--
-- Needs 142, 153, 236, 237, 266, 279, 345, 414, 432, 443, 451 and 453.
-- Apply as a superuser or BYPASSRLS role. Safe to run twice. Asserted by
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
     OR to_regprocedure('public.conversation_note_user_can_see(uuid,uuid)') IS NULL
     OR to_regclass('public.coordinator_phones') IS NULL
     OR to_regclass('public.case_funding_messages') IS NULL
     OR to_regprocedure('public.assignment_is_eligible(uuid,uuid,boolean,integer)') IS NULL
     OR to_regprocedure('public.response_business_minutes(jsonb,text,timestamptz,timestamptz)') IS NULL
     OR to_regprocedure('public.hr_is_line(uuid)') IS NULL
     OR to_regprocedure('public.response_note_waiting()') IS NULL
     OR to_regprocedure('public.response_reply_status_changed()') IS NULL
     OR to_regprocedure('public.ai_owner_draft_clear_on_reply()') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_attribute a
                     WHERE a.attrelid = 'public.conversations'::regclass
                       AND a.attname = 'insight_needs_reply' AND NOT a.attisdropped) THEN
    RAISE EXCEPTION '458 needs 142, 153, 236, 237, 266, 279, 345, 414, 432, 443, 451 and 453';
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
  -- A code: customer_wrote_again, already_answered, opted_out, no_access,
  -- daily_cap, expired, or the send's own.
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
-- Their own, while the chat is one they can open (the chat's own policy).
CREATE POLICY morning_brief_drafts_select ON public.morning_brief_drafts
  FOR SELECT TO authenticated
  USING (account_id = public.current_account_id() AND user_id = auth.uid()
         AND EXISTS (SELECT 1 FROM public.conversations c WHERE c.id = conversation_id));

DROP POLICY IF EXISTS morning_brief_drafts_service ON public.morning_brief_drafts;
CREATE POLICY morning_brief_drafts_service ON public.morning_brief_drafts
  FOR ALL TO service_role USING (true) WITH CHECK (true);

COMMENT ON TABLE public.morning_brief_drafts IS
  'The numbered AI drafts of a person''s WhatsApp brief (458). Sent only on the person''s own answer from their own number, through morning_brief_draft_claim/_finish. The person reads their own while they can open the chat; the service role writes. Erased with the customer; kept 14 days.';

-- The person whose number wrote to the workspace's number for automatic
-- messages: digits matched against 414's numbers. 414 lets two people
-- have one number: then nobody is known to have answered (NULL). Only
-- live staff who may send messages (not a viewer).
CREATE OR REPLACE FUNCTION public.morning_brief_member_by_phone(p_account uuid, p_digits text[])
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH live AS (
    SELECT p.user_id, p.full_name, p.account_role::text AS role
      FROM public.member_whatsapp_numbers mw
      JOIN public.profiles p ON p.account_id = mw.account_id AND p.user_id = mw.user_id
     WHERE mw.account_id = p_account
       AND mw.phone = ANY (p_digits)
       AND p.deactivated_at IS NULL
  )
  SELECT jsonb_build_object('user_id', l.user_id, 'full_name', l.full_name,
                            'time_zone', private.staff_alert_tz(p_account))
    FROM live l
   WHERE (SELECT count(*) FROM live) = 1
     AND l.role IN ('owner', 'admin', 'team_leader', 'agent')
$$;

-- The drafts a person's answer names, each decided here: the ones to send
-- come back 'sending'; the rest are settled with their reason. Only
-- today's drafts (the person's day), only while the switch is on, at most
-- reply_cap sent a person a day. A customer who wrote again after the
-- draft, a chat answered since (a holding reply is no answer), one the
-- person can no longer open, an opted-out customer: not sent.
-- p_answered_at is when the person wrote: an answer from before the newest
-- of today's drafts was made (yesterday's '1', delivered late), or without
-- a time, settles nothing ('late'). Whole seconds, as gateways give them.
-- Nor does one on a day whose brief never went out, or was cut off on its
-- way (a restart at 9:00): the last brief the person can see is yesterday's.
--
-- The first version of this file had no p_answered_at.
DROP FUNCTION IF EXISTS public.morning_brief_draft_claim(uuid, uuid, integer[], timestamptz);
CREATE OR REPLACE FUNCTION public.morning_brief_draft_claim(
  p_account uuid, p_user uuid, p_ns integer[], p_answered_at timestamptz,
  p_now timestamptz DEFAULT now())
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
    RETURN jsonb_build_object('off', true, 'late', false, 'drafts', '[]'::jsonb);
  END IF;
  -- One answer at a time in the workspace: two answers in a row, or two
  -- people whose briefs carry the same chat, never send twice.
  PERFORM pg_advisory_xact_lock(hashtextextended('morning_brief_draft:' || p_account::text, 0));
  IF p_answered_at IS NULL
     OR p_answered_at < (SELECT date_trunc('second', max(r.made_at))
                           FROM public.morning_brief_drafts r
                          WHERE r.account_id = p_account AND r.user_id = p_user
                            AND r.local_date = v_day) THEN
    RETURN jsonb_build_object('off', false, 'late', true, 'drafts', '[]'::jsonb);
  END IF;
  -- A brief whose send was refused took its drafts with it (run.ts).
  IF NOT EXISTS (SELECT 1 FROM public.staff_alert_sends x
                  WHERE x.account_id = p_account AND x.user_id = p_user
                    AND x.automation = 'morning_brief' AND x.local_date = v_day
                    AND (x.status = 'sent'
                         OR (x.status = 'failed' AND coalesce(x.error, '') NOT LIKE 'interrupted%'))) THEN
    RETURN jsonb_build_object('off', false, 'late', false, 'drafts', '[]'::jsonb);
  END IF;
  -- One still on its way counts too; finishing it makes it an action.
  SELECT s.reply_cap
         - (SELECT count(*) FROM public.morning_brief_agent_actions a
             WHERE a.account_id = p_account AND a.user_id = p_user
               AND a.kind = 'draft_sent' AND a.local_date = v_day)
         - (SELECT count(*) FROM public.morning_brief_drafts r
             WHERE r.account_id = p_account AND r.user_id = p_user
               AND r.local_date = v_day AND r.status = 'sending')
    INTO v_left;

  FOR d IN
    SELECT r.*, c.customer_waiting_since, ct.opted_out_at,
           EXISTS (SELECT 1 FROM public.messages m
                    WHERE m.conversation_id = r.conversation_id
                      AND m.sender_type = 'customer' AND m.created_at > r.made_at) AS wrote_again,
           EXISTS (SELECT 1 FROM public.messages m
                    WHERE m.conversation_id = r.conversation_id
                      AND m.sender_type IN ('agent', 'bot') AND m.created_at > r.made_at
                      AND coalesce(m.status, '') <> 'failed'
                      AND NOT EXISTS (SELECT 1 FROM public.morning_brief_holding h
                                       WHERE h.message_id = m.id))
           -- A colleague's draft for the same chat, sent or on its way:
           -- its message may not be saved yet.
           OR EXISTS (SELECT 1 FROM public.morning_brief_drafts o
                       WHERE o.account_id = r.account_id AND o.contact_id = r.contact_id
                         AND o.conversation_id = r.conversation_id AND o.id <> r.id
                         AND o.local_date = v_day
                         AND o.status IN ('sending', 'sent', 'unconfirmed')) AS answered,
           public.conversation_note_user_can_see(p_user, r.conversation_id) AS can_open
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
      WHEN NOT d.can_open THEN 'no_access'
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
  RETURN jsonb_build_object('off', false, 'late', false, 'drafts', v_out);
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
  public.morning_brief_draft_claim(uuid, uuid, integer[], timestamptz, timestamptz),
  public.morning_brief_draft_finish(uuid, timestamptz, text, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.morning_brief_member_by_phone(uuid, text[]),
  public.morning_brief_draft_claim(uuid, uuid, integer[], timestamptz, timestamptz),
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

-- A company chat of the sales side: not in the HR, IT or accounts inbox
-- (192), no HR row (200), and neither its number nor its pinned number an
-- HR line (213). The hand-over and the holding replies touch only these.
CREATE OR REPLACE FUNCTION private.morning_brief_sales_chat(
  p_conversation uuid, p_department text, p_channel uuid, p_send_channel uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(p_department, 'sales') = 'sales'
     AND NOT EXISTS (SELECT 1 FROM public.hr_conversations x WHERE x.conversation_id = p_conversation)
     AND NOT public.hr_is_line(p_channel)
     AND NOT public.hr_is_line(p_send_channel)
$$;

REVOKE ALL ON FUNCTION private.morning_brief_sales_chat(uuid, text, uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- The people of a person's teams, without them: the members and the leader
-- (teams.leader_user_id), who need not be a member as well (044).
CREATE OR REPLACE FUNCTION private.morning_brief_teammates(p_account uuid, p_user uuid)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT x.user_id
    FROM public.team_members me
    JOIN public.teams t ON t.id = me.team_id AND t.account_id = p_account
   CROSS JOIN LATERAL (SELECT tm.user_id FROM public.team_members tm WHERE tm.team_id = t.id
                       UNION
                       SELECT t.leader_user_id) x
   WHERE me.account_id = p_account AND me.user_id = p_user AND x.user_id <> p_user
$$;

REVOKE ALL ON FUNCTION private.morning_brief_teammates(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- A customer waiting 4 business hours or more (the workspace's response
-- hours, 237; at most 7 days) on somebody who has not been in the CRM for
-- 30 minutes is handed to a teammate who is online now: in a team with
-- them or leading it, a live agent or team leader who can open the chat and may take one
-- (236: here within 75 seconds, under their chat limit), the one with the
-- fewest open chats. The status 'away' alone is not away: the app sets it
-- after 5 idle minutes. Sales chats only, each at most once a day, between
-- 08:00 and 20:00 workspace time, within internal_cap. The customer
-- follows the chat (169). 266's trigger rings the new holder's bell; this
-- rings the one of the person who was away. Returns how many were handed
-- over. The run also drops what is past its keeping time.
CREATE OR REPLACE FUNCTION public.morning_brief_hand_over(p_now timestamptz DEFAULT now())
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  s         public.morning_brief_agent_settings;
  v_tz      text;
  v_day     date;
  v_hour    integer;
  v_left    integer;
  v_hours   jsonb;
  v_hours_tz text;
  v_limits  boolean;
  v_default integer;
  c         record;
  v_pick    uuid;
  v_n       integer := 0;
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
    -- No row: NULLs, which both functions read as their defaults.
    SELECT r.hours, r.timezone INTO v_hours, v_hours_tz
      FROM public.response_settings r WHERE r.account_id = s.account_id;
    SELECT a.limits_enabled, a.default_chat_limit INTO v_limits, v_default
      FROM public.assignment_settings a WHERE a.account_id = s.account_id;

    -- Oldest first, at most 200 a run. A chat whose team has nobody online
    -- is not among them, so such chats never crowd out the others.
    FOR c IN
      SELECT cv.id, cv.contact_id, cv.assigned_agent_id AS agent, cv.customer_waiting_since AS since
        FROM public.conversations cv
        LEFT JOIN public.member_presence mp ON mp.user_id = cv.assigned_agent_id
                                           AND mp.account_id = cv.account_id
       WHERE cv.account_id = s.account_id
         AND cv.assigned_agent_id IS NOT NULL
         AND cv.personal_owner_id IS NULL
         AND cv.status <> 'closed'
         AND cv.customer_waiting_since <= p_now - interval '4 hours'
         AND cv.customer_waiting_since >= p_now - interval '7 days'
         AND (mp.user_id IS NULL OR mp.last_seen_at < p_now - interval '30 minutes')
         AND EXISTS (SELECT 1
                       FROM private.morning_brief_teammates(cv.account_id, cv.assigned_agent_id) tm(user_id)
                       JOIN public.member_presence o ON o.user_id = tm.user_id AND o.account_id = cv.account_id
                      WHERE o.status = 'online' AND o.last_seen_at >= p_now - interval '5 minutes')
         AND NOT EXISTS (SELECT 1 FROM public.morning_brief_agent_actions a
                          WHERE a.account_id = cv.account_id AND a.local_date = v_day
                            AND a.kind = 'chat_handed' AND a.conversation_id = cv.id)
         AND private.morning_brief_sales_chat(cv.id, cv.inbox_department, cv.channel_id, cv.send_channel_id)
         AND public.response_business_minutes(v_hours, v_hours_tz, cv.customer_waiting_since, p_now) >= 240
       ORDER BY cv.customer_waiting_since, cv.id
       LIMIT 200
    LOOP
      EXIT WHEN v_left <= 0;
      SELECT tm.user_id INTO v_pick
        FROM private.morning_brief_teammates(s.account_id, c.agent) tm(user_id)
        JOIN public.profiles p ON p.account_id = s.account_id AND p.user_id = tm.user_id
        JOIN public.member_presence mp ON mp.user_id = tm.user_id AND mp.account_id = s.account_id
       WHERE p.deactivated_at IS NULL
         AND p.account_role::text IN ('agent', 'team_leader')
         AND mp.status = 'online' AND mp.last_seen_at >= p_now - interval '5 minutes'
         AND public.assignment_is_eligible(s.account_id, tm.user_id, v_limits, v_default)
         AND public.conversation_note_user_can_see(tm.user_id, c.id)
       GROUP BY tm.user_id
       ORDER BY (SELECT count(*) FROM public.conversations o
                  WHERE o.account_id = s.account_id AND o.assigned_agent_id = tm.user_id
                    AND o.status <> 'closed'), tm.user_id
       LIMIT 1;
      CONTINUE WHEN v_pick IS NULL;

      -- Only the chat as it was read: not one answered, closed or
      -- reassigned meanwhile, nor one somebody is writing to now.
      PERFORM 1 FROM public.conversations cv
        WHERE cv.id = c.id AND cv.assigned_agent_id = c.agent
          AND cv.status <> 'closed' AND cv.customer_waiting_since = c.since
          FOR NO KEY UPDATE SKIP LOCKED;
      CONTINUE WHEN NOT FOUND;
      UPDATE public.conversations SET assigned_agent_id = v_pick WHERE id = c.id;
      INSERT INTO public.morning_brief_agent_actions
        (account_id, user_id, kind, conversation_id, detail, local_date)
      VALUES (s.account_id, c.agent, 'chat_handed', c.id,
              jsonb_build_object('to', v_pick), v_day);
      INSERT INTO public.notifications
        (account_id, user_id, type, conversation_id, contact_id, title, body, meta)
      VALUES
        (s.account_id, c.agent, 'conversation_assigned', c.id, c.contact_id,
         'A waiting customer of yours was handed over',
         'You were away and the customer had waited 4 hours or more.',
         jsonb_build_object('handed_by', 'morning_brief', 'to', v_pick));
      v_left := v_left - 1;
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

-- When it was handed to the gateway and with which words; the chat message
-- it became (no key: a message may go before its row); the number it went
-- from, for the pace.
ALTER TABLE public.morning_brief_holding
  ADD COLUMN IF NOT EXISTS handed_at  timestamptz NULL,
  ADD COLUMN IF NOT EXISTS sent_text  text        NULL,
  ADD COLUMN IF NOT EXISTS message_id uuid        NULL,
  ADD COLUMN IF NOT EXISTS channel_id uuid        NULL;

CREATE UNIQUE INDEX IF NOT EXISTS morning_brief_holding_message_idx
  ON public.morning_brief_holding (message_id) WHERE message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS morning_brief_holding_day_idx
  ON public.morning_brief_holding (account_id, local_date);
CREATE INDEX IF NOT EXISTS morning_brief_holding_contact_idx
  ON public.morning_brief_holding (account_id, contact_id);

ALTER TABLE public.morning_brief_holding ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.morning_brief_holding FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.morning_brief_holding FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE public.morning_brief_holding IS
  'Holding replies of the morning brief (458): one per waiting episode of a chat. No client grant; written only by morning_brief_holding_claim/_handoff/_finish and the message trigger that links message_id. Erased with the customer; kept 30 days.';

-- The holding reply this bot message is, or NULL: known by message_id once
-- 237's trigger has linked it, before that by the chat's row that was
-- handed to the gateway with the same words. The row is stamped before the
-- gateway, so a holding reply is recognised as its message is saved, also
-- when the app stops right after. Called by the message triggers only.
CREATE OR REPLACE FUNCTION private.holding_reply_of(p_message uuid, p_conversation uuid, p_text text)
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(
    (SELECT h.id FROM public.morning_brief_holding h WHERE h.message_id = p_message),
    (SELECT h.id FROM public.morning_brief_holding h
      WHERE h.conversation_id = p_conversation
        AND h.status = 'sending' AND h.handed_at IS NOT NULL
        AND h.message_id IS NULL AND h.sent_text = p_text
      ORDER BY h.claimed_at DESC
      LIMIT 1))
$$;

REVOKE ALL ON FUNCTION private.holding_reply_of(uuid, uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;

-- ---------- 5a. The shared daily cap counts them (RESTATES 451) ----------

-- 451's body unchanged, plus this table's rows.
CREATE OR REPLACE FUNCTION public.automated_sends_today(
  p_account uuid, p_contact uuid, p_now timestamptz, p_tz text)
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT (
    (SELECT count(*) FROM public.hr_automsg_outbox o
      WHERE o.account_id = p_account AND o.contact_id = p_contact
        AND (o.status = 'sent' OR o.claim_state IN ('sending', 'needs_review'))
        AND (coalesce(o.sent_at, o.claimed_at) AT TIME ZONE p_tz)::date = (p_now AT TIME ZONE p_tz)::date)
  + (SELECT count(*) FROM public.desk_digest_outbox d
      WHERE d.account_id = p_account AND d.contact_id = p_contact
        AND d.status IN ('sending', 'sent', 'unconfirmed')
        AND coalesce((coalesce(d.sent_at, d.claimed_at) AT TIME ZONE p_tz)::date, d.local_day)
            = (p_now AT TIME ZONE p_tz)::date)
  + (SELECT count(*) FROM public.case_csat_requests c
      WHERE c.account_id = p_account AND c.contact_id = p_contact
        AND c.status IN ('sending', 'sent', 'unconfirmed')
        AND (coalesce(c.sent_at, c.claimed_at) AT TIME ZONE p_tz)::date = (p_now AT TIME ZONE p_tz)::date)
  + (SELECT count(*) FROM public.pbx_service_details_log s
      WHERE s.account_id = p_account AND s.contact_id = p_contact
        AND s.outcome IN ('sending', 'sent')
        AND (coalesce(s.sent_at, s.claimed_at) AT TIME ZONE p_tz)::date = (p_now AT TIME ZONE p_tz)::date)
  + (SELECT count(*) FROM public.case_funding_messages f
      WHERE f.account_id = p_account AND f.contact_id = p_contact
        AND f.status IN ('sending', 'sent', 'unconfirmed')
        AND (f.claimed_at AT TIME ZONE p_tz)::date = (p_now AT TIME ZONE p_tz)::date)
  + (SELECT count(*) FROM public.morning_brief_holding h
      WHERE h.account_id = p_account AND h.contact_id = p_contact
        AND h.status IN ('sending', 'sent', 'unconfirmed')
        AND (h.claimed_at AT TIME ZONE p_tz)::date = (p_now AT TIME ZONE p_tz)::date)
  )::integer
$$;

REVOKE ALL ON FUNCTION public.automated_sends_today(uuid, uuid, timestamptz, text)
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.automated_sends_today(uuid, uuid, timestamptz, text) IS
  'Automated messages (HR, desk digests, CSAT requests, call service details, reminders to fund an account, holding replies) sent or in flight to a contact on p_now''s day in p_tz: the shared daily cap. Migrations 346, 362, 451, 458.';

-- ---------- 5b. Not an answer (RESTATES 237, 345 and 432) ----------

-- 237's body, plus the holding reply. Its trigger is unchanged.
CREATE OR REPLACE FUNCTION public.response_note_waiting()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_holding uuid;
BEGIN
  IF NEW.conversation_id IS NULL THEN
    RETURN NULL;
  END IF;
  BEGIN
    IF NEW.sender_type = 'customer' THEN
      PERFORM set_config('app.response_waiting', 'on', true);
      UPDATE public.conversations c
         SET customer_waiting_since = coalesce(NEW.created_at, now())
       WHERE c.id = NEW.conversation_id
         AND c.customer_waiting_since IS NULL
         AND c.personal_owner_id IS NULL;
      PERFORM set_config('app.response_waiting', '', true);
    ELSIF NEW.status IS DISTINCT FROM 'failed' THEN
      -- 458: a holding reply is not an answer; the customer still waits.
      IF NEW.sender_type = 'bot' THEN
        v_holding := private.holding_reply_of(NEW.id, NEW.conversation_id, NEW.content_text);
        IF v_holding IS NOT NULL THEN
          UPDATE public.morning_brief_holding h SET message_id = NEW.id
           WHERE h.id = v_holding AND h.message_id IS NULL;
          RETURN NULL;
        END IF;
      END IF;
      PERFORM set_config('app.response_waiting', 'on', true);
      UPDATE public.conversations c
         SET customer_waiting_since = NULL
       WHERE c.id = NEW.conversation_id
         AND c.customer_waiting_since IS NOT NULL;
      PERFORM set_config('app.response_waiting', '', true);
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'response_note_waiting: % (%)', SQLERRM, SQLSTATE;
  END;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION public.response_note_waiting() FROM PUBLIC, anon, authenticated;

-- 345's body, plus the holding reply. Its trigger is unchanged.
CREATE OR REPLACE FUNCTION public.response_reply_status_changed()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_since timestamptz;
BEGIN
  IF NEW.conversation_id IS NULL OR NEW.sender_type = 'customer' THEN
    RETURN NULL;
  END IF;
  BEGIN
    -- 458: a holding reply ended no wait, so its failure restarts none.
    IF NEW.sender_type = 'bot'
       AND private.holding_reply_of(NEW.id, NEW.conversation_id, NEW.content_text) IS NOT NULL THEN
      RETURN NULL;
    END IF;
    -- 237's definition: the first customer message after the last reply
    -- that did not fail (this row's new status included);
    -- a holding reply is no reply (458).
    SELECT min(m.created_at) INTO v_since
      FROM public.messages m
     WHERE m.conversation_id = NEW.conversation_id
       AND m.sender_type = 'customer'
       AND m.created_at > coalesce(
             -- 345's max(created_at), written so that the index still
             -- gives the newest one with the second condition in it.
             (SELECT r.created_at
                FROM public.messages r
               WHERE r.conversation_id = NEW.conversation_id
                 AND r.sender_type <> 'customer'
                 AND r.status IS DISTINCT FROM 'failed'
                 AND r.created_at IS NOT NULL
                 AND NOT EXISTS (SELECT 1 FROM public.morning_brief_holding h
                                  WHERE h.message_id = r.id)
               ORDER BY r.created_at DESC
               LIMIT 1),
             '-infinity'::timestamptz);

    PERFORM set_config('app.response_waiting', 'on', true);
    IF NEW.status = 'failed' THEN
      UPDATE public.conversations c
         SET customer_waiting_since = v_since
       WHERE c.id = NEW.conversation_id
         AND v_since IS NOT NULL
         AND v_since < NEW.created_at
         AND (c.customer_waiting_since IS NULL OR v_since < c.customer_waiting_since)
         AND c.personal_owner_id IS NULL
         AND c.status <> 'closed';
    ELSE
      UPDATE public.conversations c
         SET customer_waiting_since = v_since
       WHERE c.id = NEW.conversation_id
         AND c.customer_waiting_since IS NOT NULL
         AND NEW.created_at >= c.customer_waiting_since
         AND (v_since IS NULL OR v_since > c.customer_waiting_since);
    END IF;
    PERFORM set_config('app.response_waiting', '', true);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'response_reply_status_changed: % (%)', SQLERRM, SQLSTATE;
  END;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION public.response_reply_status_changed() FROM PUBLIC, anon, authenticated;

-- 432's body, plus the holding reply. Its trigger is unchanged.
CREATE OR REPLACE FUNCTION public.ai_owner_draft_clear_on_reply()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- 458: a holding reply answers nothing; the owner's draft stays.
  IF NEW.sender_type = 'bot'
     AND private.holding_reply_of(NEW.id, NEW.conversation_id, NEW.content_text) IS NOT NULL THEN
    RETURN NULL;
  END IF;
  -- Hold the chat row first, so ai_owner_draft_store waits for this
  -- message to commit and then answers 'answered' (see the header).
  PERFORM 1 FROM public.conversations c
    WHERE c.id = NEW.conversation_id
      FOR NO KEY UPDATE;
  UPDATE public.conversations c
     SET ai_pending_draft = NULL,
         ai_pending_draft_at = NULL,
         ai_pending_draft_source = NULL
   WHERE c.id = NEW.conversation_id
     AND c.ai_pending_draft_source = 'owner_wait';
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Could not clear the owner draft on conversation %: %',
    NEW.conversation_id, SQLERRM;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.ai_owner_draft_clear_on_reply() FROM PUBLIC, anon, authenticated, service_role;

-- ---------- 5c. Claim, hand-off, outcome ----------

-- The next chat due a holding reply, its row 'sending'. NULL: none.
-- First settles the rows of a run that stopped.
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
  -- No result for 10 minutes (451): handed to the gateway it may have
  -- arrived, and is logged as an unclear send; not handed over, nothing
  -- went out.
  WITH stopped AS (
    UPDATE public.morning_brief_holding x
       SET status = CASE WHEN x.handed_at IS NULL THEN 'held' ELSE 'unconfirmed' END,
           reason = 'interrupted'
     WHERE x.status = 'sending' AND x.claimed_at < p_now - interval '10 minutes'
    RETURNING x.id, x.account_id, x.conversation_id, x.local_date, x.status
  )
  INSERT INTO public.morning_brief_agent_actions
    (account_id, kind, conversation_id, detail, local_date)
  SELECT d.account_id, 'holding_reply', d.conversation_id,
         jsonb_build_object('holding', d.id, 'outcome', 'unconfirmed'), d.local_date
    FROM stopped d WHERE d.status = 'unconfirmed';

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

    FOR c IN
      SELECT cv.id, cv.contact_id, cv.customer_waiting_since AS since,
             coalesce(cv.send_channel_id, cv.channel_id) AS channel
        FROM public.conversations cv
        JOIN public.contacts ct ON ct.id = cv.contact_id
       WHERE cv.account_id = s.account_id
         AND cv.personal_owner_id IS NULL
         AND cv.status <> 'closed'
         AND cv.customer_waiting_since <= p_now - make_interval(mins => s.holding_minutes)
         AND cv.customer_waiting_since >= p_now - interval '24 hours'
         AND ct.opted_out_at IS NULL
         AND ct.do_not_contact_at IS NULL
         AND private.morning_brief_sales_chat(cv.id, cv.inbox_department, cv.channel_id, cv.send_channel_id)
         -- Never to staff or a bank coordinator (digits on both sides).
         AND NOT EXISTS (SELECT 1 FROM public.member_whatsapp_numbers mw
                          WHERE mw.account_id = cv.account_id AND mw.phone = ct.phone_normalized)
         AND NOT EXISTS (SELECT 1 FROM public.coordinator_phones cp
                          WHERE cp.account_id = cv.account_id AND cp.phone = ct.phone_normalized)
         AND NOT EXISTS (SELECT 1 FROM public.morning_brief_holding h
                          WHERE h.conversation_id = cv.id
                            AND h.waiting_since = cv.customer_waiting_since)
         -- Once a customer a day, whatever the chat or the wait.
         AND NOT EXISTS (SELECT 1 FROM public.morning_brief_holding h
                          WHERE h.account_id = cv.account_id AND h.contact_id = cv.contact_id
                            AND h.local_date = v_day
                            AND h.status IN ('sending', 'sent', 'unconfirmed'))
         -- One a minute per number, so a backlog at 08:00 is no burst.
         AND NOT EXISTS (SELECT 1 FROM public.morning_brief_holding h
                          WHERE h.account_id = cv.account_id AND h.local_date = v_day
                            AND h.channel_id IS NOT DISTINCT FROM coalesce(cv.send_channel_id, cv.channel_id)
                            AND h.claimed_at > p_now - interval '60 seconds'
                            AND h.status IN ('sending', 'sent', 'unconfirmed'))
         -- "Thanks, bye": the estimate, not older than the customer's last
         -- message, says no answer is needed.
         AND NOT coalesce(cv.insight_needs_reply < 0.3
                          AND cv.insight_at >= (SELECT max(lm.created_at) FROM public.messages lm
                                                 WHERE lm.conversation_id = cv.id
                                                   AND lm.sender_type = 'customer'), false)
       ORDER BY cv.customer_waiting_since, cv.id
    LOOP
      -- The per-person lock before counting (346, 451); taken: another
      -- automatic message is being decided, so the next chat.
      CONTINUE WHEN NOT pg_try_advisory_xact_lock(
        hashtextextended(s.account_id::text || ':' || c.contact_id::text, 0));
      CONTINUE WHEN public.automated_sends_today(s.account_id, c.contact_id, p_now, 'Asia/Dubai') >= 3;
      v_id := NULL;
      INSERT INTO public.morning_brief_holding
        (account_id, conversation_id, contact_id, waiting_since, claimed_at, local_date, channel_id)
      VALUES (s.account_id, c.id, c.contact_id, c.since, p_now, v_day, c.channel)
      ON CONFLICT (conversation_id, waiting_since) DO NOTHING
      RETURNING id INTO v_id;
      CONTINUE WHEN v_id IS NULL;
      RETURN jsonb_build_object(
        'id', v_id, 'account_id', s.account_id, 'conversation_id', c.id,
        'contact_id', c.contact_id, 'claimed_at', p_now, 'text', s.holding_text);
    END LOOP;
  END LOOP;
  RETURN NULL;
END;
$$;

-- Right before the gateway. NULL: go ahead, the row stamped with the time
-- and the words (private.holding_reply_of knows the message by them).
-- Otherwise a code, and the row is settled 'held' with it: switched_off,
-- answered (closed, or no longer this wait) or opted_out. 'lost': the row
-- is not this claim's any more, nothing changes. The chat is locked first,
-- as the message triggers do, so a reply being saved now is waited for.
CREATE OR REPLACE FUNCTION public.morning_brief_holding_handoff(
  p_id uuid, p_claimed_at timestamptz, p_text text, p_now timestamptz DEFAULT now())
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  h        public.morning_brief_holding;
  v_status text;
  v_since  timestamptz;
  v_why    text;
BEGIN
  IF p_text IS NULL OR btrim(p_text) = '' THEN
    RAISE EXCEPTION 'The text of the holding reply is required' USING ERRCODE = '22023';
  END IF;
  SELECT cv.status, cv.customer_waiting_since INTO v_status, v_since
    FROM public.conversations cv
   WHERE cv.id = (SELECT x.conversation_id FROM public.morning_brief_holding x WHERE x.id = p_id)
     FOR NO KEY UPDATE;
  SELECT * INTO h FROM public.morning_brief_holding x
   WHERE x.id = p_id AND x.status = 'sending' AND x.claimed_at = p_claimed_at
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'lost';
  END IF;
  v_why := CASE
    WHEN NOT EXISTS (SELECT 1 FROM public.morning_brief_agent_settings s
                      WHERE s.account_id = h.account_id AND s.holding_reply) THEN 'switched_off'
    WHEN v_status = 'closed' OR v_since IS DISTINCT FROM h.waiting_since THEN 'answered'
    WHEN EXISTS (SELECT 1 FROM public.contacts ct
                  WHERE ct.id = h.contact_id
                    AND (ct.opted_out_at IS NOT NULL OR ct.do_not_contact_at IS NOT NULL)) THEN 'opted_out'
  END;
  IF v_why IS NOT NULL THEN
    UPDATE public.morning_brief_holding x SET status = 'held', reason = v_why WHERE x.id = h.id;
    RETURN v_why;
  END IF;
  UPDATE public.morning_brief_holding x
     SET handed_at = coalesce(p_now, now()), sent_text = p_text
   WHERE x.id = h.id;
  RETURN NULL;
END;
$$;

-- The send's outcome. The chat's waiting time is not touched here: the
-- reply never cleared it (5b).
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
  public.morning_brief_holding_handoff(uuid, timestamptz, text, timestamptz),
  public.morning_brief_holding_finish(uuid, timestamptz, text, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.morning_brief_holding_claim(timestamptz),
  public.morning_brief_holding_handoff(uuid, timestamptz, text, timestamptz),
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
                'date', h.local_date, 'text', h.sent_text, 'status', h.status) ORDER BY h.claimed_at)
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

NOTIFY pgrst, 'reload schema';

RESET lock_timeout;
