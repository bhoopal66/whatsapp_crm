-- Behavioural regression suite for lost runs of Agent work (437).
--
-- agent_proposal_claim stamps claimed_at. agent_proposal_expire ends a
-- proposal still running an hour after its claim as failed, RUN_LOST
-- (its decider kept, no result), and one claimed before 437 (claimed_at
-- NULL) an hour after its decision; a run under an hour, an approval
-- waiting to run and a settled proposal stay as they are; a proposal
-- past its time still expires; the answer counts both kinds. A lost run
-- is never claimed, given back or marked again, and its record can be
-- proposed on once more (the one-open index refused it while it was
-- running). Both functions are the service role's only.
--
-- ONE statement, as verify-agent-work.sql: the fixtures (arl437-) are
-- rolled back by a sentinel exception and the collected results survive.
-- A writing call's result is taken first and its effect read in a later
-- statement. The whole file is one transaction, so now() stands still:
-- times are moved back instead.

DO $verify$
DECLARE
  u_own    UUID := '00000000-0000-4000-8000-000000437001';
  acct     UUID;
  rec      UUID[] := ARRAY[gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
                           gen_random_uuid(), gen_random_uuid(), gen_random_uuid()];
  p        UUID[] := '{}';
  i        INT;
  r        TEXT;
  n        INT := 0;
  failed   TEXT[] := '{}';
BEGIN
  BEGIN
  -- Run a statement as p_role (NULL: as the current user) signed in as
  -- p_uid: a SELECT's value, 'ok', or 'ERROR <sqlstate>: <message>'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.arl_try(p_role text, p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text;
    BEGIN
      BEGIN
        IF p_role IS NOT NULL THEN
          PERFORM set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
          PERFORM set_config('request.jwt.claims',
            json_build_object('sub', p_uid, 'role', p_role)::text, true);
          EXECUTE format('SET LOCAL ROLE %I', p_role);
        END IF;
        EXECUTE p_sql INTO v;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN coalesce(v, 'ok');
      EXCEPTION WHEN OTHERS THEN
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ERROR ' || SQLSTATE || ': ' || SQLERRM;
      END;
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.arl_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  -- One proposal of the same action on record p_record.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.arl_propose(p_acct uuid, p_record uuid, p_assignee uuid)
    RETURNS text LANGUAGE sql AS $body$
      SELECT pg_temp.arl_try('service_role', NULL, format(
        'SELECT public.agent_proposal_create(%L, %L, %L, %L::jsonb, %L, %L, %L, NULL, %L, %L)::text',
        p_acct, 'deal_room_summary', 'deal_room_summarise', jsonb_build_object('roomId', p_record)::text,
        encode(sha256(convert_to('arl437:' || p_record::text, 'UTF8')), 'hex'), 'deal_room', p_record,
        'Summarise the deal room: 20 new messages', p_assignee))
    $body$
  $fn$;
  -- Where a proposal stands.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.arl_row(p_id uuid)
    RETURNS text LANGUAGE sql AS $body$
      SELECT concat_ws(' ', status, coalesce(error_code, '-'),
                       'decider=' || (decided_by IS NOT NULL), 'ended=' || (executed_at IS NOT NULL),
                       'result=' || (result_id IS NOT NULL))
        FROM public.agent_proposals WHERE id = p_id
    $body$
  $fn$;

  INSERT INTO auth.users (id, email) VALUES (u_own, 'arl437-own@example.invalid') ON CONFLICT DO NOTHING;
  SELECT account_id INTO acct FROM profiles WHERE user_id = u_own;
  IF acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision the account';
  END IF;
  -- p[1..6]: proposed and approved; p[7]: proposed only.
  FOR i IN 1 .. 7 LOOP
    r := pg_temp.arl_propose(acct, rec[i], u_own);
    IF r !~ '^[0-9a-f-]{36}$' THEN
      RAISE EXCEPTION 'fixture: proposal % refused: %', i, r;
    END IF;
    p := p || r::uuid;
    IF i < 7 THEN
      r := pg_temp.arl_try('authenticated', u_own, format('SELECT public.agent_proposal_decide(%L, true)', p[i]));
      IF r <> 'approved' THEN
        RAISE EXCEPTION 'fixture: proposal % not approved: %', i, r;
      END IF;
    END IF;
  END LOOP;

  -- ---------- the claim stamps its time ----------
  n := n + 1; failed := failed || pg_temp.arl_ok((SELECT claimed_at IS NULL FROM agent_proposals WHERE id = p[1]),
    'an approval not yet run has a claim time');
  FOR i IN 1 .. 5 LOOP
    r := pg_temp.arl_try('service_role', NULL, format('SELECT public.agent_proposal_claim(%L)::text', p[i]));
    n := n + 1; failed := failed || pg_temp.arl_ok(r = 'true', 'proposal ' || i || ' was not claimed (' || r || ')');
  END LOOP;
  n := n + 1; failed := failed || pg_temp.arl_ok(
    (SELECT count(*) FROM agent_proposals WHERE id = ANY (p[1:5]) AND status = 'running' AND claimed_at = now()) = 5,
    'the claim did not stamp claimed_at');

  -- ---------- the sweep ----------
  -- p[1]: claimed 61 minutes ago. p[2]: 59 minutes ago, approved 3 days
  -- before. p[3], p[4]: claimed before 437 (no claim time), approved 61
  -- and 59 minutes ago. p[5]: ran. p[6]: approved 3 hours ago, never run.
  -- p[7]: proposed, past its time.
  UPDATE agent_proposals SET created_at = now() - interval '4 days', expires_at = now() + interval '1 day',
                             decided_at = now() - interval '3 days' WHERE id = ANY (p[1:2]);
  UPDATE agent_proposals SET claimed_at = now() - interval '61 minutes' WHERE id = p[1];
  UPDATE agent_proposals SET claimed_at = now() - interval '59 minutes' WHERE id = p[2];
  UPDATE agent_proposals SET claimed_at = NULL, decided_at = now() - interval '61 minutes' WHERE id = p[3];
  UPDATE agent_proposals SET claimed_at = NULL, decided_at = now() - interval '59 minutes' WHERE id = p[4];
  r := pg_temp.arl_try('service_role', NULL, format(
         'SELECT public.agent_proposal_mark(%L, ''executed'', NULL, ''internal_messages'', ''x'')', p[5]));
  UPDATE agent_proposals SET claimed_at = now() - interval '2 hours' WHERE id = p[5];
  UPDATE agent_proposals SET decided_at = now() - interval '3 hours' WHERE id = p[6];
  UPDATE agent_proposals SET created_at = now() - interval '8 days', expires_at = now() - interval '1 day' WHERE id = p[7];
  -- While it runs, its record takes no second proposal.
  r := r || ' ' || pg_temp.arl_propose(acct, rec[1], u_own);
  n := n + 1; failed := failed || pg_temp.arl_ok(r LIKE 'executed ERROR 23505%agent_proposals_one_open_record%',
    'a running proposal did not hold its record (' || r || ')');

  r := pg_temp.arl_try('service_role', NULL, 'SELECT public.agent_proposal_expire()::text');
  n := n + 1; failed := failed || pg_temp.arl_ok(r = '3', 'the sweep did not end exactly two lost runs and one expired (' || r || ')');
  n := n + 1; failed := failed || pg_temp.arl_ok(
    pg_temp.arl_row(p[1]) = 'failed RUN_LOST decider=true ended=true result=false',
    'a run claimed 61 minutes ago: ' || pg_temp.arl_row(p[1]));
  n := n + 1; failed := failed || pg_temp.arl_ok(
    pg_temp.arl_row(p[2]) = 'running - decider=true ended=false result=false',
    'a run claimed 59 minutes ago: ' || pg_temp.arl_row(p[2]));
  n := n + 1; failed := failed || pg_temp.arl_ok(
    pg_temp.arl_row(p[3]) = 'failed RUN_LOST decider=true ended=true result=false',
    'a run from before 437, approved 61 minutes ago: ' || pg_temp.arl_row(p[3]));
  n := n + 1; failed := failed || pg_temp.arl_ok(
    pg_temp.arl_row(p[4]) = 'running - decider=true ended=false result=false',
    'a run from before 437, approved 59 minutes ago: ' || pg_temp.arl_row(p[4]));
  n := n + 1; failed := failed || pg_temp.arl_ok(
    pg_temp.arl_row(p[5]) = 'executed - decider=true ended=true result=true', 'a run that ended: ' || pg_temp.arl_row(p[5]));
  n := n + 1; failed := failed || pg_temp.arl_ok(
    pg_temp.arl_row(p[6]) = 'approved - decider=true ended=false result=false',
    'an approval waiting to run: ' || pg_temp.arl_row(p[6]));
  n := n + 1; failed := failed || pg_temp.arl_ok(
    pg_temp.arl_row(p[7]) = 'expired - decider=false ended=false result=false', 'past its time: ' || pg_temp.arl_row(p[7]));
  r := pg_temp.arl_try('service_role', NULL, 'SELECT public.agent_proposal_expire()::text');
  n := n + 1; failed := failed || pg_temp.arl_ok(r = '0', 'a second sweep ended something (' || r || ')');

  -- ---------- a lost run never runs again; its record is free ----------
  r := pg_temp.arl_try('service_role', NULL, format('SELECT public.agent_proposal_claim(%L)::text', p[1]))
       || ' ' || pg_temp.arl_try('service_role', NULL, format('SELECT public.agent_proposal_release(%L)::text', p[1]))
       || ' ' || pg_temp.arl_try('service_role', NULL, format(
                   'SELECT public.agent_proposal_mark(%L, ''executed'', NULL, NULL, NULL)', p[1]));
  n := n + 1; failed := failed || pg_temp.arl_ok(r LIKE 'false false ERROR 55000%AGENT_PROPOSAL_NOT_APPROVED%',
    'a lost run was claimed, given back or marked (' || r || ')');
  n := n + 1; failed := failed || pg_temp.arl_ok(
    pg_temp.arl_row(p[1]) = 'failed RUN_LOST decider=true ended=true result=false',
    'after those calls the lost run is ' || pg_temp.arl_row(p[1]));
  r := pg_temp.arl_propose(acct, rec[1], u_own);
  n := n + 1; failed := failed || pg_temp.arl_ok(r ~ '^[0-9a-f-]{36}$', 'a lost run still holds its record (' || r || ')');
  -- Given back and claimed again: the last claim counts.
  r := pg_temp.arl_try('service_role', NULL, format('SELECT public.agent_proposal_release(%L)::text', p[2]))
       || ' ' || pg_temp.arl_try('service_role', NULL, format('SELECT public.agent_proposal_claim(%L)::text', p[2]));
  n := n + 1; failed := failed || pg_temp.arl_ok(
    r = 'true true' AND (SELECT claimed_at = now() FROM agent_proposals WHERE id = p[2]),
    'a second claim kept the first one''s time (' || r || ')');

  -- ---------- service role only ----------
  r := pg_temp.arl_try('authenticated', u_own, 'SELECT public.agent_proposal_expire()::text');
  n := n + 1; failed := failed || pg_temp.arl_ok(r LIKE 'ERROR 42501%', 'a signed-in person ran the sweep (' || r || ')');
  n := n + 1; failed := failed || pg_temp.arl_ok(
    NOT has_function_privilege('anon', 'public.agent_proposal_expire()', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.agent_proposal_claim(uuid)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.agent_proposal_claim(uuid)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.agent_proposal_expire()', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.agent_proposal_claim(uuid)', 'EXECUTE'),
    'the two functions are not the service role''s only');

  -- Undo every fixture; `failed` and `n` survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZT437', MESSAGE = 'verify-agent-run-lost rollback';
  EXCEPTION WHEN SQLSTATE 'ZT437' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'lost run verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'lost run verification passed (% checks)', n;
END $verify$;
