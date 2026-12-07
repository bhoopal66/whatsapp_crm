-- Migration 405: WhatsApp history import upload heartbeat.
-- wa_history_import_touch stamps touched_at on a QUEUED import only and
-- refuses ZWH02 NOT_QUEUED a running or unknown one (leaving it as it
-- was); no client (authenticated, anon) runs it; the restated stale sweep
-- keeps a queued import created 4 hours ago but touched 10 minutes ago,
-- fails one created 25 hours ago even though touched just now (the 24-hour
-- ceiling), and fails one created 4 hours ago and never touched (400's
-- rule). Each result is read back in a statement of its own, after the
-- call that wrote it.
--
-- ONE statement: `supabase db query --file` rejects several. Fixtures
-- (emails prefixed wahb-) are rolled back by a sentinel exception.
DO $verify$
DECLARE
  u_owner uuid := '00000000-0000-4000-8000-000000405001';
  a_acct  uuid;
  c1      uuid;
  c2      uuid;
  c3      uuid;
  c4      uuid;
  imp1    uuid;
  imp2    uuid;
  imp3    uuid;
  imp4    uuid;
  v       text;
  ok      boolean;
  n       int := 0;
  failed  text[] := '{}';
BEGIN
  BEGIN
  -- Run a SELECT as p_role signed in as p_uid: its value, or
  -- 'ERROR <sqlstate> [<hint>]'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.whb_try(p_role text, p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text; h text;
    BEGIN
      BEGIN
        PERFORM set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
        PERFORM set_config('request.jwt.claims',
          json_build_object('sub', p_uid, 'role', p_role)::text, true);
        EXECUTE format('SET LOCAL ROLE %I', p_role);
        EXECUTE p_sql INTO v;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN coalesce(v, 'NULL');
      EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS h = PG_EXCEPTION_HINT;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ERROR ' || SQLSTATE || ' [' || coalesce(h, '') || ']';
      END;
    END $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES (u_owner, 'wahb-owner@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_owner, '971500405001', 'WHB one')
    RETURNING id INTO c1;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_owner, '971500405002', 'WHB two')
    RETURNING id INTO c2;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_owner, '971500405003', 'WHB three')
    RETURNING id INTO c3;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_owner, '971500405004', 'WHB four')
    RETURNING id INTO c4;
  INSERT INTO wa_history_imports (account_id, contact_id, source, requested_by)
    VALUES (a_acct, c1, 'android_crypt15', u_owner) RETURNING id INTO imp1;
  INSERT INTO wa_history_imports (account_id, contact_id, source, requested_by)
    VALUES (a_acct, c2, 'android_crypt15', u_owner) RETURNING id INTO imp2;
  INSERT INTO wa_history_imports (account_id, contact_id, source, requested_by)
    VALUES (a_acct, c3, 'android_crypt15', u_owner) RETURNING id INTO imp3;
  INSERT INTO wa_history_imports (account_id, contact_id, source, requested_by)
    VALUES (a_acct, c4, 'android_crypt15', u_owner) RETURNING id INTO imp4;

  -- ---------- (a) touch ----------
  -- A queued import: touched_at is stamped.
  n := n + 1;
  v := pg_temp.whb_try('service_role', NULL,
    format('SELECT public.wa_history_import_touch(%L)::text', imp1));
  IF v LIKE 'ERROR%' THEN failed := failed || ('touch of a queued import: ' || v); END IF;
  SELECT touched_at IS NOT NULL INTO ok FROM wa_history_imports WHERE id = imp1;
  n := n + 1;
  IF ok IS NOT TRUE THEN failed := failed || 'touch of a queued import left touched_at NULL'::text; END IF;

  -- A running import: refused, touched_at left alone.
  UPDATE wa_history_imports SET status = 'running', started_at = now(), heartbeat_at = now()
   WHERE id = imp2;
  n := n + 1;
  v := pg_temp.whb_try('service_role', NULL,
    format('SELECT public.wa_history_import_touch(%L)::text', imp2));
  IF v NOT LIKE 'ERROR ZWH02 [NOT_QUEUED]%' THEN failed := failed || ('touch of a running import: ' || v); END IF;
  SELECT touched_at IS NULL AND status = 'running' INTO ok FROM wa_history_imports WHERE id = imp2;
  IF ok IS NOT TRUE THEN failed := failed || 'a refused touch changed the running import'::text; END IF;

  -- An unknown import: refused.
  n := n + 1;
  v := pg_temp.whb_try('service_role', NULL,
    format('SELECT public.wa_history_import_touch(%L)::text', gen_random_uuid()));
  IF v NOT LIKE 'ERROR ZWH02 [NOT_QUEUED]%' THEN failed := failed || ('touch of an unknown import: ' || v); END IF;

  -- No client runs it.
  n := n + 1;
  v := pg_temp.whb_try('authenticated', u_owner,
    format('SELECT public.wa_history_import_touch(%L)::text', imp3));
  IF v NOT LIKE 'ERROR 42501%' THEN failed := failed || ('authenticated ran touch: ' || v); END IF;
  n := n + 1;
  v := pg_temp.whb_try('anon', NULL,
    format('SELECT public.wa_history_import_touch(%L)::text', imp3));
  IF v NOT LIKE 'ERROR 42501%' THEN failed := failed || ('anon ran touch: ' || v); END IF;
  n := n + 1;
  SELECT touched_at IS NULL INTO ok FROM wa_history_imports WHERE id = imp3;
  IF ok IS NOT TRUE THEN failed := failed || 'a refused client touch stamped touched_at'::text; END IF;

  -- ---------- (b) the stale sweep ----------
  -- imp1: created 4 hours ago, touched 10 minutes ago. imp2 back to
  -- queued: created 25 hours ago, touched just now. imp3: created 4 hours
  -- ago, never touched.
  UPDATE wa_history_imports SET created_at = now() - interval '4 hours', touched_at = now() - interval '10 minutes'
   WHERE id = imp1;
  UPDATE wa_history_imports SET status = 'queued', started_at = NULL, heartbeat_at = NULL,
         created_at = now() - interval '25 hours', touched_at = now()
   WHERE id = imp2;
  UPDATE wa_history_imports SET created_at = now() - interval '4 hours', touched_at = NULL
   WHERE id = imp3;
  -- imp4: touched once, then went quiet: created 5 hours ago, last
  -- touched 3 h 10 min ago. It ages from touched_at, so it is stale.
  UPDATE wa_history_imports SET created_at = now() - interval '5 hours',
         touched_at = now() - interval '3 hours 10 minutes'
   WHERE id = imp4;
  PERFORM public.wa_history_import_fail_stale();

  n := n + 1;
  SELECT status = 'queued' INTO ok FROM wa_history_imports WHERE id = imp1;
  IF ok IS NOT TRUE THEN
    failed := failed || 'a queued import created 4 hours ago but touched 10 minutes ago was failed'::text;
  END IF;
  n := n + 1;
  SELECT status = 'failed' AND error_code = 'stale' INTO ok FROM wa_history_imports WHERE id = imp2;
  IF ok IS NOT TRUE THEN
    failed := failed || 'a queued import created 25 hours ago and touched now was not failed as stale'::text;
  END IF;
  n := n + 1;
  SELECT status = 'failed' AND error_code = 'stale' INTO ok FROM wa_history_imports WHERE id = imp3;
  IF ok IS NOT TRUE THEN
    failed := failed || 'a queued import created 4 hours ago and never touched was not failed as stale'::text;
  END IF;
  n := n + 1;
  SELECT status = 'failed' AND error_code = 'stale' INTO ok FROM wa_history_imports WHERE id = imp4;
  IF ok IS NOT TRUE THEN
    failed := failed || 'a queued import last touched 3 h 10 min ago was not failed as stale'::text;
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT405', MESSAGE = 'verify-wa-history-heartbeat rollback';
  EXCEPTION WHEN SQLSTATE 'ZT405' THEN NULL;
  END;
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'wa-history heartbeat verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'wa-history heartbeat verification passed (% checks)', n;
END
$verify$;
