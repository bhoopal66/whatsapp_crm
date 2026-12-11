-- Migration 413: deals.stage_entered_at and deals.closed_at are written
-- only by zz_deals_stage_dates. A new deal is stamped; a stage move
-- restamps; an edit that keeps the stage keeps it; won/lost stamps
-- closed_at, reopening clears it; nobody (a member or the service role)
-- can write either column. Rolled back.
DO $verify$
DECLARE
  u_own  uuid := '00000000-0000-4000-8000-000000413001';
  a_acct uuid;
  p_id   uuid;
  s1     uuid;
  s2     uuid;
  d_id   uuid;
  d_won  uuid;
  t1     timestamptz;
  t2     timestamptz;
  c1     timestamptz;
  n      int := 0;
  failed text[] := '{}';
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES (u_own, 'ds413-own@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT id INTO a_acct FROM accounts WHERE owner_user_id = u_own;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  INSERT INTO pipelines (account_id, user_id, name) VALUES (a_acct, u_own, 'DS413') RETURNING id INTO p_id;
  INSERT INTO pipeline_stages (pipeline_id, name, position) VALUES (p_id, 'Lead', 0) RETURNING id INTO s1;
  INSERT INTO pipeline_stages (pipeline_id, name, position) VALUES (p_id, 'Offer', 1) RETURNING id INTO s2;

  -- 1. A new deal is stamped, whatever the insert says; open: no closed_at.
  n := n + 1;
  INSERT INTO deals (account_id, user_id, pipeline_id, stage_id, title, stage_entered_at, closed_at)
  VALUES (a_acct, u_own, p_id, s1, 'open deal', '2000-01-01', '2000-01-01')
  RETURNING id INTO d_id;
  SELECT stage_entered_at, closed_at INTO t1, c1 FROM deals WHERE id = d_id;
  IF t1 IS NULL OR t1 < now() - interval '1 minute' THEN
    failed := failed || ('insert did not stamp stage_entered_at: ' || coalesce(t1::text, 'NULL'));
  END IF;
  n := n + 1;
  IF c1 IS NOT NULL THEN failed := failed || 'an open deal got closed_at'::text; END IF;

  -- 2. An edit that keeps the stage keeps the time, and cannot set it.
  n := n + 1;
  UPDATE deals SET notes = 'edited', stage_entered_at = '2000-01-01' WHERE id = d_id;
  SELECT stage_entered_at INTO t2 FROM deals WHERE id = d_id;
  IF t2 IS DISTINCT FROM t1 THEN
    failed := failed || 'an edit without a stage move changed stage_entered_at'::text;
  END IF;

  -- 3. A stage move restamps.
  n := n + 1;
  UPDATE deals SET stage_id = s2 WHERE id = d_id;
  SELECT stage_entered_at INTO t2 FROM deals WHERE id = d_id;
  IF t2 IS NULL OR t2 <= t1 THEN
    failed := failed || 'a stage move did not restamp stage_entered_at'::text;
  END IF;

  -- 4. Won stamps closed_at; a later edit keeps it; lost restamps it;
  --    reopening clears it.
  n := n + 1;
  UPDATE deals SET status = 'won' WHERE id = d_id;
  SELECT closed_at INTO c1 FROM deals WHERE id = d_id;
  IF c1 IS NULL THEN failed := failed || 'won did not stamp closed_at'::text; END IF;
  n := n + 1;
  UPDATE deals SET notes = 'after win', closed_at = '2000-01-01' WHERE id = d_id;
  IF (SELECT closed_at FROM deals WHERE id = d_id) IS DISTINCT FROM c1 THEN
    failed := failed || 'an edit of a won deal changed closed_at'::text;
  END IF;
  n := n + 1;
  UPDATE deals SET status = 'lost' WHERE id = d_id;
  IF (SELECT closed_at FROM deals WHERE id = d_id) <= c1 THEN
    failed := failed || 'won to lost did not restamp closed_at'::text;
  END IF;
  n := n + 1;
  UPDATE deals SET status = 'open' WHERE id = d_id;
  IF (SELECT closed_at FROM deals WHERE id = d_id) IS NOT NULL THEN
    failed := failed || 'reopening did not clear closed_at'::text;
  END IF;

  -- 5. A deal created won is closed at once.
  n := n + 1;
  INSERT INTO deals (account_id, user_id, pipeline_id, stage_id, title, status)
  VALUES (a_acct, u_own, p_id, s1, 'won at once', 'won') RETURNING id INTO d_won;
  IF (SELECT closed_at FROM deals WHERE id = d_won) IS NULL THEN
    failed := failed || 'a deal created won has no closed_at'::text;
  END IF;

  -- 6. A member cannot write either column either.
  SELECT stage_entered_at INTO t1 FROM deals WHERE id = d_id;
  PERFORM set_config('request.jwt.claim.sub', u_own::text, true);
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', u_own, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  UPDATE public.deals SET stage_entered_at = '2000-01-01', closed_at = '2000-01-01' WHERE id = d_id;
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  n := n + 1;
  IF (SELECT stage_entered_at FROM deals WHERE id = d_id) IS DISTINCT FROM t1
     OR (SELECT closed_at FROM deals WHERE id = d_id) IS NOT NULL THEN
    failed := failed || 'a member wrote a stage date'::text;
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT413', MESSAGE = 'verify-deal-stage-dates rollback';
  EXCEPTION WHEN SQLSTATE 'ZT413' THEN NULL;
  END;
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'deal stage dates verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'deal stage dates verification passed (% checks)', n;
END
$verify$;
