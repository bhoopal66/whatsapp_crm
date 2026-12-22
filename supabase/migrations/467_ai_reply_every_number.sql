-- 467: the AI bot answers on every number.
--
-- Since 079 an admin could put the bot on every number, but it was off until
-- somebody did, so it answered on one number and stayed silent on the rest.
-- The product owner's rule of 2026-12-22: the bot answers whichever number the
-- customer writes to. The switch stays (Settings -> AI Agents -> Auto-reply ->
-- Reply on), for a workspace that wants one number only.
--
-- The first run turns it on for every workspace; a later run changes nothing,
-- so one that has gone back to a single number since keeps that.
--
-- As before, the bot leaves alone: a chat a person has, a personal number, a
-- chat of HR or another department, a chat somebody moved to another number.
--
-- Safe to run twice. Needs 079. supabase/ci/verify-ai-all-numbers.sql and
-- verify-first-run-466-467.sql assert it.

SET lock_timeout = '5s';

DO $first$
BEGIN
  IF (
    SELECT c.column_default FROM information_schema.columns c
    WHERE c.table_schema = 'public'
      AND c.table_name = 'ai_configs'
      AND c.column_name = 'reply_on_all_numbers'
  ) IS NOT DISTINCT FROM 'true' THEN
    RETURN;
  END IF;

  ALTER TABLE public.ai_configs
    ALTER COLUMN reply_on_all_numbers SET DEFAULT true;
  UPDATE public.ai_configs
  SET reply_on_all_numbers = true
  WHERE NOT reply_on_all_numbers;
END
$first$;

COMMENT ON COLUMN public.ai_configs.reply_on_all_numbers IS
  'True (the default since 467): the bot answers on every connected number, the one the customer wrote to. False: only on the ai_reply route (079).';

RESET lock_timeout;
