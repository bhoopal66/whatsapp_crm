-- Behavioural regression suite for superseded second brain items
-- (migration 387, on 194 and 195).
--
-- An item may state the current value of a slot (stage:<case>,
-- pin:<bank>:<kind>); a later item of the slot replaces it, worked out at
-- read time. Staff may also mark an item replaced, and undo that. This
-- asserts, through the real functions: slot replacement with out-of-order
-- inserts; forgetting the newest entry hands the slot back; search v2's
-- replaced state, its reader filter on replaced_by and its pull-in of the
-- current version, along a slot-then-mark chain too; brain_item_upsert_subject's
-- refusals and set-once subject; mark / unmark refusals (an undo of an item
-- the actor cannot read is ITEM_NOT_FOUND, marked or not), re-mark history
-- and who may undo; the per-reader mark state (brain_items_mark_state);
-- v2's hits being exactly v1's rows; and the privileges.
--
-- ONE statement on purpose: `supabase db query --file` sends the file
-- as a single prepared statement and rejects several. The CLI drops
-- NOTICE output, so failing assertions are named in the final
-- exception. The fixtures are rolled back on success too: the checks
-- run inside a block that ends by raising a sentinel, which undoes
-- every write while the collected results (plpgsql variables) survive.

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000386001';
  u_admin  UUID := '00000000-0000-4000-8000-000000386002';
  u_agent  UUID := '00000000-0000-4000-8000-000000386003';
  u_agent2 UUID := '00000000-0000-4000-8000-000000386004';
  u_viewer UUID := '00000000-0000-4000-8000-000000386005';
  u_out    UUID := '00000000-0000-4000-8000-000000386006';  -- another workspace
  a_acct   UUID;
  a_out    UUID;
  c1 UUID; c2 UUID; c3 UUID; c_out UUID;
  k1 UUID;  -- a lead case of a_acct, agent u_agent
  k2 UUID;  -- another lead case of a_acct
  k3 UUID;  -- a lead case of a_acct, agent u_agent2
  ck UUID;  -- a note on k3: u_agent2 reads it, not as its marker
  q1 UUID; q2 UUID; qn UUID;           -- chain: pin q1 -> q2 (slot), q2 marked -> note qn
  t1 TIMESTAMPTZ := '2026-01-01 10:00+00';
  t2 TIMESTAMPTZ := '2026-01-02 10:00+00';
  t3 TIMESTAMPTZ := '2026-01-03 10:00+00';
  s1 UUID; s2 UUID; s3 UUID;          -- stage slot entries at t1, t2, t3
  p1 UUID; p2 UUID;                    -- pin slot: agent's v1, agent2's v2
  n1 UUID; n2 UUID; n3 UUID; n_a2 UUID; -- notes for staff marks
  v_id     UUID;
  v_by     UUID;
  v_at     TIMESTAMPTZ;
  v_t      TEXT;
  v_n      INT;
  v_m      INT;
  v_k      INT;
  v_b      BOOLEAN;
  v_ids    UUID[];
  v_ids2   UUID[];
  fn       TEXT;
  r        TEXT;
  n        INT := 0;
  failed   TEXT[] := '{}';
BEGIN
  BEGIN
  -- Run a statement as the table owner: 'ok' / the value, or
  -- 'ERROR <sqlstate> <hint>: <message>'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.bsup_try(p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text; st text; h text; m text;
    BEGIN
      IF p_sql ILIKE 'select%' THEN
        EXECUTE p_sql INTO v;
      ELSE
        EXECUTE p_sql;
      END IF;
      RETURN coalesce(nullif(v, ''), 'ok');
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS st = RETURNED_SQLSTATE, h = PG_EXCEPTION_HINT,
                              m = MESSAGE_TEXT;
      RETURN format('ERROR %s %s: %s', st, coalesce(h, ''), m);
    END $body$
  $fn$;

  -- An upsert_subject call as SQL text (for refusals).
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.bsup_up(p_acct uuid, p_kind text, p_src text, p_case uuid, p_bank text,
      p_key text, p_at timestamptz)
    RETURNS text LANGUAGE sql AS $body$
      SELECT format('SELECT public.brain_item_upsert_subject(%L, %L, %L, %L, NULL, %L, %L, false, NULL, NULL, NULL, %L, %L)::text',
                    p_acct, p_kind, p_src, p_case, p_bank, 'a refused slot fact', p_key, p_at)
    $body$
  $fn$;

  -- ---------- fixture ----------
  -- The auth.users trigger provisions each person an account of their
  -- own; everyone but the owner and u_out moves into the owner's.
  INSERT INTO auth.users (id, email) VALUES
    (u_owner,  'bsup-owner@example.invalid'),
    (u_admin,  'bsup-admin@example.invalid'),
    (u_agent,  'bsup-agent@example.invalid'),
    (u_agent2, 'bsup-agent2@example.invalid'),
    (u_viewer, 'bsup-viewer@example.invalid'),
    (u_out,    'bsup-out@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT id INTO a_acct FROM accounts WHERE owner_user_id = u_owner;
  SELECT id INTO a_out FROM accounts WHERE owner_user_id = u_out;
  IF a_acct IS NULL OR a_out IS NULL OR a_acct = a_out THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision separate accounts';
  END IF;
  INSERT INTO case_banks (account_id, code, name)
  VALUES (a_acct, 'ADCB', 'ADCB'), (a_out, 'ADCB', 'ADCB') ON CONFLICT DO NOTHING;
  UPDATE profiles SET account_id = a_acct, account_role = 'admin' WHERE user_id = u_admin;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_agent, u_agent2);
  UPDATE profiles SET account_id = a_acct, account_role = 'viewer' WHERE user_id = u_viewer;

  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500386001', 'BSUP 1') RETURNING id INTO c1;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_out, u_out, '971500386002', 'BSUP 2') RETURNING id INTO c_out;
  k1 := case_open_lead(u_agent, a_acct, c1, 'ADCB', 'Loan', u_agent, 1000);
  -- Another customer: case_open_lead may hand back the open case of the same one.
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500386003', 'BSUP 3') RETURNING id INTO c2;
  k2 := case_open_lead(u_agent, a_acct, c2, 'ADCB', 'Loan', u_agent, 1000);
  IF k1 IS NULL OR k2 IS NULL OR k1 = k2 THEN
    RAISE EXCEPTION 'fixture: case_open_lead returned NULL';
  END IF;
  v_b := case_settings_set_brain(u_owner, a_acct, true);

  -- ---------- 1. stage slot, inserted out of order (t2, t1, t3) ----------
  s2 := brain_item_upsert_subject(a_acct, 'timeline', 'bsup-st-2', k1, NULL, NULL, 'stage moved to documents',
                                  false, NULL, u_agent, NULL, 'stage:' || k1, t2);
  s1 := brain_item_upsert_subject(a_acct, 'timeline', 'bsup-st-1', k1, NULL, NULL, 'stage moved to lead',
                                  false, NULL, u_agent, NULL, 'stage:' || k1, t1);
  s3 := brain_item_upsert_subject(a_acct, 'timeline', 'bsup-st-3', k1, NULL, NULL, 'stage moved to approved',
                                  false, NULL, u_agent, NULL, 'stage:' || k1, t3);
  n := n + 1;
  SELECT count(*) INTO v_n FROM brain_items
   WHERE item_id IN (s1, s2, s3) AND subject_key = 'stage:' || k1;
  IF s1 IS NULL OR s2 IS NULL OR s3 IS NULL OR v_n <> 3 THEN
    failed := failed || format('stage slot fixture: ids %s %s %s, %s rows with the key', s1, s2, s3, v_n);
  END IF;

  n := n + 1;
  SELECT string_agg(format('%s:%s/%s', x.item_id, x.replaced_at, x.replaced_by), ', ' ORDER BY x.item_id) INTO v_t
    FROM brain_items_replaced_state(a_acct, ARRAY[s1, s2, s3]) x;
  IF (SELECT count(*) FROM brain_items_replaced_state(a_acct, ARRAY[s1, s2, s3])) <> 2
     OR NOT EXISTS (SELECT 1 FROM brain_items_replaced_state(a_acct, ARRAY[s1]) x
                     WHERE x.replaced_at = t2 AND x.replaced_by = s3)
     OR NOT EXISTS (SELECT 1 FROM brain_items_replaced_state(a_acct, ARRAY[s2]) x
                     WHERE x.replaced_at = t3 AND x.replaced_by = s3)
     OR EXISTS (SELECT 1 FROM brain_items_replaced_state(a_acct, ARRAY[s3])) THEN
    failed := failed || format('out-of-order stage slot state wrong: %s', v_t);
  END IF;

  -- Another case's stage slot is its own: k1's entries do not touch it.
  n := n + 1;
  v_id := brain_item_upsert_subject(a_acct, 'timeline', 'bsup-st-k2', k2, NULL, NULL, 'stage moved to lead',
                                    false, NULL, u_agent, NULL, 'stage:' || k2, t1);
  IF v_id IS NULL OR EXISTS (SELECT 1 FROM brain_items_replaced_state(a_acct, ARRAY[v_id])) THEN
    failed := failed || 'an item of another case''s stage slot reads as replaced'::text;
  END IF;

  -- Another account asking about these ids learns nothing.
  n := n + 1;
  IF EXISTS (SELECT 1 FROM brain_items_replaced_state(a_out, ARRAY[s1, s2, s3])) THEN
    failed := failed || 'replaced state answered for another account''s items'::text;
  END IF;

  -- ---------- 2. forgetting the newest hands the slot back ----------
  n := n + 1;
  v_n := brain_item_forget(u_owner, NULL, a_acct, s3, NULL, NULL, 'bsup verify');
  SELECT string_agg(format('%s:%s/%s', x.item_id, x.replaced_at, x.replaced_by), ', ') INTO v_t
    FROM brain_items_replaced_state(a_acct, ARRAY[s1, s2, s3]) x;
  IF v_n <> 1
     OR (SELECT count(*) FROM brain_items_replaced_state(a_acct, ARRAY[s1, s2, s3])) <> 1
     OR NOT EXISTS (SELECT 1 FROM brain_items_replaced_state(a_acct, ARRAY[s1]) x
                     WHERE x.replaced_at = t2 AND x.replaced_by = s2) THEN
    failed := failed || format('after forgetting the newest entry the slot state is %s', v_t);
  END IF;

  -- ---------- 3. brain_item_upsert_subject: refusals and set-once ----------
  n := n + 1;
  FOREACH r IN ARRAY ARRAY[
      -- half a subject
      pg_temp.bsup_try(pg_temp.bsup_up(a_acct, 'timeline', 'bsup-r1', k1, NULL, 'stage:' || k1, NULL)),
      pg_temp.bsup_try(pg_temp.bsup_up(a_acct, 'timeline', 'bsup-r2', k1, NULL, NULL, t1)),
      -- unknown shapes
      pg_temp.bsup_try(pg_temp.bsup_up(a_acct, 'timeline', 'bsup-r3', k1, NULL, 'stage:' || upper(k1::text), t1)),
      pg_temp.bsup_try(pg_temp.bsup_up(a_acct, 'timeline', 'bsup-r4', k1, NULL, 'case:' || k1, t1)),
      pg_temp.bsup_try(pg_temp.bsup_up(a_acct, 'pinned', 'bsup-r5', NULL, 'ADCB', 'pin:ADCB', t1)),
      pg_temp.bsup_try(pg_temp.bsup_up(a_acct, 'pinned', 'bsup-r6', NULL, 'ADCB', 'pin:ADCB:Rate', t1)),
      -- stage slot: not a timeline item, or not of its case
      pg_temp.bsup_try(pg_temp.bsup_up(a_acct, 'note', 'bsup-r7', k1, NULL, 'stage:' || k1, t1)),
      pg_temp.bsup_try(pg_temp.bsup_up(a_acct, 'timeline', 'bsup-r8', k2, NULL, 'stage:' || k1, t1)),
      pg_temp.bsup_try(pg_temp.bsup_up(a_acct, 'timeline', 'bsup-r9', NULL, NULL, 'stage:' || k1, t1)),
      -- pin slot: not a pinned item, or not of its bank
      pg_temp.bsup_try(pg_temp.bsup_up(a_acct, 'note', 'bsup-r10', NULL, 'ADCB', 'pin:ADCB:rate', t1)),
      pg_temp.bsup_try(pg_temp.bsup_up(a_acct, 'pinned', 'bsup-r11', NULL, 'FAB', 'pin:ADCB:rate', t1)),
      pg_temp.bsup_try(pg_temp.bsup_up(a_acct, 'pinned', 'bsup-r12', NULL, NULL, 'pin:ADCB:rate', t1))] LOOP
    IF r NOT LIKE 'ERROR % SUBJECT_INVALID:%' THEN failed := failed || format('invalid subject accepted: %s', r); END IF;
  END LOOP;
  SELECT count(*) INTO v_n FROM brain_items WHERE account_id = a_acct AND source_id LIKE 'bsup-r%';
  IF v_n <> 0 THEN failed := failed || format('%s refused subject items were stored', v_n); END IF;

  -- Set once: re-ingesting the same chunk with another time keeps the first.
  n := n + 1;
  v_id := brain_item_upsert_subject(a_acct, 'timeline', 'bsup-st-1', k1, NULL, NULL, 'stage moved to lead',
                                    false, NULL, u_agent, NULL, 'stage:' || k1, t3);
  SELECT subject_at INTO v_at FROM brain_items WHERE item_id = s1;
  IF v_id IS DISTINCT FROM s1 OR v_at IS DISTINCT FROM t1 THEN
    failed := failed || format('re-ingest moved the subject (id %s, subject_at %s)', v_id, v_at);
  END IF;

  -- No subject: exactly brain_item_upsert (stored, no slot).
  n := n + 1;
  v_id := brain_item_upsert_subject(a_acct, 'note', 'bsup-plain', NULL, NULL, NULL, 'plain note about otters',
                                    false, NULL, u_agent, NULL, NULL, NULL);
  SELECT count(*) INTO v_n FROM brain_items WHERE item_id = v_id AND subject_key IS NULL AND subject_at IS NULL;
  IF v_id IS NULL OR v_n <> 1 THEN failed := failed || 'an upsert without a subject did not store a plain item'::text; END IF;

  -- The table's own CHECKs refuse half a subject and an unknown shape.
  n := n + 1;
  r := pg_temp.bsup_try(format('UPDATE public.brain_items SET subject_key = %L WHERE item_id = %L', 'stage:' || k1, v_id));
  IF r NOT LIKE 'ERROR 23514%' THEN failed := failed || format('a subject_key without subject_at was stored: %s', r); END IF;
  r := pg_temp.bsup_try(format('UPDATE public.brain_items SET subject_key = %L, subject_at = now() WHERE item_id = %L', 'bogus', v_id));
  IF r NOT LIKE 'ERROR 23514%' THEN failed := failed || format('a bogus subject_key was stored: %s', r); END IF;

  -- ---------- 4. pin slot with two writers; search v2 ----------
  p1 := brain_item_upsert_subject(a_acct, 'pinned', 'bsup-pin-1', NULL, NULL, 'ADCB', 'adcb rate is quokka seven',
                                  false, NULL, u_agent, NULL, 'pin:ADCB:rate', t1);
  p2 := brain_item_upsert_subject(a_acct, 'pinned', 'bsup-pin-2', NULL, NULL, 'ADCB', 'adcb rate is wombat eight',
                                  false, NULL, u_agent2, NULL, 'pin:ADCB:rate', t2);
  -- v1 alone wins on cosine and keyword, so with limit 1 v2 is no hit.
  PERFORM brain_embedding_put(a_acct, p1, 'm-bsup', ARRAY[1, 0, 0]::real[]);
  n := n + 1;
  IF p1 IS NULL OR p2 IS NULL THEN failed := failed || 'pin slot fixture not stored'::text; END IF;

  -- The writer of v1 cannot see v2 (a case-less item of another agent):
  -- told v1 was replaced, never by what, and v2 is not pulled.
  n := n + 1;
  SELECT count(*) FILTER (WHERE s.item_id = p1 AND s.replaced_at = t2 AND s.replaced_by IS NULL AND s.pulled_for IS NULL),
         count(*) FILTER (WHERE s.item_id = p2 OR s.pulled_for IS NOT NULL OR s.replaced_by IS NOT NULL)
    INTO v_n, v_m
    FROM brain_search_candidates_v2(u_agent, a_acct, 'quokka', ARRAY[1, 0, 0]::real[], 'm-bsup', NULL, NULL, NULL, 1) s;
  IF v_n <> 1 OR v_m <> 0 OR EXISTS (SELECT 1 FROM brain_search_candidates_v2(u_agent, a_acct, 'quokka', ARRAY[1, 0, 0]::real[],
                                   'm-bsup', NULL, NULL, NULL, 50) s
                          WHERE s.item_id = p2 OR s.replaced_by = p2) THEN
    failed := failed || 'a reader who cannot see v2 got it (as replaced_by or pulled), or v1 lost its replaced_at'::text;
  END IF;

  -- An admin sees both: v1 is the only hit, v2 pulled in for it.
  n := n + 1;
  SELECT string_agg(format('%s/%s/%s/%s', s.item_id, s.replaced_at, s.replaced_by, s.pulled_for), ', ') INTO v_t
    FROM brain_search_candidates_v2(u_admin, a_acct, 'quokka', ARRAY[1, 0, 0]::real[], 'm-bsup', NULL, NULL, NULL, 1) s;
  SELECT array_agg(s.item_id) INTO v_ids
    FROM brain_search_candidates_v2(u_admin, a_acct, 'quokka', ARRAY[1, 0, 0]::real[], 'm-bsup', NULL, NULL, NULL, 1) s;
  IF v_ids IS DISTINCT FROM ARRAY[p1, p2]
     OR NOT EXISTS (SELECT 1 FROM brain_search_candidates_v2(u_admin, a_acct, 'quokka', ARRAY[1, 0, 0]::real[],
                                    'm-bsup', NULL, NULL, NULL, 1) s
                     WHERE s.item_id = p1 AND s.replaced_at = t2 AND s.replaced_by = p2 AND s.pulled_for IS NULL)
     OR NOT EXISTS (SELECT 1 FROM brain_search_candidates_v2(u_admin, a_acct, 'quokka', ARRAY[1, 0, 0]::real[],
                                    'm-bsup', NULL, NULL, NULL, 1) s
                     WHERE s.item_id = p2 AND s.replaced_at IS NULL AND s.replaced_by IS NULL AND s.pulled_for = p1
                       AND s.kw_rank = 0) THEN
    failed := failed || format('admin search did not pull v2 in for v1: %s', v_t);
  END IF;

  -- A filter that excludes v2 (another bank) keeps it out of replaced_by.
  n := n + 1;
  IF EXISTS (SELECT 1 FROM brain_search_candidates_v2(u_admin, a_acct, 'quokka', ARRAY[1, 0, 0]::real[], 'm-bsup',
                                                      NULL, NULL, 'ADCB', 1) s WHERE s.item_id = p2) IS NOT TRUE THEN
    failed := failed || 'admin search filtered to v2''s own bank did not pull v2'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM brain_search_candidates_v2(u_admin, a_acct, 'quokka', ARRAY[1, 0, 0]::real[], 'm-bsup',
                                                      NULL, c1, NULL, 50) s WHERE s.item_id = p2 OR s.replaced_by = p2) THEN
    failed := failed || 'a contact-filtered search pulled an item outside the filter'::text;
  END IF;

  -- ---------- 5. staff marks ----------
  n1 := brain_item_upsert(a_acct, 'note', 'bsup-n1', NULL, NULL, NULL, 'branch opens at nine', false, NULL, u_agent, NULL);
  n2 := brain_item_upsert(a_acct, 'note', 'bsup-n2', NULL, NULL, NULL, 'branch opens at ten', false, NULL, u_agent, NULL);
  n3 := brain_item_upsert(a_acct, 'note', 'bsup-n3', NULL, NULL, NULL, 'branch opens at eleven', false, NULL, u_agent, NULL);
  n_a2 := brain_item_upsert(a_acct, 'note', 'bsup-na2', NULL, NULL, NULL, 'agent two private note', false, NULL, u_agent2, NULL);
  n := n + 1;
  IF n1 IS NULL OR n2 IS NULL OR n3 IS NULL OR n_a2 IS NULL THEN failed := failed || 'mark fixture not stored'::text; END IF;

  n := n + 1;
  FOREACH v_id IN ARRAY ARRAY[u_out, u_viewer, gen_random_uuid()] LOOP
    r := pg_temp.bsup_try(format('SELECT public.brain_item_mark_replaced(%L, %L, %L, %L)::text', v_id, a_acct, n1, n2));
    IF r NOT LIKE 'ERROR % NOT_ALLOWED:%' THEN failed := failed || format('a non-member marked an item: %s', r); END IF;
  END LOOP;
  r := pg_temp.bsup_try(format('SELECT public.brain_item_mark_replaced(NULL, %L, %L, %L)::text', a_acct, n1, n2));
  IF r NOT LIKE 'ERROR % NOT_ALLOWED:%' THEN failed := failed || format('a NULL actor marked an item: %s', r); END IF;

  n := n + 1;
  FOREACH r IN ARRAY ARRAY[
      -- old: unreadable (agent2 cannot read agent's case-less note), missing,
      -- forgotten, another account's id
      pg_temp.bsup_try(format('SELECT public.brain_item_mark_replaced(%L, %L, %L, NULL)::text', u_agent2, a_acct, n1)),
      pg_temp.bsup_try(format('SELECT public.brain_item_mark_replaced(%L, %L, %L, NULL)::text', u_agent, a_acct, gen_random_uuid())),
      pg_temp.bsup_try(format('SELECT public.brain_item_mark_replaced(%L, %L, %L, NULL)::text', u_owner, a_acct, s3)),
      pg_temp.bsup_try(format('SELECT public.brain_item_mark_replaced(%L, %L, %L, NULL)::text', u_out, a_out, n1)),
      -- new: unreadable or missing
      pg_temp.bsup_try(format('SELECT public.brain_item_mark_replaced(%L, %L, %L, %L)::text', u_agent, a_acct, n1, n_a2)),
      pg_temp.bsup_try(format('SELECT public.brain_item_mark_replaced(%L, %L, %L, %L)::text', u_agent, a_acct, n1, gen_random_uuid()))] LOOP
    IF r NOT LIKE 'ERROR % ITEM_NOT_FOUND:%' THEN failed := failed || format('mark of an unreadable item not ITEM_NOT_FOUND: %s', r); END IF;
  END LOOP;

  n := n + 1;
  r := pg_temp.bsup_try(format('SELECT public.brain_item_mark_replaced(%L, %L, %L, %L)::text', u_agent, a_acct, n1, n1));
  IF r NOT LIKE 'ERROR % SCOPE_INVALID:%' THEN failed := failed || format('an item replaced itself: %s', r); END IF;

  n := n + 1;
  r := pg_temp.bsup_try(format('SELECT public.brain_item_mark_replaced(%L, %L, %L, %L)::text', u_agent, a_acct, n1, s1));
  IF r NOT LIKE 'ERROR % TARGET_REPLACED:%' THEN failed := failed || format('a slot-replaced target accepted: %s', r); END IF;

  -- s1 is replaced in its slot (by s2): no mark on top of that.
  n := n + 1;
  r := pg_temp.bsup_try(format('SELECT public.brain_item_mark_replaced(%L, %L, %L, NULL)::text', u_agent, a_acct, s1));
  IF r NOT LIKE 'ERROR % ALREADY_REPLACED:%' THEN failed := failed || format('a slot-replaced item was marked: %s', r); END IF;

  n := n + 1;
  SELECT count(*) INTO v_n FROM brain_item_replacements WHERE account_id = a_acct;
  IF v_n <> 0 THEN failed := failed || format('refused marks wrote %s rows', v_n); END IF;

  -- Mark, same mark again (no change), then re-mark to another target.
  n := n + 1;
  v_b := brain_item_mark_replaced(u_agent, a_acct, n1, n2);
  IF v_b IS NOT TRUE THEN failed := failed || 'a first mark did not report a change'::text; END IF;
  v_b := brain_item_mark_replaced(u_agent, a_acct, n1, n2);
  IF v_b IS NOT FALSE THEN failed := failed || 'the same mark again reported a change'::text; END IF;
  SELECT count(*) INTO v_n FROM brain_item_replacements WHERE old_item_id = n1;
  IF v_n <> 1 THEN failed := failed || format('the same mark twice wrote %s rows', v_n); END IF;

  -- The crossed mark (n2 by n1, with n1 by n2 active) would close a loop.
  n := n + 1;
  r := pg_temp.bsup_try(format('SELECT public.brain_item_mark_replaced(%L, %L, %L, %L)::text', u_agent, a_acct, n2, n1));
  IF r NOT LIKE 'ERROR % TARGET_REPLACED:%' THEN failed := failed || format('a crossed mark was accepted: %s', r); END IF;

  n := n + 1;
  SELECT marked_at INTO v_at FROM brain_item_replacements WHERE old_item_id = n1 AND undone_at IS NULL;
  IF NOT EXISTS (SELECT 1 FROM brain_items_replaced_state(a_acct, ARRAY[n1]) x
                  WHERE x.replaced_at = v_at AND x.replaced_by = n2) THEN
    failed := failed || 'a staff mark does not show in the replaced state'::text;
  END IF;

  -- A target that is staff-replaced is refused too.
  n := n + 1;
  r := pg_temp.bsup_try(format('SELECT public.brain_item_mark_replaced(%L, %L, %L, %L)::text', u_agent, a_acct, n3, n1));
  IF r NOT LIKE 'ERROR % TARGET_REPLACED:%' THEN failed := failed || format('a staff-replaced target accepted: %s', r); END IF;

  n := n + 1;
  v_b := brain_item_mark_replaced(u_agent, a_acct, n1, n3);
  SELECT count(*) INTO v_n FROM brain_item_replacements
   WHERE old_item_id = n1 AND new_item_id = n2 AND undone_by = u_agent AND undone_at IS NOT NULL;
  IF v_b IS NOT TRUE OR v_n <> 1 THEN failed := failed || 'a re-mark did not undo the previous mark'::text; END IF;
  SELECT count(*) INTO v_n FROM brain_item_replacements WHERE old_item_id = n1 AND undone_at IS NULL AND new_item_id = n3;
  IF v_n <> 1 THEN failed := failed || 'a re-mark did not leave one active mark to the new target'::text; END IF;

  -- Marked replaced by nothing stored.
  n := n + 1;
  v_b := brain_item_mark_replaced(u_agent, a_acct, n2, NULL);
  IF v_b IS NOT TRUE OR NOT EXISTS (SELECT 1 FROM brain_items_replaced_state(a_acct, ARRAY[n2]) x
                                     WHERE x.replaced_at IS NOT NULL AND x.replaced_by IS NULL) THEN
    failed := failed || 'a mark with no target does not read as replaced by nothing'::text;
  END IF;

  -- Undo: an actor who cannot read the item (agent2, u_agent's case-less
  -- notes) is told ITEM_NOT_FOUND whether it carries a mark (n1) or not
  -- (n3), and a missing id reads the same.
  n := n + 1;
  FOREACH v_id IN ARRAY ARRAY[n1, n3, gen_random_uuid()] LOOP
    r := pg_temp.bsup_try(format('SELECT public.brain_item_unmark_replaced(%L, %L, %L)::text', u_agent2, a_acct, v_id));
    IF r NOT LIKE 'ERROR % ITEM_NOT_FOUND:%' THEN
      failed := failed || format('an undo of an unreadable item not ITEM_NOT_FOUND: %s', r);
    END IF;
  END LOOP;

  -- Another non-admin who can read the item (agent2, the agent of k3) but
  -- did not mark it is refused, a non-member too; an admin may.
  n := n + 1;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent2, '971500386004', 'BSUP 4') RETURNING id INTO c3;
  k3 := case_open_lead(u_agent2, a_acct, c3, 'ADCB', 'Loan', u_agent2, 1000);
  ck := brain_item_upsert(a_acct, 'note', 'bsup-ck', k3, NULL, NULL, 'case note about pelicans', false, NULL, u_agent2, NULL);
  v_b := brain_item_mark_replaced(u_admin, a_acct, ck, NULL);
  r := pg_temp.bsup_try(format('SELECT public.brain_item_unmark_replaced(%L, %L, %L)::text', u_agent2, a_acct, ck));
  IF k3 IS NULL OR ck IS NULL OR v_b IS NOT TRUE OR r NOT LIKE 'ERROR % NOT_ALLOWED:%' THEN
    failed := failed || format('another agent who reads the item undid a mark (case %s, item %s, mark %s): %s', k3, ck, v_b, r);
  END IF;
  -- Nor may agent2 re-mark it (a re-mark undoes the admin's mark, and
  -- would then be agent2's own to undo); the mark stays as it was.
  r := pg_temp.bsup_try(format('SELECT public.brain_item_mark_replaced(%L, %L, %L, %L)::text', u_agent2, a_acct, ck, n_a2));
  IF r NOT LIKE 'ERROR % NOT_ALLOWED:%' THEN
    failed := failed || format('another agent who reads the item re-marked it: %s', r);
  END IF;
  -- The same mark again (no target, as the admin's) is refused too, not
  -- answered 'no change': the guard comes before the same-mark return.
  r := pg_temp.bsup_try(format('SELECT public.brain_item_mark_replaced(%L, %L, %L, NULL)::text', u_agent2, a_acct, ck));
  IF r NOT LIKE 'ERROR % NOT_ALLOWED:%' THEN
    failed := failed || format('another agent repeating the same mark was not refused: %s', r);
  END IF;
  SELECT count(*) INTO v_n FROM brain_item_replacements WHERE old_item_id = ck;
  SELECT count(*) INTO v_m FROM brain_item_replacements
   WHERE old_item_id = ck AND undone_at IS NULL AND marked_by = u_admin AND new_item_id IS NULL;
  IF v_n <> 1 OR v_m <> 1 THEN
    failed := failed || format('a refused re-mark changed the mark (%s rows, %s active by the admin)', v_n, v_m);
  END IF;
  -- An admin who is not the marker (the owner) may re-mark it.
  v_b := brain_item_mark_replaced(u_owner, a_acct, ck, n_a2);
  SELECT count(*) INTO v_n FROM brain_item_replacements
   WHERE old_item_id = ck AND marked_by = u_admin AND undone_by = u_owner AND undone_at IS NOT NULL;
  SELECT count(*) INTO v_m FROM brain_item_replacements
   WHERE old_item_id = ck AND undone_at IS NULL AND marked_by = u_owner AND new_item_id = n_a2;
  IF v_b IS NOT TRUE OR v_n <> 1 OR v_m <> 1 THEN
    failed := failed || format('an admin could not re-mark another person''s mark (%s, %s undone, %s active)', v_b, v_n, v_m);
  END IF;
  r := pg_temp.bsup_try(format('SELECT public.brain_item_unmark_replaced(%L, %L, %L)::text', u_viewer, a_acct, n1));
  IF r NOT LIKE 'ERROR % NOT_ALLOWED:%' THEN failed := failed || format('a viewer undid a mark: %s', r); END IF;
  SELECT count(*) INTO v_n FROM brain_item_replacements WHERE old_item_id = n1 AND undone_at IS NULL;
  IF v_n <> 1 THEN failed := failed || 'a refused undo changed the mark'::text; END IF;

  -- brain_items_mark_state: n1 carries u_agent's mark, ck u_admin's, n3
  -- none. The marker may undo; another agent who reads ck sees the mark
  -- but may not undo it; an admin may undo either; an item the actor
  -- cannot read (agent2 and u_agent's case-less n1), a missing id and a
  -- caller with no brain role get no row.
  n := n + 1;
  SELECT string_agg(format('%s:%s/%s', s.item_id, s.marked, s.can_undo), ', ' ORDER BY s.item_id) INTO v_t
    FROM brain_items_mark_state(u_agent, a_acct, ARRAY[n1, n3]) s;
  IF (SELECT count(*) FROM brain_items_mark_state(u_agent, a_acct, ARRAY[n1, n3])) <> 2
     OR NOT EXISTS (SELECT 1 FROM brain_items_mark_state(u_agent, a_acct, ARRAY[n1]) s WHERE s.marked AND s.can_undo)
     OR NOT EXISTS (SELECT 1 FROM brain_items_mark_state(u_agent, a_acct, ARRAY[n3]) s
                     WHERE NOT s.marked AND NOT s.can_undo) THEN
    failed := failed || format('mark state for the marker wrong: %s', v_t);
  END IF;
  n := n + 1;
  SELECT string_agg(format('%s:%s/%s', s.item_id, s.marked, s.can_undo), ', ') INTO v_t
    FROM brain_items_mark_state(u_agent2, a_acct, ARRAY[ck, n1, gen_random_uuid()]) s;
  IF (SELECT count(*) FROM brain_items_mark_state(u_agent2, a_acct, ARRAY[ck, n1, gen_random_uuid()])) <> 1
     OR NOT EXISTS (SELECT 1 FROM brain_items_mark_state(u_agent2, a_acct, ARRAY[ck]) s
                     WHERE s.marked AND NOT s.can_undo) THEN
    failed := failed || format('mark state for another agent who reads the item wrong: %s', v_t);
  END IF;
  n := n + 1;
  SELECT string_agg(format('%s:%s/%s', s.item_id, s.marked, s.can_undo), ', ') INTO v_t
    FROM brain_items_mark_state(u_admin, a_acct, ARRAY[ck, n1]) s;
  IF (SELECT count(*) FROM brain_items_mark_state(u_admin, a_acct, ARRAY[ck, n1]) s WHERE s.marked AND s.can_undo) <> 2 THEN
    failed := failed || format('mark state for an admin wrong: %s', v_t);
  END IF;
  n := n + 1;
  IF EXISTS (SELECT 1 FROM brain_items_mark_state(u_viewer, a_acct, ARRAY[ck, n1]))
     OR EXISTS (SELECT 1 FROM brain_items_mark_state(u_out, a_acct, ARRAY[ck, n1]))
     OR EXISTS (SELECT 1 FROM brain_items_mark_state(u_admin, a_out, ARRAY[ck, n1]))
     OR EXISTS (SELECT 1 FROM brain_items_mark_state(u_admin, a_acct, NULL)) THEN
    failed := failed || 'mark state answered for a caller with no brain role, another account or no ids'::text;
  END IF;

  -- A marked item that is then replaced in its slot: no Undo, for its
  -- marker or an admin, since the slot keeps it replaced. s2 is the stage
  -- slot's current entry (s3 forgotten); s4 comes after it.
  n := n + 1;
  v_b := brain_item_mark_replaced(u_agent, a_acct, s2, NULL);
  v_id := brain_item_upsert_subject(a_acct, 'timeline', 'bsup-st-4', k1, NULL, NULL, 'stage moved to signed',
                                    false, NULL, u_agent, NULL, 'stage:' || k1, t3);
  SELECT string_agg(format('%s:%s/%s', s.item_id, s.marked, s.can_undo), ', ') INTO v_t
    FROM brain_items_mark_state(u_agent, a_acct, ARRAY[s2]) s;
  IF v_b IS NOT TRUE OR v_id IS NULL
     OR NOT EXISTS (SELECT 1 FROM brain_items_mark_state(u_agent, a_acct, ARRAY[s2]) s WHERE s.marked AND NOT s.can_undo)
     OR NOT EXISTS (SELECT 1 FROM brain_items_mark_state(u_admin, a_acct, ARRAY[s2]) s WHERE s.marked AND NOT s.can_undo) THEN
    failed := failed || format('mark state offers Undo on a slot-replaced item (mark %s, s4 %s): %s', v_b, v_id, v_t);
  END IF;

  n := n + 1;
  v_b := brain_item_unmark_replaced(u_admin, a_acct, n1);
  SELECT undone_by INTO v_by FROM brain_item_replacements WHERE old_item_id = n1 AND new_item_id = n3;
  IF v_b IS NOT TRUE OR v_by IS DISTINCT FROM u_admin
     OR EXISTS (SELECT 1 FROM brain_items_replaced_state(a_acct, ARRAY[n1])) THEN
    failed := failed || format('an admin could not undo a mark (%s, undone_by %s)', v_b, v_by);
  END IF;

  n := n + 1;
  v_b := brain_item_unmark_replaced(u_agent, a_acct, n1);
  IF v_b IS NOT FALSE THEN failed := failed || 'undoing with no active mark reported a change'::text; END IF;

  -- The marker may undo their own mark.
  n := n + 1;
  v_b := brain_item_unmark_replaced(u_agent, a_acct, n2);
  IF v_b IS NOT TRUE OR EXISTS (SELECT 1 FROM brain_items_replaced_state(a_acct, ARRAY[n2])) THEN
    failed := failed || 'the marker could not undo their own mark'::text;
  END IF;

  -- ---------- 6. for a non-admin, v2's hits are exactly v1's rows ----------
  n := n + 1;
  v_b := brain_item_mark_replaced(u_agent, a_acct, n1, n3);
  -- n1 alone matches the vector below, so a limit of 1 makes it the only hit.
  PERFORM brain_embedding_put(a_acct, n1, 'm-bsup', ARRAY[0, 1, 0]::real[]);
  FOREACH v_t IN ARRAY ARRAY['quokka', 'branch', 'stage', 'otters', ''] LOOP
    FOR v_n IN SELECT unnest(ARRAY[1, 2, 50]) LOOP
      SELECT coalesce(array_agg(s.item_id), '{}') INTO v_ids
        FROM brain_search_candidates(u_agent, a_acct, nullif(v_t, ''), ARRAY[1, 0, 0]::real[], 'm-bsup', NULL, NULL, NULL, v_n) s;
      SELECT coalesce(array_agg(s.item_id), '{}') INTO v_ids2
        FROM brain_search_candidates_v2(u_agent, a_acct, nullif(v_t, ''), ARRAY[1, 0, 0]::real[], 'm-bsup', NULL, NULL, NULL, v_n) s
       WHERE s.pulled_for IS NULL;
      IF v_ids IS DISTINCT FROM v_ids2
         OR EXISTS (SELECT s.item_id, s.cosine, s.kw_rank, s.text
                      FROM brain_search_candidates_v2(u_agent, a_acct, nullif(v_t, ''), ARRAY[1, 0, 0]::real[], 'm-bsup',
                                                      NULL, NULL, NULL, v_n) s
                     WHERE s.pulled_for IS NULL
                    EXCEPT
                    SELECT s.item_id, s.cosine, s.kw_rank, s.text
                      FROM brain_search_candidates(u_agent, a_acct, nullif(v_t, ''), ARRAY[1, 0, 0]::real[], 'm-bsup',
                                                   NULL, NULL, NULL, v_n) s) THEN
        failed := failed || format('v2 hits differ from v1 for %L limit %s: %s vs %s', v_t, v_n, v_ids2, v_ids);
      END IF;
    END LOOP;
  END LOOP;
  -- And a hit that is staff-replaced by a visible item pulls it in.
  IF NOT EXISTS (SELECT 1 FROM brain_search_candidates_v2(u_agent, a_acct, 'nine', ARRAY[0, 1, 0]::real[], 'm-bsup', NULL, NULL, NULL, 1) s
                  WHERE s.item_id = n3 AND s.pulled_for = n1) THEN
    failed := failed || 'a staff-replaced hit did not pull its visible target in'::text;
  END IF;

  -- ---------- 6b. a slot-then-mark chain pulls every visible link ----------
  -- Pin q1 is replaced in its slot by q2 (both u_agent's), and an admin
  -- marks q2 replaced by qn (u_agent2's note). A query matching only q1.
  q1 := brain_item_upsert_subject(a_acct, 'pinned', 'bsup-cq-1', NULL, NULL, 'ADCB', 'adcb docs list capybara',
                                  false, NULL, u_agent, NULL, 'pin:ADCB:docs', t1);
  q2 := brain_item_upsert_subject(a_acct, 'pinned', 'bsup-cq-2', NULL, NULL, 'ADCB', 'adcb docs list revised',
                                  false, NULL, u_agent, NULL, 'pin:ADCB:docs', t2);
  qn := brain_item_upsert(a_acct, 'note', 'bsup-cq-n', NULL, NULL, NULL, 'docs now listed in the bank portal',
                          false, NULL, u_agent2, NULL);
  PERFORM brain_embedding_put(a_acct, q1, 'm-bsup', ARRAY[0, 0, 1]::real[]);
  v_b := brain_item_mark_replaced(u_admin, a_acct, q2, qn);
  n := n + 1;
  IF q1 IS NULL OR q2 IS NULL OR qn IS NULL OR v_b IS NOT TRUE THEN
    failed := failed || 'chain fixture not stored'::text;
  END IF;

  -- An admin gets q1 as the only hit, then q2 and qn pulled for it.
  n := n + 1;
  SELECT string_agg(format('%s/%s/%s', s.item_id, s.replaced_by, s.pulled_for), ', ') INTO v_t
    FROM brain_search_candidates_v2(u_admin, a_acct, 'capybara', ARRAY[0, 0, 1]::real[], 'm-bsup', NULL, NULL, NULL, 1) s;
  SELECT count(*) FILTER (WHERE s.item_id = q1 AND s.pulled_for IS NULL AND s.replaced_by = q2),
         count(*) FILTER (WHERE s.item_id = q2 AND s.pulled_for = q1 AND s.replaced_at IS NOT NULL AND s.replaced_by = qn),
         count(*) FILTER (WHERE s.item_id = qn AND s.pulled_for = q1 AND s.replaced_at IS NULL)
    INTO v_n, v_m, v_k
    FROM brain_search_candidates_v2(u_admin, a_acct, 'capybara', ARRAY[0, 0, 1]::real[], 'm-bsup', NULL, NULL, NULL, 1) s;
  IF v_n <> 1 OR v_m <> 1 OR v_k <> 1
     OR (SELECT count(*) FROM brain_search_candidates_v2(u_admin, a_acct, 'capybara', ARRAY[0, 0, 1]::real[], 'm-bsup',
                                                         NULL, NULL, NULL, 1)) <> 3 THEN
    failed := failed || format('admin search did not pull the whole chain for q1: %s', v_t);
  END IF;

  -- u_agent sees q1 and q2 but not qn: q2 is pulled and reads as replaced,
  -- never by what, and qn is not offered.
  n := n + 1;
  SELECT string_agg(format('%s/%s/%s/%s', s.item_id, s.replaced_at, s.replaced_by, s.pulled_for), ', ') INTO v_t
    FROM brain_search_candidates_v2(u_agent, a_acct, 'capybara', ARRAY[0, 0, 1]::real[], 'm-bsup', NULL, NULL, NULL, 1) s;
  SELECT count(*) FILTER (WHERE s.item_id = q2 AND s.pulled_for = q1 AND s.replaced_at IS NOT NULL AND s.replaced_by IS NULL),
         count(*) FILTER (WHERE s.item_id = qn OR s.replaced_by = qn)
    INTO v_n, v_m
    FROM brain_search_candidates_v2(u_agent, a_acct, 'capybara', ARRAY[0, 0, 1]::real[], 'm-bsup', NULL, NULL, NULL, 1) s;
  IF v_n <> 1 OR v_m <> 0 THEN
    failed := failed || format('a reader who cannot see qn: %s', v_t);
  END IF;

  -- ---------- 7. privileges ----------
  n := n + 1;
  FOREACH fn IN ARRAY ARRAY[
      'public.brain_item_upsert_subject(uuid, text, text, uuid, uuid, text, text, boolean, text, uuid, text, text, timestamptz)',
      'public.brain_items_replaced_state(uuid, uuid[])',
      'public.brain_item_mark_replaced(uuid, uuid, uuid, uuid)',
      'public.brain_item_unmark_replaced(uuid, uuid, uuid)',
      'public.brain_items_mark_state(uuid, uuid, uuid[])',
      'public.brain_search_candidates_v2(uuid, uuid, text, real[], text, uuid, uuid, text, integer)'] LOOP
    IF has_function_privilege('authenticated', fn, 'EXECUTE') OR has_function_privilege('anon', fn, 'EXECUTE') THEN
      failed := failed || format('authenticated or anon may execute %s', fn);
    END IF;
    IF NOT has_function_privilege('service_role', fn, 'EXECUTE') THEN
      failed := failed || format('service_role may not execute %s', fn);
    END IF;
  END LOOP;

  n := n + 1;
  IF has_table_privilege('service_role', 'public.brain_item_replacements', 'SELECT')
     OR has_table_privilege('authenticated', 'public.brain_item_replacements', 'SELECT')
     OR has_table_privilege('anon', 'public.brain_item_replacements', 'SELECT')
     OR has_table_privilege('authenticated', 'public.brain_item_replacements', 'INSERT')
     OR has_table_privilege('anon', 'public.brain_item_replacements', 'INSERT') THEN
    failed := failed || 'a client role can read or write brain_item_replacements directly'::text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace
                  WHERE s.nspname = 'public' AND c.relname = 'brain_item_replacements'
                    AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    failed := failed || 'RLS not enabled and forced on brain_item_replacements'::text;
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT387', MESSAGE = 'verify-brain-supersedes rollback';
  EXCEPTION WHEN SQLSTATE 'ZT387' THEN
    NULL;  -- fixtures undone; results kept
  END;

  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'brain supersedes verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'brain supersedes verification: % checks passed', n;
END
$verify$;
