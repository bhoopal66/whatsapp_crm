-- ============================================================
-- 404: WhatsApp history import — upload heartbeat (wa-history)
-- ============================================================
-- 400's stale sweep fails a QUEUED import 3 hours after created_at. The
-- browser uploads the staged files while the import is queued, and its
-- upload token now renews (the upload-token route), so a 4 GiB media zip
-- on a slow line could still be cut off by the sweep mid-upload. Each
-- upload-token call is now the import's heartbeat:
--
--  * wa_history_imports.touched_at: the last upload-token call of a
--    queued import (NULL until the first).
--  * wa_history_import_touch(p_import): service role only, called by the
--    upload-token route after its checks and before it signs. Stamps
--    touched_at only while the import is queued; anything else (running,
--    done, failed, unknown id) is refused ZWH02 NOT_QUEUED, as 400's
--    start and cancel refuse. One UPDATE decides.
--  * wa_history_import_fail_stale() is restated: a queued import is stale
--    3 hours after coalesce(touched_at, created_at), and in any case 24
--    hours after created_at (a heartbeat that never ends must not hold
--    the contact, which one open import blocks, for ever). The running
--    rule is 400's, unchanged.
--
-- APPLY IN ORDER, ONCE (wa_history_import_fail_stale): this file restates
-- 400's wa_history_import_fail_stale. Re-applying 400 after 404 puts the
-- 3-hours-since-created_at rule back (uploads over 3 hours fail again);
-- re-apply 404 afterwards. Otherwise re-runnable: ADD COLUMN IF NOT
-- EXISTS, CREATE OR REPLACE. Nothing to scan on existing data: the column
-- is new and NULL means "never touched", which is 400's rule. Asserted by
-- supabase/ci/verify-wa-history-heartbeat.sql. docs/agents/wa-history.md.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF to_regclass('public.wa_history_imports') IS NULL
     OR to_regprocedure('public.wa_history_import_fail_stale()') IS NULL THEN
    RAISE EXCEPTION '404: apply 400_wa_history.sql first';
  END IF;
END $$;

ALTER TABLE public.wa_history_imports
  ADD COLUMN IF NOT EXISTS touched_at timestamptz NULL;  -- last upload-token call of a queued import

-- The upload-token route's heartbeat. Only a queued import's touched_at
-- moves; anything else is refused ZWH02 NOT_QUEUED (the route answers 409
-- not_queued), so a token is never signed for an import /start or a
-- cancel has moved on since the route read it.
CREATE OR REPLACE FUNCTION public.wa_history_import_touch(p_import uuid)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.wa_history_imports i
     SET touched_at = now()
   WHERE i.id = p_import AND i.status = 'queued';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'wa_history_import_touch: import is not queued'
      USING ERRCODE = 'ZWH02', HINT = 'NOT_QUEUED';
  END IF;
END;
$$;

-- An import has lost its worker (failed, error_code 'stale'; returns how
-- many) when it is queued with no upload-token call for 3 hours
-- (touched_at, else created_at) or queued for more than 24 hours in all
-- (a hard ceiling: a heartbeat must not hold the contact for ever), or
-- running with no sign of life for 10 minutes (heartbeat_at, else
-- started_at: a long queue must not cut a fresh run short), or running for
-- more than 6 hours in all (a hard ceiling: a run whose heartbeat timer
-- still beats while its work is hung must not live for ever).
CREATE OR REPLACE FUNCTION public.wa_history_import_fail_stale()
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_n integer;
BEGIN
  UPDATE public.wa_history_imports x
     SET status = 'failed', error_code = 'stale', finished_at = now()
   WHERE (x.status = 'queued'
          AND (coalesce(x.touched_at, x.created_at) < now() - interval '3 hours'
               OR x.created_at < now() - interval '24 hours'))
      OR (x.status = 'running'
          AND (coalesce(x.heartbeat_at, x.started_at, x.created_at) < now() - interval '10 minutes'
               OR coalesce(x.started_at, x.created_at) < now() - interval '6 hours'));
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

REVOKE ALL ON FUNCTION public.wa_history_import_touch(uuid),
  public.wa_history_import_fail_stale()
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.wa_history_import_touch(uuid),
  public.wa_history_import_fail_stale()
TO service_role;
