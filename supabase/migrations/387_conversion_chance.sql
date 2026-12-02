-- ============================================================
-- 387_conversion_chance.sql — a chat's conversion chance, on demand
--
-- What it is. A person (agent and up) asks for a chat's conversion
-- chance. The app sends the chat's last turns (redacted, Arabic turns
-- translated to English) to a self-hosted sidecar that runs DeepMost's
-- sales-conversion model (scripts/conversion-server, OpenAI backend on
-- the workspace's own OpenAI key), then adjusts the model's estimate
-- with the customer's progress in Taamul (chat tag and bank, documents,
-- case stage, silence, opt-out): src/lib/conversion/constants.ts. One
-- row per check is kept here as history. Nothing runs automatically.
--
-- What is stored. Numbers and codes only: the model's probability, the
-- Taamul-adjusted percent, its band, the per-turn probabilities (turn,
-- speaker, probability: never message text), the adjustment factors
-- (codes and points) and the id of a case that set a floor or cap. No
-- message text, no key.
--
-- Who sees. A score is visible when its conversation is: the SELECT
-- policy is an EXISTS on conversations under the caller's own
-- conversations policies (061's conversation_events_select pattern), so
-- a change there carries over. The signals behind a score are read by
-- ONE fixed rule whoever asks (the service role, after the caller's RLS
-- showed them the chat), so a case can set a floor or cap that the
-- reader's own case access would not show; the score then carries that
-- case's id in case_ids, and the policy also requires
-- case_rls_can_read (122, the cases SELECT predicate) for every one of
-- them. The whole row is hidden, not just its factors: the percent
-- itself encodes the floor or cap. Settings are readable by every
-- member; only an owner or admin writes them (conversion_settings_set).
--
-- Writes. No client role writes either table. Scores are inserted by
-- the API route with the service role, after the caller's own RLS client
-- showed them the conversation; there is no UPDATE or DELETE grant (a
-- score is history). A personal chat (personal_owner_id set) is refused
-- by a trigger, for every writer: bots and AI never touch personal
-- chats. A score goes with its conversation (composite FK, ON DELETE
-- CASCADE, on 086's conversations_id_account_key).
--
-- PDPL. Both tables are in src/lib/privacy/data-map.ts; the scores
-- register an export and an erase in 229's privacy_extensions (as 241
-- and 386): 222/311's erase anonymises conversations rather than
-- deleting them, so the cascade alone would keep the scores.
--
-- Re-runnable: CREATE … IF NOT EXISTS, guarded constraints, CREATE OR
-- REPLACE (functions this file creates), DROP POLICY / TRIGGER IF EXISTS.
-- Needs 086, 122, 191 and 229. Verify: supabase/ci/verify-conversion-scores.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF to_regclass('public.privacy_extensions') IS NULL
     OR to_regclass('public.conversations_id_account_key') IS NULL
     OR to_regprocedure('public.case_rls_can_read(uuid)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'public' AND table_name = 'conversations'
                       AND column_name = 'personal_owner_id') THEN
    RAISE EXCEPTION '387: apply 086, 122, 191 and 229 first';
  END IF;
END $$;

-- ------------------------------------------------------------
-- 1. Settings (one row per workspace; no row = off)
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.conversion_settings (
  account_id  uuid PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  enabled     boolean NOT NULL DEFAULT false,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL
);

COMMENT ON TABLE public.conversion_settings IS
  'Conversion chance (DeepMost model + Taamul adjustments), per workspace: on/off. No row = off. Written only by conversion_settings_set (owner/admin). Migration 387.';

ALTER TABLE public.conversion_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conversion_settings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS conversion_settings_select ON public.conversion_settings;
CREATE POLICY conversion_settings_select ON public.conversion_settings
  FOR SELECT TO authenticated
  USING (account_id = (SELECT public.current_account_id()));

REVOKE ALL ON public.conversion_settings FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.conversion_settings TO authenticated, service_role;

-- ------------------------------------------------------------
-- 2. Scores (history: one row per check)
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.conversation_conversion_scores (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  conversation_id  uuid NOT NULL,
  requested_by     uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  model_p          real NOT NULL,
  taamul_p         smallint NOT NULL,
  band             text NOT NULL,
  turns            jsonb NOT NULL DEFAULT '[]'::jsonb,
  factors          jsonb NOT NULL DEFAULT '[]'::jsonb,
  model_version    text NOT NULL,
  -- The case(s) whose stage set a floor or cap (none: no case factor).
  case_ids         uuid[] NOT NULL DEFAULT '{}',
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT conversation_conversion_scores_conversation_fkey
    FOREIGN KEY (conversation_id, account_id)
    REFERENCES public.conversations (id, account_id) ON DELETE CASCADE
);

-- Added before 387 first shipped; kept for a database that applied an
-- earlier draft of this file.
ALTER TABLE public.conversation_conversion_scores
  ADD COLUMN IF NOT EXISTS case_ids uuid[] NOT NULL DEFAULT '{}';

DO $$
DECLARE
  c record;
BEGIN
  FOR c IN SELECT * FROM (VALUES
    ('conversation_conversion_scores_model_p_check',
     $c$CHECK (model_p >= 0 AND model_p <= 1)$c$),
    ('conversation_conversion_scores_taamul_p_check',
     $c$CHECK (taamul_p BETWEEN 0 AND 100)$c$),
    ('conversation_conversion_scores_band_check',
     $c$CHECK (band IN ('low', 'medium', 'high'))$c$),
    ('conversation_conversion_scores_json_check',
     $c$CHECK (jsonb_typeof(turns) = 'array' AND jsonb_typeof(factors) = 'array'
               AND jsonb_array_length(turns) <= 200 AND jsonb_array_length(factors) <= 20
               AND pg_column_size(turns) <= 32768 AND pg_column_size(factors) <= 4096)$c$),
    ('conversation_conversion_scores_case_ids_check',
     $c$CHECK (cardinality(case_ids) <= 5 AND array_position(case_ids, NULL) IS NULL)$c$),
    ('conversation_conversion_scores_version_check',
     $c$CHECK (model_version ~ '^[a-z0-9][a-z0-9._-]{0,39}$')$c$)
  ) t(name, def) LOOP
    EXECUTE format('ALTER TABLE public.conversation_conversion_scores DROP CONSTRAINT IF EXISTS %I', c.name);
    EXECUTE format('ALTER TABLE public.conversation_conversion_scores ADD CONSTRAINT %I %s', c.name, c.def);
  END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS conversation_conversion_scores_conv_idx
  ON public.conversation_conversion_scores (conversation_id, created_at DESC);
CREATE INDEX IF NOT EXISTS conversation_conversion_scores_account_idx
  ON public.conversation_conversion_scores (account_id);

COMMENT ON TABLE public.conversation_conversion_scores IS
  'A chat''s conversion chance, one row per on-demand check: the model''s probability, the Taamul-adjusted percent and band, per-turn probabilities (no text) and the adjustment factors. Inserted by the API (service role) after an RLS check; never updated. Migration 387.';

-- A personal chat is never scored, whoever writes (service role too).
CREATE OR REPLACE FUNCTION public.conversion_scores_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.conversations c
              WHERE c.id = NEW.conversation_id AND c.personal_owner_id IS NOT NULL) THEN
    RAISE EXCEPTION 'conversation_conversion_scores: a personal chat is never scored'
      USING ERRCODE = 'check_violation', HINT = 'PERSONAL_CHAT';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.conversion_scores_guard() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS conversation_conversion_scores_guard ON public.conversation_conversion_scores;
CREATE TRIGGER conversation_conversion_scores_guard
  BEFORE INSERT ON public.conversation_conversion_scores
  FOR EACH ROW EXECUTE FUNCTION public.conversion_scores_guard();

ALTER TABLE public.conversation_conversion_scores ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.conversation_conversion_scores FORCE ROW LEVEL SECURITY;

-- Under the caller's own conversations policies (061's pattern), and
-- able to read every case the score's floor or cap came from.
DROP POLICY IF EXISTS conversation_conversion_scores_select ON public.conversation_conversion_scores;
CREATE POLICY conversation_conversion_scores_select ON public.conversation_conversion_scores
  FOR SELECT TO authenticated
  USING (account_id = (SELECT public.current_account_id())
         AND EXISTS (SELECT 1 FROM public.conversations c
                      WHERE c.id = conversation_conversion_scores.conversation_id)
         AND NOT EXISTS (SELECT 1 FROM unnest(conversation_conversion_scores.case_ids) AS k(case_id)
                          WHERE NOT coalesce(public.case_rls_can_read(k.case_id), false)));

REVOKE ALL ON public.conversation_conversion_scores FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.conversation_conversion_scores TO authenticated;
GRANT SELECT, INSERT ON public.conversation_conversion_scores TO service_role;

-- ------------------------------------------------------------
-- 3. Settings write (owner/admin, version-checked)
-- ------------------------------------------------------------
-- p_expected_updated_at is the updated_at the screen showed (NULL when
-- there was no row yet). A row changed since answers STALE, and so does
-- the second of two first saves: the insert does nothing on a row another
-- save created meanwhile (it waits on the key until that one commits).
CREATE OR REPLACE FUNCTION public.conversion_settings_set(
  p_enabled boolean, p_expected_updated_at timestamptz DEFAULT NULL)
RETURNS public.conversion_settings
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account uuid := public.current_account_id();
  v_row     public.conversion_settings%ROWTYPE;
BEGIN
  IF v_account IS NULL OR public.current_role_rank() < 4 THEN
    RAISE EXCEPTION 'conversion_settings_set: only an owner or admin may change conversion chance'
      USING ERRCODE = 'insufficient_privilege', HINT = 'NOT_ALLOWED';
  END IF;
  IF p_enabled IS NULL THEN
    RAISE EXCEPTION 'conversion_settings_set: a value is missing'
      USING ERRCODE = 'invalid_parameter_value', HINT = 'INVALID';
  END IF;
  SELECT * INTO v_row FROM public.conversion_settings s WHERE s.account_id = v_account FOR UPDATE;
  IF NOT FOUND THEN
    IF p_expected_updated_at IS NOT NULL THEN
      RAISE EXCEPTION 'conversion_settings_set: changed by someone else since it was read'
        USING ERRCODE = 'serialization_failure', HINT = 'STALE';
    END IF;
    INSERT INTO public.conversion_settings (account_id, enabled, updated_at, updated_by)
    VALUES (v_account, p_enabled, clock_timestamp(), auth.uid())
    ON CONFLICT (account_id) DO NOTHING
    RETURNING * INTO v_row;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'conversion_settings_set: changed by someone else since it was read'
        USING ERRCODE = 'serialization_failure', HINT = 'STALE';
    END IF;
    RETURN v_row;
  END IF;
  IF v_row.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION 'conversion_settings_set: changed by someone else since it was read'
      USING ERRCODE = 'serialization_failure', HINT = 'STALE';
  END IF;
  UPDATE public.conversion_settings s
     SET enabled = p_enabled, updated_at = clock_timestamp(), updated_by = auth.uid()
   WHERE s.account_id = v_account
  RETURNING * INTO v_row;
  RETURN v_row;
END;
$$;

-- ------------------------------------------------------------
-- 4. PDPL: export and erase through privacy_extensions
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.privacy_conversion_scores_export(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'conversation_id', s.conversation_id, 'model_p', s.model_p, 'taamul_p', s.taamul_p,
           'band', s.band, 'factors', s.factors, 'turns', s.turns,
           'model_version', s.model_version, 'case_ids', s.case_ids,
           'created_at', s.created_at) ORDER BY s.created_at), '[]'::jsonb)
    FROM public.conversation_conversion_scores s
    JOIN public.conversations c ON c.id = s.conversation_id
   WHERE s.account_id = p_account AND c.account_id = p_account AND c.contact_id = p_contact
$$;

CREATE OR REPLACE FUNCTION public.privacy_conversion_scores_erase(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_n integer;
BEGIN
  DELETE FROM public.conversation_conversion_scores s
   USING public.conversations c
   WHERE c.id = s.conversation_id
     AND s.account_id = p_account AND c.account_id = p_account AND c.contact_id = p_contact;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN jsonb_build_object('counts', jsonb_build_object('conversation_conversion_scores', v_n),
                            'objects', '[]'::jsonb);
END;
$$;

INSERT INTO public.privacy_extensions (name, export_fn, erase_fn, added_in)
VALUES ('conversation_conversion_scores', 'privacy_conversion_scores_export', 'privacy_conversion_scores_erase', '387')
ON CONFLICT (name) DO UPDATE SET export_fn = excluded.export_fn, erase_fn = excluded.erase_fn;

-- ------------------------------------------------------------
-- 5. Grants
-- ------------------------------------------------------------
REVOKE ALL ON FUNCTION public.privacy_conversion_scores_export(uuid, uuid),
  public.privacy_conversion_scores_erase(uuid, uuid)
FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.conversion_settings_set(boolean, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.conversion_settings_set(boolean, timestamptz) TO authenticated;

RESET lock_timeout;
NOTIFY pgrst, 'reload schema';
