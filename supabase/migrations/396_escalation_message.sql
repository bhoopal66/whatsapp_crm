-- ============================================================
-- 396: Escalation message.
--
-- When a customer's message hits an escalation keyword (complaint,
-- police, lawyer, شكوى ...), live auto-reply hands the chat over at
-- once. Until now it sent the generic hand-off line (handoff_message).
-- ai_configs.escalation_message is a separate line for these hand-overs
-- only (an apology, "a senior member of our team will contact you
-- today"); every other hand-off reason keeps handoff_message, and NULL
-- (the default) keeps sending handoff_message, so nothing changes for
-- an account that never sets it. The app reads it in
-- src/lib/ai/config.ts and picks the line in keywordHandoffMessage()
-- (src/lib/ai/auto-reply.ts), which the chat tests share.
--
-- The brain manages it like sensitive_data_reply: bundle key
-- bot.escalation_message (src/lib/brain-sync/). So this file restates
-- brain_sync_snapshot() and brain_apply_bundle() from 384 with the new
-- field: the snapshot returns it, and the apply type-checks it (string
-- or null), records it in the run's previous values and managed
-- sections, and writes it only when the bundle names the key.
--
-- APPLY 384 AND 396 IN ORDER, ONCE. Re-running 384 after this file puts
-- 384's two function bodies back, which drop escalation_message from
-- the Brain tab and leave a bundle's escalation_message unwritten on
-- Apply; re-run 396 after any re-run of 384. Re-running this file alone is safe: ADD COLUMN IF
-- NOT EXISTS and CREATE OR REPLACE.
--
-- No BEGIN/COMMIT: a hand apply runs in autocommit. The prerequisite
-- check runs before the first DDL and turns the session read-only on a
-- refusal (as 384 does), so a plain `psql -f` cannot half-apply it.
-- ============================================================

SET lock_timeout = '5s';

DO $$
DECLARE
  v_refusal text := '';
BEGIN
  IF to_regclass('public.ai_configs') IS NULL
     OR to_regclass('public.brain_sync_state') IS NULL
     OR to_regprocedure('public.brain_apply_bundle(uuid, text, text, text, jsonb, text, uuid, boolean)') IS NULL
     OR to_regprocedure('public.brain_sync_snapshot(uuid)') IS NULL THEN
    v_refusal := '396: brain sync is missing; apply 384_brain_sync.sql first';
  END IF;
  PERFORM set_config('esc396.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('esc396.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '%', current_setting('esc396.refusal');
  END IF;
END $$;

-- ------------------------------------------------------------
-- 1. The column
-- ------------------------------------------------------------
ALTER TABLE public.ai_configs
  ADD COLUMN IF NOT EXISTS escalation_message text NULL;

-- 329 grants ai_configs to authenticated column by column (the keys stay
-- unreadable): a new column needs its own SELECT grant, or the settings
-- screen, which reads the row through the caller's RLS, fails.
GRANT SELECT (escalation_message) ON TABLE public.ai_configs TO authenticated;

COMMENT ON COLUMN public.ai_configs.escalation_message IS
  'Migration 396: sent to the customer instead of handoff_message when an escalation keyword hands the chat over. NULL = send handoff_message. Brain-managed when a bundle names bot.escalation_message.';

-- ------------------------------------------------------------
-- 2. brain_sync_snapshot(): 384's body, plus escalation_message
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
           'sensitive_data_reply', c.sensitive_data_reply,
           'escalation_message', c.escalation_message)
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
  'Brain sync (384, restated by 396): everything the Brain tab needs from the database in one round trip (BrainSnapshot in src/lib/brain-sync/types.ts): bot settings, partner bank codes, brain-managed documents, every approved-answer row, the applied bundle, the newest 20 runs and the newest test run. Admins of the account only.';

-- ------------------------------------------------------------
-- 3. brain_apply_bundle(): 384's body, plus escalation_message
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
                 'handoff_message', 'escalation_keywords', 'sensitive_data_reply',
                 'escalation_message'];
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
       OR (v_bot ? 'sensitive_data_reply' AND jsonb_typeof(v_bot -> 'sensitive_data_reply') NOT IN ('string', 'null'))
       OR (v_bot ? 'escalation_message' AND jsonb_typeof(v_bot -> 'escalation_message') NOT IN ('string', 'null')) THEN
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
                                    THEN v_bot ->> 'sensitive_data_reply' ELSE c.sensitive_data_reply END,
        escalation_message = CASE WHEN v_bot ? 'escalation_message'
                                  THEN v_bot ->> 'escalation_message' ELSE c.escalation_message END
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
  'Brain sync (384, restated by 396): apply a validated brain bundle to the account in one transaction (bot settings, partner bank codes, brain-managed knowledge documents, approved answers via kb_import). Compare-and-set on brain_sync_state.applied_hash: a base other than the applied hash raises brain_stale (40001); the applied bundle again returns no_change unless p_force, which repairs a drifted workspace by applying it again (kind apply, summary.repair true). Refuses (22023) answer refs in the LRN- namespace or listed twice, and a rollback whose bundle differs from the run''s. A brain draft brings a retired answer back as a draft. Records a brain_sync_runs row (newest 50 kept) and returns the documents to re-index. Admins of the account only.';
