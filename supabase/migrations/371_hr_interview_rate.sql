-- 371: an interview time is not a stage move.
--
-- 336 caps one person at 20 hr_stage_history rows per chat per hour, because
-- every move queues a message and a task. 365 records each change of a
-- chat's interview time in the same table (event 'interview'), which queues
-- no move, so setting or correcting an interview time counted toward that cap
-- and could refuse a real move with "moved many times". The two are now
-- counted apart: 20 moves an hour as before, and an interview time its own
-- 10 changes per person, chat and hour (each new time within a day can queue
-- a reminder to the candidate, so it still needs a ceiling).
--
-- RESTATES 336's hr_stage_history_rate(): apply in order, once (re-running
-- 336 afterwards puts interview rows back under the cap). Safe to run twice.
-- supabase/ci/verify-hr-interview-rate.sql.

SET lock_timeout = '5s';

DO $$ BEGIN
  IF to_regprocedure('public.hr_stage_history_rate()') IS NULL THEN
    RAISE EXCEPTION '371: apply 336_server_rows_two.sql first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'hr_stage_history_event_check'
                    AND conrelid = 'public.hr_stage_history'::regclass
                    AND pg_get_constraintdef(oid) LIKE '%interview%') THEN
    RAISE EXCEPTION '371: apply 365_hr_interview_reminder.sql first';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.hr_stage_history_rate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- 371: an interview time (365) is not a move: it has its own ceiling and
  -- never counts toward the moves'.
  IF NEW.event = 'interview' THEN
    IF auth.uid() IS NOT NULL AND (
         SELECT count(*) FROM (
           SELECT 1 FROM public.hr_stage_history s
            WHERE s.conversation_id = NEW.conversation_id AND s.actor = auth.uid()
              AND s.at > now() - interval '1 hour'
              AND s.event = 'interview'
            LIMIT 10) x) >= 10 THEN
      RAISE EXCEPTION 'The interview time of this chat was changed many times in the last hour. Try again later.'
        USING ERRCODE = 'P0001', HINT = 'RATE_LIMITED';
    END IF;
    RETURN NEW;
  END IF;
  IF auth.uid() IS NOT NULL AND (
       SELECT count(*) FROM (
         SELECT 1 FROM public.hr_stage_history s
          WHERE s.conversation_id = NEW.conversation_id AND s.actor = auth.uid()
            AND s.at > now() - interval '1 hour'
            AND s.event <> 'interview'
          LIMIT 20) x) >= 20 THEN
    RAISE EXCEPTION 'This chat was moved many times in the last hour. Try again later.'
      USING ERRCODE = 'P0001', HINT = 'RATE_LIMITED';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.hr_stage_history_rate() FROM PUBLIC, anon, authenticated;
