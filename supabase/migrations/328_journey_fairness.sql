-- 328: every workspace's turn in the journey bot's queues.
--
-- One tick serves every workspace. journey_drain_candidates ranked all
-- workspaces' held messages in one list, 50 a tick: one workspace's
-- thousands of cold starts, all due at 09:00, held everybody else's. The
-- due timers had the same fault; the app shares those out (host/tick.ts).
--
-- 1. journey_drain_candidates: one file of each workspace per round; the
--    order inside a workspace is 086's.
-- 2. workflow_key is a key (`<id>.v<version>`), on the settings an admin
--    can write directly and on the files: "constructor" was one the code
--    found on every object, and its timers failed on every tick.
-- 3. journey_settings.copy is at most 64 kB; it is read on every inbound
--    message.
--
-- The checks hold for new writes. Rows that break them already are named
-- in a NOTICE and left as they are: their next write has to put them
-- right. Signature and grants are unchanged, so the running build works
-- with it. RESTATES journey_drain_candidates (086): re-run 328 after 086.
-- Needs 086. Safe to run twice. supabase/ci/verify-journey-fairness.sql.

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '328 must be applied by a superuser or BYPASSRLS role';
  END IF;
  IF to_regprocedure('public.journey_drain_candidates(timestamptz,integer,uuid[])') IS NULL THEN
    RAISE EXCEPTION '328: apply 086 first';
  END IF;
END $$;

-- ---------- 1. Held messages ----------
CREATE OR REPLACE FUNCTION public.journey_drain_candidates(
  p_now timestamptz,
  p_limit integer,
  p_account_ids uuid[] DEFAULT NULL
)
RETURNS TABLE (file_id uuid, account_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT h.file_id, h.account_id
  FROM (
    SELECT DISTINCT ON (o.file_id)
           o.file_id, o.account_id, o.attempts, o.last_attempt_at, o.committed_at
    FROM public.journey_outbox o
    JOIN public.journey_settings s ON s.account_id = o.account_id AND s.enabled
    WHERE o.status = 'pending'
      AND (o.not_before IS NULL OR o.not_before <= p_now)
      AND (p_account_ids IS NULL OR o.account_id = ANY (p_account_ids))
    ORDER BY o.file_id, o.seq
  ) h
  WHERE h.last_attempt_at IS NULL
     OR h.last_attempt_at <= p_now
          - make_interval(mins => least(power(2, least(h.attempts, 6))::integer, 60))
  ORDER BY row_number() OVER (
             PARTITION BY h.account_id
             ORDER BY h.last_attempt_at ASC NULLS FIRST, h.committed_at, h.file_id),
           h.last_attempt_at ASC NULLS FIRST, h.committed_at, h.file_id
  LIMIT p_limit
$$;

REVOKE ALL ON FUNCTION public.journey_drain_candidates(timestamptz, integer, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.journey_drain_candidates(timestamptz, integer, uuid[]) TO service_role;

-- ---------- 2. and 3. What a row may hold ----------
ALTER TABLE public.journey_settings DROP CONSTRAINT IF EXISTS journey_settings_workflow_key_check;
ALTER TABLE public.journey_settings ADD CONSTRAINT journey_settings_workflow_key_check
  CHECK (workflow_key ~ '^[a-z0-9_]{1,58}\.v[0-9]{1,4}$') NOT VALID;

ALTER TABLE public.journey_files DROP CONSTRAINT IF EXISTS journey_files_workflow_key_check;
ALTER TABLE public.journey_files ADD CONSTRAINT journey_files_workflow_key_check
  CHECK (workflow_key ~ '^[a-z0-9_]{1,58}\.v[0-9]{1,4}$') NOT VALID;

ALTER TABLE public.journey_settings DROP CONSTRAINT IF EXISTS journey_settings_copy_size_check;
ALTER TABLE public.journey_settings ADD CONSTRAINT journey_settings_copy_size_check
  CHECK (octet_length(copy::text) <= 65536) NOT VALID;

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('journey_settings', 'journey_settings_workflow_key_check'),
    ('journey_files', 'journey_files_workflow_key_check'),
    ('journey_settings', 'journey_settings_copy_size_check')) v(t, c)
  LOOP
    BEGIN
      EXECUTE format('ALTER TABLE public.%I VALIDATE CONSTRAINT %I', r.t, r.c);
    EXCEPTION WHEN check_violation THEN
      RAISE NOTICE '328: some rows break %: it holds for new writes only', r.c;
    END;
  END LOOP;
END $$;

RESET lock_timeout;
