-- ============================================================
-- 369: call transcription through OpenAI is logged as AI usage
--
-- Call transcripts (357) can be pointed at OpenAI itself
-- (CALL_TRANSCRIBE_URL=https://api.openai.com). That call is billed to
-- the operator's OpenAI key like every other AI call, but it was never
-- written to ai_usage_log, so AI usage under-reported the spend.
--
--   1. ai_usage_log_mode_check gains 'call_transcribe'. The whole list is
--      restated: 359's list plus 'call_transcribe'. LogAiUsageArgs.mode
--      and the usage route's byMode change with it.
--   2. ai_usage_log.cost_usd (nullable): a call billed per audio minute
--      has no meaningful token count, so its cost is written here, in
--      USD, from the app's price table (lib/pbx/transcribe.ts). Null for
--      calls priced by tokens, which every older row is.
--
-- Restates 359's list: apply in order, once. Re-running 369 itself is
-- safe (ADD COLUMN IF NOT EXISTS; the CHECK is rebuilt from a fixed
-- list), but a re-run of 154, 202, 290, 343 or 359 afterwards drops
-- 'call_transcribe' again (359's own scan refuses once a row holds it).
-- The refusal comes before the first DDL and turns the session
-- read-only.
-- Asserted by supabase/ci/verify-transcribe-usage.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$
DECLARE
  v_refusal text := '';
BEGIN
  IF to_regclass('public.ai_usage_log') IS NULL THEN
    v_refusal := '369: ai_usage_log is missing; apply the earlier migrations first';
  ELSIF (SELECT count(*) FROM pg_constraint
          WHERE conrelid = 'public.ai_usage_log'::regclass
            AND conname = 'ai_usage_log_mode_check' AND contype = 'c'
            AND pg_get_constraintdef(oid) LIKE '%meeting_notes%') <> 1 THEN
    v_refusal := '369: ai_usage_log_mode_check is not the list 359 leaves; apply 359_meeting_notetaker.sql first';
  ELSIF EXISTS (SELECT 1 FROM public.ai_usage_log
                 WHERE mode NOT IN ('auto_reply', 'draft', 'translate', 'hr_agent', 'kb_learn', 'chat_assist', 'meeting_notes', 'call_transcribe')) THEN
    v_refusal := '369: ai_usage_log holds a mode this list does not name; look at it first';
  END IF;
  PERFORM set_config('tu369.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('tu369.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '%', current_setting('tu369.refusal');
  END IF;
END $$;

-- ------------------------------------------------------------
-- 1. Usage log mode: the whole list, restated
-- ------------------------------------------------------------
-- Only while the list lacks 'call_transcribe', so re-running this file never narrows
-- a later file's list (CLAUDE.md: re-running a file must not undo a later one).
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = to_regclass('public.ai_usage_log')
                    AND conname = 'ai_usage_log_mode_check' AND contype = 'c'
                    AND pg_get_constraintdef(oid) LIKE '%call_transcribe%') THEN
    ALTER TABLE public.ai_usage_log
      DROP CONSTRAINT ai_usage_log_mode_check,
      ADD CONSTRAINT ai_usage_log_mode_check
        CHECK (mode IN ('auto_reply', 'draft', 'translate', 'hr_agent', 'kb_learn', 'chat_assist', 'meeting_notes', 'call_transcribe')) NOT VALID;
  END IF;
END $$;
ALTER TABLE public.ai_usage_log VALIDATE CONSTRAINT ai_usage_log_mode_check;

-- ------------------------------------------------------------
-- 2. The cost of a call billed by the audio minute
-- ------------------------------------------------------------
ALTER TABLE public.ai_usage_log
  ADD COLUMN IF NOT EXISTS cost_usd numeric(12, 6);

COMMENT ON COLUMN public.ai_usage_log.cost_usd IS
  'USD, for a call billed by audio minute (call_transcribe); null for a call priced by tokens.';
