-- ============================================================
-- 422_sg_approved_at.sql — when the bank approved a submission
--
-- The product owner, 2026-12-12: a submission group is no longer ended
-- by the tracker's "Approved"; it stays until Funded or Unfunded, and
-- meanwhile the application shows it as "Not funded". The screens need
-- one fact to show that tag: the group was approved while it was ACTIVE.
-- `submission_status` alone cannot say it, because a later non-final
-- status (a correction, a follow-up word) would hide the tag again.
--
--   submission_groups.approved_at   NULL until the tracker's status first
--     reads Approved (case_status_key, 151: any case, `_` as a space) on
--     an ACTIVE group; then the status's own time (submission_status_at,
--     267), else now(). Never cleared, never set on an ENDED group: an
--     old group that ended at Approved shows no tag.
--
-- Stamped by a BEFORE INSERT OR UPDATE OF submission_status trigger,
-- `submission_groups_stamp_approved`. Triggers fire in name order, so it
-- runs after `submission_groups_archived_guard` and
-- `submission_groups_guard` (115/267): the guard judges the caller's own
-- change, and this trigger never writes to an ENDED row, so whatever the
-- guard refused it still refuses. The function lives in `private` (407):
-- no client calls it.
--
-- A trigger, not a change to sg_note_submission_status: it survives a
-- re-run of 267, which a replaced function would not.
--
-- The backfill stamps an ACTIVE group already at Approved (one in its
-- close hold, or reopened) with the same rule; a re-run finds nothing
-- left to stamp.
--
-- Re-runnable. Asserted by supabase/ci/verify-sg-approved-at.sql.
-- ============================================================

SET lock_timeout = '5s';

ALTER TABLE public.submission_groups ADD COLUMN IF NOT EXISTS approved_at timestamptz NULL;
COMMENT ON COLUMN public.submission_groups.approved_at IS
  'When the tracker''s status first read Approved on the ACTIVE group (the "Not funded" tag until Funded/Unfunded ends it); never cleared. Migration 422.';

CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon;
GRANT USAGE ON SCHEMA private TO authenticated;

CREATE OR REPLACE FUNCTION private.submission_groups_stamp_approved()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.approved_at IS NULL
     AND NEW.status = 'ACTIVE'
     AND (TG_OP = 'INSERT' OR OLD.status = 'ACTIVE')
     AND public.case_status_key(NEW.submission_status) = 'APPROVED' THEN
    NEW.approved_at := coalesce(NEW.submission_status_at, now());
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.submission_groups_stamp_approved() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS submission_groups_stamp_approved ON public.submission_groups;
CREATE TRIGGER submission_groups_stamp_approved
  BEFORE INSERT OR UPDATE OF submission_status ON public.submission_groups
  FOR EACH ROW EXECUTE FUNCTION private.submission_groups_stamp_approved();

-- ACTIVE rows only: the guard lets any change through on those.
UPDATE public.submission_groups
   SET approved_at = coalesce(submission_status_at, now())
 WHERE status = 'ACTIVE'
   AND approved_at IS NULL
   AND public.case_status_key(submission_status) = 'APPROVED';
