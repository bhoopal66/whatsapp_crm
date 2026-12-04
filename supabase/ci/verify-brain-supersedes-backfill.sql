-- Behavioural regression suite for the superseded-items backfill
-- (migration 393, on 392, 194, 195 and 126).
--
-- Items stored before 392 have no slot. brain_backfill_subjects() gives
-- stage moves stage:<case> at the time at the end of their source id
-- (else created_at) and pin versions pin:<bank>:<kind> at the pin's
-- created_at. This asserts, through the real functions: out-of-order
-- stage moves (one stage name holding ':') get their parsed times and the
-- older two read as replaced by the newest; ids without a valid time fall
-- back to created_at; two pin versions plus a cleared one (the first in
-- two chunks) get the pin's slot and times, the cleared one replacing the
-- rest; items that are not theirs to touch stay as they were (a pin id
-- that matches no pin, a pin of another bank, a timeline id of another
-- case, a forgotten item, an item that already has a subject); the pages
-- of the updated items are dirty; a second call updates nothing; and no
-- client role may execute it.
--
-- ONE statement on purpose: `supabase db query --file` sends the file
-- as a single prepared statement and rejects several. The CLI drops
-- NOTICE output, so failing assertions are named in the final
-- exception. The fixtures are rolled back on success too: the checks
-- run inside a block that ends by raising a sentinel, which undoes
-- every write while the collected results (plpgsql variables) survive.

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000387001';
  u_agent UUID := '00000000-0000-4000-8000-000000387002';
  a_acct  UUID;
  c1 UUID; c2 UUID; c3 UUID;
  k1 UUID;  -- (a) three stage moves
  k2 UUID;  -- (b) ids without a valid time
  k3 UUID;  -- (d) untouched timeline items
  ws UUID;
  t1 TIMESTAMPTZ := '2026-01-01 10:00:00.000+00';
  t2 TIMESTAMPTZ := '2026-01-02 11:30:15.250+00';
  t3 TIMESTAMPTZ := '2026-01-03 09:05:00.999+00';
  tx TIMESTAMPTZ := '2026-05-05 05:05:00+00';
  pin1 BIGINT; pin2 BIGINT; pin3 BIGINT;
  s1 UUID; s2 UUID; s3 UUID;      -- (a) stage moves at t1, t2, t3
  b1 UUID; b2 UUID;               -- (b) no time / impossible time
  p1a UUID; p1b UUID; p2 UUID; p3 UUID;  -- (c) pin v1 (two chunks), v2, cleared
  d_nopin UUID; d_bank UUID; d_case UUID; d_forgot UUID; d_subj UUID;  -- (d)
  d_zero UUID; d_markold UUID; d_target UUID;  -- (d) leading zero; (g) mark target
  v_n      INT;
  v_m      INT;
  v_b      BOOLEAN;
  v_t      TEXT;
  v_key    TEXT;
  v_at     TIMESTAMPTZ;
  fn       TEXT;
  n        INT := 0;
  failed   TEXT[] := '{}';
BEGIN
  BEGIN
  IF to_regprocedure('public.brain_backfill_subjects()') IS NULL THEN
    RAISE EXCEPTION 'verify-brain-supersedes-backfill: brain_backfill_subjects() does not exist (apply 393)';
  END IF;

  -- ---------- fixture ----------
  -- The auth.users trigger provisions each person an account of their
  -- own; the agent moves into the owner's.
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'bsbf-owner@example.invalid'),
    (u_agent, 'bsbf-agent@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT id INTO a_acct FROM accounts WHERE owner_user_id = u_owner;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  INSERT INTO case_banks (account_id, code, name)
  VALUES (a_acct, 'ADCB', 'ADCB'), (a_acct, 'FAB', 'FAB') ON CONFLICT DO NOTHING;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id = u_agent;

  -- One customer per case: case_open_lead may hand back the open case of the same one.
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500387001', 'BSBF 1') RETURNING id INTO c1;
  k1 := case_open_lead(u_agent, a_acct, c1, 'ADCB', 'Loan', u_agent, 1000);
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500387002', 'BSBF 2') RETURNING id INTO c2;
  k2 := case_open_lead(u_agent, a_acct, c2, 'ADCB', 'Loan', u_agent, 1000);
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500387003', 'BSBF 3') RETURNING id INTO c3;
  k3 := case_open_lead(u_agent, a_acct, c3, 'ADCB', 'Loan', u_agent, 1000);
  IF k1 IS NULL OR k2 IS NULL OR k3 IS NULL OR k1 = k2 OR k2 = k3 OR k1 = k3 THEN
    RAISE EXCEPTION 'fixture: case_open_lead did not return three cases';
  END IF;
  v_b := case_settings_set_brain(u_owner, a_acct, true);

  ws := bank_ws_create(u_owner, a_acct, 'ADCB', NULL);
  pin1 := bank_ws_pin_set(ws, u_owner, 'product_rules', 'rate is seven', t1);
  pin2 := bank_ws_pin_set(ws, u_owner, 'product_rules', 'rate is eight', t2);
  pin3 := bank_ws_pin_set(ws, u_owner, 'product_rules', '', t3);
  IF ws IS NULL OR pin1 IS NULL OR pin2 IS NULL OR pin3 IS NULL THEN
    RAISE EXCEPTION 'fixture: bank workspace or pins not created';
  END IF;

  -- Pre-392 items: brain_item_upsert, no subject. (a) out of order t2, t1, t3.
  s2 := brain_item_upsert(a_acct, 'timeline', k1 || ':Docs: pending:' || to_char(t2 AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                          k1, NULL, NULL, 'Stage changed from lead to Docs: pending', false, NULL, NULL, 'system:stage');
  s1 := brain_item_upsert(a_acct, 'timeline', k1 || ':lead:' || to_char(t1 AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                          k1, NULL, NULL, 'Stage changed from none to lead', false, NULL, NULL, 'system:stage');
  s3 := brain_item_upsert(a_acct, 'timeline', k1 || ':approved:' || to_char(t3 AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                          k1, NULL, NULL, 'Stage changed from Docs: pending to approved', false, NULL, NULL, 'system:stage');
  -- (b) no time at the end; a time-shaped end that is no real time.
  b1 := brain_item_upsert(a_acct, 'timeline', k2 || ':lead:yesterday', k2, NULL, NULL,
                          'Stage changed from none to lead', false, NULL, NULL, 'system:stage');
  b2 := brain_item_upsert(a_acct, 'timeline', k2 || ':docs:2026-13-45T99:00:00.000Z', k2, NULL, NULL,
                          'Stage changed from lead to docs', false, NULL, NULL, 'system:stage');
  -- (c) v1 in two chunks (one source id), v2, and the cleared version.
  p1a := brain_item_upsert(a_acct, 'pinned', pin1::text, NULL, NULL, 'ADCB', 'product_rules: rate is', false, NULL, u_owner, NULL);
  p1b := brain_item_upsert(a_acct, 'pinned', pin1::text, NULL, NULL, 'ADCB', 'seven', false, NULL, u_owner, NULL);
  p2  := brain_item_upsert(a_acct, 'pinned', pin2::text, NULL, NULL, 'ADCB', 'product_rules: rate is eight', false, NULL, u_owner, NULL);
  p3  := brain_item_upsert(a_acct, 'pinned', pin3::text, NULL, NULL, 'ADCB', 'product_rules:', false, NULL, u_owner, NULL);
  -- (d) a pin id that matches no pin; a real pin under another bank; a
  -- timeline id of another case; a forgotten stage move; an item that
  -- already has a subject (and whose id would parse to another time).
  d_nopin := brain_item_upsert(a_acct, 'pinned', (pin3 + 1000)::text, NULL, NULL, 'ADCB', 'product_rules: ghost', false, NULL, u_owner, NULL);
  d_bank  := brain_item_upsert(a_acct, 'pinned', pin2::text, NULL, NULL, 'FAB', 'product_rules: fab rate is eight', false, NULL, u_owner, NULL);
  d_case  := brain_item_upsert(a_acct, 'timeline', k1 || ':lead:2026-02-01T00:00:00.000Z', k3, NULL, NULL,
                               'Stage changed from none to lead', false, NULL, NULL, 'system:stage');
  d_forgot := brain_item_upsert(a_acct, 'timeline', k3 || ':docs:2026-02-02T00:00:00.000Z', k3, NULL, NULL,
                                'Stage changed from lead to docs', false, NULL, NULL, 'system:stage');
  v_n := brain_item_forget(u_owner, NULL, a_acct, d_forgot, NULL, NULL, 'bsbf verify');
  d_subj := brain_item_upsert_subject(a_acct, 'timeline', k3 || ':approved:2026-02-03T00:00:00.000Z', k3, NULL, NULL,
                                      'Stage changed from docs to approved', false, NULL, NULL, 'system:stage',
                                      'stage:' || k3, tx);
  -- A pin id with a leading zero is not the pin of that number.
  d_zero := brain_item_upsert(a_acct, 'pinned', '0' || pin2::text, NULL, NULL, 'ADCB', 'product_rules: zero padded', false, NULL, u_owner, NULL);
  n := n + 1;
  SELECT count(*) INTO v_m FROM brain_items
   WHERE item_id IN (s1, s2, s3, b1, b2, p1a, p1b, p2, p3, d_nopin, d_bank, d_case, d_forgot, d_subj, d_zero);
  IF v_n <> 1 OR v_m <> 15 THEN
    failed := failed || format('fixture: %s of 15 items stored, forget returned %s', v_m, v_n);
  END IF;
  n := n + 1;
  SELECT count(*) INTO v_n FROM brain_items WHERE account_id = a_acct AND subject_key IS NOT NULL;
  SELECT count(*) INTO v_m FROM brain_pages WHERE account_id = a_acct;
  IF v_n <> 1 OR v_m <> 0 THEN
    failed := failed || format('before the backfill %s items have a subject (want 1), %s pages exist (want 0)', v_n, v_m);
  END IF;

  -- ---------- the backfill ----------
  -- Other files' committed fixtures may be counted too: at least ours.
  n := n + 1;
  v_n := brain_backfill_subjects();
  IF v_n < 9 THEN failed := failed || format('the backfill updated %s rows, want at least 9', v_n); END IF;
  SELECT count(*) INTO v_m FROM brain_items WHERE account_id = a_acct AND subject_key IS NOT NULL;
  IF v_m <> 10 THEN failed := failed || format('after the backfill %s items have a subject, want 10 (9 + 1)', v_m); END IF;

  -- ---------- (a) stage moves: parsed times, two replaced by the newest ----------
  n := n + 1;
  SELECT string_agg(format('%s=%s@%s', item_id, subject_key, subject_at), ', ') INTO v_t
    FROM brain_items WHERE item_id IN (s1, s2, s3);
  SELECT count(*) INTO v_n FROM brain_items
   WHERE subject_key = 'stage:' || k1
     AND ((item_id = s1 AND subject_at = t1) OR (item_id = s2 AND subject_at = t2) OR (item_id = s3 AND subject_at = t3));
  IF v_n <> 3 THEN failed := failed || format('(a) stage subjects wrong: %s', v_t); END IF;

  n := n + 1;
  SELECT string_agg(format('%s:%s/%s', x.item_id, x.replaced_at, x.replaced_by), ', ') INTO v_t
    FROM brain_items_replaced_state(a_acct, ARRAY[s1, s2, s3]) x;
  IF (SELECT count(*) FROM brain_items_replaced_state(a_acct, ARRAY[s1, s2, s3])) <> 2
     OR NOT EXISTS (SELECT 1 FROM brain_items_replaced_state(a_acct, ARRAY[s1]) x
                     WHERE x.replaced_at = t2 AND x.replaced_by = s3)
     OR NOT EXISTS (SELECT 1 FROM brain_items_replaced_state(a_acct, ARRAY[s2]) x
                     WHERE x.replaced_at = t3 AND x.replaced_by = s3) THEN
    failed := failed || format('(a) stage replaced state wrong: %s', v_t);
  END IF;

  -- ---------- (b) no valid time: created_at ----------
  n := n + 1;
  SELECT count(*) INTO v_n FROM brain_items
   WHERE item_id IN (b1, b2) AND subject_key = 'stage:' || k2 AND subject_at = created_at;
  IF v_n <> 2 THEN failed := failed || format('(b) %s of 2 time-less stage moves fell back to created_at', v_n); END IF;

  -- ---------- (c) pin versions: pin times, the cleared one replaces the rest ----------
  n := n + 1;
  SELECT string_agg(format('%s=%s@%s', item_id, subject_key, subject_at), ', ') INTO v_t
    FROM brain_items WHERE item_id IN (p1a, p1b, p2, p3);
  SELECT count(*) INTO v_n FROM brain_items
   WHERE subject_key = 'pin:ADCB:product_rules'
     AND ((item_id IN (p1a, p1b) AND subject_at = t1) OR (item_id = p2 AND subject_at = t2) OR (item_id = p3 AND subject_at = t3));
  IF v_n <> 4 THEN failed := failed || format('(c) pin subjects wrong: %s', v_t); END IF;

  n := n + 1;
  SELECT string_agg(format('%s:%s/%s', x.item_id, x.replaced_at, x.replaced_by), ', ') INTO v_t
    FROM brain_items_replaced_state(a_acct, ARRAY[p1a, p1b, p2, p3]) x;
  SELECT count(*) INTO v_n FROM brain_items_replaced_state(a_acct, ARRAY[p1a, p1b, p2, p3]) x
   WHERE x.replaced_by = p3
     AND ((x.item_id IN (p1a, p1b) AND x.replaced_at = t2) OR (x.item_id = p2 AND x.replaced_at = t3));
  IF v_n <> 3 OR (SELECT count(*) FROM brain_items_replaced_state(a_acct, ARRAY[p1a, p1b, p2, p3])) <> 3 THEN
    failed := failed || format('(c) pin replaced state wrong: %s', v_t);
  END IF;

  -- ---------- (d) left untouched ----------
  n := n + 1;
  SELECT string_agg(format('%s=%s@%s', item_id, subject_key, subject_at), ', ') INTO v_t
    FROM brain_items WHERE item_id IN (d_nopin, d_bank, d_case, d_forgot, d_zero) AND subject_key IS NOT NULL;
  IF v_t IS NOT NULL THEN failed := failed || format('(d) items that are not the backfill''s got a subject: %s', v_t); END IF;
  SELECT subject_key, subject_at INTO v_key, v_at FROM brain_items WHERE item_id = d_subj;
  IF v_key IS DISTINCT FROM 'stage:' || k3 OR v_at IS DISTINCT FROM tx THEN
    failed := failed || format('(d) an item that had a subject now has %s at %s', v_key, v_at);
  END IF;

  -- ---------- the updated items' pages are dirty ----------
  n := n + 1;
  SELECT string_agg(format('%s/%s', kind, key), ', ' ORDER BY kind, key) INTO v_t
    FROM brain_pages WHERE account_id = a_acct AND dirty AND deleted_at IS NULL;
  IF NOT EXISTS (SELECT 1 FROM brain_pages WHERE account_id = a_acct AND kind = 'case' AND key = k1::text AND dirty)
     OR NOT EXISTS (SELECT 1 FROM brain_pages WHERE account_id = a_acct AND kind = 'case' AND key = k2::text AND dirty)
     OR NOT EXISTS (SELECT 1 FROM brain_pages WHERE account_id = a_acct AND kind = 'bank' AND key = 'ADCB' AND dirty)
     OR EXISTS (SELECT 1 FROM brain_pages WHERE account_id = a_acct AND kind = 'case' AND key = k3::text)
     OR EXISTS (SELECT 1 FROM brain_pages WHERE account_id = a_acct AND kind = 'bank' AND key = 'FAB') THEN
    failed := failed || format('dirty pages wrong: %s', v_t);
  END IF;

  -- ---------- (e) a second call updates nothing ----------
  n := n + 1;
  v_n := brain_backfill_subjects();
  IF v_n <> 0 THEN failed := failed || format('(e) a second backfill updated %s rows', v_n); END IF;

  -- ---------- (g) an item a staff mark names as the replacement is skipped ----------
  -- (after (e), so this call can only update what is created here)
  n := n + 1;
  d_target := brain_item_upsert(a_acct, 'pinned', pin1::text, NULL, NULL, 'ADCB', 'product_rules: the newer word', false, NULL, u_owner, NULL);
  d_markold := brain_item_upsert_subject(a_acct, 'pinned', 'bsbf-markold', NULL, NULL, 'ADCB', 'bank_contacts: call the branch',
                                         false, NULL, u_owner, NULL, 'pin:ADCB:bank_contacts', tx);
  v_b := brain_item_mark_replaced(u_owner, a_acct, d_markold, d_target);
  v_n := brain_backfill_subjects();
  SELECT subject_key INTO v_key FROM brain_items WHERE item_id = d_target;
  IF v_b IS NOT TRUE OR v_n <> 0 OR v_key IS NOT NULL THEN
    failed := failed || format('(g) mark %s; backfill updated %s; the marked replacement got %s', v_b, v_n, v_key);
  END IF;

  -- ---------- (f) privileges ----------
  n := n + 1;
  FOREACH fn IN ARRAY ARRAY['public.brain_backfill_subjects()', 'public.brain_backfill_stage_time(text)'] LOOP
    IF has_function_privilege('anon', fn, 'EXECUTE')
       OR has_function_privilege('authenticated', fn, 'EXECUTE')
       OR has_function_privilege('service_role', fn, 'EXECUTE') THEN
      failed := failed || format('(f) a client role may execute %s', fn);
    END IF;
  END LOOP;

  RAISE EXCEPTION USING ERRCODE = 'ZT393', MESSAGE = 'verify-brain-supersedes-backfill rollback';
  EXCEPTION WHEN SQLSTATE 'ZT393' THEN
    NULL;  -- fixtures undone; results kept
  END;

  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'brain supersedes backfill verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'brain supersedes backfill verification: % checks passed', n;
END
$verify$;
