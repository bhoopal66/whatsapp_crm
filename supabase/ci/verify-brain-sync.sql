-- Behavioural regression suite for migration 384: brain sync.
--
-- Asserts the new columns and their CHECKs / unique brain key; the
-- grants, RLS and single admin SELECT policy on brain_sync_state,
-- brain_sync_runs, brain_test_runs and brain_test_results; that
-- brain_apply_bundle and brain_sync_snapshot refuse anon, a non-admin
-- member and an admin of another workspace (42501), who also reads none
-- of the first workspace's rows; a full first apply (bot settings,
-- partner banks keeping the custom list, brain documents with their md5
-- hash, answers through kb_import with a bundle-approved row stamped
-- with the caller, state, one run, summary, reindex.inserted); no_change;
-- the compare-and-set (brain_stale, 40001) and the 22023 refusals; a
-- second apply that keeps an admin's approval on an unchanged draft,
-- demotes a changed one, retires an absent answer, deletes an absent
-- document with its chunks and re-hashes a changed one, never touching
-- unmanaged rows; rollback to the first run (and a mismatched one
-- refused); P0001 without ai_configs and success with no `bot` key; the
-- newest-50 run retention; the snapshot's keys and its one `current`
-- run; one active test run per account and UNIQUE(run_id, test_id);
-- and ai_usage_log mode 'brain_test'. Review fixes: a brain-retired
-- answer listed again as a draft comes back as a draft; a rollback
-- whose bundle differs from the run's, an LRN- ref and a ref listed
-- twice are refused (22023); a [TO CONFIRM] answer sent as approved
-- lands as to_confirm; a CRM-made answer the bundle lists becomes
-- brain-managed with the brain's text; p_force repairs a drifted
-- workspace (a deleted document, a hand-edited prompt) while the same
-- call without it answers no_change; a brain document edited by hand
-- shows in the snapshot as changed (its hash is the live text's) and
-- p_force restores it while an untouched one stays; service_role updates only
-- brain_sync_runs.summary; a test result must share its run's account;
-- no 7-argument brain_apply_bundle is left. Migration 396: a bundle
-- naming bot.escalation_message writes it (and the run keeps the old
-- value), one without the key leaves it, a non-string is refused.
--
-- ONE statement on purpose: `supabase db query --file` sends the file
-- as a single prepared statement and rejects several. The CLI drops
-- NOTICE output, so failing assertions are named in the final
-- exception. The fixtures are rolled back on success too: the checks
-- run inside a block that ends by raising a sentinel, which undoes
-- every write while the collected results (plpgsql variables) survive.

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000384001';
  u_admin  UUID := '00000000-0000-4000-8000-000000384002';
  u_agent  UUID := '00000000-0000-4000-8000-000000384003';
  u_owner2 UUID := '00000000-0000-4000-8000-000000384004';
  a_acct   UUID;   -- the workspace under test
  b_acct   UUID;   -- another workspace (no ai_configs row)
  v_h1     TEXT := encode(sha256('vbs384 bundle 1'::bytea), 'hex');
  v_h2     TEXT := encode(sha256('vbs384 bundle 2'::bytea), 'hex');
  v_h3     TEXT := encode(sha256('vbs384 bundle 3'::bytea), 'hex');
  v_h4     TEXT := encode(sha256('vbs384 bundle 4'::bytea), 'hex');
  v_b4     JSONB;
  v_run4   UUID;
  v_run5   UUID;
  v_b1     JSONB;
  v_b2     JSONB;
  v_bad    JSONB;
  v_r      TEXT;
  v_res    JSONB;
  v_j      JSONB;
  v_rec    RECORD;
  v_tbl    RECORD;
  v_priv   TEXT;
  v_run1   UUID;
  v_run2   UUID;
  v_run3   UUID;
  v_runb   UUID;
  v_rates  UUID;
  v_docs   UUID;
  v_manual UUID;
  v_chunk  UUID;
  v_tr1    UUID;
  v_cnt    BIGINT;
  v_all_bot JSONB := '["system_prompt","strict_grounding","handoff_message","escalation_keywords","sensitive_data_reply"]';
  nchk     INT := 0;
  fails    TEXT[] := '{}';
BEGIN
  BEGIN
  -- Run a statement as a signed-in user (or as anon when p_uid is NULL):
  -- the value of a SELECT, the row count of anything else, or
  -- 'ERROR <sqlstate>: <message>'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.bs_try(p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text; c bigint;
    BEGIN
      BEGIN
        IF p_uid IS NULL THEN
          PERFORM set_config('request.jwt.claim.sub', '', true);
          PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
          SET LOCAL ROLE anon;
        ELSE
          PERFORM set_config('request.jwt.claim.sub', p_uid::text, true);
          PERFORM set_config('request.jwt.claims',
            json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
          SET LOCAL ROLE authenticated;
        END IF;
        IF p_sql ILIKE 'select%' THEN
          EXECUTE p_sql INTO v;
        ELSE
          EXECUTE p_sql;
          GET DIAGNOSTICS c = ROW_COUNT;
          v := c::text;
        END IF;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN coalesce(v, 'null');
      EXCEPTION WHEN OTHERS THEN
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ERROR ' || SQLSTATE || ': ' || SQLERRM;
      END;
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.bs_apply(p_uid uuid, p_acct uuid, p_base text,
      p_hash text, p_commit text, p_bundle jsonb, p_kind text, p_rb uuid)
    RETURNS text LANGUAGE sql AS $body$
      SELECT pg_temp.bs_try(p_uid, format(
        'select public.brain_apply_bundle(%L::uuid, %L::text, %L::text, %L::text, %L::jsonb, %L::text, %L::uuid)::text',
        p_acct, p_base, p_hash, p_commit, p_bundle, p_kind, p_rb))
    $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.bs_force(p_uid uuid, p_acct uuid, p_base text,
      p_hash text, p_commit text, p_bundle jsonb, p_kind text, p_rb uuid)
    RETURNS text LANGUAGE sql AS $body$
      SELECT pg_temp.bs_try(p_uid, format(
        'select public.brain_apply_bundle(%L::uuid, %L::text, %L::text, %L::text, %L::jsonb, %L::text, %L::uuid, true)::text',
        p_acct, p_base, p_hash, p_commit, p_bundle, p_kind, p_rb))
    $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.bs_json(p text)
    RETURNS jsonb LANGUAGE sql AS $body$
      SELECT CASE WHEN p IS NULL OR p LIKE 'ERROR%' OR p = 'null' THEN NULL ELSE p::jsonb END
    $body$
  $fn$;

  INSERT INTO auth.users (id, email) VALUES
    (u_owner,  'vbs384-owner@example.invalid'),
    (u_admin,  'vbs384-admin@example.invalid'),
    (u_agent,  'vbs384-agent@example.invalid'),
    (u_owner2, 'vbs384-owner2@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT id INTO a_acct FROM accounts WHERE owner_user_id = u_owner;
  SELECT id INTO b_acct FROM accounts WHERE owner_user_id = u_owner2;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision two accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'admin', full_name = 'VBS Admin'
   WHERE user_id = u_admin;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id = u_agent;

  DELETE FROM ai_configs WHERE account_id IN (a_acct, b_acct);
  INSERT INTO ai_configs (account_id, provider, model, api_key, system_prompt,
    strict_grounding, handoff_message, escalation_keywords, sensitive_data_reply)
  VALUES (a_acct, 'anthropic', 'vbs384-model', 'vbs384-key', 'old prompt',
    false, 'old handoff', ARRAY['old'], 'old sensitive');
  INSERT INTO ts_account_settings (account_id, partner_banks)
  VALUES (a_acct, '{"codes":["OLD"],"custom":[{"code":"MYB","name":"My Bank"}]}')
  ON CONFLICT (account_id) DO UPDATE SET partner_banks = EXCLUDED.partner_banks;
  INSERT INTO ai_knowledge_documents (account_id, title, content)
  VALUES (a_acct, 'Manual doc', 'Written in the CRM') RETURNING id INTO v_manual;
  INSERT INTO kb_entries (account_id, ref, audience, question, answer_en)
  VALUES (a_acct, 'MAN-001', 'existing_client', 'A manual question?', 'A manual answer');

  v_b1 := jsonb_build_object(
    'format', 'taamul-brain-crm-bundle', 'version', 1,
    'bot', jsonb_build_object(
      'system_prompt', 'Brain prompt v1', 'strict_grounding', true,
      'handoff_message', 'A person will reply', 'escalation_keywords',
      jsonb_build_array('lawyer', 'complaint'),
      'sensitive_data_reply', 'Never share card numbers'),
    'partner_banks', jsonb_build_array('ENBD', 'ADCB'),
    'knowledge', jsonb_build_array(
      jsonb_build_object('key', 'rates', 'title', 'Rates', 'content', 'Rates v1'),
      jsonb_build_object('key', 'docs-needed', 'title', 'Documents', 'content', 'Passport')),
    'answers', jsonb_build_array(
      jsonb_build_object('ref', 'KB-001', 'audience', 'prospective_client', 'category', 'rates',
        'question', 'What is the rate?', 'answer_en', 'From 3 percent', 'answer_ar', NULL,
        'handoff_after', false, 'status', 'approved', 'source', NULL, 'notes', NULL),
      jsonb_build_object('ref', 'KB-002', 'audience', 'prospective_client', 'category', 'banks',
        'question', 'Which banks?', 'answer_en', 'Many banks', 'answer_ar', NULL,
        'handoff_after', false, 'status', 'draft', 'source', NULL, 'notes', NULL),
      jsonb_build_object('ref', 'KB-003', 'audience', 'existing_client', 'category', 'timing',
        'question', 'How long does it take?', 'answer_en', 'Two weeks', 'answer_ar', NULL,
        'handoff_after', false, 'status', 'draft', 'source', NULL, 'notes', NULL),
      jsonb_build_object('ref', 'KB-004', 'audience', 'existing_client', 'category', 'fees',
        'question', 'Are there fees?', 'answer_en', 'No fees', 'answer_ar', NULL,
        'handoff_after', false, 'status', 'draft', 'source', NULL, 'notes', NULL)),
    'tests', jsonb_build_object('handoff_flags', '[]'::jsonb, 'cases', '[]'::jsonb));

  -- Bundle 2: new prompt, same banks, `rates` changed, `docs-needed`
  -- gone, KB-003 text changed, KB-004 gone, no `tests`.
  v_b2 := v_b1 - 'tests'
    || jsonb_build_object('bot', (v_b1 -> 'bot') || '{"system_prompt":"Brain prompt v2"}')
    || jsonb_build_object('knowledge', jsonb_build_array(
         jsonb_build_object('key', 'rates', 'title', 'Rates', 'content', 'Rates v2')))
    || jsonb_build_object('answers', jsonb_build_array(
         v_b1 #> '{answers,0}', v_b1 #> '{answers,1}',
         (v_b1 #> '{answers,2}') || '{"answer_en":"Three weeks"}'));

  -- ---------- columns, CHECKs and the unique brain key ----------
  SELECT count(*) INTO v_cnt FROM information_schema.columns
   WHERE table_schema = 'public'
     AND ((table_name = 'ai_knowledge_documents' AND column_name IN ('managed_by', 'source_key', 'source_hash'))
       OR (table_name = 'kb_entries' AND column_name = 'managed_by'));
  nchk := nchk + 1;
  IF v_cnt <> 4 THEN
    fails := array_append(fails, format('expected 4 brain columns on ai_knowledge_documents/kb_entries, found %s', v_cnt));
  END IF;

  FOR v_rec IN
    SELECT * FROM (VALUES
      ('brain', NULL, 'a brain document without a source_key'),
      ('other', 'k-other', 'a document managed by something other than the brain'),
      (NULL, 'k-orphan', 'an unmanaged document with a source_key')
    ) AS t(mb, sk, label)
  LOOP
    nchk := nchk + 1;
    BEGIN
      INSERT INTO ai_knowledge_documents (account_id, title, content, managed_by, source_key)
      VALUES (a_acct, 'chk', 'chk', v_rec.mb, v_rec.sk);
      fails := array_append(fails, format('ai_knowledge_documents accepted %s', v_rec.label));
      RAISE EXCEPTION USING ERRCODE = 'ZT385';
    EXCEPTION WHEN check_violation THEN NULL;
              WHEN SQLSTATE 'ZT385' THEN NULL;
    END;
  END LOOP;

  nchk := nchk + 1;
  BEGIN
    INSERT INTO ai_knowledge_documents (account_id, title, content, managed_by, source_key)
    VALUES (a_acct, 'd1', 'd1', 'brain', 'dup-key'), (a_acct, 'd2', 'd2', 'brain', 'dup-key');
    fails := array_append(fails, 'two brain documents in one account share a source_key');
    RAISE EXCEPTION USING ERRCODE = 'ZT385';
  EXCEPTION WHEN unique_violation THEN NULL;
            WHEN SQLSTATE 'ZT385' THEN NULL;
  END;

  nchk := nchk + 1;
  BEGIN
    INSERT INTO kb_entries (account_id, ref, audience, question, answer_en, managed_by)
    VALUES (a_acct, 'CHK-001', 'existing_client', 'q', 'a', 'other');
    fails := array_append(fails, 'kb_entries accepted managed_by other than brain');
    RAISE EXCEPTION USING ERRCODE = 'ZT385';
  EXCEPTION WHEN check_violation THEN NULL;
            WHEN SQLSTATE 'ZT385' THEN NULL;
  END;

  -- ---------- grants, RLS, one admin SELECT policy ----------
  FOR v_tbl IN
    SELECT * FROM (VALUES
      ('brain_sync_state',   ARRAY['SELECT']),
      ('brain_sync_runs',    ARRAY['SELECT']),
      ('brain_test_runs',    ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']),
      ('brain_test_results', ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
    ) AS t(tbl, svc)
  LOOP
    FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
      nchk := nchk + 1;
      IF has_table_privilege('anon', 'public.' || v_tbl.tbl, v_priv) THEN
        fails := array_append(fails, format('anon has %s on %s', v_priv, v_tbl.tbl));
      END IF;
      nchk := nchk + 1;
      IF has_table_privilege('authenticated', 'public.' || v_tbl.tbl, v_priv) <> (v_priv = 'SELECT') THEN
        fails := array_append(fails, format('authenticated %s on %s: expected %s',
          v_priv, v_tbl.tbl, v_priv = 'SELECT'));
      END IF;
      nchk := nchk + 1;
      IF has_table_privilege('service_role', 'public.' || v_tbl.tbl, v_priv) <> (v_priv = ANY (v_tbl.svc)) THEN
        fails := array_append(fails, format('service_role %s on %s: expected %s',
          v_priv, v_tbl.tbl, v_priv = ANY (v_tbl.svc)));
      END IF;
    END LOOP;
    nchk := nchk + 1;
    IF NOT coalesce((SELECT c.relrowsecurity FROM pg_class c
                      WHERE c.oid = ('public.' || v_tbl.tbl)::regclass), false) THEN
      fails := array_append(fails, format('RLS is not enabled on %s', v_tbl.tbl));
    END IF;
    nchk := nchk + 1;
    IF (SELECT count(*) FROM pg_policies p
         WHERE p.schemaname = 'public' AND p.tablename = v_tbl.tbl) <> 1
       OR NOT EXISTS (SELECT 1 FROM pg_policies p
                       WHERE p.schemaname = 'public' AND p.tablename = v_tbl.tbl
                         AND p.cmd = 'SELECT'
                         AND p.qual ~ 'is_account_member\(account_id, ''admin''') THEN
      fails := array_append(fails, format('%s does not have exactly one admin SELECT policy', v_tbl.tbl));
    END IF;
  END LOOP;

  FOR v_rec IN
    SELECT * FROM (VALUES
      ('public.brain_apply_bundle(uuid, text, text, text, jsonb, text, uuid, boolean)'),
      ('public.brain_sync_snapshot(uuid)')
    ) AS t(fn)
  LOOP
    nchk := nchk + 1;
    IF has_function_privilege('anon', v_rec.fn, 'EXECUTE') THEN
      fails := array_append(fails, format('anon may execute %s', v_rec.fn));
    END IF;
    nchk := nchk + 1;
    IF NOT has_function_privilege('authenticated', v_rec.fn, 'EXECUTE') THEN
      fails := array_append(fails, format('authenticated may not execute %s', v_rec.fn));
    END IF;
  END LOOP;

  nchk := nchk + 1;
  IF to_regprocedure('public.brain_apply_bundle(uuid, text, text, text, jsonb, text, uuid)') IS NOT NULL THEN
    fails := array_append(fails, 'the 7-argument brain_apply_bundle overload is still there');
  END IF;
  -- service_role: UPDATE on brain_sync_runs.summary only (the server adds summary.index).
  nchk := nchk + 1;
  IF NOT has_column_privilege('service_role', 'public.brain_sync_runs', 'summary', 'UPDATE')
     OR has_column_privilege('service_role', 'public.brain_sync_runs', 'bundle', 'UPDATE')
     OR has_column_privilege('service_role', 'public.brain_sync_runs', 'previous', 'UPDATE') THEN
    fails := array_append(fails, 'service_role column grants on brain_sync_runs: expected UPDATE on summary only');
  END IF;

  -- ---------- callers who are not an admin of the workspace ----------
  FOR v_rec IN
    SELECT * FROM (VALUES
      (NULL::uuid, 'anon'),
      (u_agent, 'an agent of the workspace'),
      (u_owner2, 'the owner of another workspace')
    ) AS t(uid, label)
  LOOP
    v_r := pg_temp.bs_apply(v_rec.uid, a_acct, NULL, v_h1, 'c1', v_b1, 'apply', NULL);
    nchk := nchk + 1;
    IF v_r NOT LIKE 'ERROR 42501%' THEN
      fails := array_append(fails, format('brain_apply_bundle by %s: expected 42501, got %s', v_rec.label, v_r));
    END IF;
    v_r := pg_temp.bs_try(v_rec.uid, format('select public.brain_sync_snapshot(%L::uuid)::text', a_acct));
    nchk := nchk + 1;
    IF v_r NOT LIKE 'ERROR 42501%' THEN
      fails := array_append(fails, format('brain_sync_snapshot by %s: expected 42501, got %s', v_rec.label, left(v_r, 200)));
    END IF;
  END LOOP;

  -- ---------- snapshot before the first apply ----------
  v_res := pg_temp.bs_json(pg_temp.bs_try(u_admin,
    format('select public.brain_sync_snapshot(%L::uuid)::text', a_acct)));
  nchk := nchk + 1;
  IF v_res IS NULL OR v_res -> 'applied' <> 'null'::jsonb OR v_res -> 'runs' <> '[]'::jsonb
     OR v_res -> 'tests' <> 'null'::jsonb OR v_res #>> '{bot,system_prompt}' IS DISTINCT FROM 'old prompt'
     OR v_res -> 'partner_banks' IS DISTINCT FROM '["OLD"]'::jsonb THEN
    fails := array_append(fails, format('snapshot before any apply is wrong: %s', left(v_res::text, 300)));
  END IF;

  -- ---------- 22023 refusals (before any state is touched) ----------
  v_bad := v_b1 || jsonb_build_object('knowledge', (v_b1 -> 'knowledge') || jsonb_build_array(
             jsonb_build_object('key', 'rates', 'title', 'Again', 'content', 'Twice')));
  FOR v_rec IN
    SELECT * FROM (VALUES
      ('push', v_h1, v_b1, NULL::uuid, 'an unknown kind'),
      ('apply', upper(v_h1), v_b1, NULL::uuid, 'an upper-case hash'),
      ('apply', left(v_h1, 63), v_b1, NULL::uuid, 'a 63-character hash'),
      ('apply', v_h1, v_b1 || '{"format":"something-else"}', NULL::uuid, 'a wrong format'),
      ('apply', v_h1, v_b1 || '{"version":2}', NULL::uuid, 'version 2'),
      ('apply', v_h1, v_bad, NULL::uuid, 'two knowledge documents with one key'),
      ('apply', v_h1, v_b1, gen_random_uuid(), 'an apply with a rollback_of'),
      ('rollback', v_h1, v_b1, NULL::uuid, 'a rollback without rollback_of'),
      ('rollback', v_h1, v_b1, gen_random_uuid(), 'a rollback of an unknown run')
    ) AS t(kind, hash, bundle, rb, label)
  LOOP
    v_r := pg_temp.bs_apply(u_admin, a_acct, NULL, v_rec.hash, 'c1', v_rec.bundle, v_rec.kind, v_rec.rb);
    nchk := nchk + 1;
    IF v_r NOT LIKE 'ERROR 22023%' THEN
      fails := array_append(fails, format('%s: expected 22023, got %s', v_rec.label, left(v_r, 200)));
    END IF;
  END LOOP;

  -- ---------- first apply ----------
  v_r := pg_temp.bs_apply(u_admin, a_acct, NULL, v_h1, 'c1', v_b1, 'apply', NULL);
  v_res := pg_temp.bs_json(v_r);
  v_run1 := (v_res ->> 'run_id')::uuid;
  nchk := nchk + 1;
  IF v_res ->> 'status' IS DISTINCT FROM 'applied' OR v_run1 IS NULL THEN
    fails := array_append(fails, format('first apply did not apply: %s', left(v_r, 300)));
  END IF;
  nchk := nchk + 1;
  IF v_res #> '{summary,bot_changed}' IS DISTINCT FROM v_all_bot
     OR v_res #> '{summary,banks_changed}' IS DISTINCT FROM 'true'::jsonb
     OR v_res #> '{summary,knowledge}' IS DISTINCT FROM '{"added":2,"changed":0,"removed":0,"unchanged":0}'::jsonb
     OR v_res #> '{summary,answers}' IS DISTINCT FROM
          '{"added":4,"changed":0,"removed":0,"unchanged":0,"demoted":0,"issues":0}'::jsonb THEN
    fails := array_append(fails, format('first apply summary is wrong: %s', v_res -> 'summary'));
  END IF;

  SELECT system_prompt, strict_grounding, handoff_message, escalation_keywords, sensitive_data_reply
    INTO v_rec FROM ai_configs WHERE account_id = a_acct;
  nchk := nchk + 1;
  IF v_rec.system_prompt IS DISTINCT FROM 'Brain prompt v1' OR v_rec.strict_grounding IS DISTINCT FROM true
     OR v_rec.handoff_message IS DISTINCT FROM 'A person will reply'
     OR v_rec.escalation_keywords IS DISTINCT FROM ARRAY['lawyer', 'complaint']
     OR v_rec.sensitive_data_reply IS DISTINCT FROM 'Never share card numbers' THEN
    fails := array_append(fails, format('first apply did not write the bot settings: %s', row_to_json(v_rec)));
  END IF;

  SELECT partner_banks INTO v_j FROM ts_account_settings WHERE account_id = a_acct;
  nchk := nchk + 1;
  IF v_j IS DISTINCT FROM '{"codes":["ENBD","ADCB"],"custom":[{"code":"MYB","name":"My Bank"}]}'::jsonb THEN
    fails := array_append(fails, format('partner banks after the first apply (custom must stay): %s', v_j));
  END IF;

  SELECT id INTO v_rates FROM ai_knowledge_documents
   WHERE account_id = a_acct AND managed_by = 'brain' AND source_key = 'rates';
  SELECT id INTO v_docs FROM ai_knowledge_documents
   WHERE account_id = a_acct AND managed_by = 'brain' AND source_key = 'docs-needed';
  SELECT count(*) INTO v_cnt FROM ai_knowledge_documents
   WHERE account_id = a_acct AND managed_by = 'brain';
  nchk := nchk + 1;
  IF v_cnt <> 2 OR v_rates IS NULL OR v_docs IS NULL THEN
    fails := array_append(fails, format('first apply: expected 2 brain documents, found %s', v_cnt));
  END IF;
  nchk := nchk + 1;
  IF NOT EXISTS (SELECT 1 FROM ai_knowledge_documents d
                  WHERE d.id = v_rates AND d.title = 'Rates' AND d.content = 'Rates v1'
                    AND d.source_hash = md5('Rates' || E'\n' || 'Rates v1')
                    AND d.created_by = u_admin) THEN
    fails := array_append(fails, 'first apply: the rates document has the wrong text, hash or creator');
  END IF;
  nchk := nchk + 1;
  IF NOT coalesce(v_res #> '{reindex,inserted}' @> jsonb_build_array(
                    jsonb_build_object('key', 'rates', 'id', v_rates),
                    jsonb_build_object('key', 'docs-needed', 'id', v_docs))
                  AND jsonb_array_length(v_res #> '{reindex,inserted}') = 2
                  AND v_res #> '{reindex,updated}' = '[]'::jsonb, false) THEN
    fails := array_append(fails, format('first apply reindex is wrong: %s', v_res -> 'reindex'));
  END IF;

  SELECT status, approved_by, approved_at, managed_by INTO v_rec FROM kb_entries
   WHERE account_id = a_acct AND ref = 'KB-001';
  nchk := nchk + 1;
  IF v_rec.status IS DISTINCT FROM 'approved' OR v_rec.approved_by IS DISTINCT FROM u_admin
     OR v_rec.approved_at IS NULL OR v_rec.managed_by IS DISTINCT FROM 'brain' THEN
    fails := array_append(fails, format('KB-001 (bundle-approved) is not approved by the caller and brain-managed: %s', row_to_json(v_rec)));
  END IF;
  SELECT count(*) INTO v_cnt FROM kb_entries
   WHERE account_id = a_acct AND ref IN ('KB-002', 'KB-003', 'KB-004')
     AND status = 'draft' AND managed_by = 'brain';
  nchk := nchk + 1;
  IF v_cnt <> 3 THEN
    fails := array_append(fails, format('first apply: expected 3 brain-managed drafts, found %s', v_cnt));
  END IF;

  SELECT * INTO v_rec FROM brain_sync_state WHERE account_id = a_acct;
  nchk := nchk + 1;
  IF v_rec.applied_hash IS DISTINCT FROM v_h1 OR v_rec.applied_commit IS DISTINCT FROM 'c1'
     OR v_rec.applied_by IS DISTINCT FROM u_admin OR v_rec.applied_at IS NULL
     OR v_rec.applied_bundle IS DISTINCT FROM v_b1
     OR v_rec.managed IS DISTINCT FROM v_all_bot || '["partner_banks","knowledge","answers","tests"]'::jsonb THEN
    fails := array_append(fails, format('state after the first apply is wrong: hash %s, by %s, managed %s',
      v_rec.applied_hash, v_rec.applied_by, v_rec.managed));
  END IF;

  SELECT count(*) INTO v_cnt FROM brain_sync_runs WHERE account_id = a_acct;
  SELECT kind, status, bundle_hash, bundle_commit, base_hash, rollback_of, actor, previous, bundle
    INTO v_rec FROM brain_sync_runs WHERE id = v_run1;
  nchk := nchk + 1;
  IF v_cnt <> 1 OR v_rec.kind IS DISTINCT FROM 'apply' OR v_rec.status IS DISTINCT FROM 'applied'
     OR v_rec.bundle_hash IS DISTINCT FROM v_h1 OR v_rec.base_hash IS NOT NULL
     OR v_rec.rollback_of IS NOT NULL OR v_rec.actor IS DISTINCT FROM u_admin
     OR v_rec.bundle IS DISTINCT FROM v_b1
     OR v_rec.previous #>> '{bot,system_prompt}' IS DISTINCT FROM 'old prompt'
     OR v_rec.previous #> '{partner_banks,codes}' IS DISTINCT FROM '["OLD"]'::jsonb THEN
    fails := array_append(fails, format('first run row is wrong (%s runs): %s', v_cnt, left(row_to_json(v_rec)::text, 300)));
  END IF;
  -- Order the runs in time: every call here shares one transaction's now().
  UPDATE brain_sync_runs SET created_at = '2026-01-01 00:00:00+00' WHERE id = v_run1;

  -- Unmanaged rows are never touched.
  nchk := nchk + 1;
  IF NOT EXISTS (SELECT 1 FROM ai_knowledge_documents d WHERE d.id = v_manual
                    AND d.title = 'Manual doc' AND d.content = 'Written in the CRM'
                    AND d.managed_by IS NULL) THEN
    fails := array_append(fails, 'first apply touched the unmanaged document');
  END IF;

  -- An indexed chunk of docs-needed (the second apply drops the document).
  -- Inserted before the stale checks so a broken compare-and-set is
  -- reported by name rather than as a foreign-key error here.
  INSERT INTO ai_knowledge_chunks (document_id, account_id, chunk_index, content)
  VALUES (v_docs, a_acct, 0, 'Passport chunk') RETURNING id INTO v_chunk;

  -- ---------- no_change and compare-and-set ----------
  v_r := pg_temp.bs_apply(u_admin, a_acct, v_h1, v_h1, 'c1', v_b1, 'apply', NULL);
  nchk := nchk + 1;
  IF pg_temp.bs_json(v_r) IS DISTINCT FROM '{"status":"no_change"}'::jsonb THEN
    fails := array_append(fails, format('re-applying the applied bundle: expected no_change, got %s', left(v_r, 200)));
  END IF;
  SELECT count(*) INTO v_cnt FROM brain_sync_runs WHERE account_id = a_acct;
  nchk := nchk + 1;
  IF v_cnt <> 1 THEN
    fails := array_append(fails, format('no_change recorded a run (%s runs)', v_cnt));
  END IF;

  FOR v_rec IN
    SELECT * FROM (VALUES
      (NULL::text, 'a NULL base'),
      (repeat('0', 64), 'a base that was never applied')
    ) AS t(base, label)
  LOOP
    v_r := pg_temp.bs_apply(u_admin, a_acct, v_rec.base, v_h2, 'c2', v_b2, 'apply', NULL);
    nchk := nchk + 1;
    IF v_r NOT LIKE 'ERROR 40001%brain_stale%' THEN
      fails := array_append(fails, format('stale check: apply on %s while %s is applied: expected 40001 brain_stale, got %s',
        v_rec.label, left(v_h1, 8), left(v_r, 200)));
    END IF;
  END LOOP;
  SELECT applied_hash INTO v_j FROM (SELECT to_jsonb(applied_hash) AS applied_hash
    FROM brain_sync_state WHERE account_id = a_acct) s;
  SELECT count(*) INTO v_cnt FROM brain_sync_runs WHERE account_id = a_acct;
  nchk := nchk + 1;
  IF v_j IS DISTINCT FROM to_jsonb(v_h1) OR v_cnt <> 1 THEN
    fails := array_append(fails, format('stale check: a stale apply changed the state (%s) or runs (%s)', v_j, v_cnt));
  END IF;

  -- ---------- the admin approves two drafts ----------
  v_r := pg_temp.bs_try(u_admin, format(
    'update kb_entries set status = ''approved'' where account_id = %L and ref in (''KB-002'', ''KB-003'')', a_acct));
  nchk := nchk + 1;
  IF v_r <> '2' THEN
    fails := array_append(fails, format('fixture: the admin could not approve KB-002/KB-003: %s', v_r));
  END IF;

  -- ---------- second apply ----------
  v_r := pg_temp.bs_apply(u_admin, a_acct, v_h1, v_h2, 'c2', v_b2, 'apply', NULL);
  v_res := pg_temp.bs_json(v_r);
  v_run2 := (v_res ->> 'run_id')::uuid;
  nchk := nchk + 1;
  IF v_res ->> 'status' IS DISTINCT FROM 'applied' OR v_run2 IS NULL THEN
    fails := array_append(fails, format('second apply did not apply: %s', left(v_r, 300)));
  END IF;
  nchk := nchk + 1;
  IF v_res #> '{summary,bot_changed}' IS DISTINCT FROM '["system_prompt"]'::jsonb
     OR v_res #> '{summary,banks_changed}' IS DISTINCT FROM 'false'::jsonb
     OR v_res #> '{summary,knowledge}' IS DISTINCT FROM '{"added":0,"changed":1,"removed":1,"unchanged":0}'::jsonb THEN
    fails := array_append(fails, format('second apply summary (bot/banks/knowledge) is wrong: %s', v_res -> 'summary'));
  END IF;
  -- issues = 1: kb_import (081) reports the demoted KB-003 as an issue.
  nchk := nchk + 1;
  IF v_res #> '{summary,answers}' IS DISTINCT FROM
       '{"added":0,"changed":1,"removed":1,"unchanged":2,"demoted":1,"issues":1}'::jsonb THEN
    fails := array_append(fails, format('second apply summary.answers is wrong: %s', v_res #> '{summary,answers}'));
  END IF;
  nchk := nchk + 1;
  IF v_res #> '{reindex,updated}' IS DISTINCT FROM jsonb_build_array(jsonb_build_object('key', 'rates', 'id', v_rates))
     OR v_res #> '{reindex,inserted}' IS DISTINCT FROM '[]'::jsonb THEN
    fails := array_append(fails, format('second apply reindex is wrong: %s', v_res -> 'reindex'));
  END IF;

  SELECT system_prompt INTO v_r FROM ai_configs WHERE account_id = a_acct;
  nchk := nchk + 1;
  IF v_r IS DISTINCT FROM 'Brain prompt v2' THEN
    fails := array_append(fails, format('second apply: system_prompt is %s', v_r));
  END IF;
  nchk := nchk + 1;
  IF NOT EXISTS (SELECT 1 FROM ai_knowledge_documents d
                  WHERE d.id = v_rates AND d.content = 'Rates v2'
                    AND d.source_hash = md5('Rates' || E'\n' || 'Rates v2')) THEN
    fails := array_append(fails, 'second apply: the changed rates document was not updated in place with its new hash');
  END IF;
  nchk := nchk + 1;
  IF EXISTS (SELECT 1 FROM ai_knowledge_documents WHERE id = v_docs)
     OR EXISTS (SELECT 1 FROM ai_knowledge_chunks WHERE id = v_chunk) THEN
    fails := array_append(fails, 'second apply: the absent docs-needed document or its chunk is still there');
  END IF;
  nchk := nchk + 1;
  IF NOT EXISTS (SELECT 1 FROM ai_knowledge_documents d WHERE d.id = v_manual
                    AND d.title = 'Manual doc' AND d.content = 'Written in the CRM'
                    AND d.managed_by IS NULL) THEN
    fails := array_append(fails, 'second apply deleted or changed the unmanaged document');
  END IF;

  FOR v_rec IN
    SELECT * FROM (VALUES
      ('KB-001', 'approved', 'a bundle-approved answer'),
      ('KB-002', 'approved', 'an unchanged draft the admin approved'),
      ('KB-003', 'to_confirm', 'a changed draft the admin approved'),
      ('KB-004', 'remove', 'a brain answer absent from the bundle'),
      ('MAN-001', 'draft', 'an unmanaged answer')
    ) AS t(ref, want, label)
  LOOP
    SELECT status INTO v_r FROM kb_entries WHERE account_id = a_acct AND ref = v_rec.ref;
    nchk := nchk + 1;
    IF v_r IS DISTINCT FROM v_rec.want THEN
      fails := array_append(fails, format('second apply: %s (%s) is %s, expected %s',
        v_rec.label, v_rec.ref, v_r, v_rec.want));
    END IF;
  END LOOP;
  SELECT managed_by INTO v_r FROM kb_entries WHERE account_id = a_acct AND ref = 'MAN-001';
  nchk := nchk + 1;
  IF v_r IS NOT NULL THEN
    fails := array_append(fails, 'an unmanaged answer became brain-managed');
  END IF;

  SELECT managed INTO v_j FROM brain_sync_state WHERE account_id = a_acct;
  nchk := nchk + 1;
  IF v_j IS DISTINCT FROM v_all_bot || '["partner_banks","knowledge","answers"]'::jsonb THEN
    fails := array_append(fails, format('second apply: managed should drop tests: %s', v_j));
  END IF;
  UPDATE brain_sync_runs SET created_at = '2026-01-02 00:00:00+00' WHERE id = v_run2;

  -- ---------- rollback ----------
  v_r := pg_temp.bs_apply(u_admin, a_acct, v_h2, v_h1, 'c1', v_b1, 'rollback', v_run2);
  nchk := nchk + 1;
  IF v_r NOT LIKE 'ERROR 22023%' THEN
    fails := array_append(fails, format('a rollback naming a run of another bundle: expected 22023, got %s', left(v_r, 200)));
  END IF;

  v_r := pg_temp.bs_apply(u_admin, a_acct, v_h2, v_h1, 'c1', v_b2, 'rollback', v_run1);
  nchk := nchk + 1;
  IF v_r NOT LIKE 'ERROR 22023%brain_bad_rollback%' THEN
    fails := array_append(fails, format('a rollback whose bundle differs from the named run''s: expected 22023 brain_bad_rollback, got %s', left(v_r, 200)));
  END IF;

  v_r := pg_temp.bs_apply(u_admin, a_acct, v_h2, v_h1, 'c1', v_b1, 'rollback', v_run1);
  v_res := pg_temp.bs_json(v_r);
  v_run3 := (v_res ->> 'run_id')::uuid;
  nchk := nchk + 1;
  IF v_res ->> 'status' IS DISTINCT FROM 'applied' OR v_run3 IS NULL THEN
    fails := array_append(fails, format('rollback to the first run did not apply: %s', left(v_r, 300)));
  END IF;
  SELECT kind, rollback_of, base_hash, bundle_hash INTO v_rec FROM brain_sync_runs WHERE id = v_run3;
  nchk := nchk + 1;
  IF v_rec.kind IS DISTINCT FROM 'rollback' OR v_rec.rollback_of IS DISTINCT FROM v_run1
     OR v_rec.base_hash IS DISTINCT FROM v_h2 OR v_rec.bundle_hash IS DISTINCT FROM v_h1 THEN
    fails := array_append(fails, format('rollback run row is wrong: %s', row_to_json(v_rec)));
  END IF;
  SELECT applied_hash INTO v_r FROM brain_sync_state WHERE account_id = a_acct;
  nchk := nchk + 1;
  IF v_r IS DISTINCT FROM v_h1 THEN
    fails := array_append(fails, 'rollback did not put the first bundle hash back');
  END IF;
  SELECT system_prompt INTO v_r FROM ai_configs WHERE account_id = a_acct;
  nchk := nchk + 1;
  IF v_r IS DISTINCT FROM 'Brain prompt v1' THEN
    fails := array_append(fails, format('rollback: system_prompt is %s', v_r));
  END IF;
  -- KB-004 was retired by the second apply; bundle 1 lists it as a draft.
  SELECT status, managed_by INTO v_rec FROM kb_entries WHERE account_id = a_acct AND ref = 'KB-004';
  nchk := nchk + 1;
  IF v_rec.status IS DISTINCT FROM 'draft' OR v_rec.managed_by IS DISTINCT FROM 'brain' THEN
    fails := array_append(fails, format('retired-ref check: a brain-retired answer (KB-004) listed again as draft should come back as a brain-managed draft, is %s/%s',
      v_rec.status, v_rec.managed_by));
  END IF;
  UPDATE brain_sync_runs SET created_at = '2026-01-03 00:00:00+00' WHERE id = v_run3;

  -- ---------- test runs and results ----------
  INSERT INTO brain_test_runs (account_id, status, tests, total, bundle_hash, created_at)
  VALUES (a_acct, 'done', '[]', 0, v_h1, '2025-12-01 00:00:00+00');
  INSERT INTO brain_test_runs (account_id, created_by, status, tests, total, hard_total, bundle_hash)
  VALUES (a_acct, u_admin, 'queued', '[]', 1, 1, v_h1) RETURNING id INTO v_tr1;
  nchk := nchk + 1;
  BEGIN
    INSERT INTO brain_test_runs (account_id, status, tests, total) VALUES (a_acct, 'running', '[]', 0);
    fails := array_append(fails, 'a second active (queued/running) test run was accepted for one account');
    RAISE EXCEPTION USING ERRCODE = 'ZT385';
  EXCEPTION WHEN unique_violation THEN NULL;
            WHEN SQLSTATE 'ZT385' THEN NULL;
  END;
  INSERT INTO brain_test_results (run_id, account_id, test_id, severity, client_message, expected_handoff, verdict)
  VALUES (v_tr1, a_acct, 'T001', 'hard', 'Hello', false, 'pass');
  nchk := nchk + 1;
  BEGIN
    INSERT INTO brain_test_results (run_id, account_id, test_id, severity, client_message, expected_handoff, verdict)
    VALUES (v_tr1, a_acct, 'T001', 'quality', 'Hello again', false, 'fail');
    fails := array_append(fails, 'two results for one test in one run were accepted');
    RAISE EXCEPTION USING ERRCODE = 'ZT385';
  EXCEPTION WHEN unique_violation THEN NULL;
            WHEN SQLSTATE 'ZT385' THEN NULL;
  END;

  -- ---------- snapshot ----------
  v_res := pg_temp.bs_json(pg_temp.bs_try(u_admin,
    format('select public.brain_sync_snapshot(%L::uuid)::text', a_acct)));
  nchk := nchk + 1;
  IF (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(v_res) k)
       IS DISTINCT FROM ARRAY['answers', 'applied', 'bot', 'managed_docs', 'partner_banks', 'runs', 'tests'] THEN
    fails := array_append(fails, format('snapshot keys are wrong: %s',
      (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(v_res) k)));
  END IF;
  nchk := nchk + 1;
  IF jsonb_array_length(v_res -> 'runs') IS DISTINCT FROM 3
     OR (SELECT count(*) FROM jsonb_array_elements(v_res -> 'runs') x WHERE (x ->> 'current')::boolean) <> 1
     OR (SELECT x ->> 'id' FROM jsonb_array_elements(v_res -> 'runs') x WHERE (x ->> 'current')::boolean)
          IS DISTINCT FROM v_run3::text
     OR v_res #>> '{runs,0,id}' IS DISTINCT FROM v_run3::text THEN
    fails := array_append(fails, format('snapshot runs: expected 3, newest first, only the rollback run current: %s',
      left((v_res -> 'runs')::text, 400)));
  END IF;
  nchk := nchk + 1;
  IF v_res #>> '{applied,hash}' IS DISTINCT FROM v_h1 OR v_res #>> '{applied,commit}' IS DISTINCT FROM 'c1'
     OR v_res #>> '{applied,by_name}' IS DISTINCT FROM 'VBS Admin'
     OR v_res #> '{applied,managed}' IS DISTINCT FROM v_all_bot || '["partner_banks","knowledge","answers","tests"]'::jsonb
     OR v_res #>> '{bot,system_prompt}' IS DISTINCT FROM 'Brain prompt v1'
     OR v_res -> 'partner_banks' IS DISTINCT FROM '["ENBD","ADCB"]'::jsonb
     OR jsonb_array_length(v_res -> 'managed_docs') IS DISTINCT FROM 2 THEN
    fails := array_append(fails, format('snapshot applied/bot/banks/docs are wrong: applied %s, banks %s',
      v_res -> 'applied', v_res -> 'partner_banks'));
  END IF;
  nchk := nchk + 1;
  IF NOT coalesce(v_res -> 'answers' @> '[{"ref":"MAN-001","managed_by":null},{"ref":"KB-001","managed_by":"brain"}]'::jsonb, false)
     OR jsonb_array_length(v_res -> 'answers') IS DISTINCT FROM 5 THEN
    fails := array_append(fails, format('snapshot answers should list all 5 kb_entries with managed_by: %s',
      left((v_res -> 'answers')::text, 300)));
  END IF;
  nchk := nchk + 1;
  IF v_res #>> '{tests,id}' IS DISTINCT FROM v_tr1::text OR v_res #> '{tests,done}' IS DISTINCT FROM '1'::jsonb THEN
    fails := array_append(fails, format('snapshot tests: expected the newest run with done = 1: %s', v_res -> 'tests'));
  END IF;

  -- ---------- who reads the rows ----------
  FOR v_tbl IN
    SELECT * FROM (VALUES ('brain_sync_state', 1), ('brain_sync_runs', 3),
                          ('brain_test_runs', 2), ('brain_test_results', 1)) AS t(tbl, want)
  LOOP
    v_r := pg_temp.bs_try(u_admin, format('select count(*) from public.%I where account_id = %L', v_tbl.tbl, a_acct));
    nchk := nchk + 1;
    IF v_r IS DISTINCT FROM v_tbl.want::text THEN
      fails := array_append(fails, format('the admin reads %s of %s rows in %s', v_r, v_tbl.want, v_tbl.tbl));
    END IF;
    FOR v_rec IN SELECT * FROM (VALUES (u_agent, 'an agent'), (u_owner2, 'another workspace''s owner')) AS t(uid, label) LOOP
      v_r := pg_temp.bs_try(v_rec.uid, format('select count(*) from public.%I where account_id = %L', v_tbl.tbl, a_acct));
      nchk := nchk + 1;
      IF v_r IS DISTINCT FROM '0' THEN
        fails := array_append(fails, format('%s reads %s rows of %s', v_rec.label, v_r, v_tbl.tbl));
      END IF;
    END LOOP;
  END LOOP;
  v_r := pg_temp.bs_try(u_admin, format('update public.brain_sync_state set applied_hash = null where account_id = %L', a_acct));
  nchk := nchk + 1;
  IF v_r NOT LIKE 'ERROR 42501%' THEN
    fails := array_append(fails, format('an admin wrote brain_sync_state directly: %s', v_r));
  END IF;

  -- ---------- another workspace: no ai_configs, retention ----------
  v_r := pg_temp.bs_apply(u_owner2, b_acct, NULL, v_h3, 'c3',
    '{"format":"taamul-brain-crm-bundle","version":1,"bot":{}}', 'apply', NULL);
  nchk := nchk + 1;
  IF v_r NOT LIKE 'ERROR P0001%brain_no_ai_config%' THEN
    fails := array_append(fails, format('a bot section with no ai_configs row: expected P0001 brain_no_ai_config, got %s', left(v_r, 200)));
  END IF;
  SELECT count(*) INTO v_cnt FROM brain_sync_runs WHERE account_id = b_acct;
  nchk := nchk + 1;
  IF v_cnt <> 0 THEN
    fails := array_append(fails, format('a refused apply left %s runs', v_cnt));
  END IF;

  INSERT INTO brain_sync_runs (account_id, kind, status, bundle_hash, created_at)
  SELECT b_acct, 'apply', 'applied', encode(sha256(('vbs384 old ' || g)::bytea), 'hex'),
         '2020-01-01 00:00:00+00'::timestamptz + g * interval '1 minute'
    FROM generate_series(1, 55) g;
  v_r := pg_temp.bs_apply(u_owner2, b_acct, NULL, v_h3, 'c3',
    '{"format":"taamul-brain-crm-bundle","version":1,"partner_banks":["FAB"]}', 'apply', NULL);
  v_res := pg_temp.bs_json(v_r);
  v_runb := (v_res ->> 'run_id')::uuid;
  nchk := nchk + 1;
  IF v_res ->> 'status' IS DISTINCT FROM 'applied' OR v_runb IS NULL
     OR v_res #> '{summary,bot_changed}' IS DISTINCT FROM '[]'::jsonb THEN
    fails := array_append(fails, format('a bundle with no bot key and no ai_configs row did not apply: %s', left(v_r, 300)));
  END IF;
  SELECT partner_banks INTO v_j FROM ts_account_settings WHERE account_id = b_acct;
  nchk := nchk + 1;
  IF v_j IS DISTINCT FROM '{"codes":["FAB"],"custom":[]}'::jsonb THEN
    fails := array_append(fails, format('partner banks of the second workspace: %s', v_j));
  END IF;
  SELECT managed INTO v_j FROM brain_sync_state WHERE account_id = b_acct;
  nchk := nchk + 1;
  IF v_j IS DISTINCT FROM '["partner_banks"]'::jsonb THEN
    fails := array_append(fails, format('managed for a banks-only bundle: %s', v_j));
  END IF;
  SELECT count(*) INTO v_cnt FROM brain_sync_runs WHERE account_id = b_acct;
  nchk := nchk + 1;
  IF v_cnt <> 50 OR NOT EXISTS (SELECT 1 FROM brain_sync_runs WHERE id = v_runb)
     OR EXISTS (SELECT 1 FROM brain_sync_runs WHERE account_id = b_acct
                   AND created_at <= '2020-01-01 00:06:00+00') THEN
    fails := array_append(fails, format('retention: expected the newest 50 runs (incl. the new one), found %s', v_cnt));
  END IF;
  SELECT count(*) INTO v_cnt FROM brain_sync_runs WHERE account_id = a_acct;
  nchk := nchk + 1;
  IF v_cnt <> 3 THEN
    fails := array_append(fails, format('retention in one workspace pruned another''s runs (%s left)', v_cnt));
  END IF;
  v_res := pg_temp.bs_json(pg_temp.bs_try(u_owner2,
    format('select public.brain_sync_snapshot(%L::uuid)::text', b_acct)));
  nchk := nchk + 1;
  IF v_res IS NULL OR v_res -> 'bot' IS DISTINCT FROM 'null'::jsonb THEN
    fails := array_append(fails, format('snapshot without an ai_configs row: bot should be null: %s', v_res -> 'bot'));
  END IF;

  -- ---------- review fixes: answers refs, a fourth bundle, repair ----------
  -- State here: workspace a has bundle 1 applied (the rollback, run 3).
  FOR v_rec IN
    SELECT * FROM (VALUES
      (v_b1 || jsonb_build_object('answers', (v_b1 -> 'answers') || jsonb_build_array(
         (v_b1 #> '{answers,1}') || '{"ref":"lrn-abc123"}')),
       'an answers ref in the CRM learner''s LRN- namespace'),
      (v_b1 || jsonb_build_object('answers', (v_b1 -> 'answers') || jsonb_build_array(
         (v_b1 #> '{answers,1}') || '{"ref":" kb-001 "}')),
       'an answers ref listed twice (case and spaces aside)')
    ) AS t(bundle, label)
  LOOP
    v_r := pg_temp.bs_apply(u_admin, a_acct, v_h1, v_h4, 'c4', v_rec.bundle, 'apply', NULL);
    nchk := nchk + 1;
    IF v_r NOT LIKE 'ERROR 22023%' THEN
      fails := array_append(fails, format('%s: expected 22023, got %s', v_rec.label, left(v_r, 200)));
    END IF;
  END LOOP;

  -- Bundle 4: bundle 1 plus a [TO CONFIRM] answer marked approved and
  -- the CRM-made MAN-001 with the brain's text.
  v_b4 := v_b1 || jsonb_build_object('answers', (v_b1 -> 'answers') || jsonb_build_array(
    jsonb_build_object('ref', 'KB-005', 'audience', 'prospective_client', 'category', 'salary',
      'question', 'Is there a minimum salary?', 'answer_en', '[TO CONFIRM] AED 5,000', 'answer_ar', NULL,
      'handoff_after', false, 'status', 'approved', 'source', NULL, 'notes', NULL),
    jsonb_build_object('ref', 'MAN-001', 'audience', 'existing_client', 'category', 'misc',
      'question', 'A manual question?', 'answer_en', 'The brain''s answer', 'answer_ar', NULL,
      'handoff_after', false, 'status', 'draft', 'source', NULL, 'notes', NULL)));
  v_r := pg_temp.bs_apply(u_admin, a_acct, v_h1, v_h4, 'c4', v_b4, 'apply', NULL);
  v_res := pg_temp.bs_json(v_r);
  v_run4 := (v_res ->> 'run_id')::uuid;
  nchk := nchk + 1;
  IF v_res ->> 'status' IS DISTINCT FROM 'applied' OR v_run4 IS NULL THEN
    fails := array_append(fails, format('bundle 4 did not apply: %s', left(v_r, 300)));
  END IF;
  SELECT status, managed_by INTO v_rec FROM kb_entries WHERE account_id = a_acct AND ref = 'KB-005';
  nchk := nchk + 1;
  IF v_rec.status IS DISTINCT FROM 'to_confirm' OR v_rec.managed_by IS DISTINCT FROM 'brain' THEN
    fails := array_append(fails, format('a [TO CONFIRM] answer sent as approved should land as a brain-managed to_confirm, is %s/%s',
      v_rec.status, v_rec.managed_by));
  END IF;
  SELECT status, managed_by, answer_en INTO v_rec FROM kb_entries WHERE account_id = a_acct AND ref = 'MAN-001';
  nchk := nchk + 1;
  IF v_rec.managed_by IS DISTINCT FROM 'brain' OR v_rec.answer_en IS DISTINCT FROM 'The brain''s answer'
     OR v_rec.status IS DISTINCT FROM 'draft' THEN
    fails := array_append(fails, format('a CRM-made answer the bundle lists should become brain-managed with the brain''s text: %s',
      row_to_json(v_rec)));
  END IF;

  -- The workspace drifts: an admin deletes a managed document and edits the prompt.
  v_r := pg_temp.bs_try(u_admin, format(
    'delete from ai_knowledge_documents where account_id = %L and managed_by = ''brain'' and source_key = ''rates''', a_acct));
  nchk := nchk + 1;
  IF v_r <> '1' THEN
    fails := array_append(fails, format('fixture: the admin could not delete the rates document: %s', v_r));
  END IF;
  -- ai_configs has no client UPDATE grant (Settings writes it server-side).
  UPDATE ai_configs SET system_prompt = 'hand edit' WHERE account_id = a_acct;

  v_r := pg_temp.bs_apply(u_admin, a_acct, v_h4, v_h4, 'c4', v_b4, 'apply', NULL);
  nchk := nchk + 1;
  IF pg_temp.bs_json(v_r) IS DISTINCT FROM '{"status":"no_change"}'::jsonb THEN
    fails := array_append(fails, format('re-applying the applied bundle without p_force: expected no_change, got %s', left(v_r, 200)));
  END IF;
  SELECT system_prompt INTO v_r FROM ai_configs WHERE account_id = a_acct;
  nchk := nchk + 1;
  IF v_r IS DISTINCT FROM 'hand edit' THEN
    fails := array_append(fails, format('no_change wrote the prompt (%s)', v_r));
  END IF;
  v_r := pg_temp.bs_force(u_admin, a_acct, NULL, v_h4, 'c4', v_b4, 'apply', NULL);
  nchk := nchk + 1;
  IF v_r NOT LIKE 'ERROR 40001%brain_stale%' THEN
    fails := array_append(fails, format('p_force on a stale base: expected 40001 brain_stale, got %s', left(v_r, 200)));
  END IF;
  v_r := pg_temp.bs_force(u_admin, a_acct, v_h4, v_h4, 'c4', v_b4, 'rollback', v_run4);
  nchk := nchk + 1;
  IF v_r NOT LIKE 'ERROR 22023%brain_bad_force%' THEN
    fails := array_append(fails, format('p_force with a rollback: expected 22023 brain_bad_force, got %s', left(v_r, 200)));
  END IF;

  v_r := pg_temp.bs_force(u_admin, a_acct, v_h4, v_h4, 'c4', v_b4, 'apply', NULL);
  v_res := pg_temp.bs_json(v_r);
  v_run5 := (v_res ->> 'run_id')::uuid;
  nchk := nchk + 1;
  IF v_res ->> 'status' IS DISTINCT FROM 'applied' OR v_run5 IS NULL
     OR v_res #> '{summary,repair}' IS DISTINCT FROM 'true'::jsonb
     OR v_res #> '{summary,bot_changed}' IS DISTINCT FROM '["system_prompt"]'::jsonb
     OR v_res #> '{summary,knowledge,added}' IS DISTINCT FROM '1'::jsonb
     OR NOT coalesce(v_res #> '{reindex,inserted}' @> '[{"key":"rates"}]'::jsonb, false) THEN
    fails := array_append(fails, format('repair with p_force: expected applied, repair true, the prompt and rates back: %s', left(v_r, 400)));
  END IF;
  SELECT system_prompt INTO v_r FROM ai_configs WHERE account_id = a_acct;
  nchk := nchk + 1;
  IF v_r IS DISTINCT FROM 'Brain prompt v1' THEN
    fails := array_append(fails, format('repair did not restore the prompt (%s)', v_r));
  END IF;
  nchk := nchk + 1;
  IF NOT EXISTS (SELECT 1 FROM ai_knowledge_documents d
                  WHERE d.account_id = a_acct AND d.managed_by = 'brain' AND d.source_key = 'rates'
                    AND d.content = 'Rates v1') THEN
    fails := array_append(fails, 'repair did not restore the deleted rates document');
  END IF;
  SELECT kind, base_hash, bundle_hash, summary INTO v_rec FROM brain_sync_runs WHERE id = v_run5;
  nchk := nchk + 1;
  IF v_rec.kind IS DISTINCT FROM 'apply' OR v_rec.base_hash IS DISTINCT FROM v_h4
     OR v_rec.bundle_hash IS DISTINCT FROM v_h4 OR v_rec.summary -> 'repair' IS DISTINCT FROM 'true'::jsonb THEN
    fails := array_append(fails, format('repair run row is wrong: %s', left(row_to_json(v_rec)::text, 300)));
  END IF;
  SELECT applied_hash INTO v_r FROM brain_sync_state WHERE account_id = a_acct;
  nchk := nchk + 1;
  IF v_r IS DISTINCT FROM v_h4 THEN
    fails := array_append(fails, 'repair changed the applied hash');
  END IF;

  -- A brain document edited by hand in the CRM (the knowledge edit route
  -- changes title/content, never source_hash) is drift too.
  UPDATE ai_knowledge_documents SET title = 'Rates (hand)', content = 'Rates by hand'
   WHERE account_id = a_acct AND managed_by = 'brain' AND source_key = 'rates';
  v_res := pg_temp.bs_json(pg_temp.bs_try(u_admin,
    format('select public.brain_sync_snapshot(%L::uuid)::text', a_acct)));
  nchk := nchk + 1;
  IF (SELECT x ->> 'source_hash' FROM jsonb_array_elements(v_res -> 'managed_docs') x
       WHERE x ->> 'source_key' = 'rates') IS NOT DISTINCT FROM md5('Rates' || E'\n' || 'Rates v1') THEN
    fails := array_append(fails, 'hand edit: the snapshot still gives the hand-edited rates document the bundle''s hash');
  END IF;
  nchk := nchk + 1;
  IF (SELECT x ->> 'source_hash' FROM jsonb_array_elements(v_res -> 'managed_docs') x
       WHERE x ->> 'source_key' = 'docs-needed') IS DISTINCT FROM md5('Documents' || E'\n' || 'Passport') THEN
    fails := array_append(fails, 'hand edit: the snapshot hash of the untouched docs-needed document is not the bundle''s');
  END IF;
  v_r := pg_temp.bs_apply(u_admin, a_acct, v_h4, v_h4, 'c4', v_b4, 'apply', NULL);
  nchk := nchk + 1;
  IF pg_temp.bs_json(v_r) IS DISTINCT FROM '{"status":"no_change"}'::jsonb THEN
    fails := array_append(fails, format('hand edit: re-applying without p_force: expected no_change, got %s', left(v_r, 200)));
  END IF;
  v_r := pg_temp.bs_force(u_admin, a_acct, v_h4, v_h4, 'c4', v_b4, 'apply', NULL);
  v_res := pg_temp.bs_json(v_r);
  nchk := nchk + 1;
  IF v_res ->> 'status' IS DISTINCT FROM 'applied'
     OR v_res #> '{summary,knowledge}' IS DISTINCT FROM '{"added":0,"changed":1,"removed":0,"unchanged":1}'::jsonb
     OR NOT coalesce(v_res #> '{reindex,updated}' @> '[{"key":"rates"}]'::jsonb, false)
     OR coalesce(v_res #> '{reindex,updated}' @> '[{"key":"docs-needed"}]'::jsonb, true) THEN
    fails := array_append(fails, format('hand edit: p_force should list only rates as updated: %s', left(v_r, 400)));
  END IF;
  SELECT title, content INTO v_rec FROM ai_knowledge_documents
   WHERE account_id = a_acct AND managed_by = 'brain' AND source_key = 'rates';
  nchk := nchk + 1;
  IF v_rec.title IS DISTINCT FROM 'Rates' OR v_rec.content IS DISTINCT FROM 'Rates v1' THEN
    fails := array_append(fails, format('hand edit: p_force did not restore the rates document: %s', row_to_json(v_rec)));
  END IF;

  -- service_role updates summary (summary.index), never the bundle.
  v_cnt := -1;
  BEGIN
    SET LOCAL ROLE service_role;
    UPDATE brain_sync_runs SET summary = summary || '{"index":{"ok":1}}'::jsonb WHERE id = v_run5;
    GET DIAGNOSTICS v_cnt = ROW_COUNT;
    RESET ROLE;
  EXCEPTION WHEN OTHERS THEN
    RESET ROLE;
    v_r := SQLSTATE || ': ' || SQLERRM;
  END;
  nchk := nchk + 1;
  IF v_cnt <> 1 THEN
    fails := array_append(fails, format('service_role could not UPDATE brain_sync_runs.summary (%s rows, %s)', v_cnt, v_r));
  END IF;
  SELECT summary -> 'index' INTO v_j FROM brain_sync_runs WHERE id = v_run5;
  nchk := nchk + 1;
  IF v_j IS DISTINCT FROM '{"ok":1}'::jsonb THEN
    fails := array_append(fails, format('service_role summary update did not land: %s', v_j));
  END IF;
  nchk := nchk + 1;
  BEGIN
    SET LOCAL ROLE service_role;
    UPDATE brain_sync_runs SET bundle = '{}'::jsonb WHERE id = v_run5;
    RESET ROLE;
    fails := array_append(fails, 'service_role could UPDATE brain_sync_runs.bundle');
  EXCEPTION WHEN insufficient_privilege THEN
    RESET ROLE;
  END;

  -- A result must belong to its run's workspace.
  nchk := nchk + 1;
  BEGIN
    INSERT INTO brain_test_results (run_id, account_id, test_id, severity, client_message, expected_handoff, verdict)
    VALUES (v_tr1, b_acct, 'T-OTHER', 'hard', 'Hello', false, 'pass');
    fails := array_append(fails, 'a test result whose account differs from its run''s was accepted');
    RAISE EXCEPTION USING ERRCODE = 'ZT385';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
            WHEN SQLSTATE 'ZT385' THEN NULL;
  END;

  -- ---------- 396: bot.escalation_message ----------
  -- The settings screen reads ai_configs through RLS, and 329 grants it
  -- column by column: the new column must be readable, the keys not.
  IF NOT has_column_privilege('authenticated', 'public.ai_configs', 'escalation_message', 'SELECT') THEN
    RAISE EXCEPTION '396: authenticated cannot read ai_configs.escalation_message';
  END IF;
  IF has_column_privilege('authenticated', 'public.ai_configs', 'api_key', 'SELECT') THEN
    RAISE EXCEPTION '396: authenticated can read ai_configs.api_key';
  END IF;
  -- Applied hash is v_h4 here (a repair keeps it). Each write is read
  -- back in its own statement.
  DECLARE
    v_h5 TEXT := encode(sha256('vbs396 bundle 5'::bytea), 'hex');
    v_h6 TEXT := encode(sha256('vbs396 bundle 6'::bytea), 'hex');
    v_h7 TEXT := encode(sha256('vbs396 bundle 7'::bytea), 'hex');
    v_hand TEXT;
  BEGIN
    UPDATE ai_configs SET escalation_message = 'vbs396 hand set' WHERE account_id = a_acct;
    SELECT handoff_message INTO v_hand FROM ai_configs WHERE account_id = a_acct;
    v_r := pg_temp.bs_apply(u_admin, a_acct, v_h4, v_h5, 'c5',
      '{"format":"taamul-brain-crm-bundle","version":1,"bot":{"escalation_message":"vbs396 brain apology"}}'::jsonb,
      'apply', NULL);
    v_res := pg_temp.bs_json(v_r);
    nchk := nchk + 1;
    IF v_res ->> 'status' IS DISTINCT FROM 'applied'
       OR v_res #> '{summary,bot_changed}' IS DISTINCT FROM '["escalation_message"]'::jsonb THEN
      fails := array_append(fails, format('396: applying bot.escalation_message: %s', left(v_r, 300)));
    END IF;
    SELECT escalation_message, handoff_message INTO v_rec FROM ai_configs WHERE account_id = a_acct;
    nchk := nchk + 1;
    IF v_rec.escalation_message IS DISTINCT FROM 'vbs396 brain apology'
       OR v_rec.handoff_message IS DISTINCT FROM v_hand THEN
      fails := array_append(fails, format('396: the apply did not write escalation_message alone: %s', row_to_json(v_rec)));
    END IF;
    SELECT r.previous, s.managed INTO v_rec
      FROM brain_sync_runs r JOIN brain_sync_state s ON s.account_id = r.account_id
     WHERE r.account_id = a_acct AND r.bundle_hash = v_h5;
    nchk := nchk + 1;
    IF v_rec.previous IS DISTINCT FROM '{"bot":{"escalation_message":"vbs396 hand set"}}'::jsonb
       OR v_rec.managed IS DISTINCT FROM '["escalation_message"]'::jsonb THEN
      fails := array_append(fails, format('396: run previous / managed sections: %s', row_to_json(v_rec)));
    END IF;
    v_res := pg_temp.bs_json(pg_temp.bs_try(u_admin,
      format('select public.brain_sync_snapshot(%L::uuid)::text', a_acct)));
    nchk := nchk + 1;
    IF v_res #>> '{bot,escalation_message}' IS DISTINCT FROM 'vbs396 brain apology' THEN
      fails := array_append(fails, format('396: snapshot bot: %s', left((v_res -> 'bot')::text, 300)));
    END IF;
    -- A bundle without the key leaves the column as it is.
    v_r := pg_temp.bs_apply(u_admin, a_acct, v_h5, v_h6, 'c6',
      '{"format":"taamul-brain-crm-bundle","version":1,"bot":{"handoff_message":"vbs396 hand-off"}}'::jsonb,
      'apply', NULL);
    nchk := nchk + 1;
    IF pg_temp.bs_json(v_r) ->> 'status' IS DISTINCT FROM 'applied' THEN
      fails := array_append(fails, format('396: applying a bundle without the key: %s', left(v_r, 300)));
    END IF;
    SELECT escalation_message, handoff_message INTO v_rec FROM ai_configs WHERE account_id = a_acct;
    nchk := nchk + 1;
    IF v_rec.escalation_message IS DISTINCT FROM 'vbs396 brain apology'
       OR v_rec.handoff_message IS DISTINCT FROM 'vbs396 hand-off' THEN
      fails := array_append(fails, format('396: a bundle without the key changed escalation_message: %s', row_to_json(v_rec)));
    END IF;
    -- A non-string is refused, and nothing is written.
    v_r := pg_temp.bs_apply(u_admin, a_acct, v_h6, v_h7, 'c7',
      '{"format":"taamul-brain-crm-bundle","version":1,"bot":{"escalation_message":5}}'::jsonb,
      'apply', NULL);
    nchk := nchk + 1;
    IF v_r NOT LIKE 'ERROR 22023:%' THEN
      fails := array_append(fails, format('396: a non-string escalation_message: expected 22023, got %s', left(v_r, 200)));
    END IF;
    SELECT escalation_message INTO v_r FROM ai_configs WHERE account_id = a_acct;
    nchk := nchk + 1;
    IF v_r IS DISTINCT FROM 'vbs396 brain apology' THEN
      fails := array_append(fails, format('396: a refused bundle changed escalation_message: %s', v_r));
    END IF;
  END;

  -- ---------- ai_usage_log mode ----------
  nchk := nchk + 1;
  BEGIN
    INSERT INTO ai_usage_log (account_id, mode, provider, model)
    VALUES (a_acct, 'brain_test', 'anthropic', 'vbs384-model');
  EXCEPTION WHEN check_violation THEN
    fails := array_append(fails, 'ai_usage_log refused mode brain_test');
  END;
  nchk := nchk + 1;
  BEGIN
    INSERT INTO ai_usage_log (account_id, mode, provider, model)
    VALUES (a_acct, 'vbs384_bogus', 'anthropic', 'vbs384-model');
    fails := array_append(fails, 'ai_usage_log accepted an unknown mode');
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Undo every fixture; `fails` and `nchk` survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZT384', MESSAGE = 'verify-brain-sync rollback';
  EXCEPTION WHEN SQLSTATE 'ZT384' THEN
    NULL;
  END;

  IF array_length(fails, 1) > 0 THEN
    RAISE EXCEPTION 'brain sync verification: % of % checks failed: %',
      array_length(fails, 1), nchk, array_to_string(fails, ' | ');
  END IF;
  RAISE NOTICE 'brain sync verification passed (% checks)', nchk;
END
$verify$;
