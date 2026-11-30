-- ============================================================
-- 377_reminder_digest_fixes.sql — two automated-message fixes.
--
--   1. An interview moved back to its original time gets its reminder.
--      365's hr_set_interview cancels the reminder of the old time
--      (last_error 'interview_changed'), and the enqueue keys a reminder
--      'interview:<chat>:<epoch>' with ON CONFLICT DO NOTHING. Set T,
--      move to T2, move back to T: T's key hit its own cancelled row and
--      nothing was queued, so the candidate got no reminder. Now a
--      conflicting row cancelled for 'interview_changed' that was never
--      sent (no sent_at, provider id, message or claim) is revived: back
--      to 'queued' with everything a new row would get (attempts 0, no
--      error, created_at now). A row that was sent, is in a claim, or was
--      cancelled for any other reason (opt-out, ...) stays as it is.
--   2. A desk digest that may have reached the customer counts toward
--      the shared daily cap (346). desk_digest_mark takes 'unconfirmed'
--      (a gateway timeout or 5xx after the hand-off, as the CSAT sender
--      already records): automated_sends_today counts it, the claim takes
--      only 'queued' rows, so it is never resent. 234's status CHECK
--      already allows 'unconfirmed' (the claim's 10-minute sweep sets it);
--      the guard below refuses to run if it does not.
--
-- Restates 365's hr_automsg_enqueue_interview_reminders and 234's
-- desk_digest_mark: apply in order, once (re-running 365 or 234 would
-- undo them; re-apply this file after either). Bodies otherwise as
-- before, with names schema-qualified for search_path ''. Grants as
-- before. Asserted by supabase/ci/verify-reminder-digest-fixes.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF to_regprocedure('public.hr_automsg_enqueue_interview_reminders(timestamptz)') IS NULL THEN
    RAISE EXCEPTION '377: apply 365_hr_interview_reminder.sql first';
  END IF;
  IF to_regprocedure('public.desk_digest_mark(uuid,text,text,uuid,text,timestamptz)') IS NULL THEN
    RAISE EXCEPTION '377: apply 234_desk_reminder_digest.sql first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint k
                  WHERE k.conrelid = 'public.desk_digest_outbox'::regclass
                    AND k.conname = 'desk_digest_outbox_status_check'
                    AND pg_get_constraintdef(k.oid) LIKE '%''unconfirmed''%') THEN
    RAISE EXCEPTION '377: desk_digest_outbox_status_check does not allow ''unconfirmed''';
  END IF;
END $$;

-- ---------- 1. Queueing the reminder (RESTATES 365) ----------

CREATE OR REPLACE FUNCTION public.hr_automsg_enqueue_interview_reminders(
  p_now timestamptz DEFAULT now())
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now timestamptz := COALESCE(p_now, now());
  n integer;
BEGIN
  INSERT INTO public.hr_automsg_outbox AS o (account_id, conversation_id, contact_id, trigger,
                                 template_kind, language, params, status, dedupe_key,
                                 channel)
  SELECT h.account_id, h.conversation_id, c.contact_id, 'interview_reminder',
         COALESCE(t.template_kind, 'interview_reminder'), 'en',
         jsonb_build_object('interview_at',
           to_char(h.interview_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')),
         'queued',
         'interview:' || h.conversation_id || ':'
           || floor(extract(epoch FROM h.interview_at))::bigint
           || CASE WHEN t.channel IN ('rcs', 'sms') THEN '|' || t.channel ELSE '' END,
         t.channel
    FROM public.hr_automsg_triggers t
    JOIN public.hr_conversations h ON h.account_id = t.account_id
    JOIN public.conversations c ON c.id = h.conversation_id AND c.account_id = h.account_id
   WHERE t.trigger = 'interview_reminder' AND t.enabled
     AND h.inbox = 'recruiter' AND h.closed_at IS NULL
     AND h.interview_at > v_now
     AND h.interview_at <= v_now + interval '24 hours'
     AND c.personal_owner_id IS NULL AND c.contact_id IS NOT NULL
  -- 377: the time came back to one whose reminder a move cancelled. That
  -- row was never sent: queue it again as a new one. Anything else on the
  -- key (sent, in a claim, cancelled for another reason) is kept.
  ON CONFLICT ON CONSTRAINT hr_automsg_outbox_dedupe DO UPDATE
     SET status = 'queued', hold_reason = NULL, last_error = NULL, attempts = 0,
         claimed_at = NULL, body_rendered = '', delivery_state = NULL, delivery_at = NULL,
         contact_id = EXCLUDED.contact_id, template_kind = EXCLUDED.template_kind,
         language = EXCLUDED.language, params = EXCLUDED.params, channel = EXCLUDED.channel,
         created_at = now(), updated_at = now()
   WHERE o.status = 'cancelled' AND o.last_error = 'interview_changed'
     AND o.claim_state IS NULL AND o.sent_at IS NULL
     AND o.provider_message_id IS NULL AND o.message_id IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END;
$$;

COMMENT ON FUNCTION public.hr_automsg_enqueue_interview_reminders(timestamptz) IS
  'Queues one interview reminder per (chat, interview_at) within the next 24 hours; revives the unsent one a move cancelled when the time comes back. Service role only. Migrations 365, 377.';
REVOKE ALL ON FUNCTION public.hr_automsg_enqueue_interview_reminders(timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hr_automsg_enqueue_interview_reminders(timestamptz) TO service_role;

-- ---------- 2. Marking a digest (RESTATES 234) ----------

CREATE OR REPLACE FUNCTION public.desk_digest_mark(p_id uuid, p_outcome text, p_provider_message_id text,
  p_message_id uuid, p_reason text, p_now timestamptz DEFAULT NULL)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_n integer;
BEGIN
  -- 377: 'unconfirmed' = the gateway may have sent it (a timeout, a 5xx).
  -- It counts toward the shared daily cap and is never claimed again.
  IF p_outcome NOT IN ('sent', 'failed', 'unconfirmed') THEN
    RAISE EXCEPTION 'desk_digest_mark: outcome is sent, failed or unconfirmed' USING ERRCODE = 'check_violation', HINT = 'INVALID';
  END IF;
  UPDATE public.desk_digest_outbox x
     SET status = p_outcome,
         sent_at = CASE WHEN p_outcome = 'sent' THEN coalesce(p_now, now()) END,
         provider_message_id = p_provider_message_id, message_id = p_message_id,
         status_reason = left(public.desk_clean(p_reason), 200)
   WHERE x.id = p_id AND x.status = 'sending';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n > 0;
END;
$$;

REVOKE ALL ON FUNCTION public.desk_digest_mark(uuid, text, text, uuid, text, timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.desk_digest_mark(uuid, text, text, uuid, text, timestamptz)
  TO service_role;
