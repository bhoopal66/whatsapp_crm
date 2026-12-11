-- Behavioural regression suite for the staff assistant switch (420).
--
-- ai_usage_log_mode_check takes 'staff_assist' and still refuses an
-- unknown mode; inbox_assistant_settings.staff_assistant_enabled is
-- NOT NULL DEFAULT false; staff_assistant_set_enabled() lets an admin of
-- the ACTIVE workspace turn it on and off, refuses an agent and NULL,
-- cannot reach another workspace's row, is not executable by anon; it
-- and 343's inbox_assistant_set_enabled() never move each other's
-- column; members of the workspace read the row, others do not; no
-- client writes the table directly.
--
-- ONE statement, as verify-staff-alerts.sql: the fixtures are rolled
-- back by a sentinel exception and the collected results survive. A
-- writing call's result is taken first and its effect read in a later
-- statement.

DO $verify$
DECLARE
  u_aown UUID := '00000000-0000-4000-8000-000000420001';
  u_aadm UUID := '00000000-0000-4000-8000-000000420002';
  u_aag  UUID := '00000000-0000-4000-8000-000000420003';
  u_bown UUID := '00000000-0000-4000-8000-000000420004';
  u_badm UUID := '00000000-0000-4000-8000-000000420005';
  a_acct UUID;
  b_acct UUID;
  r      TEXT;
  n      INT := 0;
  failed TEXT[] := '{}';
BEGIN
  BEGIN
  -- Run a statement as p_role (NULL: as the current user) signed in as
  -- p_uid: a SELECT's value, 'ok', or 'ERROR <sqlstate>: <message>'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.sa_try(p_role text, p_uid uuid, p_sql text)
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
    CREATE FUNCTION pg_temp.sa_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  -- The row as the superuser reads it: 'enabled/staff', or 'none'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.sa_row(p_account uuid)
    RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce((SELECT s.enabled::text || '/' || s.staff_assistant_enabled::text
                         FROM public.inbox_assistant_settings s WHERE s.account_id = p_account), 'none')
    $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_aown, 'sa420-aown@example.invalid'), (u_aadm, 'sa420-aadm@example.invalid'),
    (u_aag, 'sa420-aag@example.invalid'), (u_bown, 'sa420-bown@example.invalid'),
    (u_badm, 'sa420-badm@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_aown;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_bown;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision two accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'admin' WHERE user_id = u_aadm;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id = u_aag;
  UPDATE profiles SET account_id = b_acct, account_role = 'admin' WHERE user_id = u_badm;
  DELETE FROM public.inbox_assistant_settings WHERE account_id IN (a_acct, b_acct);

  -- ---------- 1. the usage mode ----------
  r := pg_temp.sa_try(NULL, NULL, format(
    'INSERT INTO ai_usage_log (account_id, mode, provider, model) VALUES (%L, ''staff_assist'', ''openai'', ''m'')', a_acct));
  n := n + 1; failed := failed || pg_temp.sa_ok(r = 'ok', 'the CHECK refuses staff_assist (' || r || ')');
  r := pg_temp.sa_try(NULL, NULL, format(
    'INSERT INTO ai_usage_log (account_id, mode, provider, model) VALUES (%L, ''foo'', ''openai'', ''m'')', a_acct));
  n := n + 1; failed := failed || pg_temp.sa_ok(r LIKE 'ERROR 23514%', 'the CHECK takes foo (' || r || ')');
  n := n + 1; failed := failed || pg_temp.sa_ok(
    (SELECT convalidated FROM pg_constraint
      WHERE conrelid = 'public.ai_usage_log'::regclass AND conname = 'ai_usage_log_mode_check'),
    'ai_usage_log_mode_check is not validated');

  -- ---------- 2. the column ----------
  n := n + 1; failed := failed || pg_temp.sa_ok(
    (SELECT is_nullable = 'NO' AND column_default = 'false' FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'inbox_assistant_settings'
        AND column_name = 'staff_assistant_enabled'),
    'staff_assistant_enabled is not NOT NULL DEFAULT false');
  -- 343's writer makes a row: the staff switch starts off.
  r := pg_temp.sa_try('authenticated', u_aadm, 'SELECT public.inbox_assistant_set_enabled(true)');
  n := n + 1; failed := failed || pg_temp.sa_ok(r::jsonb ->> 'enabled' = 'true', 'inbox_assistant_set_enabled(true) (' || r || ')');
  r := pg_temp.sa_row(a_acct);
  n := n + 1; failed := failed || pg_temp.sa_ok(r = 'true/false', 'a row made by 343''s writer: ' || r);

  -- ---------- 3. the writer ----------
  r := pg_temp.sa_try('authenticated', u_aadm, 'SELECT public.staff_assistant_set_enabled(true)');
  n := n + 1; failed := failed || pg_temp.sa_ok(r::jsonb ->> 'enabled' = 'true', 'admin of A, on (' || r || ')');
  r := pg_temp.sa_row(a_acct);
  n := n + 1; failed := failed || pg_temp.sa_ok(r = 'true/true', 'after on, the inbox switch moved or staff did not: ' || r);
  r := pg_temp.sa_try('authenticated', u_aadm, 'SELECT public.staff_assistant_set_enabled(false)');
  n := n + 1; failed := failed || pg_temp.sa_ok(r::jsonb ->> 'enabled' = 'false', 'admin of A, off (' || r || ')');
  r := pg_temp.sa_row(a_acct);
  n := n + 1; failed := failed || pg_temp.sa_ok(r = 'true/false', 'after off: ' || r);
  r := pg_temp.sa_try('authenticated', u_aown, 'SELECT public.staff_assistant_set_enabled(true)');
  n := n + 1; failed := failed || pg_temp.sa_ok(r::jsonb ->> 'enabled' = 'true', 'owner of A, on (' || r || ')');
  -- 343's writer leaves the staff column alone.
  r := pg_temp.sa_try('authenticated', u_aadm, 'SELECT public.inbox_assistant_set_enabled(false)');
  n := n + 1; failed := failed || pg_temp.sa_ok(r::jsonb ->> 'enabled' = 'false', 'inbox_assistant_set_enabled(false) (' || r || ')');
  r := pg_temp.sa_row(a_acct);
  n := n + 1; failed := failed || pg_temp.sa_ok(r = 'false/true', 'inbox_assistant_set_enabled moved the staff switch: ' || r);

  -- Refusals.
  r := pg_temp.sa_try('authenticated', u_aag, 'SELECT public.staff_assistant_set_enabled(false)');
  n := n + 1; failed := failed || pg_temp.sa_ok(r LIKE 'ERROR 42501%', 'an agent of A set it (' || r || ')');
  r := pg_temp.sa_try('authenticated', u_aadm, 'SELECT public.staff_assistant_set_enabled(NULL)');
  n := n + 1; failed := failed || pg_temp.sa_ok(r LIKE 'ERROR 22023%', 'NULL was taken (' || r || ')');
  r := pg_temp.sa_try('anon', NULL, 'SELECT public.staff_assistant_set_enabled(false)');
  n := n + 1; failed := failed || pg_temp.sa_ok(r LIKE 'ERROR 42501%', 'anon executed it (' || r || ')');
  n := n + 1; failed := failed || pg_temp.sa_ok(
    NOT has_function_privilege('anon', 'public.staff_assistant_set_enabled(boolean)', 'EXECUTE')
    AND has_function_privilege('authenticated', 'public.staff_assistant_set_enabled(boolean)', 'EXECUTE'),
    'EXECUTE grants: anon has it or authenticated lacks it');
  -- An admin of B writes B's row, never A's.
  r := pg_temp.sa_try('authenticated', u_badm, 'SELECT public.staff_assistant_set_enabled(false)');
  n := n + 1; failed := failed || pg_temp.sa_ok(r::jsonb ->> 'enabled' = 'false', 'admin of B, off (' || r || ')');
  r := pg_temp.sa_row(a_acct) || ' ' || pg_temp.sa_row(b_acct);
  n := n + 1; failed := failed || pg_temp.sa_ok(r = 'false/true false/false', 'admin of B reached A, or B''s row is wrong: ' || r);
  r := pg_temp.sa_try('authenticated', u_aadm,
    format('UPDATE public.inbox_assistant_settings SET staff_assistant_enabled = false WHERE account_id = %L', a_acct));
  n := n + 1; failed := failed || pg_temp.sa_ok(r LIKE 'ERROR 42501%', 'a direct UPDATE by an admin was not refused (' || r || ')');
  n := n + 1; failed := failed || pg_temp.sa_ok(
    NOT has_table_privilege('authenticated', 'public.inbox_assistant_settings', 'INSERT')
    AND NOT has_table_privilege('authenticated', 'public.inbox_assistant_settings', 'UPDATE')
    AND NOT has_table_privilege('anon', 'public.inbox_assistant_settings', 'SELECT'),
    'inbox_assistant_settings grants: a client may write it, or anon read it');

  -- ---------- 4. who reads it ----------
  r := pg_temp.sa_try('authenticated', u_aag, format(
    'SELECT staff_assistant_enabled::text FROM public.inbox_assistant_settings WHERE account_id = %L', a_acct));
  n := n + 1; failed := failed || pg_temp.sa_ok(r = 'true', 'an agent of A cannot read A''s switch (' || r || ')');
  r := pg_temp.sa_try('authenticated', u_bown, format(
    'SELECT count(*)::text FROM public.inbox_assistant_settings WHERE account_id = %L', a_acct));
  n := n + 1; failed := failed || pg_temp.sa_ok(r = '0', 'a member of B reads A''s switch (' || r || ')');

  -- Undo every fixture; `failed` and `n` survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZT420', MESSAGE = 'verify-staff-assistant rollback';
  EXCEPTION WHEN SQLSTATE 'ZT420' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'staff assistant verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'staff assistant verification passed (% checks)', n;
END
$verify$;
