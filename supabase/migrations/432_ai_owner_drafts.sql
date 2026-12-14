-- ============================================================
-- 432_ai_owner_drafts.sql — AI drafts a reply when a chat's owner
-- hasn't answered (the product owner's decision). In a chat a person
-- owns (assigned_agent_id), once the customer has waited
-- ai_configs.owner_draft_minutes with no reply, the AI writes a DRAFT
-- for that person to send, edit or discard. Nothing is ever sent
-- without them; the auto-reply still never answers an owned chat. The
-- draft lives in 077's held-draft columns (ai_pending_draft / _at), so
-- the inbox banner and POST /api/ai/pending-draft/[id] act on it.
--
--  1. ai_configs.owner_draft_minutes: NULL = off, else 5..1440
--     (ai_configs_owner_draft_minutes_check). Readable by members like
--     every non-secret column (329 grants column by column).
--  2. conversations.ai_pending_draft_source: 'hold' (TypeSafe held the
--     bot's reply, 077) or 'owner_wait' (this feature); NULL = a draft
--     written before 432, read as 'hold'. A cleared draft takes its
--     source with it (trigger conversations_draft_source_clear): the
--     draft route's claim, a discard and the privacy erasures clear only
--     the draft, and a stale 'owner_wait' left behind would label the
--     next held bot draft as an owner draft. So a draft the route
--     restores after a send that certainly failed must put its label
--     back itself: authenticated has UPDATE on the column for that.
--  3. Usage mode 'owner_draft' in ai_usage_log_mode_check, added as 429
--     adds its mode (never a restated list). LogAiUsageArgs.mode and the
--     usage route's byMode change with it.
--  4. Bell type 'ai_owner_draft' in notifications_type_check, added as
--     427 adds its type; push_bell_url opens the chat, as for
--     ai_handoff (one line changed, not restated). Pairs with hrefFor in
--     src/lib/notifications/target.ts.
--  5. ai_owner_draft_candidates(account, now, wait, limit): the chats
--     of one workspace whose newest message is the customer's and at
--     most 24 hours old (Meta's window), where the customer's FIRST
--     unanswered message (waiting_since: the oldest customer message
--     after the newest agent/bot message) is at least `wait` minutes
--     old; owned by a live member of the workspace (agent or above), not
--     a personal chat, the contact neither opted out nor do-not-contact.
--     One attempt per waiting period: no draft stored and no
--     'owner_draft…' ai_reply_events row since waiting_since, and no
--     draft of any age still on the chat (the store would refuse it,
--     'draft_exists', after an AI call for nothing). Longest
--     wait first. Service role only (the automations cron). The
--     department / HR exclusions stay in TS (salesChatOnce).
--     Plan: the time window is read first through idx_messages_created_at
--     (customer messages of the last 24 hours, a few thousand rows), then
--     per chat the newest message and the newest staff message through
--     idx_messages_conversation_created and waiting_since through
--     idx_messages_conversation_provider (customer only); the event
--     check is a hash anti join over the account's 'owner_draft…' rows.
--     Measured on a production-sized copy (7,300 chats, 159,000
--     messages, 25,000 events): 34 ms for the query, 60 ms for the call.
--     No new index.
--  6. ai_owner_draft_store(conversation, owner, message, draft): the
--     one atomic "still unanswered, still theirs" check and write.
--     Locks the chat row, then answers the first of 'gone',
--     'reassigned', 'draft_exists' (a held draft is never overwritten),
--     'answered' (an agent or bot message came after that customer
--     message; a newer customer message does not block), 'empty',
--     'too_long' (over 4096 characters), else stores the draft as
--     'owner_wait' and answers 'stored'. Service role only.
--  7. messages_owner_draft_stale: any agent or bot message clears an
--     'owner_wait' draft on its chat (a reply by anyone makes it stale);
--     a 'hold' or pre-432 draft is never touched.
--     Against the draft route: the route claims the draft (clears it)
--     BEFORE it sends, so when its own message row is inserted there is
--     no draft left to clear and the route answers success as before; a
--     send that certainly failed inserts no message, so the restore is
--     not raced by this trigger. No time condition: an earlier
--     `ai_pending_draft_at <= created_at` test served no route path and
--     would have let a staff message whose transaction began before the
--     store (created_at is the transaction's start) leave a stale draft.
--     The race with the store is closed by a row lock: the trigger locks
--     the chat row (FOR NO KEY UPDATE) before it clears, so a store that
--     comes while the staff message's transaction is open waits for it,
--     then sees the message and answers 'answered'; a store that locked
--     first is seen by the trigger, which clears it. Errors are logged
--     and swallowed, as 077's pause: a lost message costs more than a
--     stale draft.
--
-- Apply after 431. Additive for the previous build. Re-runnable.
-- Re-running 308, 391 or 427 puts an older push_bell_url back: re-run
-- 432 after them. verify-ai-owner-drafts.sql.
-- ============================================================

SET lock_timeout = '5s';

-- Precondition, before any change, as 427 / 431: the check stores the
-- refusal and makes the session read-only without raising (so it
-- persists under autocommit), the next statement raises it.
DO $$
DECLARE
  v_refusal text := '';
  v_fn      text;
BEGIN
  IF to_regclass('public.ai_configs') IS NULL
     OR to_regclass('public.conversations') IS NULL
     OR to_regclass('public.messages') IS NULL
     OR to_regclass('public.contacts') IS NULL
     OR to_regclass('public.profiles') IS NULL
     OR to_regclass('public.ai_reply_events') IS NULL
     OR to_regprocedure('public.push_bell_url(public.notifications)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.ai_usage_log')
                     AND conname = 'ai_usage_log_mode_check')
     OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.notifications')
                     AND conname = 'notifications_type_check')
     OR NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('public.conversations')
                     AND attname = 'ai_pending_draft_at' AND NOT attisdropped) THEN
    v_refusal := '432: ai_configs, conversations (with 077''s draft columns), messages, contacts, profiles, ai_reply_events, ai_usage_log_mode_check, notifications_type_check or push_bell_url is missing';
  ELSE
    v_fn := pg_get_functiondef(to_regprocedure('public.push_bell_url(public.notifications)'));
    -- The line 432 extends, unless an earlier run already did.
    IF position('ai_owner_draft' IN v_fn) = 0
       AND position('WHEN n.type IN (''conversation_assigned'', ''ai_handoff'',' IN v_fn) = 0 THEN
      v_refusal := '432: push_bell_url is not as 427 left it';
    END IF;
  END IF;
  PERFORM set_config('od432.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('od432.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '432 refused, nothing changed (this session is now read-only; reconnect): %',
      current_setting('od432.refusal')
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;

-- ---------- 1: the setting ----------

ALTER TABLE public.ai_configs
  ADD COLUMN IF NOT EXISTS owner_draft_minutes integer NULL;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.ai_configs'::regclass
                    AND conname = 'ai_configs_owner_draft_minutes_check') THEN
    ALTER TABLE public.ai_configs
      ADD CONSTRAINT ai_configs_owner_draft_minutes_check
      CHECK (owner_draft_minutes IS NULL OR owner_draft_minutes BETWEEN 5 AND 1440);
  END IF;
END $$;

-- 329 grants ai_configs to authenticated column by column: the settings
-- screen reads the row through the caller's RLS.
GRANT SELECT (owner_draft_minutes) ON TABLE public.ai_configs TO authenticated;

COMMENT ON COLUMN public.ai_configs.owner_draft_minutes IS
  'Migration 432: minutes a customer waits in an owned chat before the AI drafts a reply for the owner. NULL = off.';

-- ---------- 2: whose draft it is ----------

ALTER TABLE public.conversations
  ADD COLUMN IF NOT EXISTS ai_pending_draft_source text NULL;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.conversations'::regclass
                    AND conname = 'conversations_ai_pending_draft_source_check') THEN
    ALTER TABLE public.conversations
      ADD CONSTRAINT conversations_ai_pending_draft_source_check
      CHECK (ai_pending_draft_source IS NULL OR ai_pending_draft_source IN ('hold', 'owner_wait'));
  END IF;
END $$;

COMMENT ON COLUMN public.conversations.ai_pending_draft_source IS
  'Migration 432: who wrote ai_pending_draft: hold (TypeSafe held the bot reply, 077) or owner_wait (the owner had not answered). NULL = before 432, read as hold. Cleared with the draft.';

-- Like the other draft columns (077), so the draft route can put back
-- the label of a draft it claimed when the send certainly failed; the
-- CHECK keeps it to hold / owner_wait.
GRANT UPDATE (ai_pending_draft_source) ON TABLE public.conversations TO authenticated;

CREATE OR REPLACE FUNCTION public.ai_pending_draft_source_clear()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.ai_pending_draft_source := NULL;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.ai_pending_draft_source_clear() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS conversations_draft_source_clear ON public.conversations;
CREATE TRIGGER conversations_draft_source_clear
  BEFORE UPDATE OF ai_pending_draft ON public.conversations
  FOR EACH ROW
  WHEN (NEW.ai_pending_draft IS NULL AND NEW.ai_pending_draft_source IS NOT NULL)
  EXECUTE FUNCTION public.ai_pending_draft_source_clear();

-- ---------- 3: the usage mode ----------

-- Added to the list ai_usage_log_mode_check has now, only while it is
-- missing (as 290 / 429).
DO $$
DECLARE
  v_def text := (SELECT pg_get_constraintdef(oid) FROM pg_constraint
                  WHERE conrelid = 'public.ai_usage_log'::regclass
                    AND conname = 'ai_usage_log_mode_check');
  v_modes text;
BEGIN
  IF v_def LIKE '%''owner_draft''%' THEN
    RETURN;
  END IF;
  SELECT string_agg(quote_literal(x.mode), ', ' ORDER BY x.n) INTO v_modes
    FROM (SELECT m[1] AS mode, n
            FROM regexp_matches(v_def, '''([^'']+)''', 'g') WITH ORDINALITY AS r(m, n)
          UNION ALL SELECT 'owner_draft', 1000000) x;
  EXECUTE format('ALTER TABLE public.ai_usage_log
    DROP CONSTRAINT ai_usage_log_mode_check,
    ADD CONSTRAINT ai_usage_log_mode_check CHECK (mode IN (%s)) NOT VALID', v_modes);
END $$;
ALTER TABLE public.ai_usage_log VALIDATE CONSTRAINT ai_usage_log_mode_check;

-- ---------- 4: the bell type and where it leads ----------

DO $$
DECLARE
  v_def  text := (SELECT pg_get_constraintdef(oid) FROM pg_constraint
                   WHERE conrelid = 'public.notifications'::regclass AND conname = 'notifications_type_check');
  v_fn   text := pg_get_functiondef('public.push_bell_url(public.notifications)'::regprocedure);
  v_list text;
BEGIN
  -- Every type the constraint has now, plus ours (as 391, 427).
  IF position('''ai_owner_draft''' IN v_def) = 0 THEN
    SELECT string_agg(quote_literal(x), ', ') INTO v_list
      FROM (SELECT DISTINCT q.m[1] AS x FROM regexp_matches(v_def, '''([^'']+)''', 'g') AS q(m)
            UNION SELECT 'ai_owner_draft') vals;
    ALTER TABLE public.notifications DROP CONSTRAINT notifications_type_check;
    EXECUTE format('ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check CHECK (type IN (%s)) NOT VALID', v_list);
    ALTER TABLE public.notifications VALIDATE CONSTRAINT notifications_type_check;
  END IF;
  -- The chat the draft is in (conversation_id), as ai_handoff.
  IF position('ai_owner_draft' IN v_fn) = 0 THEN
    EXECUTE replace(v_fn, 'WHEN n.type IN (''conversation_assigned'', ''ai_handoff'',',
      'WHEN n.type IN (''conversation_assigned'', ''ai_handoff'', ''ai_owner_draft'',');
  END IF;
END $$;

-- ---------- 5: the chats waiting for their owner ----------

CREATE OR REPLACE FUNCTION public.ai_owner_draft_candidates(
  p_account_id   uuid,
  p_now          timestamptz,
  p_wait_minutes integer,
  p_limit        integer DEFAULT 20
)
RETURNS TABLE (
  conversation_id          uuid,
  contact_id               uuid,
  owner_id                 uuid,
  channel_id               uuid,
  last_customer_message_id uuid,
  last_customer_at         timestamptz,
  waiting_since            timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH recent AS (
    -- The narrow pre-filter: chats with a customer message in the last
    -- 24 hours (Meta's reply window runs from the last one).
    SELECT DISTINCT m.conversation_id
      FROM public.messages m
     WHERE p_now IS NOT NULL
       AND p_wait_minutes BETWEEN 5 AND 1440
       AND m.created_at >= p_now - interval '24 hours'
       AND m.sender_type = 'customer'
  )
  SELECT c.id, c.contact_id, c.assigned_agent_id, c.channel_id,
         last.id, last.created_at, w.since
    FROM recent r
    JOIN public.conversations c ON c.id = r.conversation_id
    CROSS JOIN LATERAL (
      SELECT m.id, m.sender_type, m.created_at
        FROM public.messages m
       WHERE m.conversation_id = c.id
       ORDER BY m.created_at DESC, m.id DESC
       LIMIT 1
    ) last
    -- The customer's first unanswered message: the oldest customer
    -- message after the newest staff (agent or bot) message.
    CROSS JOIN LATERAL (
      SELECT min(m.created_at) AS since
        FROM public.messages m
       WHERE m.conversation_id = c.id
         AND m.sender_type = 'customer'
         AND m.created_at > coalesce(
               (SELECT max(s.created_at) FROM public.messages s
                 WHERE s.conversation_id = c.id AND s.sender_type IN ('agent', 'bot')),
               '-infinity'::timestamptz)
    ) w
   WHERE c.account_id = p_account_id
     AND c.assigned_agent_id IS NOT NULL
     AND c.personal_owner_id IS NULL
     AND last.sender_type = 'customer'
     AND last.created_at >= p_now - interval '24 hours'
     AND w.since <= p_now - make_interval(mins => p_wait_minutes)
     -- One attempt per waiting period. Any draft still there excludes
     -- too, however old: ai_owner_draft_store would refuse it
     -- ('draft_exists'), so drafting would only spend an AI call.
     AND c.ai_pending_draft IS NULL
     AND (c.ai_pending_draft_at IS NULL OR c.ai_pending_draft_at < w.since)
     AND EXISTS (
       SELECT 1 FROM public.profiles p
        WHERE p.user_id = c.assigned_agent_id
          AND p.account_id = c.account_id
          AND p.deactivated_at IS NULL
          AND p.account_role::text IN ('owner', 'admin', 'team_leader', 'agent'))
     AND EXISTS (
       SELECT 1 FROM public.contacts ct
        WHERE ct.id = c.contact_id
          AND ct.opted_out_at IS NULL
          AND ct.do_not_contact_at IS NULL)
     AND NOT EXISTS (
       SELECT 1 FROM public.ai_reply_events e
        WHERE e.account_id = c.account_id
          AND e.created_at >= w.since
          AND e.conversation_id = c.id
          AND e.outcome LIKE 'owner\_draft%')
   ORDER BY w.since ASC, c.id ASC
   LIMIT least(greatest(coalesce(p_limit, 20), 1), 100)
$$;

REVOKE ALL ON FUNCTION public.ai_owner_draft_candidates(uuid, timestamptz, integer, integer)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ai_owner_draft_candidates(uuid, timestamptz, integer, integer)
  TO service_role;

-- ---------- 6: storing the draft, atomically ----------

CREATE OR REPLACE FUNCTION public.ai_owner_draft_store(
  p_conversation_id     uuid,
  p_owner_id            uuid,
  p_customer_message_id uuid,
  p_draft               text
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_owner  uuid;
  v_draft  text;
BEGIN
  SELECT c.assigned_agent_id, c.ai_pending_draft INTO v_owner, v_draft
    FROM public.conversations c
   WHERE c.id = p_conversation_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'gone';
  END IF;
  IF v_owner IS DISTINCT FROM p_owner_id THEN
    RETURN 'reassigned';
  END IF;
  IF v_draft IS NOT NULL THEN
    RETURN 'draft_exists';
  END IF;
  -- Answered: a staff (agent or bot) message after the customer
  -- message the draft answers (a missing one counts as answered). A
  -- newer customer message does not block the store. A new statement,
  -- so a new snapshot: a staff message that held the row
  -- (messages_owner_draft_stale) has committed by now and is seen.
  IF NOT EXISTS (
       SELECT 1 FROM public.messages m
        WHERE m.id = p_customer_message_id AND m.conversation_id = p_conversation_id)
     OR EXISTS (
       SELECT 1 FROM public.messages s
        WHERE s.conversation_id = p_conversation_id
          AND s.sender_type IN ('agent', 'bot')
          AND s.created_at > (SELECT m.created_at FROM public.messages m
                               WHERE m.id = p_customer_message_id)) THEN
    RETURN 'answered';
  END IF;
  IF p_draft IS NULL OR btrim(p_draft) = '' THEN
    RETURN 'empty';
  END IF;
  IF char_length(p_draft) > 4096 THEN
    RETURN 'too_long';
  END IF;
  UPDATE public.conversations c
     SET ai_pending_draft = p_draft,
         ai_pending_draft_at = now(),
         ai_pending_draft_source = 'owner_wait'
   WHERE c.id = p_conversation_id;
  RETURN 'stored';
END;
$$;

REVOKE ALL ON FUNCTION public.ai_owner_draft_store(uuid, uuid, uuid, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ai_owner_draft_store(uuid, uuid, uuid, text)
  TO service_role;

-- ---------- 7: a reply makes an owner draft stale ----------

-- SECURITY DEFINER as 077's pause: bookkeeping the sender's RLS should
-- not get a say in. Only the draft columns change.
CREATE OR REPLACE FUNCTION public.ai_owner_draft_clear_on_reply()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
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

DROP TRIGGER IF EXISTS messages_owner_draft_stale ON public.messages;
CREATE TRIGGER messages_owner_draft_stale
  AFTER INSERT ON public.messages
  FOR EACH ROW
  WHEN (NEW.sender_type IN ('agent', 'bot'))
  EXECUTE FUNCTION public.ai_owner_draft_clear_on_reply();

RESET lock_timeout;

NOTIFY pgrst, 'reload schema';
