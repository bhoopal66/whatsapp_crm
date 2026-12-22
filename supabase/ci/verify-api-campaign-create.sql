-- Migration 470: a campaign created through the public API. The function
-- answers one row per customer, each with their own list of values, and leaves
-- nothing behind when one of the customers does not exist; only the server may
-- call it, and 038's version of it is gone. One statement; rolled back by the
-- sentinel at its end.
DO $verify$
DECLARE
  u   uuid := '00000000-0000-4000-8000-000000470001';
  fn  regprocedure := 'public.create_broadcast_with_recipients(uuid,uuid,text,text,text,integer,uuid[],jsonb)';
  a   uuid;
  c1  uuid;
  c2  uuid;
  c3  uuid;
  b   uuid;
  n   int;
  got jsonb;
BEGIN
  IF has_function_privilege('anon', fn, 'EXECUTE') OR has_function_privilege('authenticated', fn, 'EXECUTE')
     OR NOT has_function_privilege('service_role', fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'verify-api-campaign-create: only the server may create a campaign this way';
  END IF;
  IF (SELECT count(*) FROM pg_proc WHERE proname = 'create_broadcast_with_recipients') <> 1 THEN
    RAISE EXCEPTION 'verify-api-campaign-create: two versions, a call is ambiguous: apply 470 again';
  END IF;
  BEGIN
    INSERT INTO auth.users (id, email) VALUES (u, 'ac470@example.invalid');
    SELECT account_id INTO a FROM profiles WHERE user_id = u;
    INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a, u, '971500470001', 'Ac470 One') RETURNING id INTO c1;
    INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a, u, '971500470002', 'Ac470 Two') RETURNING id INTO c2;
    INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a, u, '971500470003', 'Ac470 Three') RETURNING id INTO c3;

    -- The third customer has no list: read later as "none".
    SELECT jsonb_agg(to_jsonb(r)) INTO got
      FROM create_broadcast_with_recipients(a, u, 'Ac470', 'offer', 'en', 3, ARRAY[c1, c2, c3], '[["Dana", "7"], ["Omar", "8"]]') r;
    SELECT count(*), min(r.broadcast_id::text)::uuid INTO n, b
      FROM jsonb_to_recordset(got) AS r(broadcast_id uuid, recipient_id uuid, contact_id uuid)
      JOIN broadcast_recipients t ON t.id = r.recipient_id AND t.contact_id = r.contact_id AND t.broadcast_id = r.broadcast_id;
    ASSERT n = 3 AND jsonb_array_length(got) = 3, 'one row per customer, as stored: ' || got::text;
    ASSERT (SELECT x.status = 'sending' AND x.account_id = a AND x.total_recipients = 3 FROM broadcasts x WHERE x.id = b), 'the campaign itself';
    ASSERT (SELECT t.template_params = '["Dana", "7"]' AND t.status = 'pending' FROM broadcast_recipients t WHERE t.broadcast_id = b AND t.contact_id = c1), 'the first customer''s own values';
    ASSERT (SELECT t.template_params = '["Omar", "8"]' FROM broadcast_recipients t WHERE t.broadcast_id = b AND t.contact_id = c2), 'the second customer''s own values';
    ASSERT (SELECT t.template_params IS NULL FROM broadcast_recipients t WHERE t.broadcast_id = b AND t.contact_id = c3), 'the third has none';

    BEGIN
      PERFORM * FROM create_broadcast_with_recipients(a, u, 'Ac470 half', 'offer', 'en', 2, ARRAY[c1, gen_random_uuid()], NULL);
      ASSERT false, 'a customer that does not exist was taken';
    EXCEPTION WHEN foreign_key_violation THEN NULL;
    END;
    ASSERT NOT EXISTS (SELECT 1 FROM broadcasts x WHERE x.name = 'Ac470 half'), 'half a campaign was left behind';
    RAISE EXCEPTION USING ERRCODE = 'P0470', MESSAGE = 'roll back';
  EXCEPTION WHEN SQLSTATE 'P0470' THEN NULL;
  END;
  RAISE NOTICE 'verify-api-campaign-create: 8 checks passed';
END
$verify$;
