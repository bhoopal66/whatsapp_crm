-- ============================================================
-- 372_group_intake_retry.sql — a group file whose processing threw
-- (355's outcome 'failed': storage, the RPC, the network) is tried again
-- automatically, three times within the hour, through the same path the
-- inbound hook runs (processGroupFile). One that still fails stays
-- 'failed' on the Group wall.
--
--  1. desk_group_intake gains retry_count (retries claimed so far) and
--     retry_at (when the next one is due; NULL = none).
--  2. desk_group_retry_delay(n): the wait before retry n: 5, 15, then
--     40 minutes; NULL after the third. Mirrored by
--     src/lib/desk/group-intake-retry.ts (GROUP_RETRY_DELAYS_MIN).
--  3. A BEFORE trigger on desk_group_intake schedules: a row that becomes
--     'failed' is due after the first delay; a row whose outcome is
--     anything else has no retry. 355's desk_group_intake_record is NOT
--     restated: its replacement rules (a failure gives way to a later
--     filing, 'filed' and the rest stay) are untouched, and a re-run that
--     fails again changes no row, so the claim below sets the next time.
--  4. desk_group_retry_claim(p_now, p_limit), service role only: takes up
--     to p_limit due failed rows (FOR UPDATE SKIP LOCKED, so two runs
--     never take the same row), counts the retry and moves retry_at to
--     the next delay (NULL after the third) BEFORE the re-run, so a run
--     that crashes cannot loop on a row. Answers what the re-run needs:
--     the account, the group message, its WhatsApp ids and the number.
--
-- Re-runnable: IF NOT EXISTS, CREATE OR REPLACE, DROP TRIGGER IF EXISTS.
-- Rows that failed before this file have retry_at NULL and are not
-- retried.
-- ============================================================

ALTER TABLE public.desk_group_intake ADD COLUMN IF NOT EXISTS retry_count smallint NOT NULL DEFAULT 0;
ALTER TABLE public.desk_group_intake ADD COLUMN IF NOT EXISTS retry_at timestamptz NULL;
CREATE INDEX IF NOT EXISTS desk_group_intake_retry_due_idx ON public.desk_group_intake (retry_at)
  WHERE outcome = 'failed' AND retry_at IS NOT NULL;

-- ---------- 1. The schedule ----------

CREATE OR REPLACE FUNCTION public.desk_group_retry_delay(p_attempt integer)
RETURNS interval
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE p_attempt
           WHEN 1 THEN interval '5 minutes'
           WHEN 2 THEN interval '15 minutes'
           WHEN 3 THEN interval '40 minutes'
         END
$$;

CREATE OR REPLACE FUNCTION public.desk_group_intake_retry_schedule()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.outcome IS DISTINCT FROM 'failed' THEN
    NEW.retry_at := NULL;
  ELSIF TG_OP = 'INSERT' OR OLD.outcome IS DISTINCT FROM 'failed' THEN
    NEW.retry_at := NEW.updated_at + public.desk_group_retry_delay(NEW.retry_count + 1);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS desk_group_intake_retry_schedule ON public.desk_group_intake;
CREATE TRIGGER desk_group_intake_retry_schedule
  BEFORE INSERT OR UPDATE ON public.desk_group_intake
  FOR EACH ROW EXECUTE FUNCTION public.desk_group_intake_retry_schedule();

-- ---------- 2. The claim ----------

CREATE OR REPLACE FUNCTION public.desk_group_retry_claim(p_now timestamptz DEFAULT NULL, p_limit integer DEFAULT 10)
RETURNS TABLE (account_id uuid, group_message_id uuid, wa_message_id text, wa_group_id text, channel_id uuid,
               retry_count smallint)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now timestamptz := coalesce(p_now, now());
BEGIN
  RETURN QUERY
  WITH due AS (
    SELECT d.group_message_id
      FROM public.desk_group_intake d
     WHERE d.outcome = 'failed' AND d.retry_at IS NOT NULL AND d.retry_at <= v_now
     ORDER BY d.retry_at
     LIMIT greatest(1, least(coalesce(p_limit, 10), 50))
       FOR UPDATE SKIP LOCKED
  ), claimed AS (
    UPDATE public.desk_group_intake d
       SET retry_count = d.retry_count + 1,
           retry_at = v_now + public.desk_group_retry_delay(d.retry_count + 2)
      FROM due
     WHERE d.group_message_id = due.group_message_id
    RETURNING d.account_id, d.group_message_id, d.retry_count
  )
  SELECT c.account_id, c.group_message_id, m.wa_message_id, g.wa_group_id, g.channel_id, c.retry_count
    FROM claimed c
    JOIN public.whatsapp_group_messages m ON m.id = c.group_message_id AND m.account_id = c.account_id
    JOIN public.whatsapp_groups g ON g.id = m.group_id AND g.account_id = c.account_id;
END;
$$;

-- ---------- 3. Privileges ----------

REVOKE ALL ON FUNCTION public.desk_group_retry_delay(integer), public.desk_group_intake_retry_schedule(),
  public.desk_group_retry_claim(timestamptz, integer)
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.desk_group_retry_claim(timestamptz, integer) TO service_role;
