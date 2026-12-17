-- ============================================================
-- 448_call_analysis_trial.sql — a trial of an outside speech model on a
-- few call recordings (docs/call-trial.md).
--
-- The product owner asked (2026-12-17) to try Together AI's Whisper
-- Large v3 on the recorded calls of two people, to see how good the text
-- and the analysis are and what they cost, kept apart from everything
-- that runs today. So nothing here touches call_transcripts,
-- call_analyses, ai_usage_log or the automatic call reviews (413, whose
-- promise that the audio stays on our own network still holds).
--
--   1. call_trial_settings: the workspace's Together key, encrypted by
--      the app (lib/whatsapp/encryption), never by the database.
--   2. call_trial_calls: one row per call in the trial: where it stands,
--      how long it took, what it cost, and its words (the text by
--      speaker and the analysis).
--      No client may read or write either table: the admin routes do, on
--      the service role, after requireRole('admin'); and a person opens
--      the words only after a call_access_log row (action 'transcript'),
--      as a transcript is (357).
--      The words go with the recording: a deleted one takes the row
--      (cascade), one marked erased (retention, 093) clears the words and
--      keeps the figures, so what the trial cost can still be read.
--   3. call_trial_volume / _candidates / _queue / _claim (service role
--      only): how much there is to analyse, which calls a person's share
--      takes, putting them in line up to the most a trial holds, and the
--      next piece of work, given to one caller at a time.
--   4. A customer's export and erasure include it (privacy_extensions).
--   5. The AI transfer register (224) knows the destination 'together':
--      every recording and text sent there is logged.
--
-- New objects only, plus one CHECK widened: the previous build works with
-- it. Re-runnable. Apply after 418 (the CHECK's list) and 357. A re-run of
-- 390, 395 or 418 afterwards leaves the list alone (each restates it only
-- while its own value is missing).
-- Asserted by supabase/ci/verify-call-trial.sql.
-- ============================================================

SET lock_timeout = '5s';

-- ---------- 0. Refusals, before the first DDL ----------
DO $$
DECLARE
  v_refusal text := '';
BEGIN
  IF to_regclass('public.call_recordings') IS NULL
     OR to_regclass('public.privacy_extensions') IS NULL
     OR to_regprocedure('public.pbx_recording_playable(uuid)') IS NULL THEN
    v_refusal := '448: apply 089_pbx.sql and 229_desk_customer_contacts.sql first';
  ELSIF NOT EXISTS (SELECT 1 FROM pg_constraint
                     WHERE conrelid = to_regclass('public.ai_transfer_log')
                       AND conname = 'ai_transfer_log_destination_check'
                       AND pg_get_constraintdef(oid) LIKE '%ollama%') THEN
    v_refusal := '448: ai_transfer_log_destination_check does not list ollama; apply 418 first';
  ELSIF EXISTS (SELECT 1 FROM public.ai_transfer_log
                 WHERE destination NOT IN ('openai', 'anthropic', 'deepseek', 'openrouter', 'ollama', 'typesafe', 'together')) THEN
    v_refusal := '448: ai_transfer_log holds a destination this list does not name; look at it first';
  END IF;
  PERFORM set_config('nt448.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('nt448.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '%', current_setting('nt448.refusal');
  END IF;
END $$;

-- ---------- 1. The key ----------
CREATE TABLE IF NOT EXISTS public.call_trial_settings (
  account_id        uuid PRIMARY KEY REFERENCES public.accounts (id) ON DELETE CASCADE,
  api_key_encrypted text NULL CHECK (api_key_encrypted IS NULL OR length(api_key_encrypted) <= 4000),
  key_saved_at      timestamptz NULL,
  updated_by        uuid NULL,
  updated_at        timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.call_trial_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.call_trial_settings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.call_trial_settings FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.call_trial_settings TO service_role;
DROP POLICY IF EXISTS call_trial_settings_service ON public.call_trial_settings;
CREATE POLICY call_trial_settings_service ON public.call_trial_settings
  FOR ALL TO service_role USING (true) WITH CHECK (true);
COMMENT ON TABLE public.call_trial_settings IS
  'The call analysis trial (448): the workspace''s Together AI key, encrypted by the app. No client access.';

-- ---------- 2. The calls in the trial ----------
CREATE TABLE IF NOT EXISTS public.call_trial_calls (
  call_id           uuid PRIMARY KEY
                    REFERENCES public.call_recordings (call_id) ON DELETE CASCADE,
  account_id        uuid NOT NULL,
  -- Whose call it is. No FK: the figures outlive a departed member.
  user_id           uuid NOT NULL,
  status            text NOT NULL DEFAULT 'queued'
                    CHECK (status IN ('queued', 'transcribing', 'transcribed', 'analysing', 'done', 'failed')),
  -- Tries of the step it is at; the step that took it saves by this number.
  attempts          smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 100),
  claimed_at        timestamptz NULL,
  next_try_at       timestamptz NULL,
  -- A short code, never the service's text (it may echo the words).
  error             text NULL CHECK (error IS NULL OR error ~ '^[a-z_]{1,40}$'),
  added_by          uuid NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  finished_at       timestamptz NULL,
  -- Speech to text.
  speech_model      text NULL CHECK (speech_model IS NULL OR length(speech_model) <= 100),
  audio_seconds     numeric(9, 2) NULL CHECK (audio_seconds IS NULL OR audio_seconds >= 0),
  speech_ms         integer NULL CHECK (speech_ms IS NULL OR speech_ms >= 0),
  speech_cost_usd   numeric(12, 6) NOT NULL DEFAULT 0 CHECK (speech_cost_usd >= 0),
  language          text NULL CHECK (language IS NULL OR language ~ '^[a-z]{2,3}$'),
  speakers          smallint NULL CHECK (speakers IS NULL OR speakers BETWEEN 0 AND 50),
  word_count        integer NULL CHECK (word_count IS NULL OR word_count >= 0),
  -- The text: [{ "s": speaker or null, "a": start, "b": end, "t": text }].
  lines             jsonb NULL
                    CHECK (lines IS NULL OR (jsonb_typeof(lines) = 'array' AND pg_column_size(lines) <= 1048576)),
  -- The analysis (lib/call-analysis/report.ts), by a chat model.
  analysis_model    text NULL CHECK (analysis_model IS NULL OR length(analysis_model) <= 100),
  analysis_ms       integer NULL CHECK (analysis_ms IS NULL OR analysis_ms >= 0),
  prompt_tokens     integer NOT NULL DEFAULT 0 CHECK (prompt_tokens >= 0),
  completion_tokens integer NOT NULL DEFAULT 0 CHECK (completion_tokens >= 0),
  analysis_cost_usd numeric(12, 6) NOT NULL DEFAULT 0 CHECK (analysis_cost_usd >= 0),
  -- Which speaker of lines is our team member, as the model worked it out.
  agent_speaker     smallint NULL,
  insights          jsonb NULL
                    CHECK (insights IS NULL OR (jsonb_typeof(insights) = 'object' AND pg_column_size(insights) <= 32768)),
  coaching          jsonb NULL
                    CHECK (coaching IS NULL OR (jsonb_typeof(coaching) = 'object' AND pg_column_size(coaching) <= 16384)),
  agent_score       smallint NULL CHECK (agent_score IS NULL OR agent_score BETWEEN 1 AND 10),
  -- The recording was deleted, and these words with it.
  words_erased_at   timestamptz NULL,
  -- What an admin says of the text after listening.
  verdict           text NULL CHECK (verdict IS NULL OR verdict IN ('good', 'partly', 'poor')),
  verdict_by        uuid NULL,
  verdict_at        timestamptz NULL,
  CONSTRAINT call_trial_calls_call_fkey FOREIGN KEY (call_id, account_id)
    REFERENCES public.calls (id, account_id) ON DELETE CASCADE,
  CONSTRAINT call_trial_calls_erased_check
    CHECK (words_erased_at IS NULL OR (lines IS NULL AND insights IS NULL AND coaching IS NULL))
);
CREATE INDEX IF NOT EXISTS call_trial_calls_account_idx
  ON public.call_trial_calls (account_id, status, created_at);

ALTER TABLE public.call_trial_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.call_trial_calls FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.call_trial_calls FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.call_trial_calls TO service_role;
DROP POLICY IF EXISTS call_trial_calls_service ON public.call_trial_calls;
CREATE POLICY call_trial_calls_service ON public.call_trial_calls
  FOR ALL TO service_role USING (true) WITH CHECK (true);
COMMENT ON TABLE public.call_trial_calls IS
  'The call analysis trial (448): one row per recording sent to Together AI, with its cost, text and analysis. No client access: the admin routes read it on the service role, the words only after call_access_log (action transcript). The words go with the recording; the figures stay.';

-- A recording marked erased (the retention period, 093) takes the words.
-- A call still in work is given up: the step that holds it saves nothing,
-- since its state is no longer the one it took.
CREATE OR REPLACE FUNCTION public.call_recordings_drop_trial()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.erased_at IS NOT NULL THEN
    UPDATE public.call_trial_calls t
       SET lines = NULL, insights = NULL, coaching = NULL,
           words_erased_at = coalesce(t.words_erased_at, now()),
           error = CASE WHEN t.status = 'done' THEN t.error ELSE 'erased' END,
           status = CASE WHEN t.status = 'done' THEN 'done' ELSE 'failed' END,
           claimed_at = NULL, next_try_at = NULL
     WHERE t.call_id = NEW.call_id;
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS call_recordings_drop_trial ON public.call_recordings;
CREATE TRIGGER call_recordings_drop_trial
  AFTER UPDATE OF erased_at ON public.call_recordings
  FOR EACH ROW EXECUTE FUNCTION public.call_recordings_drop_trial();

-- ---------- 3. What there is, what to take, what is next ----------

-- Recorded calls with somebody outside, per person (user_id null: nobody's),
-- of the last p_days with at least p_min_seconds of talk.
CREATE OR REPLACE FUNCTION public.call_trial_volume(p_account uuid, p_days integer, p_min_seconds integer)
RETURNS TABLE (user_id uuid, calls bigint, seconds bigint)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT k.user_id, count(*), sum(k.talk_seconds)::bigint
    FROM public.calls k
    JOIN public.call_recordings r ON r.call_id = k.id
   WHERE k.account_id = p_account
     AND k.started_at >= now() - make_interval(days => greatest(1, least(p_days, 60)))
     AND k.direction IN ('inbound', 'outbound')
     AND k.talk_seconds >= p_min_seconds
     AND k.recording_state = 'fetched'
     AND k.erased_at IS NULL
     AND r.erased_at IS NULL
   GROUP BY k.user_id
$$;

-- Each person's newest calls that may be played and are not in the trial.
CREATE OR REPLACE FUNCTION public.call_trial_candidates(p_account uuid, p_users uuid[], p_each integer,
  p_min_seconds integer, p_max_seconds integer)
RETURNS TABLE (call_id uuid, user_id uuid, started_at timestamptz, talk_seconds integer)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT c.id, c.user_id, c.started_at, c.talk_seconds
    FROM (SELECT DISTINCT x.id FROM unnest(p_users) AS x(id)) AS u
   CROSS JOIN LATERAL (
     SELECT k.id, k.user_id, k.started_at, k.talk_seconds
       FROM public.calls k
       JOIN public.call_recordings r ON r.call_id = k.id AND r.account_id = k.account_id
      WHERE k.user_id = u.id
        AND k.account_id = p_account
        AND k.started_at >= now() - interval '30 days'
        AND k.direction IN ('inbound', 'outbound')
        AND k.talk_seconds BETWEEN p_min_seconds AND p_max_seconds
        AND NOT EXISTS (SELECT 1 FROM public.call_trial_calls t WHERE t.call_id = k.id)
        AND public.pbx_recording_playable(k.id)
      ORDER BY k.started_at DESC
      LIMIT greatest(1, least(p_each, 100))) AS c
$$;

-- Puts those calls in line and answers how many; -1, and nothing is added,
-- when the trial would then hold more than p_most. One start at a time, so
-- two admins at once cannot pass the limit together.
CREATE OR REPLACE FUNCTION public.call_trial_queue(p_account uuid, p_added_by uuid, p_users uuid[], p_each integer,
  p_min_seconds integer, p_max_seconds integer, p_most integer)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_have  integer;
  v_found integer;
  v_added integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('call_trial_queue:' || p_account::text, 0));
  SELECT count(*) INTO v_have FROM public.call_trial_calls t WHERE t.account_id = p_account;
  SELECT count(*) INTO v_found
    FROM public.call_trial_candidates(p_account, p_users, p_each, p_min_seconds, p_max_seconds);
  IF v_have + v_found > p_most THEN
    RETURN -1;
  END IF;
  INSERT INTO public.call_trial_calls (call_id, account_id, user_id, added_by)
  SELECT c.call_id, p_account, c.user_id, p_added_by
    FROM public.call_trial_candidates(p_account, p_users, p_each, p_min_seconds, p_max_seconds) c
   ORDER BY c.started_at DESC, c.call_id
   LIMIT p_most - v_have  -- a recording can arrive since the count
  ON CONFLICT (call_id) DO NOTHING;
  GET DIAGNOSTICS v_added = ROW_COUNT;
  RETURN v_added;
END;
$$;

-- The next step, for one caller at a time: a text waiting for its analysis
-- before a recording waiting to be written down. A step that never came
-- back (the app restarted) frees its call after five minutes; after the
-- third try it is given up.
CREATE OR REPLACE FUNCTION public.call_trial_claim(p_account uuid)
RETURNS TABLE (call_id uuid, stage text, attempts smallint)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.call_trial_calls t
     SET error = CASE WHEN t.attempts >= 3 THEN 'interrupted' END,
         finished_at = CASE WHEN t.attempts >= 3 THEN now() END,
         status = CASE WHEN t.attempts >= 3 THEN 'failed'
                       WHEN t.status = 'transcribing' THEN 'queued'
                       ELSE 'transcribed' END,
         claimed_at = NULL
   WHERE t.account_id = p_account
     AND t.status IN ('transcribing', 'analysing')
     AND t.claimed_at < now() - interval '5 minutes';

  RETURN QUERY
  UPDATE public.call_trial_calls t
     SET status = CASE WHEN t.status = 'queued' THEN 'transcribing' ELSE 'analysing' END,
         attempts = (t.attempts + 1)::smallint,
         claimed_at = now(), next_try_at = NULL, error = NULL
   WHERE t.call_id = (
           SELECT q.call_id
             FROM public.call_trial_calls q
            WHERE q.account_id = p_account
              AND q.status IN ('queued', 'transcribed')
              AND (q.next_try_at IS NULL OR q.next_try_at <= now())
            ORDER BY (q.status = 'transcribed') DESC, q.created_at, q.call_id
            LIMIT 1
              FOR UPDATE SKIP LOCKED)
  RETURNING t.call_id,
            CASE WHEN t.status = 'transcribing' THEN 'speech' ELSE 'analysis' END,
            t.attempts;
END;
$$;

-- ---------- 4. A customer's export and erasure ----------
CREATE OR REPLACE FUNCTION public.privacy_call_trial_export(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'call_started_at', c.started_at, 'language', t.language,
           'text', t.lines, 'insights', t.insights) ORDER BY c.started_at), '[]'::jsonb)
    FROM public.call_trial_calls t
    JOIN public.calls c ON c.id = t.call_id AND c.account_id = t.account_id
   WHERE t.account_id = p_account AND c.contact_id = p_contact AND t.lines IS NOT NULL
$$;

CREATE OR REPLACE FUNCTION public.privacy_call_trial_erase(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_n integer;
BEGIN
  DELETE FROM public.call_trial_calls t
   USING public.calls c
   WHERE c.id = t.call_id AND c.account_id = t.account_id
     AND t.account_id = p_account AND c.contact_id = p_contact;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN jsonb_build_object('counts', jsonb_build_object('call_trial_calls', v_n), 'objects', '[]'::jsonb);
END;
$$;

INSERT INTO public.privacy_extensions (name, export_fn, erase_fn, added_in)
VALUES ('call_trial', 'privacy_call_trial_export', 'privacy_call_trial_erase', '448')
ON CONFLICT (name) DO UPDATE SET export_fn = excluded.export_fn, erase_fn = excluded.erase_fn;

-- ---------- 5. The transfer register's destinations ----------
-- Only while the list lacks 'together', so a later file's list is not
-- narrowed when this one is applied again.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = to_regclass('public.ai_transfer_log')
                    AND conname = 'ai_transfer_log_destination_check' AND contype = 'c'
                    AND pg_get_constraintdef(oid) LIKE '%together%') THEN
    ALTER TABLE public.ai_transfer_log
      DROP CONSTRAINT IF EXISTS ai_transfer_log_destination_check,
      ADD CONSTRAINT ai_transfer_log_destination_check
        CHECK (destination IN ('openai', 'anthropic', 'deepseek', 'openrouter', 'ollama', 'typesafe', 'together')) NOT VALID;
    ALTER TABLE public.ai_transfer_log
      VALIDATE CONSTRAINT ai_transfer_log_destination_check;
  END IF;
END $$;

-- ---------- 6. Privileges ----------
REVOKE ALL ON FUNCTION
  public.call_recordings_drop_trial(),
  public.call_trial_volume(uuid, integer, integer),
  public.call_trial_candidates(uuid, uuid[], integer, integer, integer),
  public.call_trial_queue(uuid, uuid, uuid[], integer, integer, integer, integer),
  public.call_trial_claim(uuid),
  public.privacy_call_trial_export(uuid, uuid),
  public.privacy_call_trial_erase(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.call_trial_volume(uuid, integer, integer),
  public.call_trial_candidates(uuid, uuid[], integer, integer, integer),
  public.call_trial_queue(uuid, uuid, uuid[], integer, integer, integer, integer),
  public.call_trial_claim(uuid),
  public.privacy_call_trial_export(uuid, uuid),
  public.privacy_call_trial_erase(uuid, uuid)
  TO service_role;

RESET lock_timeout;
