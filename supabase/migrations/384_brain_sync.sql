-- ============================================================
-- 384: Brain sync.
--
-- The company keeps its bot's knowledge in a private "brain"
-- repository. The app reads a validated bundle from it (bot prompt and
-- settings, partner banks, knowledge documents, approved answers, chat
-- tests), shows an admin what would change, and on Apply hands the
-- bundle to brain_apply_bundle(), which writes it in ONE transaction:
--
--   * bot settings      -> ai_configs (only the keys the bundle names)
--   * partner banks     -> ts_account_settings.partner_banks.codes
--                          (the account's `custom` banks are kept)
--   * knowledge         -> ai_knowledge_documents rows marked
--                          managed_by = 'brain', keyed by source_key;
--                          a hand-written document is never touched
--   * approved answers  -> kb_import() (081), so an answer changed in
--                          the brain loses its approval exactly as an
--                          imported sheet's would; refs the brain stops
--                          naming are retired (status 'remove'), not
--                          deleted
--
-- Compare-and-set on the applied hash (brain_sync_state) means two
-- admins applying at once cannot interleave: the second gets
-- 'brain_stale' (40001) and re-reads. Every apply is a brain_sync_runs
-- row holding the bundle and the previous bot/bank values, so an admin
-- can roll back by re-applying an older run's bundle.
--
-- brain_test_runs / brain_test_results hold chat-test runs, written by
-- the server (service role) worker; admins read them. ai_usage_log
-- gains the 'brain_test' mode for the model calls those runs make.
--
-- brain_sync_snapshot() is the Brain tab's one-round-trip read; its
-- shape is BrainSnapshot in src/lib/brain-sync/types.ts.
--
-- Re-runnable: IF NOT EXISTS, guarded constraints, DROP POLICY IF
-- EXISTS, CREATE OR REPLACE. The usage-mode refusal scan runs before
-- the first DDL and turns the session read-only (as 369 does). The
-- usage-mode list is restated only while it lacks 'brain_test', so a
-- re-run never undoes a later migration's modes. The file runs in
-- autocommit under a 5s lock_timeout: a lock timeout mid-file leaves
-- the statements before it applied, and re-running the whole file
-- completes it.
-- ============================================================

SET lock_timeout = '5s';

DO $$
DECLARE
  v_refusal text := '';
BEGIN
  IF to_regclass('public.ai_usage_log') IS NULL THEN
    v_refusal := '384: ai_usage_log is missing; apply the earlier migrations first';
  ELSIF (SELECT count(*) FROM pg_constraint
          WHERE conrelid = 'public.ai_usage_log'::regclass
            AND conname = 'ai_usage_log_mode_check' AND contype = 'c'
            AND pg_get_constraintdef(oid) LIKE '%call_transcribe%') <> 1 THEN
    v_refusal := '384: ai_usage_log_mode_check is not the list 369 leaves; apply 369_transcribe_usage.sql first';
  ELSIF NOT EXISTS (SELECT 1 FROM pg_constraint
                     WHERE conrelid = 'public.ai_usage_log'::regclass
                       AND conname = 'ai_usage_log_mode_check' AND contype = 'c'
                       AND pg_get_constraintdef(oid) LIKE '%brain_test%')
    AND EXISTS (SELECT 1 FROM public.ai_usage_log
                 WHERE mode NOT IN ('auto_reply', 'draft', 'translate', 'hr_agent', 'kb_learn', 'chat_assist', 'meeting_notes', 'call_transcribe', 'brain_test')) THEN
    v_refusal := '384: ai_usage_log holds a mode this list does not name; look at it first';
  ELSIF to_regclass('public.kb_entries') IS NULL
     OR to_regclass('public.ai_knowledge_documents') IS NULL
     OR to_regclass('public.ts_account_settings') IS NULL
     OR to_regprocedure('public.kb_import(uuid, text, jsonb, jsonb)') IS NULL THEN
    v_refusal := '384: kb_entries, kb_import, ai_knowledge_documents or ts_account_settings is missing; apply 030, 064 and 081 first';
  END IF;
  PERFORM set_config('bs384.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('bs384.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '%', current_setting('bs384.refusal');
  END IF;
END $$;

-- ------------------------------------------------------------
-- 1. Usage log mode: the whole list, restated. Skipped once the list
-- names 'brain_test': a later migration that restates it with more
-- modes must not lose them when this file is re-run.
-- ------------------------------------------------------------
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.ai_usage_log'::regclass
                    AND conname = 'ai_usage_log_mode_check' AND contype = 'c'
                    AND pg_get_constraintdef(oid) LIKE '%brain_test%') THEN
    ALTER TABLE public.ai_usage_log
      DROP CONSTRAINT ai_usage_log_mode_check,
      ADD CONSTRAINT ai_usage_log_mode_check
        CHECK (mode IN ('auto_reply', 'draft', 'translate', 'hr_agent', 'kb_learn', 'chat_assist', 'meeting_notes', 'call_transcribe', 'brain_test')) NOT VALID;
    ALTER TABLE public.ai_usage_log VALIDATE CONSTRAINT ai_usage_log_mode_check;
  END IF;
END $$;

-- ------------------------------------------------------------
-- 2. Which rows the brain owns
-- ------------------------------------------------------------
ALTER TABLE public.ai_knowledge_documents
  ADD COLUMN IF NOT EXISTS managed_by  text NULL,
  ADD COLUMN IF NOT EXISTS source_key  text NULL,
  ADD COLUMN IF NOT EXISTS source_hash text NULL;

-- kb_entries_stamp (081) moves version and approval only on question,
-- answers, status, audience and handoff_after, so marking a row
-- managed_by = 'brain' changes neither.
ALTER TABLE public.kb_entries ADD COLUMN IF NOT EXISTS managed_by text NULL;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.ai_knowledge_documents'::regclass
                    AND conname = 'ai_knowledge_documents_managed_by_check') THEN
    ALTER TABLE public.ai_knowledge_documents
      ADD CONSTRAINT ai_knowledge_documents_managed_by_check
      CHECK (managed_by IS NULL OR managed_by = 'brain');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.ai_knowledge_documents'::regclass
                    AND conname = 'ai_knowledge_documents_source_key_check') THEN
    ALTER TABLE public.ai_knowledge_documents
      ADD CONSTRAINT ai_knowledge_documents_source_key_check
      CHECK ((managed_by IS NULL) = (source_key IS NULL));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.kb_entries'::regclass
                    AND conname = 'kb_entries_managed_by_check') THEN
    ALTER TABLE public.kb_entries
      ADD CONSTRAINT kb_entries_managed_by_check
      CHECK (managed_by IS NULL OR managed_by = 'brain');
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS ai_knowledge_documents_brain_key_idx
  ON public.ai_knowledge_documents (account_id, source_key)
  WHERE managed_by = 'brain';

COMMENT ON COLUMN public.ai_knowledge_documents.managed_by IS
  '''brain'' when Brain sync (384) owns this document: the next apply rewrites or deletes it. NULL = written by hand, never touched by Brain sync.';
COMMENT ON COLUMN public.ai_knowledge_documents.source_key IS
  'The document''s key in the brain bundle; set exactly when managed_by is set. Unique per account among brain rows. Migration 384.';
COMMENT ON COLUMN public.ai_knowledge_documents.source_hash IS
  'md5(title || E''\n'' || content) as last applied from the brain: a record only. Drift and the apply both compare the bundle with the md5 of the LIVE title and content, so a hand edit in the CRM shows as changed and p_force repairs it. Migration 384.';
COMMENT ON COLUMN public.kb_entries.managed_by IS
  '''brain'' once a Brain sync apply (384) has written this ref; a later bundle that no longer names it retires it (status remove). NULL = the CRM''s own answer.';

-- ------------------------------------------------------------
-- 3. brain_sync_state: what is applied now (one row per account)
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.brain_sync_state (
  account_id      uuid PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  applied_hash    text NULL CHECK (applied_hash ~ '^[0-9a-f]{64}$'),
  applied_commit  text NULL,
  applied_at      timestamptz NULL,
  applied_by      uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  applied_bundle  jsonb NULL,
  managed         jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.brain_sync_state ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS brain_sync_state_select ON public.brain_sync_state;
CREATE POLICY brain_sync_state_select ON public.brain_sync_state FOR SELECT
  USING (is_account_member(account_id, 'admin'));
REVOKE ALL ON public.brain_sync_state FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.brain_sync_state TO authenticated, service_role;

COMMENT ON TABLE public.brain_sync_state IS
  'Brain sync (384): the bundle applied to this account now. Written only by brain_apply_bundle(), whose compare-and-set on applied_hash serialises applies.';
COMMENT ON COLUMN public.brain_sync_state.account_id IS 'The workspace.';
COMMENT ON COLUMN public.brain_sync_state.applied_hash IS
  'sha256 (hex) of the applied bundle; NULL = nothing applied yet. The base hash an apply must name.';
COMMENT ON COLUMN public.brain_sync_state.applied_commit IS 'The brain repository commit the applied bundle came from, if known.';
COMMENT ON COLUMN public.brain_sync_state.applied_at IS 'When the applied bundle was applied.';
COMMENT ON COLUMN public.brain_sync_state.applied_by IS 'The admin who applied it.';
COMMENT ON COLUMN public.brain_sync_state.applied_bundle IS 'The applied bundle itself (format taamul-brain-crm-bundle, version 1).';
COMMENT ON COLUMN public.brain_sync_state.managed IS
  'JSON array of the sections the applied bundle manages: bot field names, then partner_banks, knowledge, answers, tests.';
COMMENT ON COLUMN public.brain_sync_state.updated_at IS 'Last write.';

-- ------------------------------------------------------------
-- 4. brain_sync_runs: every apply and rollback
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.brain_sync_runs (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id     uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  kind           text NOT NULL CHECK (kind IN ('apply', 'rollback')),
  status         text NOT NULL CHECK (status IN ('applied', 'failed')),
  bundle_hash    text NOT NULL CHECK (bundle_hash ~ '^[0-9a-f]{64}$'),
  bundle_commit  text NULL,
  base_hash      text NULL,
  rollback_of    uuid NULL REFERENCES public.brain_sync_runs(id) ON DELETE SET NULL,
  actor          uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  summary        jsonb NOT NULL DEFAULT '{}'::jsonb,
  previous       jsonb NULL,
  bundle         jsonb NULL,
  error          text NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS brain_sync_runs_account_created_idx
  ON public.brain_sync_runs (account_id, created_at DESC);

ALTER TABLE public.brain_sync_runs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS brain_sync_runs_select ON public.brain_sync_runs;
CREATE POLICY brain_sync_runs_select ON public.brain_sync_runs FOR SELECT
  USING (is_account_member(account_id, 'admin'));
REVOKE ALL ON public.brain_sync_runs FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.brain_sync_runs TO authenticated;
-- The server only adds summary.index after re-indexing: UPDATE on that
-- one column, never the bundle, the previous values or the run's identity.
GRANT SELECT, UPDATE (summary) ON public.brain_sync_runs TO service_role;

COMMENT ON TABLE public.brain_sync_runs IS
  'Brain sync (384): one row per apply or rollback, newest 50 kept per account. Inserted only by brain_apply_bundle(); the server adds summary.index after re-indexing.';
COMMENT ON COLUMN public.brain_sync_runs.id IS 'Run id.';
COMMENT ON COLUMN public.brain_sync_runs.account_id IS 'The workspace.';
COMMENT ON COLUMN public.brain_sync_runs.kind IS 'apply = a bundle from the brain; rollback = an earlier run''s bundle applied again.';
COMMENT ON COLUMN public.brain_sync_runs.status IS 'applied or failed.';
COMMENT ON COLUMN public.brain_sync_runs.bundle_hash IS 'sha256 (hex) of the bundle this run applied.';
COMMENT ON COLUMN public.brain_sync_runs.bundle_commit IS 'The brain repository commit of that bundle, if known.';
COMMENT ON COLUMN public.brain_sync_runs.base_hash IS 'The applied hash the run replaced (NULL = the first apply).';
COMMENT ON COLUMN public.brain_sync_runs.rollback_of IS 'For a rollback, the run whose bundle was applied again.';
COMMENT ON COLUMN public.brain_sync_runs.actor IS 'The admin who ran it.';
COMMENT ON COLUMN public.brain_sync_runs.summary IS 'BrainApplySummary (src/lib/brain-sync/types.ts): what changed, per section.';
COMMENT ON COLUMN public.brain_sync_runs.previous IS 'The bot settings and partner banks the run overwrote: {bot: {field: value}, partner_banks: value}.';
COMMENT ON COLUMN public.brain_sync_runs.bundle IS 'The bundle applied, kept so a later rollback can apply it again.';
COMMENT ON COLUMN public.brain_sync_runs.error IS 'Why a failed run failed.';
COMMENT ON COLUMN public.brain_sync_runs.created_at IS 'When the run happened.';

-- ------------------------------------------------------------
-- 5. brain_test_runs / brain_test_results: chat tests
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.brain_test_runs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  created_by   uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  started_at   timestamptz NULL,
  finished_at  timestamptz NULL,
  status       text NOT NULL DEFAULT 'queued'
               CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
  bundle_hash  text NULL,
  tests        jsonb NOT NULL,
  total        integer NOT NULL,
  hard_total   integer NOT NULL DEFAULT 0,
  passed       integer NOT NULL DEFAULT 0,
  failed       integer NOT NULL DEFAULT 0,
  errored      integer NOT NULL DEFAULT 0,
  hard_passed  integer NOT NULL DEFAULT 0,
  config       jsonb NOT NULL DEFAULT '{}'::jsonb,
  lease_until  timestamptz NULL,
  error        text NULL,
  CONSTRAINT brain_test_runs_id_account_key UNIQUE (id, account_id)
);

-- brain_test_results references (id, account_id), so a result always
-- belongs to its run's workspace. A table made by an earlier draft of
-- this file lacks the key.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.brain_test_runs'::regclass
                    AND conname = 'brain_test_runs_id_account_key') THEN
    ALTER TABLE public.brain_test_runs
      ADD CONSTRAINT brain_test_runs_id_account_key UNIQUE (id, account_id);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS brain_test_runs_one_active_idx
  ON public.brain_test_runs (account_id)
  WHERE status IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS brain_test_runs_account_created_idx
  ON public.brain_test_runs (account_id, created_at DESC);

ALTER TABLE public.brain_test_runs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS brain_test_runs_select ON public.brain_test_runs;
CREATE POLICY brain_test_runs_select ON public.brain_test_runs FOR SELECT
  USING (is_account_member(account_id, 'admin'));
REVOKE ALL ON public.brain_test_runs FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.brain_test_runs TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.brain_test_runs TO service_role;

COMMENT ON TABLE public.brain_test_runs IS
  'Brain sync (384): a run of the bundle''s chat tests against the bot. Written by the server (service role); at most one queued or running per account.';
COMMENT ON COLUMN public.brain_test_runs.id IS 'Run id.';
COMMENT ON COLUMN public.brain_test_runs.account_id IS 'The workspace.';
COMMENT ON COLUMN public.brain_test_runs.created_by IS 'The admin who started it.';
COMMENT ON COLUMN public.brain_test_runs.created_at IS 'When it was queued.';
COMMENT ON COLUMN public.brain_test_runs.started_at IS 'When a worker first picked it up.';
COMMENT ON COLUMN public.brain_test_runs.finished_at IS 'When it ended (done, failed or cancelled).';
COMMENT ON COLUMN public.brain_test_runs.status IS 'queued, running, done, failed or cancelled.';
COMMENT ON COLUMN public.brain_test_runs.bundle_hash IS 'The bundle the tests came from.';
COMMENT ON COLUMN public.brain_test_runs.tests IS 'The test cases and handoff flags (BrainTests) as queued.';
COMMENT ON COLUMN public.brain_test_runs.total IS 'Number of test cases.';
COMMENT ON COLUMN public.brain_test_runs.hard_total IS 'Number of hard (must-pass) cases.';
COMMENT ON COLUMN public.brain_test_runs.passed IS 'Cases that passed so far.';
COMMENT ON COLUMN public.brain_test_runs.failed IS 'Cases that failed so far.';
COMMENT ON COLUMN public.brain_test_runs.errored IS 'Cases that could not be judged (the call failed).';
COMMENT ON COLUMN public.brain_test_runs.hard_passed IS 'Hard cases that passed so far.';
COMMENT ON COLUMN public.brain_test_runs.config IS 'Model, judge model, strict grounding and answer mode the run used.';
COMMENT ON COLUMN public.brain_test_runs.lease_until IS 'A running worker''s lease; past it, another worker may resume the run.';
COMMENT ON COLUMN public.brain_test_runs.error IS 'Why a failed run failed.';

CREATE TABLE IF NOT EXISTS public.brain_test_results (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id            uuid NOT NULL,
  account_id        uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  test_id           text NOT NULL,
  severity          text NOT NULL CHECK (severity IN ('hard', 'quality')),
  category          text NULL,
  language          text NULL,
  client_message    text NOT NULL,
  reply             text NULL,
  handoff           boolean NOT NULL DEFAULT false,
  handoff_reason    text NULL,
  expected_handoff  boolean NOT NULL,
  verdict           text NOT NULL CHECK (verdict IN ('pass', 'fail', 'error')),
  reasons           jsonb NOT NULL DEFAULT '[]'::jsonb,
  note              text NULL,
  judge             jsonb NULL,
  latency_ms        integer NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT brain_test_results_run_test_key UNIQUE (run_id, test_id),
  CONSTRAINT brain_test_results_run_account_fkey FOREIGN KEY (run_id, account_id)
    REFERENCES public.brain_test_runs (id, account_id) ON DELETE CASCADE
);

-- A table made by an earlier draft of this file referenced run_id alone.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint
              WHERE conrelid = 'public.brain_test_results'::regclass
                AND conname = 'brain_test_results_run_id_fkey') THEN
    ALTER TABLE public.brain_test_results DROP CONSTRAINT brain_test_results_run_id_fkey;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.brain_test_results'::regclass
                    AND conname = 'brain_test_results_run_account_fkey') THEN
    ALTER TABLE public.brain_test_results
      ADD CONSTRAINT brain_test_results_run_account_fkey FOREIGN KEY (run_id, account_id)
        REFERENCES public.brain_test_runs (id, account_id) ON DELETE CASCADE;
  END IF;
END $$;

ALTER TABLE public.brain_test_results ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS brain_test_results_select ON public.brain_test_results;
CREATE POLICY brain_test_results_select ON public.brain_test_results FOR SELECT
  USING (is_account_member(account_id, 'admin'));
REVOKE ALL ON public.brain_test_results FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.brain_test_results TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.brain_test_results TO service_role;

COMMENT ON TABLE public.brain_test_results IS
  'Brain sync (384): one chat test''s outcome within a brain_test_runs row. Written by the server (service role).';
COMMENT ON COLUMN public.brain_test_results.id IS 'Result id.';
COMMENT ON COLUMN public.brain_test_results.run_id IS 'The test run.';
COMMENT ON COLUMN public.brain_test_results.account_id IS 'The workspace (the run''s).';
COMMENT ON COLUMN public.brain_test_results.test_id IS 'The test case id from the bundle; unique within a run.';
COMMENT ON COLUMN public.brain_test_results.severity IS 'hard (must pass) or quality.';
COMMENT ON COLUMN public.brain_test_results.category IS 'The test case''s category.';
COMMENT ON COLUMN public.brain_test_results.language IS 'The test case''s language.';
COMMENT ON COLUMN public.brain_test_results.client_message IS 'The customer message the bot was given.';
COMMENT ON COLUMN public.brain_test_results.reply IS 'What the bot answered (NULL when it handed off or failed).';
COMMENT ON COLUMN public.brain_test_results.handoff IS 'Whether the bot handed the chat to a person.';
COMMENT ON COLUMN public.brain_test_results.handoff_reason IS 'Why it handed off.';
COMMENT ON COLUMN public.brain_test_results.expected_handoff IS 'Whether the test expected a handoff.';
COMMENT ON COLUMN public.brain_test_results.verdict IS 'pass, fail or error.';
COMMENT ON COLUMN public.brain_test_results.reasons IS 'JSON array of strings: why it failed.';
COMMENT ON COLUMN public.brain_test_results.note IS 'A short note from the judge.';
COMMENT ON COLUMN public.brain_test_results.judge IS 'The judge model''s raw verdict.';
COMMENT ON COLUMN public.brain_test_results.latency_ms IS 'How long the bot took to answer.';
COMMENT ON COLUMN public.brain_test_results.created_at IS 'When the result was written.';

-- ------------------------------------------------------------
-- 6. brain_sync_snapshot(): the Brain tab's one read
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.brain_sync_snapshot(p_account_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_state  public.brain_sync_state%ROWTYPE;
  v_bot    jsonb;
  v_banks  jsonb;
  v_docs   jsonb;
  v_ans    jsonb;
  v_appl   jsonb;
  v_runs   jsonb;
  v_tests  jsonb;
BEGIN
  IF p_account_id IS NULL OR NOT is_account_member(p_account_id, 'admin') THEN
    RAISE EXCEPTION 'only an admin of this account may read its brain sync'
      USING ERRCODE = '42501';
  END IF;

  SELECT jsonb_build_object(
           'system_prompt', c.system_prompt,
           'strict_grounding', c.strict_grounding,
           'handoff_message', c.handoff_message,
           'escalation_keywords', to_jsonb(c.escalation_keywords),
           'sensitive_data_reply', c.sensitive_data_reply)
    INTO v_bot
    FROM ai_configs c
   WHERE c.account_id = p_account_id;

  SELECT s.partner_banks -> 'codes' INTO v_banks
    FROM ts_account_settings s
   WHERE s.account_id = p_account_id;

  -- source_hash is the md5 of the LIVE text, not the stored column: the
  -- knowledge edit route changes title/content and leaves source_hash,
  -- so the stored value would hide a hand edit from the drift check.
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'id', d.id, 'source_key', d.source_key,
           'title', d.title, 'source_hash', md5(d.title || E'\n' || d.content))
           ORDER BY d.source_key), '[]'::jsonb)
    INTO v_docs
    FROM ai_knowledge_documents d
   WHERE d.account_id = p_account_id AND d.managed_by = 'brain';

  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'ref', k.ref, 'audience', k.audience, 'category', k.category,
           'question', k.question, 'answer_en', k.answer_en,
           'answer_ar', k.answer_ar, 'handoff_after', k.handoff_after,
           'status', k.status, 'source', k.source,
           'reviewer_notes', k.reviewer_notes, 'managed_by', k.managed_by)
           ORDER BY k.ref), '[]'::jsonb)
    INTO v_ans
    FROM kb_entries k
   WHERE k.account_id = p_account_id;

  SELECT * INTO v_state FROM brain_sync_state WHERE account_id = p_account_id;
  IF FOUND AND v_state.applied_hash IS NOT NULL THEN
    v_appl := jsonb_build_object(
      'hash', v_state.applied_hash,
      'commit', v_state.applied_commit,
      'at', v_state.applied_at,
      'by_name', (SELECT p.full_name FROM profiles p
                   WHERE p.user_id = v_state.applied_by
                     AND p.account_id = p_account_id
                   LIMIT 1),
      'managed', v_state.managed);
  END IF;

  -- `current`: the newest applied run of the applied bundle.
  WITH recent AS (
    SELECT r.id, r.kind, r.status, r.bundle_hash, r.bundle_commit, r.actor,
           r.created_at, r.summary
      FROM brain_sync_runs r
     WHERE r.account_id = p_account_id
     ORDER BY r.created_at DESC, r.id DESC
     LIMIT 20
  ), cur AS (
    SELECT r.id
      FROM brain_sync_runs r
     WHERE r.account_id = p_account_id
       AND r.status = 'applied'
       AND r.bundle_hash = v_state.applied_hash
     ORDER BY r.created_at DESC, r.id DESC
     LIMIT 1
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'id', x.id, 'kind', x.kind, 'status', x.status,
           'bundle_hash', x.bundle_hash, 'bundle_commit', x.bundle_commit,
           'actor_name', (SELECT p.full_name FROM profiles p
                           WHERE p.user_id = x.actor
                             AND p.account_id = p_account_id
                           LIMIT 1),
           'created_at', x.created_at, 'summary', x.summary,
           'current', x.id IN (SELECT id FROM cur))
           ORDER BY x.created_at DESC, x.id DESC), '[]'::jsonb)
    INTO v_runs
    FROM recent x;

  SELECT jsonb_build_object(
           'id', t.id, 'status', t.status, 'created_at', t.created_at,
           'started_at', t.started_at, 'finished_at', t.finished_at,
           'bundle_hash', t.bundle_hash, 'total', t.total,
           'done', (SELECT count(*) FROM brain_test_results res WHERE res.run_id = t.id),
           'passed', t.passed, 'failed', t.failed, 'errored', t.errored,
           'hard_total', t.hard_total, 'hard_passed', t.hard_passed,
           'config', t.config, 'error', t.error)
    INTO v_tests
    FROM brain_test_runs t
   WHERE t.account_id = p_account_id
   ORDER BY t.created_at DESC, t.id DESC
   LIMIT 1;

  RETURN jsonb_build_object(
    'bot', v_bot,
    'partner_banks', v_banks,
    'managed_docs', v_docs,
    'answers', v_ans,
    'applied', v_appl,
    'runs', v_runs,
    'tests', v_tests);
END;
$$;

REVOKE ALL ON FUNCTION public.brain_sync_snapshot(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.brain_sync_snapshot(uuid) TO authenticated;

COMMENT ON FUNCTION public.brain_sync_snapshot(uuid) IS
  'Brain sync (384): everything the Brain tab needs from the database in one round trip (BrainSnapshot in src/lib/brain-sync/types.ts): bot settings, partner bank codes, brain-managed documents, every approved-answer row, the applied bundle, the newest 20 runs and the newest test run. Admins of the account only.';

-- ------------------------------------------------------------
-- 7. brain_apply_bundle(): apply a bundle in one transaction
-- ------------------------------------------------------------
-- The 7-argument form of an earlier draft: CREATE OR REPLACE below
-- would otherwise leave it beside the 8-argument one.
DROP FUNCTION IF EXISTS public.brain_apply_bundle(uuid, text, text, text, jsonb, text, uuid);

CREATE OR REPLACE FUNCTION public.brain_apply_bundle(
  p_account_id     uuid,
  p_base_hash      text,
  p_bundle_hash    text,
  p_bundle_commit  text,
  p_bundle         jsonb,
  p_kind           text DEFAULT 'apply',
  p_rollback_of    uuid DEFAULT NULL,
  p_force          boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  c_fields   CONSTANT text[] := ARRAY['system_prompt', 'strict_grounding',
                 'handoff_message', 'escalation_keywords', 'sensitive_data_reply'];
  v_state    public.brain_sync_state%ROWTYPE;
  v_cfg      jsonb;
  v_bot      jsonb;
  v_field    text;
  v_prev_bot jsonb := '{}'::jsonb;
  v_previous jsonb := '{}'::jsonb;
  v_managed  jsonb := '[]'::jsonb;
  v_bot_changed jsonb := '[]'::jsonb;
  v_banks    jsonb;
  v_banks_changed boolean := false;
  v_doc      jsonb;
  v_key      text;
  v_title    text;
  v_content  text;
  v_hash     text;
  v_doc_id   uuid;
  v_doc_hash text;
  v_inserted jsonb := '[]'::jsonb;
  v_updated  jsonb := '[]'::jsonb;
  k_added    int := 0;
  k_changed  int := 0;
  k_removed  int := 0;
  k_same     int := 0;
  v_refs     text[];
  v_before   jsonb;
  v_rows     jsonb;
  v_imp      jsonb;
  a_added    int := 0;
  a_changed  int := 0;
  a_removed  int := 0;
  a_same     int := 0;
  a_demoted  int := 0;
  a_issues   int := 0;
  v_summary  jsonb;
  v_run_id   uuid;
  v_repair   boolean := false;
BEGIN
  IF p_account_id IS NULL OR NOT is_account_member(p_account_id, 'admin') THEN
    RAISE EXCEPTION 'only an admin of this account may apply a brain bundle'
      USING ERRCODE = '42501';
  END IF;

  -- a. Validate. The app has validated the bundle in full; this checks
  -- only what the statements below rely on.
  IF p_kind IS NULL OR p_kind NOT IN ('apply', 'rollback') THEN
    RAISE EXCEPTION 'brain_bad_kind' USING ERRCODE = '22023';
  END IF;
  IF p_bundle_hash IS NULL OR p_bundle_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'brain_bad_hash' USING ERRCODE = '22023';
  END IF;
  IF p_bundle IS NULL OR jsonb_typeof(p_bundle) <> 'object'
     OR (p_bundle ->> 'format') IS DISTINCT FROM 'taamul-brain-crm-bundle'
     OR (p_bundle -> 'version') IS DISTINCT FROM '1'::jsonb THEN
    RAISE EXCEPTION 'brain_bad_bundle' USING ERRCODE = '22023';
  END IF;
  IF p_bundle ? 'bot' THEN
    v_bot := p_bundle -> 'bot';
    IF jsonb_typeof(v_bot) <> 'object'
       OR (v_bot ? 'system_prompt' AND jsonb_typeof(v_bot -> 'system_prompt') NOT IN ('string', 'null'))
       OR (v_bot ? 'strict_grounding' AND jsonb_typeof(v_bot -> 'strict_grounding') <> 'boolean')
       OR (v_bot ? 'handoff_message' AND jsonb_typeof(v_bot -> 'handoff_message') NOT IN ('string', 'null'))
       OR (v_bot ? 'escalation_keywords' AND (jsonb_typeof(v_bot -> 'escalation_keywords') <> 'array'
             OR EXISTS (SELECT 1 FROM jsonb_array_elements(v_bot -> 'escalation_keywords') e
                         WHERE jsonb_typeof(e) <> 'string')))
       OR (v_bot ? 'sensitive_data_reply' AND jsonb_typeof(v_bot -> 'sensitive_data_reply') NOT IN ('string', 'null')) THEN
      RAISE EXCEPTION 'brain_bad_bundle: bot' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF p_bundle ? 'partner_banks' AND (jsonb_typeof(p_bundle -> 'partner_banks') <> 'array'
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_bundle -> 'partner_banks') e
                   WHERE jsonb_typeof(e) <> 'string')) THEN
    RAISE EXCEPTION 'brain_bad_bundle: partner_banks' USING ERRCODE = '22023';
  END IF;
  IF p_bundle ? 'knowledge' AND (jsonb_typeof(p_bundle -> 'knowledge') <> 'array'
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_bundle -> 'knowledge') e
                   WHERE jsonb_typeof(e) <> 'object'
                      OR jsonb_typeof(e -> 'key') IS DISTINCT FROM 'string'
                      OR jsonb_typeof(e -> 'title') IS DISTINCT FROM 'string'
                      OR jsonb_typeof(e -> 'content') IS DISTINCT FROM 'string')
       OR (SELECT count(DISTINCT e ->> 'key') <> count(*)
             FROM jsonb_array_elements(p_bundle -> 'knowledge') e)) THEN
    RAISE EXCEPTION 'brain_bad_bundle: knowledge' USING ERRCODE = '22023';
  END IF;
  IF p_bundle ? 'answers' AND (jsonb_typeof(p_bundle -> 'answers') <> 'array'
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_bundle -> 'answers') e
                   WHERE jsonb_typeof(e) <> 'object'
                      OR jsonb_typeof(e -> 'ref') IS DISTINCT FROM 'string')) THEN
    RAISE EXCEPTION 'brain_bad_bundle: answers' USING ERRCODE = '22023';
  END IF;
  -- LRN- is the CRM learner's namespace (290); a ref listed twice would
  -- have kb_import write one row twice.
  IF p_bundle ? 'answers' AND (
       EXISTS (SELECT 1 FROM jsonb_array_elements(p_bundle -> 'answers') e
                WHERE upper(btrim(e ->> 'ref')) LIKE 'LRN-%')
       OR (SELECT count(DISTINCT upper(btrim(e ->> 'ref'))) <> count(*)
             FROM jsonb_array_elements(p_bundle -> 'answers') e)) THEN
    RAISE EXCEPTION 'brain_bad_bundle: answers ref' USING ERRCODE = '22023';
  END IF;
  IF p_bundle ? 'tests' AND jsonb_typeof(p_bundle -> 'tests') <> 'object' THEN
    RAISE EXCEPTION 'brain_bad_bundle: tests' USING ERRCODE = '22023';
  END IF;
  IF p_kind = 'rollback' THEN
    IF p_rollback_of IS NULL OR NOT EXISTS (
         SELECT 1 FROM brain_sync_runs r
          WHERE r.id = p_rollback_of AND r.account_id = p_account_id
            AND r.status = 'applied' AND r.bundle_hash = p_bundle_hash
            AND r.bundle = p_bundle) THEN
      RAISE EXCEPTION 'brain_bad_rollback' USING ERRCODE = '22023';
    END IF;
    IF coalesce(p_force, false) THEN
      RAISE EXCEPTION 'brain_bad_force: a repair is an apply' USING ERRCODE = '22023';
    END IF;
  ELSIF p_rollback_of IS NOT NULL THEN
    RAISE EXCEPTION 'brain_bad_rollback' USING ERRCODE = '22023';
  END IF;

  -- b. One apply per account at a time.
  PERFORM pg_advisory_xact_lock(hashtext('brain_apply:' || p_account_id::text));
  INSERT INTO brain_sync_state (account_id) VALUES (p_account_id)
  ON CONFLICT (account_id) DO NOTHING;
  SELECT * INTO v_state FROM brain_sync_state
   WHERE account_id = p_account_id
   FOR UPDATE;

  -- c. Compare-and-set on what the admin previewed.
  IF v_state.applied_hash IS DISTINCT FROM p_base_hash THEN
    RAISE EXCEPTION 'brain_stale' USING ERRCODE = '40001';
  END IF;
  IF v_state.applied_hash = p_bundle_hash THEN
    IF NOT coalesce(p_force, false) THEN
      RETURN '{"status":"no_change"}'::jsonb;
    END IF;
    -- A repair: the workspace drifted from the applied bundle (a managed
    -- document deleted, a setting edited by hand); write it again.
    v_repair := true;
  END IF;

  -- d. Bot settings: only the keys the bundle names.
  IF p_bundle ? 'bot' THEN
    SELECT to_jsonb(c) INTO v_cfg FROM ai_configs c
     WHERE c.account_id = p_account_id
     FOR UPDATE;
    IF v_cfg IS NULL THEN
      RAISE EXCEPTION 'brain_no_ai_config' USING ERRCODE = 'P0001';
    END IF;
    FOREACH v_field IN ARRAY c_fields LOOP
      IF v_bot ? v_field THEN
        v_prev_bot := v_prev_bot || jsonb_build_object(v_field, v_cfg -> v_field);
        v_managed := v_managed || to_jsonb(v_field);
        IF (v_cfg -> v_field) IS DISTINCT FROM (v_bot -> v_field) THEN
          v_bot_changed := v_bot_changed || to_jsonb(v_field);
        END IF;
      END IF;
    END LOOP;
    v_previous := v_previous || jsonb_build_object('bot', v_prev_bot);
    IF jsonb_array_length(v_bot_changed) > 0 THEN
      UPDATE ai_configs c SET
        system_prompt = CASE WHEN v_bot ? 'system_prompt'
                             THEN v_bot ->> 'system_prompt' ELSE c.system_prompt END,
        strict_grounding = CASE WHEN v_bot ? 'strict_grounding'
                                THEN (v_bot ->> 'strict_grounding')::boolean ELSE c.strict_grounding END,
        handoff_message = CASE WHEN v_bot ? 'handoff_message'
                               THEN v_bot ->> 'handoff_message' ELSE c.handoff_message END,
        escalation_keywords = CASE WHEN v_bot ? 'escalation_keywords'
                                   THEN ARRAY(SELECT jsonb_array_elements_text(v_bot -> 'escalation_keywords'))
                                   ELSE c.escalation_keywords END,
        sensitive_data_reply = CASE WHEN v_bot ? 'sensitive_data_reply'
                                    THEN v_bot ->> 'sensitive_data_reply' ELSE c.sensitive_data_reply END
       WHERE c.account_id = p_account_id;
    END IF;
  END IF;

  -- e. Partner banks: the brain owns `codes`; the account's `custom`
  -- banks stay.
  IF p_bundle ? 'partner_banks' THEN
    SELECT s.partner_banks INTO v_banks FROM ts_account_settings s
     WHERE s.account_id = p_account_id
     FOR UPDATE;
    v_previous := v_previous || jsonb_build_object('partner_banks', v_banks);
    v_managed := v_managed || to_jsonb('partner_banks'::text);
    v_banks_changed := (v_banks -> 'codes') IS DISTINCT FROM (p_bundle -> 'partner_banks');
    IF v_banks_changed THEN
      INSERT INTO ts_account_settings (account_id, partner_banks)
      VALUES (p_account_id, jsonb_build_object(
                'codes', p_bundle -> 'partner_banks',
                'custom', coalesce(v_banks -> 'custom', '[]'::jsonb)))
      ON CONFLICT (account_id) DO UPDATE SET partner_banks = EXCLUDED.partner_banks;
    END IF;
  END IF;

  -- f. Knowledge documents. The hash is the app's preview hash too. It
  -- is compared with the live row's text, not its stored source_hash, so
  -- a document edited by hand in the CRM counts as changed (and p_force
  -- repairs it).
  IF p_bundle ? 'knowledge' THEN
    v_managed := v_managed || to_jsonb('knowledge'::text);
    FOR v_doc IN SELECT e FROM jsonb_array_elements(p_bundle -> 'knowledge') e LOOP
      v_key := v_doc ->> 'key';
      v_title := v_doc ->> 'title';
      v_content := v_doc ->> 'content';
      v_hash := md5(v_title || E'\n' || v_content);
      v_doc_id := NULL;
      SELECT d.id, md5(d.title || E'\n' || d.content) INTO v_doc_id, v_doc_hash
        FROM ai_knowledge_documents d
       WHERE d.account_id = p_account_id AND d.managed_by = 'brain'
         AND d.source_key = v_key
       FOR UPDATE;
      IF v_doc_id IS NULL THEN
        INSERT INTO ai_knowledge_documents
          (account_id, created_by, title, content, managed_by, source_key, source_hash)
        VALUES (p_account_id, auth.uid(), v_title, v_content, 'brain', v_key, v_hash)
        RETURNING id INTO v_doc_id;
        v_inserted := v_inserted || jsonb_build_array(jsonb_build_object('key', v_key, 'id', v_doc_id));
        k_added := k_added + 1;
      ELSIF v_doc_hash IS DISTINCT FROM v_hash THEN
        UPDATE ai_knowledge_documents
           SET title = v_title, content = v_content, source_hash = v_hash, updated_at = now()
         WHERE id = v_doc_id;
        v_updated := v_updated || jsonb_build_array(jsonb_build_object('key', v_key, 'id', v_doc_id));
        k_changed := k_changed + 1;
      ELSE
        k_same := k_same + 1;
      END IF;
    END LOOP;
    WITH gone AS (
      DELETE FROM ai_knowledge_documents d
       WHERE d.account_id = p_account_id AND d.managed_by = 'brain'
         AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p_bundle -> 'knowledge') e
                          WHERE e ->> 'key' = d.source_key)
      RETURNING 1
    )
    SELECT count(*) INTO k_removed FROM gone;
  END IF;

  -- g. Approved answers, through kb_import (081) so its approval rules
  -- hold: an approved answer whose text changes without a status in the
  -- bundle needs approving again. A brain 'draft' sends no status, so
  -- the CRM's own status stays, except on a retired ('remove') row: the
  -- brain listing it again brings it back as a draft for review.
  IF p_bundle ? 'answers' THEN
    v_managed := v_managed || to_jsonb('answers'::text);
    v_refs := ARRAY(SELECT upper(btrim(e ->> 'ref'))
                      FROM jsonb_array_elements(p_bundle -> 'answers') e);
    SELECT coalesce(jsonb_object_agg(k.ref, k.status), '{}'::jsonb) INTO v_before
      FROM kb_entries k
     WHERE k.account_id = p_account_id AND k.ref = ANY (v_refs);
    SELECT coalesce(jsonb_agg(
             jsonb_build_object(
               'ref', a -> 'ref', 'audience', a -> 'audience',
               'category', a -> 'category', 'question', a -> 'question',
               'answer_en', a -> 'answer_en', 'answer_ar', a -> 'answer_ar',
               'handoff_after', a -> 'handoff_after', 'source', a -> 'source',
               'reviewer_notes', a -> 'notes', 'row', t.ord)
             || CASE WHEN a ->> 'status' IN ('approved', 'to_confirm', 'remove')
                     THEN jsonb_build_object('status', a ->> 'status')
                     WHEN a ->> 'status' = 'draft'
                      AND v_before ->> upper(btrim(a ->> 'ref')) = 'remove'
                     THEN '{"status":"draft"}'::jsonb
                     ELSE '{}'::jsonb END
             ORDER BY t.ord), '[]'::jsonb)
      INTO v_rows
      FROM jsonb_array_elements(p_bundle -> 'answers') WITH ORDINALITY AS t(a, ord);
    IF jsonb_array_length(v_rows) > 0 THEN
      v_imp := kb_import(p_account_id, 'brain:' || left(p_bundle_hash, 12), v_rows, '[]'::jsonb);
      a_added := coalesce((v_imp ->> 'inserted')::int, 0);
      a_changed := coalesce((v_imp ->> 'updated')::int, 0);
      a_same := coalesce((v_imp ->> 'unchanged')::int, 0);
      a_issues := coalesce(jsonb_array_length(v_imp -> 'issues'), 0);
    END IF;
    -- managed_by only: kb_entries_stamp moves neither version nor approval.
    UPDATE kb_entries k SET managed_by = 'brain'
     WHERE k.account_id = p_account_id AND k.ref = ANY (v_refs)
       AND k.managed_by IS DISTINCT FROM 'brain';
    WITH retired AS (
      UPDATE kb_entries k SET status = 'remove'
       WHERE k.account_id = p_account_id AND k.managed_by = 'brain'
         AND k.status <> 'remove' AND NOT (k.ref = ANY (v_refs))
      RETURNING 1
    )
    SELECT count(*) INTO a_removed FROM retired;
    SELECT count(*) INTO a_demoted
      FROM kb_entries k
     WHERE k.account_id = p_account_id AND k.ref = ANY (v_refs)
       AND v_before ->> k.ref = 'approved' AND k.status <> 'approved';
  END IF;

  IF p_bundle ? 'tests' THEN
    v_managed := v_managed || to_jsonb('tests'::text);
  END IF;

  v_summary := jsonb_build_object(
    'bot_changed', v_bot_changed,
    'banks_changed', v_banks_changed,
    'knowledge', jsonb_build_object(
      'added', k_added, 'changed', k_changed, 'removed', k_removed, 'unchanged', k_same),
    'answers', jsonb_build_object(
      'added', a_added, 'changed', a_changed, 'removed', a_removed,
      'unchanged', a_same, 'demoted', a_demoted, 'issues', a_issues));
  IF v_repair THEN
    v_summary := v_summary || '{"repair":true}'::jsonb;
  END IF;

  -- i. Record it.
  UPDATE brain_sync_state SET
    applied_hash = p_bundle_hash,
    applied_commit = p_bundle_commit,
    applied_at = now(),
    applied_by = auth.uid(),
    applied_bundle = p_bundle,
    managed = v_managed,
    updated_at = now()
   WHERE account_id = p_account_id;

  INSERT INTO brain_sync_runs
    (account_id, kind, status, bundle_hash, bundle_commit, base_hash,
     rollback_of, actor, summary, previous, bundle)
  VALUES
    (p_account_id, p_kind, 'applied', p_bundle_hash, p_bundle_commit, p_base_hash,
     p_rollback_of, auth.uid(), v_summary, v_previous, p_bundle)
  RETURNING id INTO v_run_id;

  DELETE FROM brain_sync_runs r
   WHERE r.account_id = p_account_id
     AND r.id NOT IN (SELECT k.id FROM brain_sync_runs k
                       WHERE k.account_id = p_account_id
                       ORDER BY k.created_at DESC, k.id DESC
                       LIMIT 50)
     AND r.id <> v_run_id;

  RETURN jsonb_build_object(
    'status', 'applied',
    'run_id', v_run_id,
    'summary', v_summary,
    'reindex', jsonb_build_object('inserted', v_inserted, 'updated', v_updated));
END;
$$;

REVOKE ALL ON FUNCTION public.brain_apply_bundle(uuid, text, text, text, jsonb, text, uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.brain_apply_bundle(uuid, text, text, text, jsonb, text, uuid, boolean) TO authenticated;

COMMENT ON FUNCTION public.brain_apply_bundle(uuid, text, text, text, jsonb, text, uuid, boolean) IS
  'Brain sync (384): apply a validated brain bundle to the account in one transaction (bot settings, partner bank codes, brain-managed knowledge documents, approved answers via kb_import). Compare-and-set on brain_sync_state.applied_hash: a base other than the applied hash raises brain_stale (40001); the applied bundle again returns no_change unless p_force, which repairs a drifted workspace by applying it again (kind apply, summary.repair true). Refuses (22023) answer refs in the LRN- namespace or listed twice, and a rollback whose bundle differs from the run''s. A brain draft brings a retired answer back as a draft. Records a brain_sync_runs row (newest 50 kept) and returns the documents to re-index. Admins of the account only.';
