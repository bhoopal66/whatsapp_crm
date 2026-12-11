-- ============================================================
-- 420_staff_assistant.sql — the staff assistant's own switch and its
-- AI usage mode.
--
-- The staff assistant answers a staff member's question from CRM data
-- through read-only tools, opened from the Ctrl+K command bar. It is a
-- different thing from the Assistant panels of 343 (inbox, case and
-- call), so it does not share their switch: a workspace that runs the
-- panels has not thereby agreed to the command-bar assistant.
--
--   inbox_assistant_settings.staff_assistant_enabled
--       the workspace's switch, OFF by default (no row = off). Members
--       read it under 343's select policy; only
--       staff_assistant_set_enabled() writes it, as an admin+ of the
--       caller's ACTIVE account. It upserts this column only, so 343's
--       `enabled` and this one never move each other. Mirrored by
--       STAFF_ASSIST_DEFAULT_ENABLED in src/lib/staff-assist/settings.ts.
--   ai_usage_log_mode_check gains 'staff_assist': 413's ten values plus
--       it, restated only while the CHECK lacks it. LogAiUsageArgs.mode
--       and the usage route's byMode change with it.
--
-- No client writes the table (authenticated has SELECT only, as 343
-- left it), so verify-session-rows.sql has nothing new to judge.
--
-- Needs 343 and 413. Safe to run twice: the refusals run before the
-- first DDL and turn the session read-only (as 413 does); the column is
-- ADD COLUMN IF NOT EXISTS, the function CREATE OR REPLACE. Re-running
-- 413 afterwards keeps the list (its guard is NOT LIKE '%call_review%'),
-- and 343's inbox_assistant_set_enabled() never names this column.
-- Asserted by supabase/ci/verify-staff-assistant.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$
DECLARE
  v_refusal text := '';
BEGIN
  IF to_regclass('public.inbox_assistant_settings') IS NULL
     OR to_regprocedure('public.inbox_assistant_set_enabled(boolean)') IS NULL THEN
    v_refusal := '420: inbox_assistant_settings or inbox_assistant_set_enabled() is missing; apply 343_chat_assist.sql first';
  ELSIF (SELECT count(*) FROM pg_constraint
          WHERE conrelid = 'public.ai_usage_log'::regclass
            AND conname = 'ai_usage_log_mode_check' AND contype = 'c'
            AND pg_get_constraintdef(oid) LIKE '%call_review%') <> 1 THEN
    v_refusal := '420: ai_usage_log_mode_check is not the list 413 leaves; apply 413_agent_call_reviews.sql first';
  ELSIF EXISTS (SELECT 1 FROM public.ai_usage_log
                 WHERE mode NOT IN ('auto_reply', 'draft', 'translate', 'hr_agent', 'kb_learn', 'chat_assist', 'meeting_notes', 'call_transcribe', 'brain_test', 'call_review', 'staff_assist')) THEN
    v_refusal := '420: ai_usage_log holds a mode this list does not name; look at it first';
  END IF;
  PERFORM set_config('sa420.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('sa420.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '%', current_setting('sa420.refusal');
  END IF;
END $$;

-- ------------------------------------------------------------
-- 1. Usage log mode: the whole list, restated once.
-- ------------------------------------------------------------
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.ai_usage_log'::regclass
                    AND conname = 'ai_usage_log_mode_check' AND contype = 'c'
                    AND pg_get_constraintdef(oid) LIKE '%staff_assist%') THEN
    ALTER TABLE public.ai_usage_log
      DROP CONSTRAINT ai_usage_log_mode_check,
      ADD CONSTRAINT ai_usage_log_mode_check
        CHECK (mode IN ('auto_reply', 'draft', 'translate', 'hr_agent', 'kb_learn', 'chat_assist', 'meeting_notes', 'call_transcribe', 'brain_test', 'call_review', 'staff_assist')) NOT VALID;
    ALTER TABLE public.ai_usage_log VALIDATE CONSTRAINT ai_usage_log_mode_check;
  END IF;
END $$;

-- ------------------------------------------------------------
-- 2. The switch
-- ------------------------------------------------------------
ALTER TABLE public.inbox_assistant_settings
  ADD COLUMN IF NOT EXISTS staff_assistant_enabled boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.inbox_assistant_settings.staff_assistant_enabled IS
  'Staff assistant (420, Ctrl+K): off by default, no row = off. Written only by staff_assistant_set_enabled() (admin+ of the active account). Mirrored by STAFF_ASSIST_DEFAULT_ENABLED in src/lib/staff-assist/settings.ts.';

-- The one writer: an admin+ of the caller's ACTIVE account. It names only
-- its own column, so a new row keeps 343's `enabled` at its default (off).
CREATE OR REPLACE FUNCTION public.staff_assistant_set_enabled(p_enabled boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_account uuid := current_account_id();
  v_row     public.inbox_assistant_settings;
BEGIN
  IF p_enabled IS NULL THEN
    RAISE EXCEPTION 'enabled must be true or false' USING ERRCODE = '22023';
  END IF;
  IF v_account IS NULL OR NOT is_account_member(v_account, 'admin') THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.inbox_assistant_settings AS s
    (account_id, staff_assistant_enabled, updated_at, updated_by)
  VALUES (v_account, p_enabled, now(), auth.uid())
  ON CONFLICT (account_id) DO UPDATE
    SET staff_assistant_enabled = EXCLUDED.staff_assistant_enabled,
        updated_at = now(), updated_by = EXCLUDED.updated_by
  RETURNING * INTO v_row;
  RETURN jsonb_build_object('enabled', v_row.staff_assistant_enabled, 'updated_at', v_row.updated_at);
END $$;

REVOKE ALL ON FUNCTION public.staff_assistant_set_enabled(boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.staff_assistant_set_enabled(boolean) TO authenticated;
