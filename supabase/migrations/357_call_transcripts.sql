-- ============================================================
-- 357: call transcripts (docs/call-transcripts.md)
--
-- A fetched, playable call recording can be turned into text by a
-- speech-to-text service the workspace runs itself (an OpenAI-compatible
-- /v1/audio/transcriptions endpoint, e.g. a Whisper server): the phone
-- system's cron sends one recording at a time and stores the text here.
--
-- A transcript is the recording in another form, so it follows the
-- recording everywhere:
--   * off until an owner or admin switches it on
--     (pbx_settings.transcripts_enabled, written only through
--     pbx_set_transcripts_enabled);
--   * no client may read this table: the app reads it on the service
--     role only after writing call_access_log (action 'transcript'),
--     whose guard (089/198) refuses unless pbx_recording_playable() and
--     the reader is an active agent and up or a call reviewer;
--   * it goes with the recording: a row of call_recordings deleted
--     (erasure 222/311, a deleted call) cascades here, and one marked
--     erased (the retention period, 093) deletes it by trigger;
--   * a customer's export and erasure include it (privacy_extensions).
--
-- Apply after 089, 093, 198, 222 and 229. Re-runnable.
-- ============================================================

DO $$
BEGIN
  IF to_regclass('public.call_recordings') IS NULL
     OR to_regclass('public.privacy_extensions') IS NULL
     OR to_regprocedure('public.pbx_recording_playable(uuid)') IS NULL THEN
    RAISE EXCEPTION '357: apply 089_pbx.sql and 229 first';
  END IF;
END $$;

-- ---------- 1. The switch ----------

ALTER TABLE public.pbx_settings
  ADD COLUMN IF NOT EXISTS transcripts_enabled boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION public.pbx_set_transcripts_enabled(p_enabled boolean)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_account uuid := current_account_id();
BEGIN
  IF v_account IS NULL OR NOT is_account_member(v_account, 'admin') THEN
    RAISE EXCEPTION 'Only an owner or admin can switch call transcripts'
      USING ERRCODE = '42501';
  END IF;
  INSERT INTO pbx_settings (account_id, transcripts_enabled)
  VALUES (v_account, COALESCE(p_enabled, false))
  ON CONFLICT (account_id) DO UPDATE SET transcripts_enabled = excluded.transcripts_enabled;
  RETURN COALESCE(p_enabled, false);
END;
$$;

-- ---------- 2. Reading a transcript is logged like a play ----------

DO $$
BEGIN
  ALTER TABLE public.call_access_log DROP CONSTRAINT IF EXISTS call_access_log_action_check;
  ALTER TABLE public.call_access_log
    ADD CONSTRAINT call_access_log_action_check
    CHECK (action IN ('play', 'download', 'attach', 'transcript'));
END $$;

-- ---------- 3. The transcripts ----------

CREATE TABLE IF NOT EXISTS public.call_transcripts (
  call_id     uuid PRIMARY KEY
              REFERENCES public.call_recordings (call_id) ON DELETE CASCADE,
  account_id  uuid NOT NULL,
  status      text NOT NULL DEFAULT 'working'
              CHECK (status IN ('working', 'done', 'failed')),
  body        text NULL CHECK (body IS NULL OR length(body) <= 200000),
  language    text NULL CHECK (language IS NULL OR language ~ '^[a-z]{2,3}(-[A-Za-z]{2,4})?$'),
  model       text NULL CHECK (model IS NULL OR length(model) <= 100),
  attempts    integer NOT NULL DEFAULT 1 CHECK (attempts BETWEEN 0 AND 10),
  -- A short code, never the service's text (it may echo the audio's words).
  error       text NULL CHECK (error IS NULL OR error ~ '^[a-z_]{1,40}$'),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT call_transcripts_call_fkey FOREIGN KEY (call_id, account_id)
    REFERENCES public.calls (id, account_id) ON DELETE CASCADE,
  CONSTRAINT call_transcripts_done_check CHECK ((status = 'done') = (body IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS call_transcripts_account_idx
  ON public.call_transcripts (account_id, updated_at DESC);

ALTER TABLE public.call_transcripts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.call_transcripts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.call_transcripts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.call_transcripts TO service_role;
DROP POLICY IF EXISTS call_transcripts_service ON public.call_transcripts;
CREATE POLICY call_transcripts_service ON public.call_transcripts
  FOR ALL TO service_role USING (true) WITH CHECK (true);
COMMENT ON TABLE public.call_transcripts IS
  'Text of a call recording (357). No client access: read on the service role after call_access_log (action transcript). Goes with its recording.';

CREATE OR REPLACE FUNCTION public.call_transcripts_stamp()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS call_transcripts_stamp ON public.call_transcripts;
CREATE TRIGGER call_transcripts_stamp BEFORE UPDATE ON public.call_transcripts
  FOR EACH ROW EXECUTE FUNCTION public.call_transcripts_stamp();

-- A recording marked erased (the retention period, 093) takes its text.
CREATE OR REPLACE FUNCTION public.call_recordings_drop_transcript()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.erased_at IS NOT NULL THEN
    DELETE FROM call_transcripts WHERE call_id = NEW.call_id;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS call_recordings_drop_transcript ON public.call_recordings;
CREATE TRIGGER call_recordings_drop_transcript
  AFTER INSERT OR UPDATE OF erased_at ON public.call_recordings
  FOR EACH ROW EXECUTE FUNCTION public.call_recordings_drop_transcript();

-- ---------- 4. A customer's export and erasure ----------

CREATE OR REPLACE FUNCTION public.privacy_call_transcripts_export(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'call_started_at', c.started_at, 'language', t.language,
           'text', t.body) ORDER BY c.started_at), '[]'::jsonb)
    FROM public.call_transcripts t
    JOIN public.calls c ON c.id = t.call_id AND c.account_id = t.account_id
   WHERE t.account_id = p_account AND c.contact_id = p_contact AND t.status = 'done'
$$;

-- The calls 222/311 match by number lose their recordings, and with
-- them their transcripts (the cascade); this takes the linked ones first.
CREATE OR REPLACE FUNCTION public.privacy_call_transcripts_erase(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_n integer;
BEGIN
  DELETE FROM public.call_transcripts t
   USING public.calls c
   WHERE c.id = t.call_id AND c.account_id = t.account_id
     AND t.account_id = p_account AND c.contact_id = p_contact;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN jsonb_build_object('counts', jsonb_build_object('call_transcripts', v_n), 'objects', '[]'::jsonb);
END;
$$;

INSERT INTO public.privacy_extensions (name, export_fn, erase_fn, added_in)
VALUES ('call_transcripts', 'privacy_call_transcripts_export', 'privacy_call_transcripts_erase', '357')
ON CONFLICT (name) DO UPDATE SET export_fn = excluded.export_fn, erase_fn = excluded.erase_fn;

-- ---------- 5. Privileges ----------

REVOKE ALL ON FUNCTION
  public.pbx_set_transcripts_enabled(boolean),
  public.privacy_call_transcripts_export(uuid, uuid),
  public.privacy_call_transcripts_erase(uuid, uuid),
  public.call_recordings_drop_transcript(),
  public.call_transcripts_stamp()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pbx_set_transcripts_enabled(boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION
  public.privacy_call_transcripts_export(uuid, uuid),
  public.privacy_call_transcripts_erase(uuid, uuid)
  TO service_role;
