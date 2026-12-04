-- ============================================================
-- 390: DeepSeek as a third AI provider.
--
-- An account can now bring a DeepSeek key next to OpenAI and
-- Anthropic. DeepSeek speaks OpenAI's chat format but is its own
-- company: it processes and stores data in China. So it is its own
-- provider everywhere the database names one, and its own destination
-- in the PDPL transfer register (224), never logged as 'openai'.
--
-- Every CHECK that lists AI providers gains 'deepseek':
--
--   * ai_configs.provider              (029, inline CHECK)
--   * ai_usage_log.provider            (033, inline CHECK)
--   * message_translations.provider    (154, inline CHECK)
--   * ai_transfer_log.destination      (224, named
--                                       ai_transfer_log_destination_check;
--                                       ai_transfer_check() writes it, so
--                                       widening the CHECK is what lets
--                                       the register take 'deepseek')
--
-- The inline CHECKs carry Postgres's default names
-- (<table>_<column>_check). The refusal scan below finds each by name
-- before any DDL: a name that is not there would make DROP IF EXISTS a
-- silent no-op and leave the narrow list in force beside the new one.
--
-- Knowledge-base embeddings are unchanged: DeepSeek has no embeddings
-- endpoint, so they keep the separate OpenAI embeddings key, and
-- without one retrieval stays keyword-only.
--
-- Re-runnable: each list is restated only while it does not yet name
-- 'deepseek', so a later migration that adds another provider is not
-- undone when this file is applied again. No BEGIN/COMMIT; a hand
-- apply runs in autocommit under a 5s lock_timeout, and re-running the
-- whole file completes a run a lock timeout cut short.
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
    v_refusal := '390: table or CHECK constraint missing (' || v_missing
                 || '); apply 029, 033, 154 and 224 first';
  END IF;
  PERFORM set_config('ds390.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('ds390.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '%', current_setting('ds390.refusal');
  END IF;
END $$;

-- ------------------------------------------------------------
-- 1. ai_configs.provider
-- ------------------------------------------------------------
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.ai_configs'::regclass
                    AND conname = 'ai_configs_provider_check' AND contype = 'c'
                    AND pg_get_constraintdef(oid) LIKE '%deepseek%') THEN
    ALTER TABLE public.ai_configs
      DROP CONSTRAINT IF EXISTS ai_configs_provider_check,
      ADD CONSTRAINT ai_configs_provider_check
        CHECK (provider IN ('openai', 'anthropic', 'deepseek')) NOT VALID;
    ALTER TABLE public.ai_configs VALIDATE CONSTRAINT ai_configs_provider_check;
  END IF;
END $$;

-- ------------------------------------------------------------
-- 2. ai_usage_log.provider (the spend of a DeepSeek call is logged
--    under 'deepseek')
-- ------------------------------------------------------------
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.ai_usage_log'::regclass
                    AND conname = 'ai_usage_log_provider_check' AND contype = 'c'
                    AND pg_get_constraintdef(oid) LIKE '%deepseek%') THEN
    ALTER TABLE public.ai_usage_log
      DROP CONSTRAINT IF EXISTS ai_usage_log_provider_check,
      ADD CONSTRAINT ai_usage_log_provider_check
        CHECK (provider IN ('openai', 'anthropic', 'deepseek')) NOT VALID;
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
                    AND pg_get_constraintdef(oid) LIKE '%deepseek%') THEN
    ALTER TABLE public.message_translations
      DROP CONSTRAINT IF EXISTS message_translations_provider_check,
      ADD CONSTRAINT message_translations_provider_check
        CHECK (provider IN ('openai', 'anthropic', 'deepseek')) NOT VALID;
    ALTER TABLE public.message_translations
      VALIDATE CONSTRAINT message_translations_provider_check;
  END IF;
END $$;

-- ------------------------------------------------------------
-- 4. ai_transfer_log.destination (224): DeepSeek is its own
--    destination in the transfer register.
-- ------------------------------------------------------------
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.ai_transfer_log'::regclass
                    AND conname = 'ai_transfer_log_destination_check' AND contype = 'c'
                    AND pg_get_constraintdef(oid) LIKE '%deepseek%') THEN
    ALTER TABLE public.ai_transfer_log
      DROP CONSTRAINT IF EXISTS ai_transfer_log_destination_check,
      ADD CONSTRAINT ai_transfer_log_destination_check
        CHECK (destination IN ('openai', 'anthropic', 'deepseek', 'typesafe')) NOT VALID;
    ALTER TABLE public.ai_transfer_log
      VALIDATE CONSTRAINT ai_transfer_log_destination_check;
  END IF;
END $$;

RESET lock_timeout;
