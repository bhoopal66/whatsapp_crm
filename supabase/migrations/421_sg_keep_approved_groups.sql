-- 421: keep an approved submission's WhatsApp group (2026-12-12)
--
-- The product owner decided on 2026-12-12 that a submission group is
-- deleted on WhatsApp only once Compass says Funded or Unfunded, no longer
-- after Approved, and that the approved groups still on WhatsApp are kept.
-- Until the release that makes Approved non-final is live, the app still
-- ends a group on Approved (or when a person closes its case as Approved)
-- and closes its WhatsApp group once 170's two-day hold is over
-- (service.ts closeEnded, retried by the cron through listUnclosedEnded).
--
-- This file makes the hold of a group ended that way run to 2099, so its
-- WhatsApp group stays open for that release to reopen; every other end
-- keeps the two-day hold. The app reads a hold in the future as "not yet"
-- (and an unreadable one too); it never reads one as closed.
--
-- 170's sg_close_hold_end is unchanged, so the send and insert guards still
-- stop posting into an ended approved group two days after its end.
-- Re-running 170 puts the two-day hold back here: re-run this file after it.

CREATE OR REPLACE FUNCTION public.sg_close_hold_until(p_group uuid)
RETURNS timestamptz
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE
    WHEN g.status = 'ENDED'
         AND g.end_reason IN ('FINAL_STATUS:APPROVED', 'CASE_APPROVED')
    THEN timestamptz '2099-12-31 00:00:00+00'
    ELSE public.sg_close_hold_end(g.status, g.ended_at, g.end_reason)
  END
    FROM public.submission_groups g WHERE g.id = p_group
$$;
