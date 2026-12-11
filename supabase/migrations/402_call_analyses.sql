-- ============================================================
-- 402 — a sales call's analysis (docs/call-transcripts.md, "Call
-- analysis").
--
-- Under an open transcript, "Analyse call" asks the workspace's
-- Assistant for a structured report on the call, saved here so it can
-- be reopened (and later counted in reports):
--   insights  about the customer and the deal: sentiment, key phrases,
--             pain points, opportunities, competitor mentions,
--             engagement, next steps. Shown to whoever may read the
--             transcript (an agent and up, or a call reviewer, 198).
--   coaching  about our team member: a score out of 10, what went well,
--             what to change. Shown only to a team leader and up or a
--             call reviewer; the app never sends it to anyone else.
--
-- One row per call, made on demand, or by the automatic reviews of new
-- agents' calls (413). It is derived from the transcript, so it lives and
-- dies with it:
--   * the row references call_transcripts ON DELETE CASCADE, so the
--     retention period (357's trigger), a customer's or the phone
--     system's erasure and a deleted call all take it;
--   * a transcript whose text changes (transcribed again) drops it: the
--     report would describe words no longer there.
-- No client reads or writes the table: the app reads it on the service
-- role after writing the call_access_log 'transcript' row, exactly as a
-- transcript is opened. A customer's data export includes the insights
-- of their calls, not the coaching (it is about our staff, not them).
--
-- Needs 357 (call_transcripts). Re-runnable.
-- ============================================================

DO $$
BEGIN
  IF to_regclass('public.call_transcripts') IS NULL THEN
    RAISE EXCEPTION '402 needs 357 (call_transcripts): apply it first';
  END IF;
END $$;

-- ---------- 1. The table ----------

CREATE TABLE IF NOT EXISTS public.call_analyses (
  call_id      uuid PRIMARY KEY
               REFERENCES public.call_transcripts (call_id) ON DELETE CASCADE,
  account_id   uuid NOT NULL,
  insights     jsonb NOT NULL
               CHECK (jsonb_typeof(insights) = 'object' AND pg_column_size(insights) <= 32768),
  coaching     jsonb NULL
               CHECK (coaching IS NULL OR (jsonb_typeof(coaching) = 'object' AND pg_column_size(coaching) <= 16384)),
  -- Out of 10, the coaching's own score, kept as a column for reports.
  agent_score  smallint NULL CHECK (agent_score IS NULL OR agent_score BETWEEN 1 AND 10),
  locale       text NOT NULL CHECK (locale ~ '^[a-z]{2}$'),
  model        text NULL CHECK (model IS NULL OR length(model) <= 100),
  -- Who asked. No FK, like call_access_log.user_id: the row outlives a
  -- departed member.
  created_by   uuid NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT call_analyses_call_fkey FOREIGN KEY (call_id, account_id)
    REFERENCES public.calls (id, account_id) ON DELETE CASCADE,
  CONSTRAINT call_analyses_score_check CHECK ((agent_score IS NULL) = (coaching IS NULL))
);
CREATE INDEX IF NOT EXISTS call_analyses_account_idx
  ON public.call_analyses (account_id, created_at DESC);

ALTER TABLE public.call_analyses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.call_analyses FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.call_analyses FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.call_analyses TO service_role;
DROP POLICY IF EXISTS call_analyses_service ON public.call_analyses;
CREATE POLICY call_analyses_service ON public.call_analyses
  FOR ALL TO service_role USING (true) WITH CHECK (true);
COMMENT ON TABLE public.call_analyses IS
  'A call''s analysis (402), derived from its transcript and gone with it. No client access: read on the service role after call_access_log (action transcript); coaching shown to team leaders and up and call reviewers only.';

-- ---------- 2. New words, no old report ----------

CREATE OR REPLACE FUNCTION public.call_transcripts_drop_analysis()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.body IS DISTINCT FROM OLD.body THEN
    DELETE FROM call_analyses WHERE call_id = NEW.call_id;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS call_transcripts_drop_analysis ON public.call_transcripts;
CREATE TRIGGER call_transcripts_drop_analysis
  AFTER UPDATE OF body ON public.call_transcripts
  FOR EACH ROW EXECUTE FUNCTION public.call_transcripts_drop_analysis();

-- ---------- 3. A customer's export and erasure ----------

CREATE OR REPLACE FUNCTION public.privacy_call_analyses_export(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'call_started_at', c.started_at, 'analysed_at', a.created_at,
           'insights', a.insights) ORDER BY c.started_at), '[]'::jsonb)
    FROM public.call_analyses a
    JOIN public.calls c ON c.id = a.call_id AND c.account_id = a.account_id
   WHERE a.account_id = p_account AND c.contact_id = p_contact
$$;

CREATE OR REPLACE FUNCTION public.privacy_call_analyses_erase(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_n integer;
BEGIN
  DELETE FROM public.call_analyses a
   USING public.calls c
   WHERE c.id = a.call_id AND c.account_id = a.account_id
     AND a.account_id = p_account AND c.contact_id = p_contact;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN jsonb_build_object('counts', jsonb_build_object('call_analyses', v_n), 'objects', '[]'::jsonb);
END;
$$;

INSERT INTO public.privacy_extensions (name, export_fn, erase_fn, added_in)
VALUES ('call_analyses', 'privacy_call_analyses_export', 'privacy_call_analyses_erase', '402')
ON CONFLICT (name) DO UPDATE SET export_fn = excluded.export_fn, erase_fn = excluded.erase_fn;

-- ---------- 4. Privileges ----------

REVOKE ALL ON FUNCTION
  public.call_transcripts_drop_analysis(),
  public.privacy_call_analyses_export(uuid, uuid),
  public.privacy_call_analyses_erase(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.privacy_call_analyses_export(uuid, uuid),
  public.privacy_call_analyses_erase(uuid, uuid)
  TO service_role;
