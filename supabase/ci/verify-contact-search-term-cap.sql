-- Behavioural regression suite for migration 430.
--
-- The contact search answers nothing for a term over 100 characters
-- (search_contact_candidates, both overloads, and search_contacts on top
-- of it), and still answers a term of exactly 100. The terms are a phone
-- number behind leading zeros: the search drops the zeros and matches
-- the number's national part, so the 101-character term WOULD find the
-- contact without 430 (the check fails then), and the 100-character one
-- shows the limit is 100, not lower.
--
-- ONE statement, rolled back by a sentinel, as verify-contact-search.sql
-- explains.

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000430001';
  a_acct  UUID;
  t100    TEXT := repeat('0', 88) || '971504300001';
  t101    TEXT := repeat('0', 89) || '971504300001';
  c       RECORD;
  r       TEXT;
  n       INT := 0;
  failed  TEXT[] := '{}';
BEGIN
  BEGIN
  -- Run a SELECT as a signed-in user: the value, 'ok' for no row, or
  -- 'ERROR <sqlstate>: <message>'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.cst430_try(p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text; st text; m text;
    BEGIN
      BEGIN
        PERFORM set_config('request.jwt.claim.sub', p_uid::text, true);
        PERFORM set_config('request.jwt.claims',
          json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
        SET LOCAL ROLE authenticated;
        EXECUTE p_sql INTO v;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN coalesce(nullif(v, ''), 'ok');
      EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS st = RETURNED_SQLSTATE, m = MESSAGE_TEXT;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN format('ERROR %s: %s', st, m);
      END;
    END $body$
  $fn$;

  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'cst430-owner@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT id INTO a_acct FROM accounts WHERE owner_user_id = u_owner;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  INSERT INTO contacts (account_id, user_id, name, phone) VALUES
    (a_acct, u_owner, 'Cst430 Zz Number', '+971504300001');

  -- How many contacts each call finds, as the owner.
  FOR c IN SELECT * FROM (VALUES
      ('candidates(5), 100 characters', format(
        'SELECT count(*)::text FROM public.search_contact_candidates(%L, 50, NULL::uuid, NULL::text[], NULL::uuid[])', t100), '1'),
      ('candidates(5), 101 characters', format(
        'SELECT count(*)::text FROM public.search_contact_candidates(%L, 50, NULL::uuid, NULL::text[], NULL::uuid[])', t101), '0'),
      ('candidates(2), 101 characters', format(
        'SELECT count(*)::text FROM public.search_contact_candidates(%L, 50)', t101), '0'),
      ('search_contacts, 100 characters', format(
        'SELECT count(*)::text FROM public.search_contacts(%L, 50, NULL::uuid, NULL::text[], NULL::uuid[])', t100), '1'),
      ('search_contacts, 101 characters', format(
        'SELECT count(*)::text FROM public.search_contacts(%L, 50, NULL::uuid, NULL::text[], NULL::uuid[])', t101), '0'),
      ('candidates(5), 1 MB of words', format(
        'SELECT count(*)::text FROM public.search_contact_candidates(%L, 800, NULL::uuid, NULL::text[], NULL::uuid[])',
        repeat('cst430 zz number ', 60000)), '0')
    ) AS t(label, q, expected)
  LOOP
    n := n + 1;
    r := pg_temp.cst430_try(u_owner, c.q);
    IF r IS DISTINCT FROM c.expected THEN
      failed := array_append(failed,
        format('%s: %s (want %s)', c.label, left(r, 200), c.expected));
    END IF;
  END LOOP;

  RAISE EXCEPTION USING ERRCODE = 'ZT430', MESSAGE = 'verify-contact-search-term-cap rollback';
  EXCEPTION WHEN SQLSTATE 'ZT430' THEN
    NULL;
  END;

  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'contact search term cap verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'contact search term cap verification passed (% checks)', n;
END
$verify$;
