-- Behavioural regression suite for the change checker (427).
--
-- The settings and findings CHECKs list exactly change_check_keys(); a
-- missing settings row is on and an unknown key is off; change_check_set
-- lets an owner or admin of the ACTIVE workspace turn a check off and on,
-- refuses a team leader, an agent, anon, an unknown key and NULL, and
-- never reaches another workspace's row; members read their workspace's
-- switches, others do not, and no client writes them directly. Findings:
-- the maker, the checker, an admin and a reader of the case see one, an
-- unrelated agent and another workspace do not; no client inserts or
-- updates them; change_check_dismiss lets the maker, the checker or an
-- admin set an open finding aside (once), refuses anyone else, anon and a
-- resolved finding. change_check_checker picks the coordinator, else the
-- agent's team leader, never the maker, never a deactivated person. The
-- change_check_failed bell is accepted and its push opens the case. A
-- move to Approved or Funded records the doc keys requested or rejected
-- at that moment (change_check_stage_docs; an empty list when none), a
-- move to another stage records nothing, a later change to a document
-- leaves the record as it was, and no client reads or writes it.
--
-- ONE statement, as verify-staff-assistant.sql: the fixtures (cc427-)
-- are rolled back by a sentinel exception and the collected results
-- survive. A writing call's result is taken first and its effect read in
-- a later statement.

DO $verify$
DECLARE
  u_aown   UUID := '00000000-0000-4000-8000-000000427001';
  u_aadm   UUID := '00000000-0000-4000-8000-000000427002';
  u_alead  UUID := '00000000-0000-4000-8000-000000427003';
  u_amk    UUID := '00000000-0000-4000-8000-000000427004';
  u_acoord UUID := '00000000-0000-4000-8000-000000427005';
  u_aoth   UUID := '00000000-0000-4000-8000-000000427006';
  u_achk   UUID := '00000000-0000-4000-8000-000000427007';
  u_bown   UUID := '00000000-0000-4000-8000-000000427008';
  a_acct   UUID;
  b_acct   UUID;
  w1       UUID;
  ct       UUID;
  grp      UUID;
  k        UUID;
  tm       UUID;
  f1       UUID;
  f2       UUID;
  f3       UUID;
  f4       UUID;
  nid      UUID;
  h1       BIGINT;
  h2       BIGINT;
  h3       BIGINT;
  r        TEXT;
  n        INT := 0;
  failed   TEXT[] := '{}';
BEGIN
  BEGIN
  -- Run a statement as p_role (NULL: as the current user) signed in as
  -- p_uid: a SELECT's value, 'ok', or 'ERROR <sqlstate>: <message>'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.cc_try(p_role text, p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text;
    BEGIN
      BEGIN
        IF p_role IS NOT NULL THEN
          PERFORM set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
          PERFORM set_config('request.jwt.claims',
            json_build_object('sub', p_uid, 'role', p_role)::text, true);
          EXECUTE format('SET LOCAL ROLE %I', p_role);
        END IF;
        IF p_sql ILIKE 'select%' THEN
          EXECUTE p_sql INTO v;
        ELSE
          EXECUTE p_sql;
        END IF;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN coalesce(v, 'ok');
      EXCEPTION WHEN OTHERS THEN
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ERROR ' || SQLSTATE || ': ' || SQLERRM;
      END;
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.cc_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  -- The quoted literals of a table's CHECK, sorted and comma-joined.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.cc_check_keys(p_table regclass, p_name text)
    RETURNS text LANGUAGE sql AS $body$
      SELECT string_agg(x, ',' ORDER BY x) FROM (
        SELECT DISTINCT q.m[1] AS x
          FROM pg_constraint c, regexp_matches(pg_get_constraintdef(c.oid), '''([^'']+)''', 'g') AS q(m)
         WHERE c.conrelid = p_table AND c.conname = p_name) s
    $body$
  $fn$;
  -- A finding as the superuser reads it: 'status/dismissed_by-is-set/resolved_at-is-set'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.cc_row(p_id uuid)
    RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce((SELECT f.status || '/' || coalesce(f.dismissed_by::text, '-') || '/' || (f.resolved_at IS NOT NULL)::text
                         FROM public.change_check_findings f WHERE f.id = p_id), 'none')
    $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_aown, 'cc427-aown@example.invalid'), (u_aadm, 'cc427-aadm@example.invalid'),
    (u_alead, 'cc427-alead@example.invalid'), (u_amk, 'cc427-amk@example.invalid'),
    (u_acoord, 'cc427-acoord@example.invalid'), (u_aoth, 'cc427-aoth@example.invalid'),
    (u_achk, 'cc427-achk@example.invalid'), (u_bown, 'cc427-bown@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_aown;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_bown;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision two accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'admin' WHERE user_id = u_aadm;
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id = u_alead;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent'
   WHERE user_id IN (u_amk, u_acoord, u_aoth, u_achk);
  DELETE FROM public.change_check_settings WHERE account_id IN (a_acct, b_acct);
  INSERT INTO teams (account_id, name, leader_user_id) VALUES (a_acct, 'cc427 team', u_alead) RETURNING id INTO tm;
  INSERT INTO team_members (team_id, user_id, account_id) VALUES (tm, u_amk, a_acct);
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_aown, a_acct, 'whapi', 'CC427-A1', 'x', 'connected', true) RETURNING id INTO w1;
  INSERT INTO contacts (account_id, user_id, phone, name)
  VALUES (a_acct, u_amk, '971500427001', 'CC427 1') RETURNING id INTO ct;
  SET CONSTRAINTS ALL IMMEDIATE;
  grp := (SELECT x.group_id FROM sg_open(a_acct, 'CC427-1', ct, w1, 'case 1', NULL,
            jsonb_build_array(jsonb_build_object('user_id', u_amk, 'label', 'agent')), NULL) x);
  k := (SELECT x.case_id FROM case_open(grp, 'ENBD', NULL, 'Card', NULL, NULL) x);
  IF k IS NULL OR NOT EXISTS (SELECT 1 FROM cases WHERE id = k AND agent_id = u_amk) THEN
    RAISE EXCEPTION 'fixture: the case was not opened with the maker as its agent';
  END IF;
  UPDATE cases SET coordinator_id = u_acoord WHERE id = k;

  -- ---------- 1. one list of keys ----------
  r := array_to_string(ARRAY(SELECT unnest(change_check_keys()) ORDER BY 1), ',');
  n := n + 1; failed := failed || pg_temp.cc_ok(
    r = 'case_file_expired_passed,case_file_wrong_contact,case_final_open_tasks,case_stage_docs_missing',
    'change_check_keys() is not the v1 list: ' || r);
  n := n + 1; failed := failed || pg_temp.cc_ok(
    pg_temp.cc_check_keys('public.change_check_settings', 'change_check_settings_key_check') = r
    AND pg_temp.cc_check_keys('public.change_check_findings', 'change_check_findings_key_check') = r,
    'a table CHECK and change_check_keys() differ');

  -- ---------- 2. a missing row is on ----------
  n := n + 1; failed := failed || pg_temp.cc_ok(
    (SELECT bool_and(change_check_enabled(a_acct, x)) FROM unnest(change_check_keys()) x)
    AND change_check_enabled(a_acct, 'no_such_check') = false
    AND change_check_enabled(a_acct, NULL) = false,
    'with no rows a check is off, or an unknown key is on');
  n := n + 1; failed := failed || pg_temp.cc_ok(
    (SELECT column_default = 'true' AND is_nullable = 'NO' FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'change_check_settings' AND column_name = 'enabled'),
    'change_check_settings.enabled is not NOT NULL DEFAULT true');

  -- ---------- 3. the writer ----------
  r := pg_temp.cc_try('authenticated', u_aadm, 'SELECT public.change_check_set(''case_final_open_tasks'', false)');
  n := n + 1; failed := failed || pg_temp.cc_ok(r::jsonb ->> 'enabled' = 'false', 'admin of A, off (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cc_ok(
    change_check_enabled(a_acct, 'case_final_open_tasks') = false
    AND change_check_enabled(a_acct, 'case_stage_docs_missing') = true
    AND change_check_enabled(b_acct, 'case_final_open_tasks') = true
    AND (SELECT updated_by FROM change_check_settings WHERE account_id = a_acct AND check_key = 'case_final_open_tasks') = u_aadm,
    'after off: the check is on, another check or workspace moved, or updated_by is wrong');
  r := pg_temp.cc_try('authenticated', u_aown, 'SELECT public.change_check_set(''case_final_open_tasks'', true)');
  n := n + 1; failed := failed || pg_temp.cc_ok(r::jsonb ->> 'enabled' = 'true', 'owner of A, on (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cc_ok(change_check_enabled(a_acct, 'case_final_open_tasks') = true,
    'after on, the check is still off');

  -- Refusals.
  r := pg_temp.cc_try('authenticated', u_alead, 'SELECT public.change_check_set(''case_final_open_tasks'', false)');
  n := n + 1; failed := failed || pg_temp.cc_ok(r LIKE 'ERROR 42501%', 'a team leader of A set it (' || r || ')');
  r := pg_temp.cc_try('authenticated', u_amk, 'SELECT public.change_check_set(''case_final_open_tasks'', false)');
  n := n + 1; failed := failed || pg_temp.cc_ok(r LIKE 'ERROR 42501%', 'an agent of A set it (' || r || ')');
  r := pg_temp.cc_try('anon', NULL, 'SELECT public.change_check_set(''case_final_open_tasks'', false)');
  n := n + 1; failed := failed || pg_temp.cc_ok(r LIKE 'ERROR 42501%', 'anon executed it (' || r || ')');
  r := pg_temp.cc_try('authenticated', u_aadm, 'SELECT public.change_check_set(''no_such_check'', false)');
  n := n + 1; failed := failed || pg_temp.cc_ok(r LIKE 'ERROR 22023%', 'an unknown key was taken (' || r || ')');
  r := pg_temp.cc_try('authenticated', u_aadm, 'SELECT public.change_check_set(''case_final_open_tasks'', NULL)');
  n := n + 1; failed := failed || pg_temp.cc_ok(r LIKE 'ERROR 22023%', 'NULL was taken (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cc_ok(change_check_enabled(a_acct, 'case_final_open_tasks') = true,
    'a refused call moved the switch');
  -- The owner of B writes B's row, never A's.
  r := pg_temp.cc_try('authenticated', u_bown, 'SELECT public.change_check_set(''case_file_wrong_contact'', false)');
  n := n + 1; failed := failed || pg_temp.cc_ok(r::jsonb ->> 'enabled' = 'false', 'owner of B, off (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cc_ok(
    change_check_enabled(b_acct, 'case_file_wrong_contact') = false
    AND change_check_enabled(a_acct, 'case_file_wrong_contact') = true,
    'the owner of B reached A, or B''s switch did not move');
  r := pg_temp.cc_try('authenticated', u_aadm, format(
    'INSERT INTO public.change_check_settings (account_id, check_key, enabled) VALUES (%L, ''case_file_expired_passed'', false)', a_acct));
  n := n + 1; failed := failed || pg_temp.cc_ok(r LIKE 'ERROR 42501%', 'a direct INSERT by an admin was not refused (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cc_ok(
    NOT has_function_privilege('anon', 'public.change_check_set(text, boolean)', 'EXECUTE')
    AND has_function_privilege('authenticated', 'public.change_check_set(text, boolean)', 'EXECUTE')
    AND NOT has_table_privilege('authenticated', 'public.change_check_settings', 'UPDATE')
    AND NOT has_table_privilege('anon', 'public.change_check_settings', 'SELECT'),
    'settings grants: anon executes the writer or reads, or a client may update');

  -- Who reads the switches.
  r := pg_temp.cc_try('authenticated', u_amk, format(
    'SELECT count(*)::text FROM public.change_check_settings WHERE account_id = %L', a_acct));
  n := n + 1; failed := failed || pg_temp.cc_ok(r = '1', 'an agent of A cannot read A''s switches (' || r || ')');
  r := pg_temp.cc_try('authenticated', u_bown, format(
    'SELECT count(*)::text FROM public.change_check_settings WHERE account_id = %L', a_acct));
  n := n + 1; failed := failed || pg_temp.cc_ok(r = '0', 'a member of B reads A''s switches (' || r || ')');

  -- ---------- 4. findings: who sees them ----------
  INSERT INTO change_check_findings (account_id, check_key, case_id, source_table, source_id, maker_user_id, checker_user_id, evidence)
  VALUES (a_acct, 'case_stage_docs_missing', k, 'case_stage_history', 'cc427-1', u_amk, u_acoord,
          jsonb_build_object('stage', 'Submitted', 'missing', jsonb_build_array('EMIRATES_ID')))
  RETURNING id INTO f1;
  -- Checker u_achk cannot read the case: they see it only as its checker.
  INSERT INTO change_check_findings (account_id, check_key, case_id, source_table, source_id, maker_user_id, checker_user_id)
  VALUES (a_acct, 'case_final_open_tasks', k, 'case_stage_history', 'cc427-2', u_alead, u_achk) RETURNING id INTO f2;
  INSERT INTO change_check_findings (account_id, check_key, case_id, source_table, source_id, maker_user_id, checker_user_id)
  VALUES (a_acct, 'case_file_wrong_contact', k, 'case_files', 'cc427-3', u_amk, NULL) RETURNING id INTO f3;
  INSERT INTO change_check_findings (account_id, check_key, case_id, source_table, source_id, maker_user_id, status, resolved_at)
  VALUES (a_acct, 'case_file_expired_passed', k, 'case_files', 'cc427-4', u_amk, 'resolved', now()) RETURNING id INTO f4;

  r := pg_temp.cc_try('authenticated', u_amk, format(
    'SELECT count(*)::text FROM public.change_check_findings WHERE id = %L', f1));
  n := n + 1; failed := failed || pg_temp.cc_ok(r = '1', 'the maker cannot see their finding (' || r || ')');
  r := pg_temp.cc_try('authenticated', u_aoth, format(
    'SELECT count(*)::text FROM public.change_check_findings WHERE case_id = %L', k));
  n := n + 1; failed := failed || pg_temp.cc_ok(r = '0', 'an unrelated agent sees findings (' || r || ')');
  r := pg_temp.cc_try('authenticated', u_achk, format(
    'SELECT string_agg(id::text, '','') FROM public.change_check_findings WHERE case_id = %L', k));
  n := n + 1; failed := failed || pg_temp.cc_ok(r = f2::text, 'the checker sees other than their own finding (' || r || ')');
  r := pg_temp.cc_try('authenticated', u_alead, format(
    'SELECT count(*)::text FROM public.change_check_findings WHERE case_id = %L', k));
  n := n + 1; failed := failed || pg_temp.cc_ok(r = '4', 'the agent''s team leader (a case reader) does not see all four (' || r || ')');
  r := pg_temp.cc_try('authenticated', u_aadm, format(
    'SELECT count(*)::text FROM public.change_check_findings WHERE case_id = %L', k));
  n := n + 1; failed := failed || pg_temp.cc_ok(r = '4', 'an admin of A does not see all four (' || r || ')');
  r := pg_temp.cc_try('authenticated', u_bown, format(
    'SELECT count(*)::text FROM public.change_check_findings WHERE case_id = %L', k));
  n := n + 1; failed := failed || pg_temp.cc_ok(r = '0', 'the owner of B sees A''s findings (' || r || ')');
  r := pg_temp.cc_try('anon', NULL, 'SELECT count(*)::text FROM public.change_check_findings');
  n := n + 1; failed := failed || pg_temp.cc_ok(r LIKE 'ERROR 42501%', 'anon reads findings (' || r || ')');

  -- Only the service role writes.
  r := pg_temp.cc_try('authenticated', u_amk, format(
    'INSERT INTO public.change_check_findings (account_id, check_key, case_id, source_table, source_id) VALUES (%L, ''case_stage_docs_missing'', %L, ''x'', ''cc427-9'')', a_acct, k));
  n := n + 1; failed := failed || pg_temp.cc_ok(r LIKE 'ERROR 42501%', 'a client inserted a finding (' || r || ')');
  r := pg_temp.cc_try('authenticated', u_aadm, format(
    'UPDATE public.change_check_findings SET status = ''dismissed'', resolved_at = now() WHERE id = %L', f1));
  n := n + 1; failed := failed || pg_temp.cc_ok(r LIKE 'ERROR 42501%', 'an admin updated a finding directly (' || r || ')');
  r := pg_temp.cc_try('service_role', NULL, format(
    'INSERT INTO public.change_check_findings (account_id, check_key, case_id, source_table, source_id) VALUES (%L, ''case_stage_docs_missing'', %L, ''x'', ''cc427-9'')', a_acct, k));
  n := n + 1; failed := failed || pg_temp.cc_ok(r = 'ok', 'the service role cannot insert a finding (' || r || ')');

  -- Shape.
  r := pg_temp.cc_try(NULL, NULL, format(
    'INSERT INTO public.change_check_findings (account_id, check_key, case_id, source_table, source_id) VALUES (%L, ''case_stage_docs_missing'', %L, ''case_stage_history'', ''cc427-1'')', a_acct, k));
  n := n + 1; failed := failed || pg_temp.cc_ok(r LIKE 'ERROR 23505%', 'a second finding for the same change was taken (' || r || ')');
  r := pg_temp.cc_try(NULL, NULL, format(
    'INSERT INTO public.change_check_findings (account_id, check_key, case_id, source_table, source_id, evidence) VALUES (%L, ''case_stage_docs_missing'', %L, ''x'', ''cc427-10'', ''"text"'')', a_acct, k));
  n := n + 1; failed := failed || pg_temp.cc_ok(r LIKE 'ERROR 23514%', 'evidence that is not an object was taken (' || r || ')');
  r := pg_temp.cc_try(NULL, NULL, format(
    'INSERT INTO public.change_check_findings (account_id, check_key, case_id, source_table, source_id, evidence) VALUES (%L, ''case_stage_docs_missing'', %L, ''x'', ''cc427-11'', jsonb_build_object(''t'', repeat(''x'', 5000)))', a_acct, k));
  n := n + 1; failed := failed || pg_temp.cc_ok(r LIKE 'ERROR 23514%', 'oversized evidence was taken (' || r || ')');
  r := pg_temp.cc_try(NULL, NULL, format(
    'INSERT INTO public.change_check_findings (account_id, check_key, case_id, source_table, source_id, resolved_at) VALUES (%L, ''case_stage_docs_missing'', %L, ''x'', ''cc427-12'', now())', a_acct, k));
  n := n + 1; failed := failed || pg_temp.cc_ok(r LIKE 'ERROR 23514%', 'an open finding with resolved_at was taken (' || r || ')');
  r := pg_temp.cc_try(NULL, NULL, format(
    'INSERT INTO public.change_check_findings (account_id, check_key, case_id, source_table, source_id) VALUES (%L, ''case_stage_docs_missing'', %L, ''x'', ''cc427-13'')', b_acct, k));
  n := n + 1; failed := failed || pg_temp.cc_ok(r LIKE 'ERROR 23503%', 'a finding in B on A''s case was taken (' || r || ')');

  -- ---------- 5. dismiss ----------
  r := pg_temp.cc_try('authenticated', u_aoth, format('SELECT public.change_check_dismiss(%L)', f1));
  n := n + 1; failed := failed || pg_temp.cc_ok(r LIKE 'ERROR 42501%', 'an unrelated agent dismissed (' || r || ')');
  r := pg_temp.cc_try('authenticated', u_alead, format('SELECT public.change_check_dismiss(%L)', f1));
  n := n + 1; failed := failed || pg_temp.cc_ok(r LIKE 'ERROR 42501%', 'a case reader who is not maker, checker or admin dismissed (' || r || ')');
  r := pg_temp.cc_try('authenticated', u_bown, format('SELECT public.change_check_dismiss(%L)', f1));
  n := n + 1; failed := failed || pg_temp.cc_ok(r LIKE 'ERROR 42501%', 'the owner of B dismissed A''s finding (' || r || ')');
  r := pg_temp.cc_try('anon', NULL, format('SELECT public.change_check_dismiss(%L)', f1));
  n := n + 1; failed := failed || pg_temp.cc_ok(r LIKE 'ERROR 42501%', 'anon dismissed (' || r || ')');
  r := pg_temp.cc_try('authenticated', u_amk, 'SELECT public.change_check_dismiss(NULL)');
  n := n + 1; failed := failed || pg_temp.cc_ok(r LIKE 'ERROR 22023%', 'NULL was taken (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cc_ok(pg_temp.cc_row(f1) = 'open/-/false', 'a refused dismiss changed the finding: ' || pg_temp.cc_row(f1));
  r := pg_temp.cc_try('authenticated', u_amk, format('SELECT public.change_check_dismiss(%L)', f1));
  n := n + 1; failed := failed || pg_temp.cc_ok(r::jsonb ->> 'status' = 'dismissed', 'the maker could not dismiss (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cc_ok(pg_temp.cc_row(f1) = 'dismissed/' || u_amk || '/true', 'after the maker''s dismiss: ' || pg_temp.cc_row(f1));
  -- Again, by the admin: answered as it stands, still the maker's.
  r := pg_temp.cc_try('authenticated', u_aadm, format('SELECT public.change_check_dismiss(%L)', f1));
  n := n + 1; failed := failed || pg_temp.cc_ok(r::jsonb ->> 'status' = 'dismissed' AND r::jsonb ->> 'dismissed_by' = u_amk::text,
    'a second dismiss was not answered as it stands (' || r || ')');
  r := pg_temp.cc_try('authenticated', u_achk, format('SELECT public.change_check_dismiss(%L)', f2));
  n := n + 1; failed := failed || pg_temp.cc_ok(r::jsonb ->> 'status' = 'dismissed', 'the checker could not dismiss (' || r || ')');
  -- f3 has no checker: a NULL in the who-may check must still refuse a
  -- reader who is neither its maker nor an admin.
  r := pg_temp.cc_try('authenticated', u_alead, format('SELECT public.change_check_dismiss(%L)', f3));
  n := n + 1; failed := failed || pg_temp.cc_ok(r LIKE 'ERROR 42501%', 'a non-maker dismissed a finding with no checker (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cc_ok(pg_temp.cc_row(f3) = 'open/-/false', 'a refused dismiss changed f3: ' || pg_temp.cc_row(f3));
  r := pg_temp.cc_try('authenticated', u_aadm, format('SELECT public.change_check_dismiss(%L)', f3));
  n := n + 1; failed := failed || pg_temp.cc_ok(r::jsonb ->> 'status' = 'dismissed', 'an admin could not dismiss (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cc_ok(pg_temp.cc_row(f2) = 'dismissed/' || u_achk || '/true'
    AND pg_temp.cc_row(f3) = 'dismissed/' || u_aadm || '/true',
    'after the checker''s and admin''s dismiss: ' || pg_temp.cc_row(f2) || ' ' || pg_temp.cc_row(f3));
  r := pg_temp.cc_try('authenticated', u_amk, format('SELECT public.change_check_dismiss(%L)', f4));
  n := n + 1; failed := failed || pg_temp.cc_ok(r LIKE 'ERROR 55000%', 'a resolved finding was dismissed (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cc_ok(pg_temp.cc_row(f4) = 'resolved/-/true', 'the resolved finding changed: ' || pg_temp.cc_row(f4));

  -- ---------- 6. who checks ----------
  n := n + 1; failed := failed || pg_temp.cc_ok(change_check_checker(k, u_amk) = u_acoord, 'the coordinator is not the checker');
  n := n + 1; failed := failed || pg_temp.cc_ok(change_check_checker(k, NULL) = u_acoord, 'with no maker the coordinator is not the checker');
  n := n + 1; failed := failed || pg_temp.cc_ok(change_check_checker(k, u_acoord) = u_alead,
    'the coordinator as maker did not fall to the team leader');
  UPDATE cases SET coordinator_id = NULL WHERE id = k;
  n := n + 1; failed := failed || pg_temp.cc_ok(change_check_checker(k, u_amk) = u_alead, 'with no coordinator the team leader is not the checker');
  n := n + 1; failed := failed || pg_temp.cc_ok(change_check_checker(k, u_alead) IS NULL, 'the team leader as maker was their own checker');
  UPDATE cases SET coordinator_id = u_acoord WHERE id = k;
  UPDATE profiles SET deactivated_at = now() WHERE user_id = u_acoord;
  n := n + 1; failed := failed || pg_temp.cc_ok(change_check_checker(k, u_amk) = u_alead, 'a deactivated coordinator is the checker');
  DELETE FROM team_members WHERE team_id = tm;
  n := n + 1; failed := failed || pg_temp.cc_ok(change_check_checker(k, u_amk) IS NULL, 'an agent with no team has a checker');
  n := n + 1; failed := failed || pg_temp.cc_ok(change_check_checker(gen_random_uuid(), u_amk) IS NULL, 'an unknown case has a checker');
  n := n + 1; failed := failed || pg_temp.cc_ok(
    NOT has_function_privilege('authenticated', 'public.change_check_checker(uuid, uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.change_check_checker(uuid, uuid)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.change_check_checker(uuid, uuid)', 'EXECUTE'),
    'change_check_checker grants: a client may call it, or the service role may not');

  -- ---------- 7. the bell ----------
  BEGIN
    INSERT INTO notifications (account_id, user_id, type, title, body, meta)
    VALUES (a_acct, u_amk, 'change_check_failed', 'Check failed', 'b',
            jsonb_build_object('case_id', k, 'finding_id', f1, 'check_key', 'case_stage_docs_missing'))
    RETURNING id INTO nid;
  EXCEPTION WHEN check_violation THEN
    nid := NULL;
  END;
  n := n + 1; failed := failed || pg_temp.cc_ok(nid IS NOT NULL, 'change_check_failed refused by notifications_type_check');
  n := n + 1; failed := failed || pg_temp.cc_ok(
    nid IS NOT NULL AND push_bell_url((SELECT x FROM notifications x WHERE x.id = nid)) = '/cases/' || k,
    'push_bell_url of the bell does not open the case');
  UPDATE notifications SET meta = '{}'::jsonb WHERE id = nid;
  n := n + 1; failed := failed || pg_temp.cc_ok(
    nid IS NOT NULL AND push_bell_url((SELECT x FROM notifications x WHERE x.id = nid)) = '/notifications',
    'push_bell_url of a bell without a case is not /notifications');
  UPDATE notifications SET type = 'work_handed_over' WHERE id = nid;
  n := n + 1; failed := failed || pg_temp.cc_ok(
    nid IS NOT NULL AND push_bell_url((SELECT x FROM notifications x WHERE x.id = nid)) = '/inbox'
    AND position('''whatsapp_reconnect_reminder''' IN (SELECT pg_get_constraintdef(oid) FROM pg_constraint
       WHERE conrelid = 'public.notifications'::regclass AND conname = 'notifications_type_check')) > 0,
    'an older type left the constraint or stopped leading where it did');

  -- ---------- 8. the documents missing at a move ----------
  INSERT INTO case_documents (case_id, account_id, doc_key, status, file_ref, updated_by) VALUES
    (k, a_acct, 'emirates_id', 'requested', NULL, u_amk),
    (k, a_acct, 'salary_certificate', 'received', 'cc427-file-1', u_amk),
    (k, a_acct, 'bank_statement', 'rejected', NULL, u_amk);
  INSERT INTO case_stage_history (case_id, account_id, from_stage, to_stage, actor_id, actor_role)
  VALUES (k, a_acct, 'Submitted', 'Approved', u_amk, 'agent') RETURNING id INTO h1;
  INSERT INTO case_stage_history (case_id, account_id, from_stage, to_stage, actor_id, actor_role)
  VALUES (k, a_acct, 'Approved', 'Submitted', u_amk, 'agent') RETURNING id INTO h2;
  n := n + 1; failed := failed || pg_temp.cc_ok(
    (SELECT array_to_string(s.doc_keys, ',') = 'bank_statement,emirates_id'
            AND s.account_id = a_acct AND s.case_id = k
       FROM change_check_stage_docs s WHERE s.history_id = h1),
    'a move to Approved did not record the requested and rejected doc keys: '
      || coalesce((SELECT array_to_string(s.doc_keys, ',') FROM change_check_stage_docs s WHERE s.history_id = h1), 'no row'));
  n := n + 1; failed := failed || pg_temp.cc_ok(
    NOT EXISTS (SELECT 1 FROM change_check_stage_docs s WHERE s.history_id = h2),
    'a move to a stage that needs no documents recorded them');
  -- A re-request and a later rejection leave the move's record alone.
  UPDATE case_documents SET updated_at = now() + interval '1 minute' WHERE case_id = k AND doc_key = 'emirates_id';
  UPDATE case_documents SET status = 'rejected', file_ref = NULL WHERE case_id = k AND doc_key = 'salary_certificate';
  n := n + 1; failed := failed || pg_temp.cc_ok(
    (SELECT array_to_string(s.doc_keys, ',') FROM change_check_stage_docs s WHERE s.history_id = h1) = 'bank_statement,emirates_id',
    'a later document change rewrote the move''s record');
  UPDATE case_documents SET status = 'received', file_ref = 'cc427-file-2' WHERE case_id = k;
  INSERT INTO case_stage_history (case_id, account_id, from_stage, to_stage, actor_id, actor_role)
  VALUES (k, a_acct, 'Approved', 'Funded', u_amk, 'agent') RETURNING id INTO h3;
  n := n + 1; failed := failed || pg_temp.cc_ok(
    (SELECT cardinality(s.doc_keys) = 0 FROM change_check_stage_docs s WHERE s.history_id = h3),
    'a move to Funded with nothing missing did not record an empty list');
  r := pg_temp.cc_try('authenticated', u_aadm, 'SELECT count(*)::text FROM public.change_check_stage_docs');
  n := n + 1; failed := failed || pg_temp.cc_ok(r LIKE 'ERROR 42501%', 'an admin reads the move records (' || r || ')');
  r := pg_temp.cc_try('service_role', NULL, format(
    'SELECT array_to_string(doc_keys, '','') FROM public.change_check_stage_docs WHERE history_id = %s', h1));
  n := n + 1; failed := failed || pg_temp.cc_ok(r = 'bank_statement,emirates_id', 'the service role cannot read a move record (' || r || ')');
  n := n + 1; failed := failed || pg_temp.cc_ok(
    NOT has_table_privilege('authenticated', 'public.change_check_stage_docs', 'SELECT')
    AND NOT has_table_privilege('anon', 'public.change_check_stage_docs', 'SELECT')
    AND NOT has_table_privilege('service_role', 'public.change_check_stage_docs', 'INSERT')
    AND NOT has_table_privilege('service_role', 'public.change_check_stage_docs', 'UPDATE')
    AND (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.change_check_stage_docs'::regclass)
    AND NOT has_function_privilege('authenticated', 'private.change_check_stage_docs_take()', 'EXECUTE')
    AND NOT has_function_privilege('service_role', 'private.change_check_stage_docs_take()', 'EXECUTE'),
    'move record grants: a client reads it, someone but the trigger writes it, or RLS is off');

  -- Undo every fixture; `failed` and `n` survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZT427', MESSAGE = 'verify-change-checks rollback';
  EXCEPTION WHEN SQLSTATE 'ZT427' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'change checks verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'change checks verification passed (% checks)', n;
END
$verify$;
