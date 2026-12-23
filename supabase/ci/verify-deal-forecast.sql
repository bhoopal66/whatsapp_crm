-- Migration 473: a deal's forecast category (a fixed list, or none) and
-- a stage's win probability (0-100, or none). A member who may change
-- the deal sets its category; a member of another workspace cannot.
-- Rolled back.
DO $verify$
DECLARE
  u_own  uuid := '00000000-0000-4000-8000-000000464001';
  u_out  uuid := '00000000-0000-4000-8000-000000464002';
  a_acct uuid;
  p_id   uuid;
  s_id   uuid;
  d_id   uuid;
  k      int;
  n      int := 0;
  failed text[] := '{}';
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (u_own, 'df473-own@example.invalid'),
    (u_out, 'df473-out@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT id INTO a_acct FROM accounts WHERE owner_user_id = u_own;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  INSERT INTO pipelines (account_id, user_id, name) VALUES (a_acct, u_own, 'DF473') RETURNING id INTO p_id;
  INSERT INTO pipeline_stages (pipeline_id, name, position, win_probability)
  VALUES (p_id, 'Offer', 0, 60) RETURNING id INTO s_id;
  INSERT INTO deals (account_id, user_id, pipeline_id, stage_id, title, forecast_category)
  VALUES (a_acct, u_own, p_id, s_id, 'forecast deal', 'commit') RETURNING id INTO d_id;

  -- 1. The values are kept.
  n := n + 1;
  IF (SELECT forecast_category FROM deals WHERE id = d_id) IS DISTINCT FROM 'commit'
     OR (SELECT win_probability FROM pipeline_stages WHERE id = s_id) IS DISTINCT FROM 60 THEN
    failed := failed || 'the category or probability was not kept'::text;
  END IF;

  -- 2. Refusals: an unknown category, a probability outside 0-100.
  n := n + 1;
  BEGIN
    UPDATE deals SET forecast_category = 'maybe' WHERE id = d_id;
    failed := failed || 'an unknown category was kept'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  n := n + 1;
  BEGIN
    UPDATE pipeline_stages SET win_probability = 101 WHERE id = s_id;
    failed := failed || 'a probability of 101 was kept'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  n := n + 1;
  BEGIN
    UPDATE pipeline_stages SET win_probability = -1 WHERE id = s_id;
    failed := failed || 'a probability of -1 was kept'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- 3. Both clear to none.
  n := n + 1;
  UPDATE deals SET forecast_category = NULL WHERE id = d_id;
  UPDATE pipeline_stages SET win_probability = NULL WHERE id = s_id;
  IF (SELECT forecast_category FROM deals WHERE id = d_id) IS NOT NULL
     OR (SELECT win_probability FROM pipeline_stages WHERE id = s_id) IS NOT NULL THEN
    failed := failed || 'clearing did not leave none'::text;
  END IF;

  -- 4. The deal's owner sets the category through their own session.
  PERFORM set_config('request.jwt.claim.sub', u_own::text, true);
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', u_own, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  UPDATE public.deals SET forecast_category = 'best_case' WHERE id = d_id;
  RESET ROLE;
  n := n + 1;
  IF (SELECT forecast_category FROM deals WHERE id = d_id) IS DISTINCT FROM 'best_case' THEN
    failed := failed || 'the owner could not set the category'::text;
  END IF;

  -- 5. A member of another workspace changes nothing.
  PERFORM set_config('request.jwt.claim.sub', u_out::text, true);
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', u_out, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  UPDATE public.deals SET forecast_category = 'omitted' WHERE id = d_id;
  GET DIAGNOSTICS k = ROW_COUNT;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  n := n + 1;
  IF k <> 0 OR (SELECT forecast_category FROM deals WHERE id = d_id) IS DISTINCT FROM 'best_case' THEN
    failed := failed || 'another workspace changed the category'::text;
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT473', MESSAGE = 'verify-deal-forecast rollback';
  EXCEPTION WHEN SQLSTATE 'ZT473' THEN NULL;
  END;
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'deal forecast verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'deal forecast verification passed (% checks)', n;
END
$verify$;
