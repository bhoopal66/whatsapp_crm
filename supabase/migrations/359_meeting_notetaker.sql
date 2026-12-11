-- ============================================================
-- 359: the meeting note taker (a self-hosted Vexa server)
--
-- A person sends a note-taker bot to a Google Meet meeting from the CRM.
-- The bot is Vexa's (open source, Apache-2.0, run by the workspace on its
-- own server); it joins the call and transcribes it. When the meeting
-- ends the CRM fetches the transcript and its AI writes the notes: a
-- summary, key points, decisions and action items with owners.
--
--   1. notetaker_settings: per workspace, OFF by default (no row = off):
--      the Vexa server's URL, its API key and the bot's display name. The
--      key is encrypted by the app (lib/whatsapp/encryption), never by
--      the database. No client grant at all: only the app's admin routes
--      read or write it, on the service role, after requireRole('admin').
--   2. notetaker_sessions: one row per bot sent. The person who sent it
--      and the owners/admins of the workspace read it; the app writes it
--      on the service role only (no client write grant). One live bot per
--      meeting code in a workspace (partial unique index).
--   3. PDPL: a session linked to a customer (contact_id) joins 221's
--      export and 222's erase through privacy_extensions (229): exported
--      with its title, transcript and notes, deleted on erasure.
--   4. ai_usage_log_mode_check gains 'meeting_notes'. The whole list is
--      restated: 343's list plus 'meeting_notes'. LogAiUsageArgs.mode and
--      the usage route's byMode change with it.
--
-- Re-runnable: IF NOT EXISTS, DROP POLICY IF EXISTS, and the CHECK is
-- rebuilt from a fixed list. Apply after 343; a re-run of 154, 202, 290
-- or 343 afterwards drops 'meeting_notes' again, so apply in order, once
-- (re-running 359 itself is safe). The refusal comes before the first
-- DDL and turns the session read-only.
-- Asserted by supabase/ci/verify-meeting-notetaker.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$
DECLARE
  v_refusal text := '';
BEGIN
  IF to_regprocedure('public.is_account_member(uuid, account_role_enum)') IS NULL THEN
    v_refusal := '359: is_account_member() is missing; apply the earlier migrations first';
  ELSIF to_regclass('public.contacts') IS NULL THEN
    v_refusal := '359: contacts is missing; apply the earlier migrations first';
  ELSIF to_regclass('public.privacy_extensions') IS NULL THEN
    v_refusal := '359: privacy_extensions is missing; apply 229_desk_customer_contacts.sql first';
  ELSIF (SELECT count(*) FROM pg_constraint
          WHERE conrelid = 'public.ai_usage_log'::regclass
            AND conname = 'ai_usage_log_mode_check' AND contype = 'c'
            AND pg_get_constraintdef(oid) LIKE '%chat_assist%') <> 1 THEN
    v_refusal := '359: ai_usage_log_mode_check is not the list 343 leaves; apply 343_chat_assist.sql first';
  ELSIF EXISTS (SELECT 1 FROM public.ai_usage_log
                 WHERE mode NOT IN ('auto_reply', 'draft', 'translate', 'hr_agent', 'kb_learn', 'chat_assist', 'meeting_notes')) THEN
    v_refusal := '359: ai_usage_log holds a mode this list does not name; look at it first';
  END IF;
  PERFORM set_config('nt359.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('nt359.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '%', current_setting('nt359.refusal');
  END IF;
END $$;

-- ------------------------------------------------------------
-- 1. Usage log mode: the whole list, restated
-- ------------------------------------------------------------
-- Only while the list lacks 'meeting_notes', so re-running this file never narrows
-- a later file's list (CLAUDE.md: re-running a file must not undo a later one).
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = to_regclass('public.ai_usage_log')
                    AND conname = 'ai_usage_log_mode_check' AND contype = 'c'
                    AND pg_get_constraintdef(oid) LIKE '%meeting_notes%') THEN
    ALTER TABLE public.ai_usage_log
      DROP CONSTRAINT ai_usage_log_mode_check,
      ADD CONSTRAINT ai_usage_log_mode_check
        CHECK (mode IN ('auto_reply', 'draft', 'translate', 'hr_agent', 'kb_learn', 'chat_assist', 'meeting_notes')) NOT VALID;
  END IF;
END $$;
ALTER TABLE public.ai_usage_log VALIDATE CONSTRAINT ai_usage_log_mode_check;

-- ------------------------------------------------------------
-- 2. Settings: service role only
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.notetaker_settings (
  account_id        uuid PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  enabled           boolean NOT NULL DEFAULT false,
  vexa_url          text NULL CHECK (vexa_url IS NULL OR (vexa_url ~ '^https?://' AND length(vexa_url) <= 300)),
  api_key_encrypted text NULL CHECK (api_key_encrypted IS NULL OR length(api_key_encrypted) <= 2000),
  bot_name          text NOT NULL DEFAULT 'Notetaker' CHECK (length(btrim(bot_name)) BETWEEN 1 AND 100),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  updated_by        uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL
);

COMMENT ON TABLE public.notetaker_settings IS
  'Meeting note taker (359): the workspace''s self-hosted Vexa server. Off by default (no row = off). api_key_encrypted is encrypted by the app. No client grant: the app''s admin routes only, on the service role.';

ALTER TABLE public.notetaker_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notetaker_settings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.notetaker_settings FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.notetaker_settings TO service_role;

-- ------------------------------------------------------------
-- 3. Sessions: one row per bot sent
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.notetaker_sessions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  requested_by     uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  platform         text NOT NULL DEFAULT 'google_meet' CHECK (platform IN ('google_meet')),
  native_meeting_id text NOT NULL CHECK (native_meeting_id ~ '^[a-z]{3}-[a-z]{4}-[a-z]{3}$'),
  title            text NULL CHECK (title IS NULL OR length(title) <= 200),
  contact_id       uuid NULL REFERENCES public.contacts(id) ON DELETE SET NULL,
  vexa_meeting_id  bigint NULL,
  status           text NOT NULL DEFAULT 'requested'
                   CHECK (status IN ('requested', 'joining', 'awaiting_admission', 'needs_help',
                                     'active', 'stopping', 'completed', 'failed')),
  status_detail    text NULL CHECK (status_detail IS NULL OR length(status_detail) <= 300),
  transcript       jsonb NULL CHECK (transcript IS NULL OR jsonb_typeof(transcript) = 'array'),
  notes            jsonb NULL CHECK (notes IS NULL OR jsonb_typeof(notes) = 'object'),
  notes_status     text NOT NULL DEFAULT 'none'
                   CHECK (notes_status IN ('none', 'pending', 'ready', 'empty', 'failed')),
  notes_error      text NULL CHECK (notes_error IS NULL OR length(notes_error) <= 300),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  ended_at         timestamptz NULL
);

COMMENT ON TABLE public.notetaker_sessions IS
  'Meeting note taker (359): one row per Vexa bot sent to a meeting, its transcript and its AI notes. Read by the sender and owners/admins; written by the app on the service role only.';

-- One live bot per meeting code in a workspace; the same code may come
-- back the next day (a recurring Meet link) once the earlier one ended.
CREATE UNIQUE INDEX IF NOT EXISTS notetaker_sessions_one_live
  ON public.notetaker_sessions (account_id, platform, native_meeting_id)
  WHERE status IN ('requested', 'joining', 'awaiting_admission', 'needs_help', 'active', 'stopping');
CREATE INDEX IF NOT EXISTS notetaker_sessions_account_created
  ON public.notetaker_sessions (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS notetaker_sessions_live
  ON public.notetaker_sessions (updated_at)
  WHERE status IN ('requested', 'joining', 'awaiting_admission', 'needs_help', 'active', 'stopping')
     OR notes_status = 'pending';

ALTER TABLE public.notetaker_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notetaker_sessions FORCE ROW LEVEL SECURITY;

-- The sender and the owners/admins of the workspace; a bank guest is no
-- member of an account and reads nothing.
DROP POLICY IF EXISTS notetaker_sessions_select ON public.notetaker_sessions;
CREATE POLICY notetaker_sessions_select ON public.notetaker_sessions FOR SELECT
  USING (
    is_account_member(account_id, 'viewer')
    AND (requested_by = auth.uid() OR is_account_member(account_id, 'admin'))
  );

REVOKE ALL ON public.notetaker_sessions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.notetaker_sessions TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.notetaker_sessions TO service_role;

-- ------------------------------------------------------------
-- 4. PDPL export and erase for a session linked to a customer
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.privacy_notetaker_export(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'title', s.title, 'meeting_code', s.native_meeting_id,
           'transcript', s.transcript, 'notes', s.notes,
           'created_at', s.created_at, 'ended_at', s.ended_at) ORDER BY s.created_at), '[]'::jsonb)
    FROM public.notetaker_sessions s
   WHERE s.account_id = p_account AND s.contact_id = p_contact
$$;

CREATE OR REPLACE FUNCTION public.privacy_notetaker_erase(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_n integer;
BEGIN
  DELETE FROM public.notetaker_sessions s
   WHERE s.account_id = p_account AND s.contact_id = p_contact;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN jsonb_build_object('counts', jsonb_build_object('notetaker_sessions', v_n), 'objects', '[]'::jsonb);
END;
$$;

INSERT INTO public.privacy_extensions (name, export_fn, erase_fn, added_in)
VALUES ('notetaker_sessions', 'privacy_notetaker_export', 'privacy_notetaker_erase', '359')
ON CONFLICT (name) DO UPDATE SET export_fn = excluded.export_fn, erase_fn = excluded.erase_fn;

REVOKE ALL ON FUNCTION public.privacy_notetaker_export(uuid, uuid),
  public.privacy_notetaker_erase(uuid, uuid)
FROM PUBLIC, anon, authenticated, service_role;
