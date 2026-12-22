-- Migration 465: whatsapp_config.note, an admin's note on a number. It holds
-- up to 200 characters and never only spaces; no session reads or writes it,
-- the owner's included, and the columns the app reads stay readable; the
-- service role does both. Rolled back.
DO $verify$
DECLARE
  u_own  uuid := '00000000-0000-4000-8000-000000465001';
  a      uuid;
  w      uuid;
  got    text;
  n      int := 0;
  failed text[] := '{}';
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES (u_own, 'nn465-own@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT id INTO a FROM accounts WHERE owner_user_id = u_own;
  IF a IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_primary, label)
  VALUES (u_own, a, 'whapi', 'nn465-1', 't', false, 'One') RETURNING id INTO w;

  -- 1. A new number has no note; one is written, changed and taken off.
  n := n + 1;
  SELECT note INTO got FROM whatsapp_config WHERE id = w;
  IF got IS NOT NULL THEN
    failed := failed || 'a new number has a note'::text;
  END IF;
  n := n + 1;
  SET LOCAL ROLE service_role;
  UPDATE whatsapp_config SET note = repeat('é', 200) WHERE id = w;
  RESET ROLE;
  SELECT note INTO got FROM whatsapp_config WHERE id = w;
  IF got IS DISTINCT FROM repeat('é', 200) THEN
    failed := failed || 'the server cannot write a note of 200 characters'::text;
  END IF;
  n := n + 1;
  UPDATE whatsapp_config SET note = NULL WHERE id = w;
  SELECT note INTO got FROM whatsapp_config WHERE id = w;
  IF got IS NOT NULL THEN
    failed := failed || 'a note cannot be taken off'::text;
  END IF;

  -- 2. Not longer, and not of spaces alone.
  FOREACH got IN ARRAY ARRAY[repeat('x', 201), '', '   '] LOOP
    n := n + 1;
    BEGIN
      UPDATE whatsapp_config SET note = got WHERE id = w;
      failed := failed || format('a note of %s characters was kept', char_length(got));
    EXCEPTION WHEN check_violation THEN NULL;
    END;
  END LOOP;

  -- 3. The owner's own session neither reads nor writes it, and still reads
  --    the number.
  UPDATE whatsapp_config SET note = 'Phone 3' WHERE id = w;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u_own, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', u_own::text, true);
  SET LOCAL ROLE authenticated;
  n := n + 1;
  BEGIN
    SELECT note INTO got FROM whatsapp_config WHERE id = w;
    failed := failed || 'a session reads the note'::text;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  n := n + 1;
  BEGIN
    UPDATE whatsapp_config SET note = 'mine' WHERE id = w;
    failed := failed || 'a session writes the note'::text;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  n := n + 1;
  SELECT label INTO got FROM whatsapp_config WHERE id = w;
  RESET ROLE;
  IF got IS DISTINCT FROM 'One' THEN
    failed := failed || 'the number itself is not readable any more'::text;
  END IF;
  n := n + 1;
  IF has_column_privilege('anon', 'whatsapp_config', 'note', 'SELECT') THEN
    failed := failed || 'anon reads the note'::text;
  END IF;

  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-number-note: % of % failed: %', cardinality(failed), n, array_to_string(failed, '; ');
  END IF;
  RAISE EXCEPTION USING ERRCODE = 'ZT465', MESSAGE = 'verify-number-note rollback';
  EXCEPTION WHEN SQLSTATE 'ZT465' THEN
    RAISE NOTICE 'verify-number-note: % checks passed', n;
  END;
END
$verify$;
