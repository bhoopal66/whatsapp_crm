-- ============================================================
-- 395: OpenRouter as a provider of the knowledge-base embeddings key.
--
-- The embeddings key (030, ai_configs.embeddings_api_key) was always an
-- OpenAI key. A workspace can now say whose key it is:
--
--   * ai_configs.embeddings_provider   'openai' (default, every existing
--                                      row) or 'openrouter'. OpenRouter
--                                      serves the same OpenAI model
--                                      (text-embedding-3-small, 1536
--                                      dims), routed only to OpenAI or
--                                      Azure, so stored vectors stay
--                                      comparable and nothing re-indexes.
--   * ai_transfer_log.destination      (224, widened by 390) gains
--                                      'openrouter': texts embedded
--                                      through OpenRouter are logged under
--                                      their own destination, never as
--                                      'openai'.
--
-- Not widened, on purpose: ai_configs.provider, ai_usage_log.provider and
-- message_translations.provider. OpenRouter is not a chat provider here,
-- embeddings spend is not written to ai_usage_log, and nothing translates
-- through it.
--
-- 329 hides the key columns from a signed-in session by granting SELECT
-- column by column; the new column is granted the same way (it names a
-- provider, not a secret).
--
-- Re-runnable: the column and its CHECK are added only when missing, and
-- the destination list is restated only while it does not yet name
-- 'openrouter', so a later migration that adds another destination is
-- not undone when this file is applied again. No BEGIN/COMMIT; a hand
-- apply runs in autocommit under a 5s lock_timeout.
-- ============================================================

SET lock_timeout = '5s';

DO $$
DECLARE
  v_refusal text := '';
  v_missing text;
BEGIN
  SELECT string_agg(want.t || '.' || want.c, ', ')
    INTO v_missing
    FROM (VALUES ('ai_transfer_log', 'ai_transfer_log_destination_check')) AS want(t, c)
   WHERE to_regclass('public.' || want.t) IS NULL
      OR NOT EXISTS (SELECT 1 FROM pg_constraint k
                      WHERE k.conrelid = to_regclass('public.' || want.t)
                        AND k.conname = want.c AND k.contype = 'c');
  IF to_regclass('public.ai_configs') IS NULL THEN
    v_refusal := '395: public.ai_configs is missing; apply 029 first';
  ELSIF v_missing IS NOT NULL THEN
    v_refusal := '395: table or CHECK constraint missing (' || v_missing
                 || '); apply 224 and 390 first';
  ELSIF NOT EXISTS (SELECT 1 FROM pg_constraint
                     WHERE conrelid = 'public.ai_transfer_log'::regclass
                       AND conname = 'ai_transfer_log_destination_check'
                       AND pg_get_constraintdef(oid) LIKE '%deepseek%') THEN
    v_refusal := '395: ai_transfer_log_destination_check does not list deepseek; apply 390 first';
  END IF;
  PERFORM set_config('or395.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('or395.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '%', current_setting('or395.refusal');
  END IF;
END $$;

-- ------------------------------------------------------------
-- 1. ai_configs.embeddings_provider
-- ------------------------------------------------------------
ALTER TABLE public.ai_configs
  ADD COLUMN IF NOT EXISTS embeddings_provider text NOT NULL DEFAULT 'openai';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.ai_configs'::regclass
                    AND conname = 'ai_configs_embeddings_provider_check'
                    AND contype = 'c') THEN
    ALTER TABLE public.ai_configs
      ADD CONSTRAINT ai_configs_embeddings_provider_check
        CHECK (embeddings_provider IN ('openai', 'openrouter')) NOT VALID;
    ALTER TABLE public.ai_configs
      VALIDATE CONSTRAINT ai_configs_embeddings_provider_check;
  END IF;
END $$;

COMMENT ON COLUMN public.ai_configs.embeddings_provider IS
  'Whose key embeddings_api_key is: openai (api.openai.com) or openrouter (openrouter.ai, OpenAI''s text-embedding-3-small routed to OpenAI or Azure only). 395.';

-- 329: a signed-in session reads ai_configs column by column.
GRANT SELECT (embeddings_provider) ON TABLE public.ai_configs TO authenticated;

-- ------------------------------------------------------------
-- 2. ai_transfer_log.destination (224, 390): OpenRouter is its own
--    destination in the transfer register.
-- ------------------------------------------------------------
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.ai_transfer_log'::regclass
                    AND conname = 'ai_transfer_log_destination_check' AND contype = 'c'
                    AND pg_get_constraintdef(oid) LIKE '%openrouter%') THEN
    ALTER TABLE public.ai_transfer_log
      DROP CONSTRAINT IF EXISTS ai_transfer_log_destination_check,
      ADD CONSTRAINT ai_transfer_log_destination_check
        CHECK (destination IN ('openai', 'anthropic', 'deepseek', 'openrouter', 'typesafe')) NOT VALID;
    ALTER TABLE public.ai_transfer_log
      VALIDATE CONSTRAINT ai_transfer_log_destination_check;
  END IF;
END $$;

RESET lock_timeout;
