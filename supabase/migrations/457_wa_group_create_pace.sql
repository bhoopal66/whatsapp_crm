-- ============================================================
-- 457: a pace for making WhatsApp groups, per number.
--
-- On 2026-12-18 WhatsApp logged out both of our group-making numbers
-- after one of them made 13 groups in 6 minutes. Nothing in the CRM held
-- a number back: every "create group" went straight to the gateway.
--
-- wa_group_creates keeps one row per createGroup call that reached, or
-- may have reached, WhatsApp, for the number (whatsapp_config row) that
-- made it. Before a create the app asks for a slot:
--
--   wa_group_create_slot(account, channel, min gap s, per hour, per day)
--     allowed  -> {"ok": true,  "slot": "<row id>"}  (the row is taken)
--     refused  -> {"ok": false, "next_at": <earliest time all three
--                  rules allow one>}                 (nothing taken)
--   A slot is allowed when the number made no group in the last
--   min-gap seconds, fewer than per-hour in the last hour and fewer than
--   per-day in the last 24 hours. The limits come from the caller, so
--   the pace is tuned in code, not here.
--   wa_group_create_slot_void(slot)
--     the gateway refused the create, so nothing was made: the row is
--     deleted and the slot does not count. Returns whether it was there.
--
--   * One number at a time: a transaction-scoped advisory lock per
--     channel, so two concurrent creates cannot both see a free slot.
--   * The channel must belong to the account named (22023 otherwise), and
--     bad limits (gap < 0, per hour or per day < 1) are refused (22023).
--   * Rows older than two days are deleted by the next call for the
--     channel; nothing else reads them.
--   * Service role only: the table has no grants and no policies (RLS
--     enabled and forced), and only the service role may call the two
--     functions. Ids and times only, no customer and no group name, so
--     the table is NOT_PERSONAL in the privacy map. Deleting the number
--     or the account deletes its rows (ON DELETE CASCADE).
--
--   * submission_group.failed (134's webhook) is not queued for a group
--     that only waits for its number's pace: see the end of this file.
--
-- Apply as a superuser or a BYPASSRLS role: the two functions work on a
-- table with forced RLS and no policies, so their owner must bypass it.
-- Re-runnable: IF NOT EXISTS / CREATE OR REPLACE / DROP ... IF EXISTS.
-- Asserted by supabase/ci/verify-wa-group-create-pace.sql
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles r
     WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)
  ) THEN
    RAISE EXCEPTION '457 must be applied by a superuser or a BYPASSRLS role';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.wa_group_creates (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  channel_id  uuid NOT NULL REFERENCES public.whatsapp_config(id) ON DELETE CASCADE,
  taken_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_wa_group_creates_channel_taken
  ON public.wa_group_creates (channel_id, taken_at);

ALTER TABLE public.wa_group_creates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.wa_group_creates FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.wa_group_creates FROM PUBLIC, anon, authenticated, service_role;

-- ------------------------------------------------------------
-- Take a slot for one group create on p_channel, or say when the
-- earliest one is. p_now is for tests; NULL means now().
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.wa_group_create_slot(
  p_account uuid,
  p_channel uuid,
  p_min_gap_seconds integer,
  p_per_hour integer,
  p_per_day integer,
  p_now timestamptz DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_now  timestamptz := coalesce(p_now, now());
  v_gap  interval;
  v_last timestamptz;
  v_hour timestamptz;
  v_day  timestamptz;
  v_next timestamptz;
  v_id   uuid;
BEGIN
  IF p_min_gap_seconds IS NULL OR p_per_hour IS NULL OR p_per_day IS NULL
     OR p_min_gap_seconds < 0 OR p_per_hour < 1 OR p_per_day < 1 THEN
    RAISE EXCEPTION 'wa_group_create_slot: bad limits (gap %, per hour %, per day %)',
      p_min_gap_seconds, p_per_hour, p_per_day
      USING ERRCODE = '22023';
  END IF;

  IF p_account IS NULL OR p_channel IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.whatsapp_config c
     WHERE c.id = p_channel AND c.account_id = p_account
  ) THEN
    RAISE EXCEPTION 'wa_group_create_slot: the number is not this workspace''s'
      USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('wa_group_create:' || p_channel::text, 0));

  DELETE FROM public.wa_group_creates g
   WHERE g.channel_id = p_channel
     AND g.taken_at < v_now - interval '2 days';

  v_gap := make_interval(secs => p_min_gap_seconds);

  -- No window ends at v_now: a create taken after it (a call that began
  -- later but got the number's lock first, its now() being later) counts
  -- too, else two creates at the same moment could both pass.
  -- The gap: the last create after now - gap.
  SELECT max(g.taken_at) INTO v_last
    FROM public.wa_group_creates g
   WHERE g.channel_id = p_channel
     AND g.taken_at > v_now - v_gap;

  -- The hour: when p_per_hour or more were taken after now - 1 hour,
  -- the p_per_hour-th newest has to age out first.
  SELECT g.taken_at INTO v_hour
    FROM public.wa_group_creates g
   WHERE g.channel_id = p_channel
     AND g.taken_at > v_now - interval '1 hour'
   ORDER BY g.taken_at DESC
  OFFSET p_per_hour - 1
   LIMIT 1;

  -- The day: likewise after now - 24 hours.
  SELECT g.taken_at INTO v_day
    FROM public.wa_group_creates g
   WHERE g.channel_id = p_channel
     AND g.taken_at > v_now - interval '24 hours'
   ORDER BY g.taken_at DESC
  OFFSET p_per_day - 1
   LIMIT 1;

  IF v_last IS NULL AND v_hour IS NULL AND v_day IS NULL THEN
    INSERT INTO public.wa_group_creates (account_id, channel_id, taken_at)
    VALUES (p_account, p_channel, v_now)
    RETURNING id INTO v_id;
    RETURN jsonb_build_object('ok', true, 'slot', v_id);
  END IF;

  -- greatest() ignores NULLs: the rules that do not apply.
  v_next := greatest(v_last + v_gap,
                     v_hour + interval '1 hour',
                     v_day + interval '24 hours');
  RETURN jsonb_build_object('ok', false, 'next_at', v_next);
END;
$fn$;

REVOKE ALL ON FUNCTION public.wa_group_create_slot(uuid, uuid, integer, integer, integer, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.wa_group_create_slot(uuid, uuid, integer, integer, integer, timestamptz)
  TO service_role;

-- ------------------------------------------------------------
-- Give a slot back: the gateway refused the create, nothing was made.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.wa_group_create_slot_void(p_slot uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_n integer;
BEGIN
  DELETE FROM public.wa_group_creates g WHERE g.id = p_slot;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n > 0;
END;
$fn$;

REVOKE ALL ON FUNCTION public.wa_group_create_slot_void(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.wa_group_create_slot_void(uuid)
  TO service_role;

-- ------------------------------------------------------------
-- 134's submission_group.failed is "Creating the WhatsApp group failed"
-- (docs/public-api.md). A group waiting for its number's pace has not
-- failed: the app stores the wait in wa_create_error, alone or after an
-- unconfirmed-attempt prefix ending in ': ',
--   Waiting for this number: it can make its next group at <ISO time>
-- and in a burst every waiting group would tell Compass its group failed,
-- again each time the time moved. 134's trigger function, byte for byte,
-- but for one condition: no submission_group.failed for such a wait.
-- Every other event and every real error is queued as before. Re-applying
-- 134 brings the old body back: re-apply 457 after it.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.webhook_on_submission_group()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  BEGIN
    IF OLD.wa_group_id IS NULL AND NEW.wa_group_id IS NOT NULL THEN
      PERFORM public.webhook_enqueue(NEW.account_id, 'submission_group.ready', jsonb_build_object(
        'submission_id', NEW.submission_ref,
        'group_id', NEW.id,
        'case_id', (SELECT c.id FROM public.cases c WHERE c.group_id = NEW.id),
        'invite_link_present', NEW.invite_link IS NOT NULL));
    END IF;
    IF NEW.wa_group_id IS NULL AND NEW.wa_create_error IS NOT NULL
       AND NEW.wa_create_error IS DISTINCT FROM OLD.wa_create_error
       AND NEW.wa_create_error !~ '(^|: )Waiting for this number: it can make its next group at \S+$' THEN
      PERFORM public.webhook_enqueue(NEW.account_id, 'submission_group.failed', jsonb_build_object(
        'submission_id', NEW.submission_ref,
        'error', NEW.wa_create_error,
        'retrying', true));
    END IF;
    IF NEW.status = 'ENDED' AND OLD.status IS DISTINCT FROM 'ENDED' THEN
      PERFORM public.webhook_enqueue(NEW.account_id, 'submission_group.ended', jsonb_build_object(
        'submission_id', NEW.submission_ref,
        'end_reason', NEW.end_reason,
        'ended_at', NEW.ended_at));
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'webhook submission_group event for group % not queued: % (%)', NEW.id, SQLERRM, SQLSTATE;
  END;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.webhook_on_submission_group()
  FROM PUBLIC, anon, authenticated, service_role;
