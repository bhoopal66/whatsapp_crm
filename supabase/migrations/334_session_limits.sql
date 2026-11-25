-- 334: what one signed-in person can set off in a short time is bounded.
--
-- 1. notifications: a bell somebody rings (their own session: a task handed
--    over, a meeting or event moved, a chat assigned) is dropped when the same
--    person already rang the same colleague for the same kind more than a
--    sane number of times in ten minutes. Three statements made 4,000 bells,
--    each with its push. What is done stays done; only the bell is not rung.
--    An invitation rings a card on screen: one per meeting and minute, ten in
--    ten minutes. A bell rung by a job or a gateway is never dropped. (Counted
--    without a lock: parallel requests may pass a little over.)
-- 2. team_activity_blocks: a person's own refusals: at most 120 rows an hour,
--    a small detail, and Jev's probability is a probability.
-- 3. team_activity_return_unlock(account, person, chat): the app gives an
--    unlock back after a send that certainly failed. The person could call
--    team_activity_release_unlock themselves while the send was under way,
--    and use one approval again and again; it is nobody's to call now.
-- 4. response_business_minutes: an infinite end never ended its loop.
-- 5. Team chat: a file belongs to one message (two posts at the same moment
--    could share it, and deleting one swapped the other's content), and one
--    author writes at most 120 messages a minute.
--
-- Safe to run twice. Works with the build before it (which can no longer give
-- an unlock back by itself: the person asks again). RESTATES
-- response_business_minutes (237). supabase/ci/verify-session-limits.sql.

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '334 must be applied by a superuser or BYPASSRLS role';
  END IF;
END $$;

-- ---------- 1. Bells ----------
CREATE OR REPLACE FUNCTION public.notifications_flood_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_max   integer;
  v_count integer;
BEGIN
  -- A job's, a gateway's or the service role's bell is not a person's.
  IF auth.uid() IS NULL OR NEW.user_id IS NULL THEN
    RETURN NEW;
  END IF;
  v_max := CASE
    WHEN NEW.type = 'meeting_invite' THEN 10
    WHEN NEW.type IN ('meeting_update', 'meeting_cancelled', 'calendar_invite', 'calendar_update',
                      'calendar_cancelled', 'calendar_response', 'team_activity_unlock_request') THEN 30
    ELSE 200 END;
  SELECT count(*) INTO v_count FROM (
    SELECT 1 FROM public.notifications n
     WHERE n.user_id = NEW.user_id
       AND n.created_at > now() - interval '10 minutes'
       AND n.type = NEW.type
       AND n.actor_user_id IS NOT DISTINCT FROM NEW.actor_user_id
       -- This kind names the asker in its meta, not as the actor.
       AND (NEW.type <> 'team_activity_unlock_request'
            OR n.meta ->> 'requester_id' IS NOT DISTINCT FROM NEW.meta ->> 'requester_id')
     LIMIT v_max) x;
  IF v_count >= v_max THEN
    RETURN NULL;
  END IF;
  IF NEW.type = 'meeting_invite' AND EXISTS (
       SELECT 1 FROM public.notifications n
        WHERE n.user_id = NEW.user_id
          AND n.created_at > now() - interval '1 minute'
          AND n.type = 'meeting_invite'
          AND n.meta ->> 'meeting_id' = NEW.meta ->> 'meeting_id') THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.notifications_flood_guard() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS ab_notifications_flood_guard ON public.notifications;
CREATE TRIGGER ab_notifications_flood_guard BEFORE INSERT ON public.notifications
  FOR EACH ROW EXECUTE FUNCTION public.notifications_flood_guard();

-- ---------- 2. Refusals ----------
CREATE OR REPLACE FUNCTION public.team_activity_blocks_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_count integer;
  v_p     numeric;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;
  IF coalesce(public.current_role_rank(), 0) < 2 THEN
    RAISE EXCEPTION 'Not allowed' USING ERRCODE = '42501';
  END IF;
  IF NEW.rule = 'jev_cold_pitch' THEN
    v_p := CASE WHEN jsonb_typeof(NEW.detail -> 'p') = 'number' THEN (NEW.detail ->> 'p')::numeric END;
    IF v_p IS NULL OR v_p < 0 OR v_p > 1 THEN
      RAISE EXCEPTION 'p is a probability' USING ERRCODE = '22023';
    END IF;
    NEW.detail := jsonb_build_object('p', round(v_p, 4));
  ELSIF octet_length(NEW.detail::text) > 2000 THEN
    NEW.detail := '{}'::jsonb;
  END IF;
  SELECT count(*) INTO v_count FROM (
    SELECT 1 FROM public.team_activity_blocks b
     WHERE b.user_id = NEW.user_id AND b.created_at > now() - interval '1 hour'
     LIMIT 120) x;
  IF v_count >= 120 THEN
    RETURN NULL;  -- the send stays refused; it just cannot be unlocked
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.team_activity_blocks_guard() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS team_activity_blocks_guard ON public.team_activity_blocks;
CREATE TRIGGER team_activity_blocks_guard BEFORE INSERT ON public.team_activity_blocks
  FOR EACH ROW EXECUTE FUNCTION public.team_activity_blocks_guard();

-- ---------- 3. Giving an unlock back ----------
CREATE OR REPLACE FUNCTION public.team_activity_return_unlock(p_account uuid, p_user uuid, p_conversation uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_id uuid;
BEGIN
  IF p_account IS NULL OR p_user IS NULL OR p_conversation IS NULL THEN
    RETURN false;
  END IF;
  UPDATE public.team_activity_unlocks
     SET status = 'approved', used_at = NULL
   WHERE id = (
     SELECT u.id FROM public.team_activity_unlocks u
      WHERE u.requester_id = p_user
        AND u.conversation_id = p_conversation
        AND u.account_id = p_account
        AND u.status = 'used'
        AND u.used_at > now() - interval '10 minutes'
        AND u.expires_at > now()
        -- 286: nothing of theirs went into the chat since it was spent
        AND NOT EXISTS (
          SELECT 1 FROM public.messages m
           WHERE m.conversation_id = u.conversation_id
             AND m.sender_type = 'agent'
             AND m.sender_id = p_user
             AND m.created_at >= u.used_at)
      ORDER BY u.used_at DESC
      LIMIT 1
      FOR UPDATE SKIP LOCKED)
  RETURNING id INTO v_id;
  RETURN v_id IS NOT NULL;
END
$function$;
REVOKE ALL ON FUNCTION public.team_activity_return_unlock(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.team_activity_return_unlock(uuid, uuid, uuid) TO service_role;
REVOKE EXECUTE ON FUNCTION public.team_activity_release_unlock(uuid) FROM PUBLIC, anon, authenticated;

-- ---------- 4. Business minutes ----------
CREATE OR REPLACE FUNCTION public.response_business_minutes(p_hours jsonb, p_tz text, p_from timestamp with time zone, p_to timestamp with time zone)
 RETURNS integer
 LANGUAGE plpgsql
 STABLE PARALLEL SAFE
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_hours jsonb := coalesce(p_hours, public.response_default_hours());
  v_tz    text := coalesce(nullif(p_tz, ''), 'Asia/Dubai');
  v_from  timestamptz;
  v_day   date;
  v_last  date;
  v_key   text;
  v_iv    jsonb;
  v_s     timestamptz;
  v_e     timestamptz;
  v_secs  numeric := 0;
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_to <= p_from THEN
    RETURN 0;
  END IF;
  -- 334: an infinite end never ended the loop below.
  IF NOT isfinite(p_to) OR octet_length(p_hours::text) > 10000 THEN
    RETURN 0;
  END IF;
  v_from := greatest(p_from, p_to - interval '62 days');
  v_day := (v_from AT TIME ZONE v_tz)::date;
  v_last := (p_to AT TIME ZONE v_tz)::date;
  WHILE v_day <= v_last LOOP
    v_key := (ARRAY['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'])[extract(isodow FROM v_day)::int];
    FOR v_iv IN SELECT value FROM jsonb_array_elements(coalesce(v_hours -> v_key, '[]'::jsonb)) LOOP
      v_s := (v_day + (v_iv ->> 0)::time) AT TIME ZONE v_tz;
      v_e := (v_day + (v_iv ->> 1)::time) AT TIME ZONE v_tz;
      v_secs := v_secs + greatest(0, extract(epoch FROM least(v_e, p_to) - greatest(v_s, v_from)));
    END LOOP;
    v_day := v_day + 1;
  END LOOP;
  RETURN floor(v_secs / 60)::integer;
END $function$;

-- ---------- 5. Team chat ----------
CREATE OR REPLACE FUNCTION public.message_attachments_one_message()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('chat-file:' || NEW.storage_path, 334));
  IF EXISTS (SELECT 1 FROM public.message_attachments a
              WHERE a.storage_path = NEW.storage_path AND a.id IS DISTINCT FROM NEW.id) THEN
    RAISE EXCEPTION 'This file is already in a message' USING ERRCODE = '23505';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.message_attachments_one_message() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS message_attachments_one_message ON public.message_attachments;
CREATE TRIGGER message_attachments_one_message BEFORE INSERT OR UPDATE OF storage_path ON public.message_attachments
  FOR EACH ROW EXECUTE FUNCTION public.message_attachments_one_message();

CREATE OR REPLACE FUNCTION public.internal_messages_rate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_count integer;
BEGIN
  -- A person's own post; a job's or an export's is not.
  IF auth.uid() IS NULL OR NEW.author_id IS DISTINCT FROM auth.uid() THEN
    RETURN NEW;
  END IF;
  SELECT count(*) INTO v_count FROM (
    SELECT 1 FROM public.internal_messages m
     WHERE m.account_id = NEW.account_id AND m.author_id = NEW.author_id
       AND m.created_at > now() - interval '1 minute'
     LIMIT 120) x;
  IF v_count >= 120 THEN
    RAISE EXCEPTION 'You are posting too fast. Wait a minute.' USING ERRCODE = 'P0001', HINT = 'RATE_LIMITED';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.internal_messages_rate() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS ab_internal_messages_rate ON public.internal_messages;
CREATE TRIGGER ab_internal_messages_rate BEFORE INSERT ON public.internal_messages
  FOR EACH ROW EXECUTE FUNCTION public.internal_messages_rate();
CREATE INDEX IF NOT EXISTS internal_messages_author_time_idx
  ON public.internal_messages (account_id, author_id, created_at DESC);

RESET lock_timeout;
