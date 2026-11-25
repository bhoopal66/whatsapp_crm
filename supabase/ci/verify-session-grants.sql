-- Migration 321: what a person's own session may reach.
-- One statement; rolled back by the sentinel at its end.
DO $$
DECLARE
  u_owner uuid := '00000000-0000-4000-8000-000000321001';
  u_admin uuid := '00000000-0000-4000-8000-000000321002';
  u_other uuid := '00000000-0000-4000-8000-000000321003';
  a uuid; k uuid; inv uuid; n int; h text; r record;
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES (u_owner, 'sg321-owner@example.invalid'),
    (u_admin, 'sg321-admin@example.invalid'), (u_other, 'sg321-other@example.invalid');
  SELECT account_id INTO a FROM profiles WHERE user_id = u_owner;
  UPDATE profiles SET account_id = a, account_role = 'admin' WHERE user_id = u_admin;
  INSERT INTO account_invitations (account_id, token_hash, role, created_by_user_id, expires_at)
  VALUES (a, encode(sha256('sg321-token'::bytea), 'hex'), 'agent', u_owner, now() + interval '1 day') RETURNING id INTO inv;
  INSERT INTO api_keys (account_id, created_by, name, key_prefix, key_hash, scopes)
  VALUES (a, u_owner, 'sg321', 'sg321', encode(sha256('sg321-key'::bytea), 'hex'), ARRAY['contacts:read']) RETURNING id INTO k;
  UPDATE api_keys SET revoked_at = now() WHERE id = k;

  -- ---------- 1. The stored hash opens nothing ----------
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', u_admin::text, true);
  SET LOCAL ROLE authenticated;
  BEGIN
    SELECT token_hash INTO h FROM account_invitations WHERE id = inv;
    ASSERT false, 'an admin reads the invitation hash';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  SELECT count(*) INTO n FROM (SELECT id, role, label, expires_at, accepted_at FROM account_invitations WHERE id = inv) x;
  ASSERT n = 1, 'an admin no longer lists the invitations';
  BEGIN
    PERFORM redeem_invitation(encode(sha256('sg321-token'::bytea), 'hex'));
    ASSERT false, 'the stored hash still redeems';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  SET LOCAL ROLE anon;
  ASSERT (peek_invitation_token('sg321-token') ->> 'ok')::boolean, 'the join page no longer reads an invitation';
  BEGIN
    PERFORM peek_invitation(encode(sha256('sg321-token'::bytea), 'hex'));
    ASSERT false, 'the stored hash still shows the invitation';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  RESET ROLE;

  -- ---------- 2. A revoked key ----------
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u_admin, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', u_admin::text, true);
  SET LOCAL ROLE authenticated;
  BEGIN
    UPDATE api_keys SET revoked_at = NULL WHERE id = k;
    ASSERT false, 'a revoked key came back';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  RESET ROLE;
  ASSERT (SELECT revoked_at IS NOT NULL FROM api_keys WHERE id = k), 'the key is live again';

  -- ---------- 3. Own profile: name and picture only ----------
  SET LOCAL ROLE authenticated;
  UPDATE profiles SET full_name = 'SG321' WHERE user_id = u_admin;
  FOREACH h IN ARRAY ARRAY['role', 'beta_features', 'account_role', 'is_active', 'department', 'preferred_language'] LOOP
    BEGIN
      EXECUTE format('UPDATE profiles SET %I = %I WHERE user_id = %L', h, h, u_admin);
      ASSERT false, 'a person can write profiles.' || h;
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  END LOOP;
  BEGIN
    UPDATE profiles SET full_name = repeat('x', 201) WHERE user_id = u_admin;
    ASSERT false, 'a name has no length limit';
  EXCEPTION WHEN check_violation THEN NULL; END;

  RESET ROLE;

  -- ---------- 4. Push devices ----------
  FOR i IN 1..25 LOOP
    INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
    VALUES (u_admin, 'https://fcm.googleapis.com/fcm/send/sg321-' || i, repeat('A', 87), repeat('B', 22));
  END LOOP;
  SELECT count(*) INTO n FROM push_subscriptions WHERE user_id = u_admin;
  ASSERT n = 20, 'devices kept: ' || n;
  BEGIN
    INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (u_admin, 'https://x/', repeat('A', 300), 'short');
    ASSERT false, 'a key of any length is stored';
  EXCEPTION WHEN check_violation THEN NULL; END;

  -- ---------- 5. Roles ----------
  FOR r IN
    SELECT c.relname, a.privilege_type
      FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
       AND ((a.grantee = 'anon'::regrole)
         OR (a.grantee = 'authenticated'::regrole AND a.privilege_type IN ('TRUNCATE', 'REFERENCES', 'TRIGGER')))
  LOOP
    ASSERT false, format('%s still grants %s', r.relname, r.privilege_type);
  END LOOP;
  CREATE TABLE public.sg321_new (id int);
  ASSERT NOT has_table_privilege('anon', 'public.sg321_new', 'SELECT')
     AND NOT has_table_privilege('authenticated', 'public.sg321_new', 'TRUNCATE'), 'a new table is open by default';

  RAISE EXCEPTION 'sg321 rollback';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'sg321 rollback' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'session grants: ok';
END $$;
