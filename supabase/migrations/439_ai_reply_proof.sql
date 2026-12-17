-- ============================================================
-- 439_ai_reply_proof.sql — the reply proof checklist (the product
-- owner's decision, 2026-12-16). Before the auto-reply sends a reply the
-- model wrote, fixed rules check it: same language as the customer, at
-- most N words, at most N questions, and no amount of money the
-- knowledge excerpts or the AI instructions do not contain. A reply that
-- fails is rewritten once with the reasons; one that fails again waits
-- for a person as a held draft (077's columns). Checks in TS only
-- (src/lib/ai/reply-proof.ts); nothing here runs them.
--
--  1. ai_configs.reply_proof: the switch, off by default.
--  2. ai_configs.reply_proof_max_words: NULL = no length rule, else
--     10..500 (ai_configs_reply_proof_max_words_check).
--  3. ai_configs.reply_proof_max_questions: NULL = no question rule,
--     else 0..5 (ai_configs_reply_proof_max_questions_check).
--
-- Readable by members like every non-secret column (329 grants column by
-- column). Apply after 438. Additive for the previous build (it never
-- reads the columns; the new build reads without them, as off).
-- Re-runnable.
-- ============================================================

ALTER TABLE public.ai_configs
  ADD COLUMN IF NOT EXISTS reply_proof boolean NOT NULL DEFAULT false;
ALTER TABLE public.ai_configs
  ADD COLUMN IF NOT EXISTS reply_proof_max_words integer NULL DEFAULT 120;
ALTER TABLE public.ai_configs
  ADD COLUMN IF NOT EXISTS reply_proof_max_questions integer NULL DEFAULT 1;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.ai_configs'::regclass
                    AND conname = 'ai_configs_reply_proof_max_words_check') THEN
    ALTER TABLE public.ai_configs
      ADD CONSTRAINT ai_configs_reply_proof_max_words_check
      CHECK (reply_proof_max_words IS NULL OR reply_proof_max_words BETWEEN 10 AND 500);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.ai_configs'::regclass
                    AND conname = 'ai_configs_reply_proof_max_questions_check') THEN
    ALTER TABLE public.ai_configs
      ADD CONSTRAINT ai_configs_reply_proof_max_questions_check
      CHECK (reply_proof_max_questions IS NULL OR reply_proof_max_questions BETWEEN 0 AND 5);
  END IF;
END $$;

-- 329 grants ai_configs to authenticated column by column: the settings
-- screen reads the row through the caller's RLS.
GRANT SELECT (reply_proof, reply_proof_max_words, reply_proof_max_questions)
  ON TABLE public.ai_configs TO authenticated;

COMMENT ON COLUMN public.ai_configs.reply_proof IS
  'Migration 439: check each written auto-reply against the proof checklist before it is sent.';
COMMENT ON COLUMN public.ai_configs.reply_proof_max_words IS
  'Migration 439: most words a checked reply may have. NULL = no length rule.';
COMMENT ON COLUMN public.ai_configs.reply_proof_max_questions IS
  'Migration 439: most questions a checked reply may ask. NULL = no question rule.';
