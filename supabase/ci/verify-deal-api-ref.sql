-- Migration 385: a deal created through the public API carries its
-- idempotency key in deals.api_ref. The service role sets it; one key
-- per workspace holds one deal; NULLs never collide; a member cannot set
-- or change it (their insert stores NULL, their update keeps the old
-- value). Rolled back.
DO $verify$
DECLARE
  u_own  uuid := '00000000-0000-4000-8000-000000385001';
  a_acct uuid;
  p_id   uuid;
  s_id   uuid;
  d_api  uuid;
  d_mem  uuid;
  v      text;
  n      int := 0;
  failed text[] := '{}';
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES (u_own, 'da385-own@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT id INTO a_acct FROM accounts WHERE owner_user_id = u_own;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  INSERT INTO pipelines (account_id, user_id, name) VALUES (a_acct, u_own, 'DA385') RETURNING id INTO p_id;
  INSERT INTO pipeline_stages (pipeline_id, name, position) VALUES (p_id, 'Lead', 0) RETURNING id INTO s_id;

  -- 1. The service role (this block) sets a key.
  n := n + 1;
  INSERT INTO deals (account_id, user_id, pipeline_id, stage_id, title, api_ref)
  VALUES (a_acct, u_own, p_id, s_id, 'api deal', 'key:da385-1') RETURNING id INTO d_api;
  IF (SELECT api_ref FROM deals WHERE id = d_api) IS DISTINCT FROM 'key:da385-1' THEN
    failed := failed || 'the service role could not set api_ref'::text;
  END IF;

  -- 2. The same key again is refused; two keyless deals are fine.
  n := n + 1;
  BEGIN
    INSERT INTO deals (account_id, user_id, pipeline_id, stage_id, title, api_ref)
    VALUES (a_acct, u_own, p_id, s_id, 'again', 'key:da385-1');
    failed := failed || 'a second deal under one key'::text;
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  n := n + 1;
  BEGIN
    INSERT INTO deals (account_id, user_id, pipeline_id, stage_id, title) VALUES
      (a_acct, u_own, p_id, s_id, 'app 1'), (a_acct, u_own, p_id, s_id, 'app 2');
  EXCEPTION WHEN OTHERS THEN
    failed := failed || ('keyless deals collided: ' || SQLSTATE);
  END;

  -- 3. A member's insert stores NULL; their update keeps the key.
  PERFORM set_config('request.jwt.claim.sub', u_own::text, true);
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', u_own, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  INSERT INTO public.deals (account_id, user_id, pipeline_id, stage_id, title, api_ref)
  VALUES (a_acct, u_own, p_id, s_id, 'member deal', 'key:planted') RETURNING id INTO d_mem;
  UPDATE public.deals SET api_ref = 'key:stolen' WHERE id = d_api;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  n := n + 1;
  SELECT api_ref INTO v FROM deals WHERE id = d_mem;
  IF v IS NOT NULL THEN failed := failed || ('a member planted api_ref: ' || v); END IF;
  n := n + 1;
  SELECT api_ref INTO v FROM deals WHERE id = d_api;
  IF v IS DISTINCT FROM 'key:da385-1' THEN failed := failed || ('a member changed api_ref: ' || coalesce(v, 'NULL')); END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT385', MESSAGE = 'verify-deal-api-ref rollback';
  EXCEPTION WHEN SQLSTATE 'ZT385' THEN NULL;
  END;
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'deal api_ref verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'deal api_ref verification passed (% checks)', n;
END
$verify$;
