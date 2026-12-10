-- 258: the staff assistant's token spend.
--
-- ai_usage_log.mode gains 'assistant' (POST /api/assist/chat logs one row
-- per model step, on the account's own AI key). The CHECK is restated
-- whole: any later migration that changes the list must keep all five
-- values ('auto_reply', 'draft', 'translate', 'hr_agent', 'assistant').
-- LogAiUsageArgs, the usage route's byMode and this list change together.
--
-- Re-runnable: the constraint is dropped and re-added.

SET lock_timeout = '5s';

ALTER TABLE public.ai_usage_log
  DROP CONSTRAINT IF EXISTS ai_usage_log_mode_check;
ALTER TABLE public.ai_usage_log
  ADD CONSTRAINT ai_usage_log_mode_check
  CHECK (mode IN ('auto_reply', 'draft', 'translate', 'hr_agent', 'assistant'));
