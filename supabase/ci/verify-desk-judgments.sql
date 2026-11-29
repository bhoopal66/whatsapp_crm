-- Behavioural regression suite for migration 350: Jev on desk uploads,
-- shadow mode first.
--
-- Asserts: off by default (no upload is due, nothing is stored); only
-- owners/admins switch it, per workspace and per bank; an upload is due
-- only while its bank is in shadow or on (an upload with no bank: shadow),
-- once per questions version; the band and `shown` are decided from the
-- stored thresholds and mode, never by the caller: nothing is shown in
-- shadow, a demoted Strong is not given; a free-text answer cannot be
-- stored; recording is idempotent and stores nothing once switched off;
-- filing, rejecting fills the person's decision on J1-J3; precision is
-- for team leaders and up and counts matches; the daily check demotes a
-- Strong band below target on at least 20 decided answers, names the
-- lead, and reports it again for a day only; nothing is granted to
-- anon / authenticated and the tables force RLS.
--
-- ONE statement on purpose (`supabase db query --file` rejects several);
-- fixtures are rolled back by a sentinel exception. Fixture emails: djg-*.

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000350001';
  u_agent  UUID := '00000000-0000-4000-8000-000000350002';
  u_lead   UUID := '00000000-0000-4000-8000-000000350003';
  a_acct   UUID;
  c_own    UUID;
  k_r      UUID;
  i_rak    UUID := gen_random_uuid();
  i_enb    UUID := gen_random_uuid();
  i_none   UUID := gen_random_uuid();
  i_rak2   UUID := gen_random_uuid();
  sha      TEXT := encode(sha256('djg-state'::bytea), 'hex');
  rows3    JSONB := '[
    {"question_id": "J1", "answer": "pending_doc", "probabilities": {"pending_doc": 0.95, "info": 0.05}, "p_answer": 0.95},
    {"question_id": "J2", "answer": "RAK", "probabilities": {"RAK": 0.7, "none_stated": 0.3}, "p_answer": 0.7},
    {"question_id": "J3", "answer": "moa", "probabilities": {"moa": 0.5, "other": 0.5}, "p_answer": 0.5}]';
  j        JSONB;
  r        TEXT;
  x        INT;
  n        INT := 0;
  failed   TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.dj_try(p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text; h text;
    BEGIN
      EXECUTE p_sql INTO v;
      RETURN coalesce(v, 'ok');
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS h = PG_EXCEPTION_HINT;
      RETURN 'ERROR ' || SQLSTATE || ' ' || coalesce(nullif(h, ''), '-') || ': ' || SQLERRM;
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.dj_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.dj_due(p_version text)
    RETURNS uuid[] LANGUAGE sql AS $body$
      SELECT coalesce(array_agg(d.item_id ORDER BY d.received_at), '{}') FROM desk_judge_items_due(p_version, 100, now()) d
    $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'djg-owner@example.invalid'), (u_agent, 'djg-agent@example.invalid'),
    (u_lead, 'djg-lead@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id = u_agent;
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id = u_lead;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500350001', 'DJG kite')
    RETURNING id INTO c_own;
  INSERT INTO case_banks (account_id, code, name) VALUES
    (a_acct, 'RAK', 'RAKBANK'), (a_acct, 'ENBD', 'Emirates NBD')
  ON CONFLICT DO NOTHING;
  PERFORM desk_bank_code_set(u_owner, a_acct, 'RAK', 'RAK');
  PERFORM desk_bank_code_set(u_owner, a_acct, 'ENBD', 'ENB');
  SELECT x.case_id INTO k_r
    FROM desk_case_open(a_acct, 'DJG-1', 'Kite General Trading', 'RAK', 'Business account', c_own, u_agent, NULL, now()) x;
  PERFORM intake_submit(u_agent, a_acct, i_rak, 'djg-000001', NULL, 'RAK', NULL, NULL, NULL, NULL, NULL, NULL,
                        'the moa', NULL, NULL, NULL, NULL, NULL, now());
  PERFORM intake_submit(u_agent, a_acct, i_enb, 'djg-000002', NULL, 'ENBD', NULL, NULL, NULL, NULL, NULL, NULL,
                        'for enbd', NULL, NULL, NULL, NULL, NULL, now());
  PERFORM intake_submit(u_agent, a_acct, i_none, 'djg-000003', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
                        'no bank', NULL, NULL, NULL, NULL, NULL, now());
  PERFORM intake_submit(u_agent, a_acct, i_rak2, 'djg-000004', NULL, 'RAK', NULL, NULL, NULL, NULL, NULL, NULL,
                        'another', NULL, NULL, NULL, NULL, NULL, now());

  -- ---------- 1. off by default ----------
  n := n + 1; failed := failed || pg_temp.dj_ok(
    desk_judge_mode_for(a_acct, 'RAK') = 'off' AND NOT (pg_temp.dj_due('qs-v1') && ARRAY[i_rak, i_none]),
    'Jev is not off by default');
  n := n + 1; failed := failed || pg_temp.dj_ok(desk_judgment_record(i_rak, 'qs-v1', sha, 120, rows3) = 0
    AND NOT EXISTS (SELECT 1 FROM desk_judgments WHERE item_id = i_rak),
    'a judgment was stored while Jev is off');

  -- ---------- 2. who switches it ----------
  n := n + 1; failed := failed || pg_temp.dj_ok(pg_temp.dj_try(format(
    'SELECT desk_judge_set(%L, %L, true, 0.98)::text', u_agent, a_acct)) LIKE 'ERROR % NOT_ALLOWED:%'
    AND pg_temp.dj_try(format('SELECT desk_judge_set(%L, %L, true, 0.98)::text', u_lead, a_acct)) LIKE 'ERROR % NOT_ALLOWED:%'
    AND pg_temp.dj_try(format('SELECT desk_judge_bank_set(%L, %L, ''RAK'', ''on'')::text', u_lead, a_acct)) LIKE 'ERROR % NOT_ALLOWED:%'
    AND pg_temp.dj_try(format('SELECT desk_judge_threshold_set(%L, %L, ''J1'', 0.9, 0.6)::text', u_agent, a_acct)) LIKE 'ERROR % NOT_ALLOWED:%',
    'someone below admin switched Jev or set a threshold');
  n := n + 1; failed := failed || pg_temp.dj_ok(pg_temp.dj_try(format(
    'SELECT desk_judge_set(%L, %L, true, 0.3)::text', u_owner, a_acct)) LIKE 'ERROR % INVALID:%'
    AND pg_temp.dj_try(format('SELECT desk_judge_bank_set(%L, %L, ''RAK'', ''loud'')::text', u_owner, a_acct)) LIKE 'ERROR % INVALID:%'
    AND pg_temp.dj_try(format('SELECT desk_judge_bank_set(%L, %L, ''NOPE'', ''on'')::text', u_owner, a_acct)) LIKE 'ERROR % BANK_UNKNOWN:%'
    AND pg_temp.dj_try(format('SELECT desk_judge_threshold_set(%L, %L, ''J1'', 0.6, 0.9)::text', u_owner, a_acct)) LIKE 'ERROR % INVALID:%'
    AND pg_temp.dj_try(format('SELECT desk_judge_threshold_set(%L, %L, ''hello'', 0.9, 0.6)::text', u_owner, a_acct)) LIKE 'ERROR % INVALID:%',
    'an invalid setting was accepted');
  j := desk_judge_set(u_owner, a_acct, true, 0.98);
  j := desk_judge_bank_set(u_owner, a_acct, 'RAK', 'shadow');
  n := n + 1; failed := failed || pg_temp.dj_ok((j->>'enabled')::boolean AND (j->>'strong_target')::numeric = 0.98
    AND (SELECT e->>'mode' FROM jsonb_array_elements(j->'banks') e WHERE e->>'bank_code' = 'RAK') = 'shadow'
    AND (SELECT e->>'mode' FROM jsonb_array_elements(j->'banks') e WHERE e->>'bank_code' = 'ENBD') = 'off',
    format('the settings do not read back (%s)', j));
  n := n + 1; failed := failed || pg_temp.dj_ok(pg_temp.dj_try(format(
    'SELECT desk_judge_settings_get(%L, %L)::text', u_agent, a_acct)) NOT LIKE 'ERROR%',
    'staff cannot read the switch');

  -- ---------- 3. what is due ----------
  n := n + 1; failed := failed || pg_temp.dj_ok(
    pg_temp.dj_due('qs-v1') @> ARRAY[i_rak, i_none, i_rak2] AND NOT (pg_temp.dj_due('qs-v1') @> ARRAY[i_enb])
    AND desk_judge_mode_for(a_acct, NULL) = 'shadow',
    'an upload of a shadow bank, or with no bank, is not due; or one of an off bank is');

  -- ---------- 3b. a try that stored nothing is bounded ----------
  x := desk_judge_attempt(i_none, 'qs-v1', 'TIMEOUT', false, now() - interval '20 minutes');
  n := n + 1; failed := failed || pg_temp.dj_ok(x = 1 AND pg_temp.dj_due('qs-v1') @> ARRAY[i_none],
    'one failed try older than 10 minutes took the upload off the list');
  x := desk_judge_attempt(i_none, 'qs-v1', 'TIMEOUT', false, now());
  n := n + 1; failed := failed || pg_temp.dj_ok(x = 2 AND NOT (pg_temp.dj_due('qs-v1') && ARRAY[i_none]),
    'an upload tried within 10 minutes is due again');
  UPDATE desk_judge_attempts SET last_at = now() - interval '1 hour' WHERE item_id = i_none;
  x := desk_judge_attempt(i_none, 'qs-v1', 'TIMEOUT', false, now() - interval '1 hour');
  n := n + 1; failed := failed || pg_temp.dj_ok(x = 3 AND NOT (pg_temp.dj_due('qs-v1') && ARRAY[i_none])
    AND pg_temp.dj_due('qs-v2') @> ARRAY[i_none],
    'an upload tried 3 times is still due, or the limit spilled into another version');
  x := desk_judge_attempt(i_rak2, 'qs-v7', NULL, true, now() - interval '1 day');
  n := n + 1; failed := failed || pg_temp.dj_ok(NOT (pg_temp.dj_due('qs-v7') && ARRAY[i_rak2])
    AND pg_temp.dj_try(format('SELECT desk_judge_attempt(%L, ''qs-v1'', ''not a code!'', false)::text', i_rak2))
        LIKE 'ERROR % INVALID:%',
    'a final try left the upload due, or free text was stored as an error');

  -- ---------- 4. recording: shadow shows nothing ----------
  x := desk_judgment_record(i_rak, 'qs-v1', sha, 120, rows3);
  n := n + 1; failed := failed || pg_temp.dj_ok(x = 3
    AND (SELECT count(*) FROM desk_judgments WHERE item_id = i_rak AND mode = 'shadow' AND band = 'none'
           AND NOT shown AND bank_code = 'RAK' AND latency_ms = 120 AND state_sha256 = sha) = 3,
    'a shadow judgment was not stored as shadow, unbanded and hidden');
  n := n + 1; failed := failed || pg_temp.dj_ok(desk_judgment_record(i_rak, 'qs-v1', sha, 99, rows3) = 0
    AND NOT (pg_temp.dj_due('qs-v1') && ARRAY[i_rak]) AND pg_temp.dj_due('qs-v2') @> ARRAY[i_rak],
    'recording is not once per upload and questions version');
  r := pg_temp.dj_try(format('SELECT desk_judgment_record(%L, ''qs-v3'', %L, 1, %L)::text', i_rak, sha,
    '[{"question_id": "J1", "answer": "Kite General Trading LLC", "probabilities": {}, "p_answer": 0.9}]'));
  n := n + 1; failed := failed || pg_temp.dj_ok(r LIKE 'ERROR 23514%',
    format('a free-text answer was stored (%s)', r));

  -- ---------- 5. bands come from the stored thresholds ----------
  j := desk_judge_threshold_set(u_owner, a_acct, 'J1', 0.9, 0.6);
  j := desk_judge_threshold_set(u_owner, a_acct, 'J2', 0.9, 0.6);
  x := desk_judgment_record(i_rak, 'qs-v2', sha, 50, rows3);
  n := n + 1; failed := failed || pg_temp.dj_ok(
    (SELECT band FROM desk_judgments WHERE item_id = i_rak AND question_version = 'qs-v2' AND question_id = 'J1') = 'strong'
    AND (SELECT band FROM desk_judgments WHERE item_id = i_rak AND question_version = 'qs-v2' AND question_id = 'J2') = 'possible'
    AND (SELECT band FROM desk_judgments WHERE item_id = i_rak AND question_version = 'qs-v2' AND question_id = 'J3') = 'none'
    AND NOT EXISTS (SELECT 1 FROM desk_judgments WHERE item_id = i_rak AND shown),
    'bands do not follow the thresholds, or a shadow band was shown');
  j := desk_judge_bank_set(u_owner, a_acct, 'RAK', 'on');
  x := desk_judgment_record(i_rak2, 'qs-v2', sha, 50, rows3);
  n := n + 1; failed := failed || pg_temp.dj_ok(
    (SELECT shown FROM desk_judgments WHERE item_id = i_rak2 AND question_id = 'J1')
    AND (SELECT shown FROM desk_judgments WHERE item_id = i_rak2 AND question_id = 'J2')
    AND NOT (SELECT shown FROM desk_judgments WHERE item_id = i_rak2 AND question_id = 'J3')
    AND (SELECT mode FROM desk_judgments WHERE item_id = i_rak2 AND question_id = 'J1') = 'on',
    'with the bank on, a banded answer was not shown or an unbanded one was');
  -- A no-bank upload stays shadow even with every bank on.
  x := desk_judgment_record(i_none, 'qs-v2', sha, 50, rows3);
  n := n + 1; failed := failed || pg_temp.dj_ok(
    NOT EXISTS (SELECT 1 FROM desk_judgments WHERE item_id = i_none AND (shown OR mode <> 'shadow')),
    'an upload with no bank was shown');
  -- A demoted Strong is not given (Possible still is).
  UPDATE desk_judge_thresholds SET demoted_at = now(), demoted_reason = 'test' WHERE account_id = a_acct AND question_id = 'J1';
  x := desk_judgment_record(i_rak2, 'qs-v4', sha, 50, rows3);
  n := n + 1; failed := failed || pg_temp.dj_ok(
    (SELECT band FROM desk_judgments WHERE item_id = i_rak2 AND question_version = 'qs-v4' AND question_id = 'J1') = 'possible',
    'a demoted Strong band was still given');
  j := desk_judge_threshold_set(u_owner, a_acct, 'J1', 0.9, 0.6);
  n := n + 1; failed := failed || pg_temp.dj_ok(
    (SELECT demoted_at IS NULL FROM desk_judge_thresholds WHERE account_id = a_acct AND question_id = 'J1'),
    'setting a threshold again did not clear its demotion');

  -- ---------- 6. the person's decision ----------
  UPDATE intake_items SET state = 'filed', filed_case_id = k_r, filed_kind = 'pending_doc', filed_doc_key = 'moa',
         decided_by = u_agent, decided_at = now() WHERE id = i_rak;
  n := n + 1; failed := failed || pg_temp.dj_ok(
    (SELECT human_decision FROM desk_judgments WHERE item_id = i_rak AND question_version = 'qs-v1' AND question_id = 'J1') = 'pending_doc'
    AND (SELECT human_decision FROM desk_judgments WHERE item_id = i_rak AND question_version = 'qs-v2' AND question_id = 'J2') = 'RAK'
    AND (SELECT human_decision FROM desk_judgments WHERE item_id = i_rak AND question_version = 'qs-v2' AND question_id = 'J3') = 'moa'
    AND (SELECT count(*) FROM desk_judgments WHERE item_id = i_rak AND decided_at IS NULL) = 0,
    'filing did not record the person''s kind, bank and document');
  UPDATE intake_items SET state = 'rejected', reject_reason = 'not ours', decided_by = u_agent, decided_at = now()
   WHERE id = i_rak2;
  n := n + 1; failed := failed || pg_temp.dj_ok(
    (SELECT bool_and(human_decision = 'rejected') FROM desk_judgments WHERE item_id = i_rak2),
    'rejecting did not record the decision');
  n := n + 1; failed := failed || pg_temp.dj_ok(NOT (pg_temp.dj_due('qs-v9') && ARRAY[i_rak, i_rak2]),
    'a sorted upload is still due');

  -- ---------- 7. precision ----------
  n := n + 1; failed := failed || pg_temp.dj_ok(pg_temp.dj_try(format(
    'SELECT count(*)::text FROM desk_judge_precision(%L, %L, now() - interval ''1 day'')', u_agent, a_acct))
    LIKE 'ERROR % NOT_ALLOWED:%', 'an agent read Jev''s precision');
  -- J1 strong on i_rak qs-v2 (right) and i_rak2 qs-v2 (the person rejected it: wrong).
  n := n + 1; failed := failed || pg_temp.dj_ok(
    (SELECT p.decided = 2 AND p.correct = 1 AND p.hit_rate = 0.5
       FROM desk_judge_precision(u_lead, a_acct, now() - interval '1 day', now() + interval '1 minute') p
      WHERE p.question_id = 'J1' AND p.band = 'strong' AND p.bank_code = 'RAK'),
    'precision does not count Strong answers against the person''s decisions');

  -- ---------- 7b. the daily precision check ----------
  -- J1 Strong so far: 2 decided, 1 right. 17 more (16 right): 19 < 20.
  INSERT INTO desk_judgments (account_id, item_id, bank_code, question_id, question_version, state_sha256,
    answer, probabilities, p_answer, mode, band, shown, latency_ms, human_decision, decided_at)
  SELECT a_acct, i_rak, 'RAK', 'J1', 'qs-d' || g, sha, 'new_case', '{}', 0.95, 'shadow', 'strong', false, 1,
         CASE WHEN g <= 16 THEN 'new_case' ELSE 'info' END, now()
    FROM generate_series(1, 17) g;
  -- J2: 20 Strong answers, all right.
  INSERT INTO desk_judgments (account_id, item_id, bank_code, question_id, question_version, state_sha256,
    answer, probabilities, p_answer, mode, band, shown, latency_ms, human_decision, decided_at)
  SELECT a_acct, i_rak, 'RAK', 'J2', 'qs-e' || g, sha, 'RAK', '{}', 0.95, 'shadow', 'strong', false, 1, 'RAK', now()
    FROM generate_series(1, 20) g;
  n := n + 1; failed := failed || pg_temp.dj_ok(
    NOT EXISTS (SELECT 1 FROM desk_judge_demote_due(now() + interval '1 minute') d WHERE d.account_id = a_acct)
    AND (SELECT demoted_at IS NULL FROM desk_judge_thresholds WHERE account_id = a_acct AND question_id = 'J1'),
    'Strong was demoted on fewer than 20 decided answers');
  INSERT INTO desk_judgments (account_id, item_id, bank_code, question_id, question_version, state_sha256,
    answer, probabilities, p_answer, mode, band, shown, latency_ms, human_decision, decided_at)
  VALUES (a_acct, i_rak, 'RAK', 'J1', 'qs-d18', sha, 'new_case', '{}', 0.95, 'shadow', 'strong', false, 1,
          'new_case', now());
  -- 20 decided, 18 right: 90% < 98%.
  n := n + 1; failed := failed || pg_temp.dj_ok(
    (SELECT d.question_id = 'J1' AND d.decided = 20 AND d.correct = 18 AND d.hit_rate = 0.9
            AND d.target = 0.98 AND d.lead_id = u_owner
       FROM desk_judge_demote_due(now() + interval '1 minute') d WHERE d.account_id = a_acct),
    'Strong below its target on 20 answers was not demoted and reported with the lead');
  n := n + 1; failed := failed || pg_temp.dj_ok(
    (SELECT demoted_at = now() + interval '1 minute' AND demoted_reason LIKE 'Strong was right 18 of 20 times%'
       FROM desk_judge_thresholds WHERE account_id = a_acct AND question_id = 'J1')
    AND (SELECT demoted_at IS NULL FROM desk_judge_thresholds WHERE account_id = a_acct AND question_id = 'J2'),
    'the demotion was not stored with its reason, or a question above its target was demoted');
  n := n + 1; failed := failed || pg_temp.dj_ok(
    (SELECT count(*) FROM desk_judge_demote_due(now() + interval '2 minutes') d WHERE d.account_id = a_acct) = 1
    AND (SELECT demoted_at = now() + interval '1 minute' FROM desk_judge_thresholds
          WHERE account_id = a_acct AND question_id = 'J1')
    AND NOT EXISTS (SELECT 1 FROM desk_judge_demote_due(now() + interval '2 days') d WHERE d.account_id = a_acct),
    'a demotion is not reported again within the day (for a failed task), re-stamped, or still reported after it');

  -- ---------- 8. switched off: nothing stored ----------
  j := desk_judge_set(u_owner, a_acct, false, 0.98);
  n := n + 1; failed := failed || pg_temp.dj_ok(desk_judgment_record(i_none, 'qs-v5', sha, 1, rows3) = 0
    AND desk_judge_mode_for(a_acct, 'RAK') = 'off' AND NOT (pg_temp.dj_due('qs-v5') && ARRAY[i_none]),
    'Jev switched off still stored or listed uploads');

  -- ---------- 9. grants ----------
  n := n + 1; failed := failed || pg_temp.dj_ok(
    NOT has_function_privilege('authenticated', 'public.desk_judgment_record(uuid, text, text, integer, jsonb)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.desk_judge_items_due(text, integer, timestamptz)', 'EXECUTE')
    AND NOT has_function_privilege('service_role', 'public.desk_judge_mode_for(uuid, text)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.desk_judgment_record(uuid, text, text, integer, jsonb)', 'EXECUTE')
    AND NOT has_table_privilege('authenticated', 'public.desk_judgments', 'SELECT')
    AND NOT has_table_privilege('service_role', 'public.desk_judgments', 'INSERT')
    AND NOT has_table_privilege('authenticated', 'public.desk_judge_attempts', 'SELECT')
    AND has_function_privilege('service_role', 'public.desk_judge_attempt(uuid, text, text, boolean, timestamptz)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.desk_judge_demote_due(timestamptz, integer)', 'EXECUTE')
    AND (SELECT bool_and(relforcerowsecurity) FROM pg_class
          WHERE oid IN ('public.desk_judgments'::regclass, 'public.desk_judge_settings'::regclass,
                        'public.desk_judge_banks'::regclass, 'public.desk_judge_thresholds'::regclass,
                        'public.desk_judge_attempts'::regclass)),
    'grants');

  RAISE EXCEPTION 'DJG_ROLLBACK';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'DJG_ROLLBACK' THEN RAISE; END IF;
  END;

  IF n <> 30 THEN RAISE EXCEPTION 'verify-desk-judgments: only % checks ran', n; END IF;
  failed := array_remove(failed, NULL);
  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-desk-judgments failed: %', array_to_string(failed, '; ');
  END IF;
  RAISE NOTICE 'verify-desk-judgments: % checks passed', n;
END $verify$;
