-- ============================================================
-- 398 — which API key read a call transcript (docs/public-api.md).
--
-- POST /api/v1/calls/{id}/transcript lets an API key with the
-- `calls:transcripts` scope read a call's transcript. It is opened the
-- way the app opens one (357): a call_access_log row (action
-- 'transcript') is written first, and 198's guard refuses it unless the
-- recording is playable and user_id is an active agent and up or a
-- call reviewer of the call's workspace.
--
-- A key has no person, so the API logs the read against the member who
-- created the key (api_keys.created_by), and names the key here:
--   * api_key_id NULL: a person read it in the app (every row before 398);
--   * api_key_id set: that key read it, on its creator's standing. The
--     guard still checks the creator, so a key whose creator has left
--     or was demoted reads no transcript.
-- No FK, like user_id: the log outlives the key. Only the service role
-- writes this table; the app sets the column from the authenticated key.
--
-- Needs 089 (call_access_log). Re-runnable.
-- ============================================================

DO $$
BEGIN
  IF to_regclass('public.call_access_log') IS NULL THEN
    RAISE EXCEPTION '398: apply 089_pbx.sql first';
  END IF;
END $$;

ALTER TABLE public.call_access_log
  ADD COLUMN IF NOT EXISTS api_key_id uuid NULL;

COMMENT ON COLUMN public.call_access_log.api_key_id IS
  'The API key that read the recording or transcript, on behalf of user_id (its creator); NULL when the person read it in the app. Migration 398.';

CREATE INDEX IF NOT EXISTS call_access_log_api_key_idx
  ON public.call_access_log (api_key_id, at DESC)
  WHERE api_key_id IS NOT NULL;
