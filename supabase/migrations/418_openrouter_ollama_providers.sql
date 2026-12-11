-- ============================================================
-- 418: OpenRouter and Ollama as chat providers.
--
-- An account can now pick two more providers for the bot, drafts and
-- every other chat call:
--
--   * 'openrouter'  An OpenRouter key (sk-or-…) reaches hundreds of
--                   models, many far cheaper than the first-party ones.
--                   The app asks OpenRouter to route only to hosts that
--                   do not store or train on prompts
--                   (provider.data_collection = 'deny'). Already a
--                   transfer destination since 395 (embeddings).
--   * 'ollama'      A self-hosted Ollama server, reached at the
--                   server's OLLAMA_BASE_URL. No key in the database:
--                   the row's api_key holds an encrypted empty string
--                   and the optional token comes from OLLAMA_API_KEY.
--                   Its own transfer destination, so a workspace can
--                   see what went to its own server.
--
-- Every CHECK that lists AI providers gains both:
--
--   * ai_configs.provider              (029, widened by 390)
--   * ai_usage_log.provider            (033, widened by 390)
--   * message_translations.provider    (154, widened by 390)
--
-- and the transfer register (224, ai_transfer_log_destination_check,
-- widened by 390 and 395) gains 'ollama'.
--
-- Re-runnable: each list is restated only while it does not yet name
-- 'ollama', so a later migration that adds another provider is not
-- undone when this file is applied again. 390 and 395 restate their
-- lists only while they lack 'deepseek' / 'openrouter', so re-running
-- them after this file changes nothing. No BEGIN/COMMIT; a hand apply
-- runs in autocommit under a 5s lock_timeout, and re-running the whole
-- file completes a run a lock timeout cut short.
-- ============================================================

SET lock_timeout = '5s';

DO $$
DECLARE
  v_refusal text := '';
  v_missing text;
BEGIN
  SELECT string_agg(want.t || '.' || want.c, ', ')
    INTO v_missing
    FROM (VALUES ('ai_configs', 'ai_configs_provider_check'),
                 ('ai_usage_log', 'ai_usage_log_provider_check'),
                 ('message_translations', 'message_translations_provider_check'),
                 ('ai_transfer_log', 'ai_transfer_log_destination_check')) AS want(t, c)
   WHERE to_regclass('public.' || want.t) IS NULL
      OR NOT EXISTS (SELECT 1 FROM pg_constraint k
                      WHERE k.conrelid = to_regclass('public.' || want.t)
                        AND k.conname = want.c AND k.contype = 'c');
  IF v_missing IS NOT NULL THEN
    v_refusal := '418: table or CHECK constraint missing (' || v_missing
                 || '); apply 029, 033, 154 and 224 first';
  ELSIF NOT EXISTS (SELECT 1 FROM pg_constraint
                     WHERE conrelid = 'public.ai_configs'::regclass
                       AND conname = 'ai_configs_provider_check'
                       AND pg_get_constraintdef(oid) LIKE '%deepseek%') THEN
    v_refusal := '418: ai_configs_provider_check does not list deepseek; apply 390 first';
  ELSIF NOT EXISTS (SELECT 1 FROM pg_constraint
                     WHERE conrelid = 'public.ai_transfer_log'::regclass
                       AND conname = 'ai_transfer_log_destination_check'
                       AND pg_get_constraintdef(oid) LIKE '%openrouter%') THEN
    v_refusal := '418: ai_transfer_log_destination_check does not list openrouter; apply 395 first';
  END IF;
  PERFORM set_config('pr418.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('pr418.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '%', current_setting('pr418.refusal');
  END IF;
END $$;

-- ------------------------------------------------------------
-- 1. ai_configs.provider
-- ------------------------------------------------------------
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.ai_configs'::regclass
                    AND conname = 'ai_configs_provider_check' AND contype = 'c'
                    AND pg_get_constraintdef(oid) LIKE '%ollama%') THEN
    ALTER TABLE public.ai_configs
      DROP CONSTRAINT IF EXISTS ai_configs_provider_check,
      ADD CONSTRAINT ai_configs_provider_check
        CHECK (provider IN ('openai', 'anthropic', 'deepseek', 'openrouter', 'ollama')) NOT VALID;
    ALTER TABLE public.ai_configs VALIDATE CONSTRAINT ai_configs_provider_check;
  END IF;
END $$;

-- ------------------------------------------------------------
-- 2. ai_usage_log.provider
-- ------------------------------------------------------------
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.ai_usage_log'::regclass
                    AND conname = 'ai_usage_log_provider_check' AND contype = 'c'
                    AND pg_get_constraintdef(oid) LIKE '%ollama%') THEN
    ALTER TABLE public.ai_usage_log
      DROP CONSTRAINT IF EXISTS ai_usage_log_provider_check,
      ADD CONSTRAINT ai_usage_log_provider_check
        CHECK (provider IN ('openai', 'anthropic', 'deepseek', 'openrouter', 'ollama')) NOT VALID;
    ALTER TABLE public.ai_usage_log VALIDATE CONSTRAINT ai_usage_log_provider_check;
  END IF;
END $$;

-- ------------------------------------------------------------
-- 3. message_translations.provider
-- ------------------------------------------------------------
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.message_translations'::regclass
                    AND conname = 'message_translations_provider_check' AND contype = 'c'
                    AND pg_get_constraintdef(oid) LIKE '%ollama%') THEN
    ALTER TABLE public.message_translations
      DROP CONSTRAINT IF EXISTS message_translations_provider_check,
      ADD CONSTRAINT message_translations_provider_check
        CHECK (provider IN ('openai', 'anthropic', 'deepseek', 'openrouter', 'ollama')) NOT VALID;
    ALTER TABLE public.message_translations
      VALIDATE CONSTRAINT message_translations_provider_check;
  END IF;
END $$;

-- ------------------------------------------------------------
-- 4. ai_transfer_log.destination (224): Ollama is its own destination.
--    'openrouter' is already there (395).
-- ------------------------------------------------------------
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.ai_transfer_log'::regclass
                    AND conname = 'ai_transfer_log_destination_check' AND contype = 'c'
                    AND pg_get_constraintdef(oid) LIKE '%ollama%') THEN
    ALTER TABLE public.ai_transfer_log
      DROP CONSTRAINT IF EXISTS ai_transfer_log_destination_check,
      ADD CONSTRAINT ai_transfer_log_destination_check
        CHECK (destination IN ('openai', 'anthropic', 'deepseek', 'openrouter', 'ollama', 'typesafe')) NOT VALID;
    ALTER TABLE public.ai_transfer_log
      VALIDATE CONSTRAINT ai_transfer_log_destination_check;
  END IF;
END $$;

RESET lock_timeout;
