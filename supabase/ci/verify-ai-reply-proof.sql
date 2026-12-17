-- Regression suite for the reply proof checklist settings (439).
--
-- ai_configs.reply_proof is NOT NULL, default false;
-- reply_proof_max_words takes NULL or 10..500 (default 120);
-- reply_proof_max_questions takes NULL or 0..5 (default 1); members read
-- all three. The CHECKs are tried against a scratch table with the same
-- constraint definitions, so no fixture row is needed.

DO $verify$
DECLARE
  failed TEXT[] := '{}';
  n INT := 0;
  def_words TEXT;
  def_questions TEXT;
BEGIN
  -- ---------- 1. columns and defaults ----------
  n := n + 1;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'ai_configs'
       AND column_name = 'reply_proof' AND is_nullable = 'NO'
       AND column_default = 'false'
  ) THEN failed := failed || 'reply_proof is not NOT NULL DEFAULT false'; END IF;

  n := n + 1;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'ai_configs'
       AND column_name = 'reply_proof_max_words' AND is_nullable = 'YES'
       AND column_default = '120'
  ) THEN failed := failed || 'reply_proof_max_words is not nullable DEFAULT 120'; END IF;

  n := n + 1;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'ai_configs'
       AND column_name = 'reply_proof_max_questions' AND is_nullable = 'YES'
       AND column_default = '1'
  ) THEN failed := failed || 'reply_proof_max_questions is not nullable DEFAULT 1'; END IF;

  -- ---------- 2. the CHECKs, tried on a scratch copy ----------
  SELECT pg_get_constraintdef(oid) INTO def_words FROM pg_constraint
   WHERE conrelid = 'public.ai_configs'::regclass
     AND conname = 'ai_configs_reply_proof_max_words_check';
  SELECT pg_get_constraintdef(oid) INTO def_questions FROM pg_constraint
   WHERE conrelid = 'public.ai_configs'::regclass
     AND conname = 'ai_configs_reply_proof_max_questions_check';
  n := n + 1;
  IF def_words IS NULL OR def_questions IS NULL THEN
    failed := failed || 'a reply proof CHECK is missing';
  ELSE
    CREATE TEMP TABLE rp439 (
      reply_proof_max_words integer,
      reply_proof_max_questions integer
    ) ON COMMIT DROP;
    EXECUTE format('ALTER TABLE rp439 ADD CONSTRAINT w %s', def_words);
    EXECUTE format('ALTER TABLE rp439 ADD CONSTRAINT q %s', def_questions);

    n := n + 1;
    BEGIN
      INSERT INTO rp439 VALUES (10, 0), (500, 5), (NULL, NULL), (120, 1);
    EXCEPTION WHEN check_violation THEN
      failed := failed || 'an allowed limit (10/500 words, 0/5 questions, NULL) was refused';
    END;

    n := n + 1;
    BEGIN
      INSERT INTO rp439 VALUES (9, 1);
      failed := failed || '9 words accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
      INSERT INTO rp439 VALUES (501, 1);
      failed := failed || '501 words accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
      INSERT INTO rp439 VALUES (120, -1);
      failed := failed || '-1 questions accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
      INSERT INTO rp439 VALUES (120, 6);
      failed := failed || '6 questions accepted';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
  END IF;

  -- ---------- 3. grants ----------
  n := n + 1;
  IF NOT (
    has_column_privilege('authenticated', 'public.ai_configs', 'reply_proof', 'SELECT')
    AND has_column_privilege('authenticated', 'public.ai_configs', 'reply_proof_max_words', 'SELECT')
    AND has_column_privilege('authenticated', 'public.ai_configs', 'reply_proof_max_questions', 'SELECT')
  ) THEN failed := failed || 'members cannot read the reply proof columns'; END IF;

  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'verify-ai-reply-proof: % failure(s): %',
      array_length(failed, 1), array_to_string(failed, '; ');
  END IF;
  RAISE NOTICE 'verify-ai-reply-proof: % checks passed', n;
END
$verify$;
