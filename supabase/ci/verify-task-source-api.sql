-- Migration 381: tasks from the public API. The service role writes a
-- task with source 'api'; a member cannot (the insert policy keeps
-- them to 'manual' and 'chat'); one idempotency key per account holds
-- one task; an unknown source is still refused. Rolled back.
DO $verify$
DECLARE
  u_own   uuid := '00000000-0000-4000-8000-000000379001';
  u_agent uuid := '00000000-0000-4000-8000-000000379002';
  a_acct  uuid;
  c_id    uuid;
  r       text;
  n       int := 0;
  failed  text[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ts_try(p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text; st text;
    BEGIN
      BEGIN
        PERFORM set_config('request.jwt.claim.sub', p_uid::text, true);
        PERFORM set_config('request.jwt.claims',
          json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
        SET LOCAL ROLE authenticated;
        EXECUTE p_sql INTO v;
        RESET ROLE;
        PERFORM set_config('request.jwt.claims', '', true);
        PERFORM set_config('request.jwt.claim.sub', '', true);
        RETURN coalesce(v, 'ok');
      EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS st = RETURNED_SQLSTATE;
        RESET ROLE;
        PERFORM set_config('request.jwt.claims', '', true);
        PERFORM set_config('request.jwt.claim.sub', '', true);
        RETURN st;
      END;
    END $body$
  $fn$;

  INSERT INTO auth.users (id, email) VALUES
    (u_own, 'ts379-own@example.invalid'), (u_agent, 'ts379-agent@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT id INTO a_acct FROM accounts WHERE owner_user_id = u_own;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id = u_agent;
  INSERT INTO contacts (account_id, user_id, phone, name)
    VALUES (a_acct, u_own, '971500000379', 'TS379 customer') RETURNING id INTO c_id;

  -- 1. The service role (this block's role) writes an 'api' task.
  n := n + 1;
  BEGIN
    INSERT INTO tasks (account_id, kind, title, contact_id, assigned_to, source, source_ref)
    VALUES (a_acct, 'follow_up', 'Call back about the licence', c_id, u_agent, 'api', 'key:ts379-1');
  EXCEPTION WHEN OTHERS THEN
    failed := failed || ('service role api insert: ' || SQLSTATE);
  END;

  -- 2. The same key again is a conflict, not a second task.
  n := n + 1;
  BEGIN
    INSERT INTO tasks (account_id, kind, title, source, source_ref)
    VALUES (a_acct, 'follow_up', 'again', 'api', 'key:ts379-1');
    failed := failed || 'a second task under one key'::text;
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- 3. A member cannot write an 'api' task.
  n := n + 1;
  r := pg_temp.ts_try(u_agent, format(
    'INSERT INTO public.tasks (account_id, kind, title, source, created_by) VALUES (%L, ''follow_up'', ''x'', ''api'', %L) RETURNING ''inserted''',
    a_acct, u_agent));
  IF r = 'inserted' THEN failed := failed || 'a member wrote an api task'::text; END IF;

  -- 4. An unknown source is still refused.
  n := n + 1;
  BEGIN
    INSERT INTO tasks (account_id, kind, title, source) VALUES (a_acct, 'follow_up', 'x', 'webhook');
    failed := failed || 'an unknown source was accepted'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  RAISE EXCEPTION USING ERRCODE = 'ZT379', MESSAGE = 'verify-task-source-api rollback';
  EXCEPTION WHEN SQLSTATE 'ZT379' THEN NULL;
  END;
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'task source api verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'task source api verification passed (% checks)', n;
END
$verify$;
