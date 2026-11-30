-- Behavioural regression suite for migration 369: call transcription
-- through OpenAI is logged in ai_usage_log.
--
-- Asserts: the mode CHECK is 359's list plus 'call_transcribe' and is
-- validated; a 'call_transcribe' row with a cost is taken; every mode of
-- 359's list is still taken; an unknown mode is refused; cost_usd is a
-- nullable numeric (older callers write no cost).
--
-- ONE statement on purpose (the pinned CLI rejects several); fixtures
-- are rolled back through a sentinel. Fixture emails: tu369-*.

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000369001';
  a_acct UUID;
  m TEXT;
  n INT := 0;
  failed TEXT[] := '{}';
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'tu369-owner@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;

  -- ---------- the CHECK ----------
  IF pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'ai_usage_log_mode_check'))
       !~ 'auto_reply.*draft.*translate.*hr_agent.*kb_learn.*chat_assist.*meeting_notes.*call_transcribe'
     OR NOT (SELECT convalidated FROM pg_constraint WHERE conname = 'ai_usage_log_mode_check') THEN
    failed := failed || 'usage mode check'::text; END IF; n := n + 1;

  -- ---------- the cost column ----------
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'ai_usage_log'
                    AND column_name = 'cost_usd' AND data_type = 'numeric'
                    AND is_nullable = 'YES') THEN
    failed := failed || 'cost_usd column'::text; END IF; n := n + 1;

  -- ---------- call_transcribe is taken ----------
  BEGIN
    INSERT INTO ai_usage_log (account_id, conversation_id, mode, provider, model, prompt_tokens, completion_tokens, total_tokens, cost_usd)
    VALUES (a_acct, NULL, 'call_transcribe', 'openai', 'whisper-1', 0, 0, 0, 0.009);
  EXCEPTION WHEN OTHERS THEN
    failed := failed || ('call_transcribe refused: ' || SQLERRM);
  END;
  n := n + 1;
  IF (SELECT cost_usd FROM ai_usage_log WHERE account_id = a_acct AND mode = 'call_transcribe') <> 0.009 THEN
    failed := failed || 'cost_usd not kept'::text; END IF; n := n + 1;

  -- ---------- 359's modes are still taken, without a cost ----------
  FOREACH m IN ARRAY ARRAY['auto_reply', 'draft', 'translate', 'hr_agent', 'kb_learn', 'chat_assist', 'meeting_notes'] LOOP
    BEGIN
      INSERT INTO ai_usage_log (account_id, conversation_id, mode, provider, model, prompt_tokens, completion_tokens, total_tokens)
      VALUES (a_acct, NULL, m, 'openai', 'gpt-4o-mini', 10, 5, 15);
    EXCEPTION WHEN OTHERS THEN
      failed := failed || (m || ' refused: ' || SQLERRM);
    END;
    n := n + 1;
  END LOOP;

  -- ---------- an unknown mode is refused ----------
  BEGIN
    INSERT INTO ai_usage_log (account_id, conversation_id, mode, provider, model, prompt_tokens, completion_tokens, total_tokens)
    VALUES (a_acct, NULL, 'call_transcribe_x', 'openai', 'whisper-1', 0, 0, 0);
    failed := failed || 'usage mode accepts anything'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  n := n + 1;

  RAISE EXCEPTION 'TU_ROLLBACK';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'TU_ROLLBACK' THEN RAISE; END IF;
  END;

  IF n <> 12 THEN RAISE EXCEPTION 'verify-transcribe-usage: only % checks ran', n; END IF;
  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-transcribe-usage failed: %', array_to_string(failed, '; ');
  END IF;
  RAISE NOTICE 'verify-transcribe-usage: % checks passed', n;
END $verify$;
