-- Migration 455: deal_history gets one row per change of a deal's stage,
-- status, close date or value, written only by deals_history_log. A new
-- deal logs the fields it starts with; an edit of another field logs
-- nothing; changed_by is the member who made the change (NULL for the
-- service role); a member cannot write a row; a member of another
-- workspace reads none. Rolled back.
DO $verify$
DECLARE
  u_own  uuid := '00000000-0000-4000-8000-000000455001';
  u_out  uuid := '00000000-0000-4000-8000-000000455002';
  a_acct uuid;
  p_id   uuid;
  s1     uuid;
  s2     uuid;
  d_id   uuid;
  k      int;
  r      record;
  n      int := 0;
  failed text[] := '{}';
  ds     text := current_setting('DateStyle');
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (u_own, 'dh455-own@example.invalid'),
    (u_out, 'dh455-out@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT id INTO a_acct FROM accounts WHERE owner_user_id = u_own;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  INSERT INTO pipelines (account_id, user_id, name) VALUES (a_acct, u_own, 'DH455') RETURNING id INTO p_id;
  INSERT INTO pipeline_stages (pipeline_id, name, position) VALUES (p_id, 'Lead', 0) RETURNING id INTO s1;
  INSERT INTO pipeline_stages (pipeline_id, name, position) VALUES (p_id, 'Offer', 1) RETURNING id INTO s2;

  -- 1. The service role creates a deal: stage, status and value are
  --    logged from nothing, no close date (none given), changed_by NULL.
  n := n + 1;
  INSERT INTO deals (account_id, user_id, pipeline_id, stage_id, title, value)
  VALUES (a_acct, u_own, p_id, s1, 'history deal', 1000) RETURNING id INTO d_id;
  SELECT count(*) INTO k FROM deal_history
   WHERE deal_id = d_id AND from_value IS NULL AND changed_by IS NULL
     AND ((field = 'stage' AND to_value = s1::text)
       OR (field = 'status' AND to_value = 'open')
       OR (field = 'value' AND to_value::numeric = 1000));
  IF k <> 3 OR (SELECT count(*) FROM deal_history WHERE deal_id = d_id) <> 3 THEN
    failed := failed || ('a new deal logged ' || k || ' expected rows');
  END IF;

  -- 2. As the member: a stage move, a close date and a win are logged
  --    with from and to and the member's id; a notes edit is not.
  PERFORM set_config('request.jwt.claim.sub', u_own::text, true);
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', u_own, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  UPDATE public.deals SET notes = 'only notes' WHERE id = d_id;
  UPDATE public.deals SET stage_id = s2, expected_close_date = '2026-12-31' WHERE id = d_id;
  UPDATE public.deals SET status = 'won' WHERE id = d_id;

  -- 3. The member cannot write history.
  n := n + 1;
  BEGIN
    INSERT INTO public.deal_history (account_id, deal_id, field, to_value)
    VALUES (a_acct, d_id, 'stage', 'planted');
    failed := failed || 'a member inserted a history row'::text;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  n := n + 1;
  BEGIN
    DELETE FROM public.deal_history WHERE deal_id = d_id;
    IF FOUND THEN failed := failed || 'a member deleted history'::text; END IF;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- 4. The member reads their deal's history.
  n := n + 1;
  SELECT count(*) INTO k FROM public.deal_history WHERE deal_id = d_id;
  IF k <> 6 THEN failed := failed || ('the member read ' || k || ' rows, not 6'); END IF;
  RESET ROLE;

  n := n + 1;
  SELECT count(*) INTO k FROM deal_history
   WHERE deal_id = d_id AND changed_by = u_own
     AND ((field = 'stage' AND from_value = s1::text AND to_value = s2::text)
       OR (field = 'close_date' AND from_value IS NULL AND to_value = '2026-12-31')
       OR (field = 'status' AND from_value = 'open' AND to_value = 'won'));
  IF k <> 3 THEN failed := failed || ('the member''s changes logged ' || k || ' of 3'); END IF;

  -- 4b. A close date is logged as YYYY-MM-DD whatever the session's
  --     DateStyle: under 'SQL, DMY' a cast would write 31/12/2026.
  n := n + 1;
  PERFORM set_config('DateStyle', 'SQL, DMY', true);
  UPDATE public.deals SET expected_close_date = DATE '2027-01-15' WHERE id = d_id;
  PERFORM set_config('DateStyle', ds, true);
  SELECT count(*) INTO k FROM deal_history
   WHERE deal_id = d_id AND field = 'close_date'
     AND from_value = '2026-12-31' AND to_value = '2027-01-15';
  IF k <> 1 THEN
    failed := failed || ('a close date changed under DateStyle SQL, DMY was logged as YYYY-MM-DD ' || k || ' times, not once');
  END IF;

  -- 4c. The trigger's function is private, with an empty search_path, and
  --     nobody may call it.
  n := n + 1;
  IF to_regprocedure('private.deals_history_log()') IS NULL
     OR to_regprocedure('public.deals_history_log()') IS NOT NULL
     OR NOT (SELECT p.proconfig @> ARRAY['search_path=""'] FROM pg_proc p
              WHERE p.oid = to_regprocedure('private.deals_history_log()'))
     OR has_function_privilege('authenticated', to_regprocedure('private.deals_history_log()'), 'EXECUTE')
     OR has_function_privilege('anon', to_regprocedure('private.deals_history_log()'), 'EXECUTE')
     OR has_function_privilege('service_role', to_regprocedure('private.deals_history_log()'), 'EXECUTE')
  THEN
    failed := failed || 'the trigger function is not private.deals_history_log() with an empty search_path, shut to every client role'::text;
  END IF;

  -- 5. A member of another workspace reads nothing.
  PERFORM set_config('request.jwt.claim.sub', u_out::text, true);
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', u_out, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  n := n + 1;
  SELECT count(*) INTO k FROM public.deal_history WHERE deal_id = d_id;
  IF k <> 0 THEN failed := failed || ('another workspace read ' || k || ' rows'); END IF;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);

  -- 6. Deleting the deal deletes its history.
  n := n + 1;
  DELETE FROM deals WHERE id = d_id;
  IF EXISTS (SELECT 1 FROM deal_history WHERE deal_id = d_id) THEN
    failed := failed || 'history outlived its deal'::text;
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT455', MESSAGE = 'verify-deal-history rollback';
  EXCEPTION WHEN SQLSTATE 'ZT455' THEN NULL;
  END;
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'deal history verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'deal history verification passed (% checks)', n;
END
$verify$;
