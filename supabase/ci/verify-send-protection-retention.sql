-- Behavioural regression suite for migration 370: the send guard's
-- decision log stays append-only (UPDATE, plain DELETE and TRUNCATE are
-- refused, also with the purge setting switched on), the purge deletes
-- only rows older than its cut-off, oldest first and at most p_limit,
-- and only the service role may call it.
--
-- ONE statement on purpose (`supabase db query --file` sends a single
-- prepared statement). Fixtures (prefix spr370-) roll back via a
-- sentinel exception; the results survive in plpgsql variables. Fails
-- without 370 (the purge does not exist) and without its trigger
-- exemption (the purge's DELETE is refused).

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000370001';
  a_acct  UUID;
  r       TEXT;
  k       INT;
  n       INT := 0;
  failed  TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.spr_try(p_role text, p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text;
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
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ERROR ' || SQLSTATE || ': ' || SQLERRM;
      END;
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.spr_ok(p_ok boolean, p_msg text)
    RETURNS text[] LANGUAGE sql AS $body$
      SELECT CASE WHEN coalesce(p_ok, false) THEN '{}'::text[] ELSE ARRAY[p_msg] END
    $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES (u_owner, 'spr370-owner@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  -- Five rows before the cut-off (2000-03-01), oldest first by minute;
  -- two after it; one today. Reasons name them for the checks below.
  INSERT INTO send_protection_decisions (account_id, at, kind, decision, reason, enforced) VALUES
    (a_acct, '2000-01-01 00:01+00', 'SESSION', 'ALLOW', 'SPR_OLD_A', false),
    (a_acct, '2000-01-01 00:02+00', 'SESSION', 'ALLOW', 'SPR_OLD_B', false),
    (a_acct, '2000-01-01 00:03+00', 'SESSION', 'ALLOW', 'SPR_OLD_C', false),
    (a_acct, '2000-01-01 00:04+00', 'SESSION', 'ALLOW', 'SPR_OLD_D', false),
    (a_acct, '2000-01-01 00:05+00', 'SESSION', 'ALLOW', 'SPR_OLD_E', false),
    (a_acct, '2000-06-01 00:00+00', 'SESSION', 'ALLOW', 'SPR_KEEP_A', false),
    (a_acct, '2000-06-02 00:00+00', 'SESSION', 'ALLOW', 'SPR_KEEP_B', false),
    (a_acct, now(),                 'SESSION', 'ALLOW', 'SPR_KEEP_NOW', false);

  -- ---------- (a) still append-only ----------
  n := n + 1;
  BEGIN
    UPDATE send_protection_decisions SET reason = 'SPR_EDITED' WHERE account_id = a_acct;
    failed := failed || ARRAY['an UPDATE was allowed'];
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  n := n + 1;
  BEGIN
    DELETE FROM send_protection_decisions WHERE account_id = a_acct;
    failed := failed || ARRAY['a plain DELETE was allowed'];
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- The purge setting alone opens no door for a client role (no DELETE
  -- grant) and never lets an UPDATE or TRUNCATE through.
  PERFORM set_config('wacrm.send_protection_purge', 'on', true);
  n := n + 1; r := pg_temp.spr_try('authenticated', u_owner,
    format('DELETE FROM send_protection_decisions WHERE account_id = %L RETURNING id::text', a_acct));
  failed := failed || pg_temp.spr_ok(r LIKE 'ERROR%', format('a signed-in owner deleted with the setting on (%s)', r));
  n := n + 1; r := pg_temp.spr_try('service_role', NULL,
    format('DELETE FROM send_protection_decisions WHERE account_id = %L RETURNING id::text', a_acct));
  failed := failed || pg_temp.spr_ok(r LIKE 'ERROR%', format('service_role deleted with the setting on (%s)', r));
  n := n + 1;
  BEGIN
    UPDATE send_protection_decisions SET reason = 'SPR_EDITED' WHERE account_id = a_acct;
    failed := failed || ARRAY['an UPDATE was allowed with the purge setting on'];
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  n := n + 1;
  BEGIN
    TRUNCATE send_protection_decisions;
    failed := failed || ARRAY['a TRUNCATE was allowed with the purge setting on'];
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM set_config('wacrm.send_protection_purge', 'off', true);

  -- ---------- (b) who may purge ----------
  n := n + 1; r := pg_temp.spr_try('anon', NULL,
    'SELECT send_protection_decisions_purge(''2000-03-01 00:00+00'', 1)::text');
  failed := failed || pg_temp.spr_ok(r LIKE 'ERROR 42501%', format('anon ran the purge (%s)', r));
  n := n + 1; r := pg_temp.spr_try('authenticated', u_owner,
    'SELECT send_protection_decisions_purge(''2000-03-01 00:00+00'', 1)::text');
  failed := failed || pg_temp.spr_ok(r LIKE 'ERROR 42501%', format('a signed-in owner ran the purge (%s)', r));
  SELECT count(*) INTO k FROM send_protection_decisions WHERE account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.spr_ok(k = 8, format('refused purges left %s of 8 rows', k));

  -- ---------- (c) the purge: cut-off, oldest first, at most p_limit ----------
  n := n + 1; r := pg_temp.spr_try('service_role', NULL,
    'SELECT send_protection_decisions_purge(''2000-03-01 00:00+00'', 3)::text');
  failed := failed || pg_temp.spr_ok(r = '3', format('first batch of 3 returned %s', r));
  SELECT string_agg(reason, ',' ORDER BY at) INTO r FROM send_protection_decisions WHERE account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.spr_ok(
    r = 'SPR_OLD_D,SPR_OLD_E,SPR_KEEP_A,SPR_KEEP_B,SPR_KEEP_NOW',
    format('first batch did not take the 3 oldest: %s', r));
  -- The exemption ends with the purge: a plain DELETE in the same
  -- transaction is refused again.
  n := n + 1;
  BEGIN
    DELETE FROM send_protection_decisions WHERE account_id = a_acct;
    failed := failed || ARRAY['a plain DELETE was allowed after a purge in the same transaction'];
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  n := n + 1; r := pg_temp.spr_try('service_role', NULL,
    'SELECT send_protection_decisions_purge(''2000-03-01 00:00+00'', 3)::text');
  failed := failed || pg_temp.spr_ok(r = '2', format('second batch returned %s, not the 2 left', r));
  n := n + 1; r := pg_temp.spr_try('service_role', NULL,
    'SELECT send_protection_decisions_purge(''2000-03-01 00:00+00'')::text');
  failed := failed || pg_temp.spr_ok(r = '0', format('nothing old left, yet the purge returned %s', r));
  SELECT string_agg(reason, ',' ORDER BY at) INTO r FROM send_protection_decisions WHERE account_id = a_acct;
  n := n + 1; failed := failed || pg_temp.spr_ok(
    r = 'SPR_KEEP_A,SPR_KEEP_B,SPR_KEEP_NOW',
    format('rows after the cut-off went: %s', r));
  n := n + 1; r := pg_temp.spr_try('service_role', NULL,
    'SELECT send_protection_decisions_purge(''2000-03-01 00:00+00'', 0)::text');
  failed := failed || pg_temp.spr_ok(r LIKE 'ERROR 22023%', format('p_limit 0 was accepted (%s)', r));

  RAISE EXCEPTION USING ERRCODE = 'ZT370', MESSAGE = 'verify-send-protection-retention rollback';
  EXCEPTION WHEN SQLSTATE 'ZT370' THEN
    NULL;
  END;

  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'send protection retention verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'send protection retention verification: all % checks passed', n;
END $verify$;
