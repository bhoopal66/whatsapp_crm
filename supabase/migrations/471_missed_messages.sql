-- 471: what customers wrote while a number was down comes in once it is back.
--
-- A WhatsApp number that is blocked, logged out or stopped receives nothing.
-- When it is linked again its gateway has the messages of that time (WhatsApp
-- hands them to the linked device), but does not deliver them to our webhook
-- by itself, so they were missing from the CRM until somebody looked at the
-- phone.
--
--  1. whatsapp_outages: one row per time a number was down, opened and closed
--     by a trigger on whatsapp_config.status, whoever writes it. Whose phone it
--     was is kept from the moment it went down: a blocked number is often
--     replaced by linking another phone, whose chats are nobody's missed
--     messages and are never read. A number that drops again before all is in
--     goes on with the same row.
--  2. whatsapp_outage_claim hands the server one number at a time, and only
--     while it is linked. The reading is lib/whatsapp/missed-messages.ts.
--  3. whatsapp_outage_known: what of that time the CRM already holds, so that
--     only the rest goes through the inbound queue (264). Where it is not known
--     whose phone it was, also some messages from before: the phone linked now
--     must hold one of them.
--  4. messages.received_late_at: when a message came that was written over an
--     hour before. Staff could not have seen it earlier, so waits (237) and
--     answer times (058, 068) run from there, and no wait starts when somebody
--     has written in the chat since. No holding reply (458) goes to it: a
--     message that comes late is answered by a person, who gets a draft (432)
--     half an hour after it came. In Recruitment (200) a reply is overdue as
--     long after it came as after any other, and a chat that opens by itself
--     for it sends no "CV received" (203).
--  5. The outages of the last 7 days: a number linked again within them is read
--     once from 7 days before (when it went down is not known any more), a
--     number that is down now is read when it is back.
--
-- Patches the current bodies of response_note_waiting,
-- response_reply_status_changed, morning_brief_holding_claim and
-- morning_brief_draft_claim (458), ai_owner_draft_candidates (432), hr_sweep
-- (302), hr_automsg_on_history (226), dashboard_response_time and
-- team_activity_report (296): run this file again after any of them. Apply after 470, before the build. Safe to run twice.
-- supabase/ci/verify-missed-messages.sql asserts it.

SET lock_timeout = '5s';

-- ---------- 1. When each number was down ----------

CREATE TABLE IF NOT EXISTS public.whatsapp_outages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  config_id       uuid NOT NULL REFERENCES public.whatsapp_config(id) ON DELETE CASCADE,
  -- Digits of the phone it was. NULL: not known, and then the phone linked now
  -- must hold a message from before (whatsapp_outage_known).
  phone           text NULL,
  down_at         timestamptz NOT NULL,
  up_at           timestamptz NULL,
  read_from       timestamptz NOT NULL,
  passes          smallint NOT NULL DEFAULT 0,
  next_pass_at    timestamptz NULL,
  lease_until     timestamptz NULL,
  -- Where a pass stopped for lack of time.
  resume          jsonb NULL,
  failures        smallint NOT NULL DEFAULT 0,
  -- A fixed phrase or a code, never what a customer wrote.
  last_error      text NULL,
  messages        integer NOT NULL DEFAULT 0,
  group_messages  integer NOT NULL DEFAULT 0,
  -- Of both, how many came without the file they had.
  without_file    integer NOT NULL DEFAULT 0,
  told_at         timestamptz NULL,
  finished_at     timestamptz NULL,
  outcome         text NULL CHECK (outcome IN ('done', 'other_phone', 'gave_up')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT whatsapp_outages_end CHECK ((finished_at IS NULL) = (outcome IS NULL))
);
COMMENT ON TABLE public.whatsapp_outages IS
  'Each time a WhatsApp number was down, and how far the messages of that time have been brought in. Server only. Migration 471.';
CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_outages_open
  ON public.whatsapp_outages (config_id) WHERE finished_at IS NULL;
CREATE INDEX IF NOT EXISTS whatsapp_outages_account
  ON public.whatsapp_outages (account_id, config_id, down_at DESC);
ALTER TABLE public.whatsapp_outages ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.whatsapp_outages FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.whatsapp_outages TO service_role;

CREATE OR REPLACE FUNCTION private.whatsapp_outage_note()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  -- Meta hands nothing back, and the number for automatic messages (443)
  -- records nothing.
  IF NEW.provider NOT IN ('whapi', 'openwa') OR NEW.automation_only THEN
    RETURN NULL;
  END IF;
  BEGIN
    IF NEW.status = 'disconnected' THEN
      INSERT INTO public.whatsapp_outages AS o
        (account_id, config_id, phone, down_at, read_from)
      VALUES (NEW.account_id, NEW.id,
              nullif(pg_catalog.regexp_replace(coalesce(OLD.waba_id, ''), '\D', '', 'g'), ''),
              pg_catalog.now(),
              -- The check that sees it runs every five minutes, and a gateway
              -- can be deaf for a while before it says so.
              greatest(pg_catalog.now() - interval '6 hours', NEW.created_at))
      ON CONFLICT (config_id) WHERE finished_at IS NULL DO UPDATE
        SET up_at = NULL, next_pass_at = NULL, lease_until = NULL, resume = NULL, passes = 0,
            -- Another phone was linked meanwhile: its own time counts.
            phone = CASE WHEN o.phone IS NOT NULL THEN coalesce(excluded.phone, o.phone) END,
            read_from = CASE WHEN excluded.phone <> o.phone THEN excluded.read_from ELSE o.read_from END,
            -- What was told already is not counted again.
            messages = CASE WHEN o.told_at IS NULL THEN o.messages ELSE 0 END,
            group_messages = CASE WHEN o.told_at IS NULL THEN o.group_messages ELSE 0 END,
            without_file = CASE WHEN o.told_at IS NULL THEN o.without_file ELSE 0 END,
            told_at = NULL;
    ELSIF OLD.status = 'disconnected' THEN
      UPDATE public.whatsapp_outages o
         SET up_at = pg_catalog.now(),
             next_pass_at = pg_catalog.now() + interval '1 minute',
             -- WhatsApp keeps what it could not deliver for 30 days.
             read_from = greatest(o.read_from, pg_catalog.now() - interval '30 days'),
             lease_until = NULL, resume = NULL, passes = 0, failures = 0
       WHERE o.config_id = NEW.id AND o.finished_at IS NULL;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    -- The number's state is worth more than this note.
    RAISE WARNING 'whatsapp_outage_note: % (%)', SQLERRM, SQLSTATE;
  END;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION private.whatsapp_outage_note() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE TRIGGER whatsapp_outage_note
  AFTER UPDATE OF status ON public.whatsapp_config
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION private.whatsapp_outage_note();

-- ---------- 2. One number at a time ----------

CREATE OR REPLACE FUNCTION public.whatsapp_outage_claim(p_lease_seconds integer DEFAULT 150)
RETURNS SETOF public.whatsapp_outages
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_id uuid;
BEGIN
  DELETE FROM public.whatsapp_outages o WHERE o.finished_at < now() - interval '90 days';
  SELECT o.id INTO v_id
    FROM public.whatsapp_outages o
    JOIN public.whatsapp_config w ON w.id = o.config_id
   WHERE o.finished_at IS NULL
     AND o.next_pass_at <= now()
     AND (o.lease_until IS NULL OR o.lease_until < now())
     AND w.status = 'connected'
     AND NOT w.automation_only
   -- The company's numbers first, unless a personal one is due ten minutes
   -- longer: a big backlog takes many runs, and is due again after each.
   ORDER BY o.next_pass_at + CASE WHEN w.is_personal THEN interval '10 minutes' ELSE interval '0' END, o.id
   LIMIT 1
   FOR UPDATE OF o SKIP LOCKED;
  IF v_id IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
    UPDATE public.whatsapp_outages o
       SET lease_until = now() + make_interval(secs => greatest(coalesce(p_lease_seconds, 150), 30))
     WHERE o.id = v_id
    RETURNING o.*;
END;
$function$;
REVOKE ALL ON FUNCTION public.whatsapp_outage_claim(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.whatsapp_outage_claim(integer) TO service_role;

-- ---------- 3. What of that time is here already ----------

CREATE OR REPLACE FUNCTION public.whatsapp_outage_known(p_outage uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT jsonb_build_object(
    -- created_at is the time WhatsApp gave the message.
    'messages', coalesce((
      SELECT jsonb_agg(m.message_id) FROM public.messages m
       WHERE m.channel_id = o.config_id
         AND m.created_at >= o.read_from - interval '1 hour'
         AND m.message_id IS NOT NULL), '[]'::jsonb),
    'group_messages', coalesce((
      SELECT jsonb_agg(x.id) FROM (
        SELECT m.wa_message_id AS id
          FROM public.whatsapp_groups g
          JOIN public.whatsapp_group_messages m ON m.group_id = g.id
         WHERE g.account_id = o.account_id AND g.channel_id = o.config_id
           AND m.created_at >= o.read_from - interval '1 hour'
        UNION
        SELECT m.wa_message_id
          FROM public.submission_groups g
          JOIN public.submission_group_messages m ON m.group_id = g.id
         WHERE g.account_id = o.account_id AND g.channel_id = o.config_id
           AND m.wa_message_id IS NOT NULL
           AND coalesce(m.wa_timestamp, m.created_at) >= o.read_from - interval '1 hour') x), '[]'::jsonb),
    -- The groups of this number the CRM keeps; the rest are nobody's here.
    'groups', coalesce((
      SELECT jsonb_agg(x.id) FROM (
        SELECT g.wa_group_id AS id FROM public.whatsapp_groups g
         WHERE g.account_id = o.account_id AND g.channel_id = o.config_id
        UNION
        SELECT g.wa_group_id FROM public.submission_groups g
         WHERE g.account_id = o.account_id AND g.channel_id = o.config_id
           AND g.wa_group_id IS NOT NULL) x), '[]'::jsonb),
    -- Somebody was erased (222) since: what a number without a customer
    -- wrote before that may be theirs, and stays out.
    'erased_at', (SELECT max(r.at) FROM public.privacy_requests r
                   WHERE r.account_id = o.account_id AND r.kind = 'erase' AND r.at >= o.read_from),
    -- Whose phone was it? The last messages of five chats before it went down
    -- (or came back, for 5.; the check may see that a few minutes late).
    'before', CASE WHEN o.phone IS NULL THEN coalesce((
      SELECT jsonb_agg(x.message_id ORDER BY x.created_at DESC) FROM (
        SELECT l.message_id, l.created_at FROM (
          SELECT DISTINCT ON (m.conversation_id) m.message_id, m.created_at
            FROM public.messages m
           WHERE m.channel_id = o.config_id AND m.message_id IS NOT NULL
             AND m.created_at < o.down_at - interval '1 hour'
             AND m.created_at >= o.down_at - interval '30 days'
           ORDER BY m.conversation_id, m.created_at DESC) l
         ORDER BY l.created_at DESC LIMIT 5) x), '[]'::jsonb) END)
    FROM public.whatsapp_outages o
   WHERE o.id = p_outage
$function$;
REVOKE ALL ON FUNCTION public.whatsapp_outage_known(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.whatsapp_outage_known(uuid) TO service_role;

-- ---------- 4. A message that came late ----------

ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS received_late_at timestamptz NULL;
COMMENT ON COLUMN public.messages.received_late_at IS
  'When a customer''s message came that was written over an hour before (its number was down); created_at stays the time it was written. NULL on every other message. Migration 471.';

-- For the second try for a file that was missing (inbound-media-retry.ts).
CREATE INDEX IF NOT EXISTS messages_received_late
  ON public.messages (received_late_at) WHERE received_late_at IS NOT NULL;

-- Old text, new text, and so on. Each old one must be there exactly once, or
-- the function is left as it is.
CREATE OR REPLACE FUNCTION pg_temp.patch_471(p_fn text, VARIADIC p_texts text[])
RETURNS void LANGUAGE plpgsql AS $p$
DECLARE
  v_def text := pg_get_functiondef(p_fn::regprocedure);
  v_new text := v_def;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute
                  WHERE attrelid = 'public.messages'::regclass
                    AND attname = 'received_late_at' AND NOT attisdropped) THEN
    RAISE EXCEPTION '471: messages.received_late_at is missing, % is left as it was', p_fn;
  END IF;
  FOR i IN 1 .. cardinality(p_texts) BY 2 LOOP
    CONTINUE WHEN position(p_texts[i + 1] IN v_new) > 0;
    IF (length(v_new) - length(replace(v_new, p_texts[i], ''))) <> length(p_texts[i]) THEN
      RAISE EXCEPTION '471: % is not the body this migration patches', p_fn;
    END IF;
    v_new := replace(v_new, p_texts[i], p_texts[i + 1]);
  END LOOP;
  IF v_new <> v_def THEN
    EXECUTE v_new;
  END IF;
END;
$p$;

-- The wait runs from when it came, and not at all once somebody has written.
SELECT pg_temp.patch_471('public.response_note_waiting()',
$o$         SET customer_waiting_since = coalesce(NEW.created_at, now())
       WHERE c.id = NEW.conversation_id
         AND c.customer_waiting_since IS NULL
$o$, $n$         -- 471: one that came late waits from when it came.
         SET customer_waiting_since = coalesce(NEW.received_late_at, NEW.created_at, now())
       WHERE c.id = NEW.conversation_id
         AND c.customer_waiting_since IS NULL
         AND (NEW.received_late_at IS NULL OR NOT EXISTS (
               SELECT 1 FROM public.messages l
                WHERE l.conversation_id = NEW.conversation_id
                  AND l.created_at > NEW.created_at
                  AND l.sender_type <> 'customer'
                  AND l.status IS DISTINCT FROM 'failed'
                  AND NOT EXISTS (SELECT 1 FROM public.morning_brief_holding h
                                   WHERE h.message_id = l.id)))
$n$);

SELECT pg_temp.patch_471('public.response_reply_status_changed()',
$o$    SELECT min(m.created_at) INTO v_since
$o$, $n$    -- 471: from when it came, for one that came late.
    SELECT min(coalesce(m.received_late_at, m.created_at)) INTO v_since
$n$);

SELECT pg_temp.patch_471('public.morning_brief_holding_claim(timestamptz)',
$o$         AND cv.customer_waiting_since >= p_now - interval '24 hours'
$o$, $n$         AND cv.customer_waiting_since >= p_now - interval '24 hours'
         -- 471: a message that came late is answered by a person.
         AND NOT EXISTS (SELECT 1 FROM public.messages l
                          WHERE l.conversation_id = cv.id
                            AND l.received_late_at = cv.customer_waiting_since)
$n$);

-- A draft for the chat's person (432): half an hour after it came, not at
-- once, and also for one written days before.
SELECT pg_temp.patch_471('public.ai_owner_draft_candidates(uuid, timestamptz, integer, integer)',
$o$       AND m.created_at >= p_now - interval '24 hours'
       AND m.sender_type = 'customer'
$o$, $n$       -- 471: or that came in them, late.
       AND (m.created_at >= p_now - interval '24 hours'
            OR m.received_late_at >= p_now - interval '24 hours')
       AND m.sender_type = 'customer'
$n$,
$o$      SELECT m.id, m.sender_type, m.created_at
        FROM public.messages m
$o$, $n$      SELECT m.id, m.sender_type, m.created_at, m.received_late_at
        FROM public.messages m
$n$,
$o$     AND last.created_at >= p_now - interval '24 hours'
$o$, $n$     AND coalesce(last.received_late_at, last.created_at) >= p_now - interval '24 hours'
$n$,
$o$      SELECT min(m.created_at) AS since
        FROM public.messages m
$o$, $n$      -- 471: from when it came, for one that came late.
      SELECT min(coalesce(m.received_late_at, m.created_at)) AS since
        FROM public.messages m
$n$);

-- A draft of the morning brief that did not know of it is not sent (458).
SELECT pg_temp.patch_471('public.morning_brief_draft_claim(uuid, uuid, integer[], timestamptz, timestamptz)',
$o$                      AND m.sender_type = 'customer' AND m.created_at > r.made_at) AS wrote_again,
$o$, $n$                      AND m.sender_type = 'customer'
                      -- 471: or it came since, late.
                      AND coalesce(m.received_late_at, m.created_at) > r.made_at) AS wrote_again,
$n$);

-- Recruitment and HR (200): last_inbound_at stays the time it was written,
-- which says who wrote last; overdue it is only so long after it came.
SELECT pg_temp.patch_471('public.hr_sweep(timestamptz)',
$o$                      AND x.last_inbound_at < v_now - make_interval(hours => r.after_hours))
$o$, $n$                      AND x.last_inbound_at < v_now - make_interval(hours => r.after_hours)
                      -- 471: one that came late waits from when it came.
                      AND NOT EXISTS (SELECT 1 FROM messages l
                                       WHERE l.conversation_id = x.conversation_id
                                         AND l.received_late_at >= v_now - make_interval(hours => r.after_hours)))
$n$);

-- A chat that a late message opened by itself (213) sends nothing by itself.
SELECT pg_temp.patch_471('public.hr_automsg_on_history()',
$o$  IF v_trigger IS NULL THEN RETURN NULL; END IF;
  BEGIN
$o$, $n$  IF v_trigger IS NULL THEN RETURN NULL; END IF;
  BEGIN
    -- 471: a message that came late is answered by a person.
    IF NEW.event = 'open' AND NEW.actor IS NULL AND (
         SELECT m.received_late_at IS NOT NULL FROM messages m
          WHERE m.conversation_id = NEW.conversation_id AND m.sender_type = 'customer'
          ORDER BY m.created_at DESC, m.id DESC LIMIT 1) THEN
      RETURN NULL;
    END IF;
$n$);

-- Answer times: a stretch still begins with the message written first, and is
-- measured from the first of its messages that came. That is the same one,
-- unless it came late.
SELECT pg_temp.patch_471('public.dashboard_response_time(timestamptz, text, timestamptz, timestamptz)',
$o$      m.created_at,
      m.sender_type = 'customer' AS is_customer,
$o$, $n$      m.created_at,
      m.received_late_at,
      m.sender_type = 'customer' AS is_customer,
$n$,
$o$      max(CASE WHEN o.is_customer AND o.prev_customer IS NOT TRUE
               THEN o.created_at END)
        OVER (PARTITION BY o.conversation_id
              ORDER BY o.created_at, o.id
              ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS run_start_at
$o$, $n$      -- 471: with when it came, for one that came late.
      max(CASE WHEN o.is_customer AND o.prev_customer IS NOT TRUE
               THEN ARRAY[o.created_at, coalesce(o.received_late_at, o.created_at)] END)
        OVER (PARTITION BY o.conversation_id
              ORDER BY o.created_at, o.id
              ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS run_start
$n$,
$o$    FROM marked
    WHERE is_person
$o$, $n$    FROM marked k
    -- 471: it began late: the first of its messages that came counts.
    CROSS JOIN LATERAL (SELECT CASE WHEN k.run_start[1] <> k.run_start[2] THEN (
        SELECT min(coalesce(x.received_late_at, x.created_at)) FROM messages x
         WHERE x.conversation_id = k.conversation_id AND x.sender_type = 'customer'
           AND x.created_at >= k.run_start[1] AND x.created_at <= k.created_at)
      ELSE k.run_start[1] END AS run_start_at) s
    WHERE is_person
$n$);

SELECT pg_temp.patch_471('public.team_activity_report(timestamptz, timestamptz, text, uuid)',
$o$      m.created_at,
      m.channel_id,
      coalesce(w.provider, m.provider) AS provider,
$o$, $n$      m.created_at,
      m.received_late_at,
      m.channel_id,
      coalesce(w.provider, m.provider) AS provider,
$n$,
$o$      max(CASE WHEN is_customer AND prev_customer IS NOT TRUE THEN created_at END)
        OVER (PARTITION BY conversation_id ORDER BY created_at, id) AS cust_run_start,
$o$, $n$      -- 471: with when it came, for one that came late.
      max(CASE WHEN is_customer AND prev_customer IS NOT TRUE
               THEN ARRAY[created_at, coalesce(received_late_at, created_at)] END)
        OVER (PARTITION BY conversation_id ORDER BY created_at, id) AS cust_run_start,
$n$,
$o$      s2.prev_customer,
      s2.cust_run_start
$o$, $n$      s2.prev_customer,
      -- 471: it began late: the first of its messages that came counts.
      CASE WHEN s2.cust_run_start[1] <> s2.cust_run_start[2] THEN (
        SELECT min(coalesce(x.received_late_at, x.created_at)) FROM messages x
         WHERE x.conversation_id = s2.conversation_id AND x.sender_type = 'customer'
           AND x.created_at >= s2.cust_run_start[1] AND x.created_at <= s2.created_at)
      ELSE s2.cust_run_start[1] END AS cust_run_start
$n$,
$o$      SELECT m.sender_type, m.created_at
      FROM messages m
      WHERE m.conversation_id = c.id
        AND m.status <> 'failed'
      ORDER BY m.created_at DESC, m.id DESC
$o$, $n$      SELECT m.sender_type, coalesce(m.received_late_at, m.created_at) AS created_at
      FROM messages m
      WHERE m.conversation_id = c.id
        AND m.status <> 'failed'
      ORDER BY m.created_at DESC, m.id DESC
$n$);

-- ---------- 5. The numbers that are down now, or were in the last 7 days ----------
-- One that is back may be another phone than before, and nothing here tells
-- (waba_id is the phone linked now), so whose phone it was stays open. An
-- OpenWA number shows it by a message from before. A Whapi number cannot, and
-- waits some hours for somebody who knows that it is still the same phone:
--   UPDATE whatsapp_outages o SET phone = regexp_replace(w.waba_id, '\D', '', 'g')
--     FROM whatsapp_config w
--    WHERE w.id = o.config_id AND w.provider = 'whapi' AND w.label = '<its name>'
--      AND o.phone IS NULL AND o.finished_at IS NULL;

INSERT INTO public.whatsapp_outages
  (account_id, config_id, phone, down_at, up_at, read_from, next_pass_at)
SELECT w.account_id, w.id,
       CASE WHEN w.status = 'disconnected'
            THEN nullif(regexp_replace(coalesce(w.waba_id, ''), '\D', '', 'g'), '') END,
       s.since,
       CASE WHEN w.status = 'connected' THEN s.since END,
       greatest(s.since - CASE WHEN w.status = 'connected' THEN interval '7 days' ELSE interval '6 hours' END, w.created_at),
       CASE WHEN w.status = 'connected' THEN now() END
  FROM public.whatsapp_config w
 -- Since when, as 464 has it for a row not saved since.
 CROSS JOIN LATERAL (
   SELECT coalesce(w.status_changed_at, CASE WHEN w.status = 'connected' THEN w.connected_at END,
                   w.updated_at, now()) AS since) s
 WHERE w.provider IN ('whapi', 'openwa')
   AND NOT w.automation_only
   AND w.connected_at IS NOT NULL
   AND (w.status = 'disconnected'
        OR (w.status = 'connected' AND s.since > now() - interval '7 days'))
   -- The first run only: later ones find what the trigger wrote.
   AND NOT EXISTS (SELECT 1 FROM public.whatsapp_outages o WHERE o.config_id = w.id)
ON CONFLICT (config_id) WHERE finished_at IS NULL DO NOTHING;

RESET lock_timeout;
