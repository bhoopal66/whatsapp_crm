-- Behavioural regression suite for Funded / Unfunded (migration 423).
--
-- Compass's Approved no longer ends a case: the case waits at the open
-- stage Approved for Funded (outcome Approved, the win) or Unfunded
-- (outcome Unfunded). case_final_result_for_status names the final
-- stage and outcome of a Compass status (APPROVED is not final;
-- TERMINATED closes as Withdrawn) and is the service role's alone.
-- case_apply_submission_status moves an open case to Approved on
-- APPROVED, leaves a case at Approved where it is on any other open
-- status, and closes it on FUNDED, UNFUNDED, TERMINATED or DECLINED. A
-- person's case_set_stage to Funded or Unfunded closes the case, and
-- case_claim_group_end_system then accepts it (an open Approved case and
-- a legacy closed approval are NOT_FINAL, the latter kept out of the
-- sweep for 30 minutes); Approved takes no outcome. The cases CHECKs keep a legacy
-- closed approval (Approved / Approved / closed_at) valid and refuse an
-- open case at Funded and a closed case at Approved without the outcome
-- Approved. The default list and every bank list carry Funded, Unfunded
-- right after Approved (423's own step, private.case_funded_add_bank_stages,
-- runs here on an old list), and the bank-list check wants both.
--
-- ONE statement on purpose: `supabase db query --file` sends the file
-- as a single prepared statement and rejects several. The CLI drops
-- NOTICE output, so failing assertions are named in the final
-- exception. The fixtures are rolled back on success too: the checks
-- run inside a block that ends by raising a sentinel, which undoes
-- every write while the collected results (plpgsql variables) survive.
-- Every row is read back in a statement after the call that wrote it.

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000423001';
  u_agent  UUID := '00000000-0000-4000-8000-000000423002';
  a_acct   UUID;
  w1       UUID;
  ct       UUID;
  g        UUID[] := '{}';
  k        UUID[] := '{}';
  r        RECORD;
  b1       BOOLEAN;
  b2       BOOLEAN;
  st       TEXT;
  i        INT;
  h0       INT;
  n        INT := 0;
  failed   TEXT[] := '{}';
  defaults TEXT[] := ARRAY['Interested', 'Data collection', 'Review', 'Submitted', 'Bank acknowledged', 'Documents requested', 'Documents received',
    'Under review', 'Query raised', 'Query answered', 'Approved', 'Funded', 'Unfunded', 'Declined', 'Withdrawn', 'Closed'];
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.vf_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  -- Run a statement: 'ok', or 'ERROR <sqlstate> <hint or constraint>'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.vf_try(p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE h text; c text;
    BEGIN
      EXECUTE p_sql;
      RETURN 'ok';
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS h = PG_EXCEPTION_HINT, c = CONSTRAINT_NAME;
      RETURN 'ERROR ' || SQLSTATE || ' ' || coalesce(nullif(h, ''), nullif(c, ''), '-');
    END $body$
  $fn$;
  -- A stored stage list, checked at once (the check is deferred).
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.vf_stages(p_actor uuid, p_account uuid, p_bank text, p_stages text[])
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v int; h text;
    BEGIN
      BEGIN
        v := public.case_bank_stages_set(p_actor, p_account, p_bank, p_stages);
        SET CONSTRAINTS public.case_bank_stages_valid IMMEDIATE;
        SET CONSTRAINTS public.case_bank_stages_valid DEFERRED;
        RETURN 'ok:' || v;
      EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS h = PG_EXCEPTION_HINT;
        SET CONSTRAINTS public.case_bank_stages_valid DEFERRED;
        RETURN 'ERROR ' || SQLSTATE || ' ' || coalesce(nullif(h, ''), '-');
      END;
    END $body$
  $fn$;

  -- ---------- 1. the rules ----------
  FOR r IN
    SELECT * FROM (VALUES
      ('FUNDED', 'Funded', 'Approved'), ('Funded', 'Funded', 'Approved'),
      ('UNFUNDED', 'Unfunded', 'Unfunded'), (' unfunded ', 'Unfunded', 'Unfunded'),
      ('TERMINATED', 'Withdrawn', 'Withdrawn'), ('Terminated', 'Withdrawn', 'Withdrawn'),
      ('DECLINED', 'Declined', 'Declined'), ('WITHDRAWN', 'Withdrawn', 'Withdrawn'),
      ('Customer Withdrawn', 'Withdrawn', 'Withdrawn'), ('AGENCY_WITHDRAWN', 'Withdrawn', 'Withdrawn'),
      ('CLOSED', 'Closed', NULL),
      ('APPROVED', NULL, NULL), ('Approved', NULL, NULL),
      ('Awaiting Fulfillment', NULL, NULL), ('Bank Review', NULL, NULL),
      ('', NULL, NULL), (NULL, NULL, NULL)
    ) AS t(status, stage, outcome)
  LOOP
    n := n + 1;
    failed := failed || pg_temp.vf_ok(
      (SELECT x.stage IS NOT DISTINCT FROM r.stage AND x.outcome IS NOT DISTINCT FROM r.outcome
         FROM public.case_final_result_for_status(r.status) x)
      AND public.case_final_stage_for_status(r.status) IS NOT DISTINCT FROM r.stage,
      format('case_final_result_for_status(%L) is %s, not (%s,%s)',
        r.status, (SELECT x::text FROM public.case_final_result_for_status(r.status) x), r.stage, r.outcome));
  END LOOP;
  n := n + 1; failed := failed || pg_temp.vf_ok(
    (SELECT bool_and(public.case_stage_is_final(s) = (s IN ('Funded', 'Unfunded', 'Declined', 'Withdrawn', 'Closed')))
       FROM unnest(defaults) s)
    AND NOT public.case_stage_is_final(NULL),
    'case_stage_is_final is not exactly Funded, Unfunded, Declined, Withdrawn, Closed');
  n := n + 1; failed := failed || pg_temp.vf_ok(
    public.case_outcome_for_stage('Funded') = 'Approved' AND public.case_outcome_for_stage('Unfunded') = 'Unfunded'
    AND public.case_outcome_for_stage('Declined') = 'Declined' AND public.case_outcome_for_stage('Withdrawn') = 'Withdrawn'
    AND public.case_outcome_for_stage('Approved') IS NULL AND public.case_outcome_for_stage('Closed') IS NULL,
    'case_outcome_for_stage is wrong');
  n := n + 1; failed := failed || pg_temp.vf_ok(
    NOT has_function_privilege('authenticated', 'public.case_final_result_for_status(text)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.case_final_result_for_status(text)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.case_final_result_for_status(text)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.case_stage_is_final(text)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.case_outcome_for_stage(text)', 'EXECUTE'),
    'case_final_result_for_status is not the service role''s alone, or a stage helper is open to authenticated');

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'vfund-owner@example.invalid'),
    (u_agent, 'vfund-agent@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id = u_agent;

  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'VFUND-423-A1', 'x', 'connected', true) RETURNING id INTO w1;
  INSERT INTO case_banks (account_id, code, name) VALUES (a_acct, 'ENBD', 'Emirates NBD'),
    (a_acct, 'VFUNDB', 'Funded list bank'), (a_acct, 'VFUNDOLD', 'Old list bank')
  ON CONFLICT DO NOTHING;

  FOR i IN 1 .. 8 LOOP
    INSERT INTO contacts (account_id, user_id, phone, name)
    VALUES (a_acct, u_agent, '97150042300' || i, 'VFUND ' || i) RETURNING id INTO ct;
    g := g || (SELECT x.group_id FROM sg_open(a_acct, 'VFUND-423-' || i, ct, w1, 'case ' || i, NULL,
                 jsonb_build_array(jsonb_build_object('user_id', u_agent, 'label', 'agent')), NULL) x);
    k := k || (SELECT x.case_id FROM case_open(g[i], 'ENBD', NULL, 'Card', NULL, NULL) x);
  END LOOP;
  IF array_length(k, 1) IS DISTINCT FROM 8 OR array_position(k, NULL) IS NOT NULL
     OR EXISTS (SELECT 1 FROM cases WHERE id = ANY (k) AND (stage <> 'Submitted' OR closed_at IS NOT NULL)) THEN
    RAISE EXCEPTION 'fixture: eight open cases at Submitted were not opened';
  END IF;

  -- ---------- 2. Compass: Approved waits, Funded closes ----------
  b1 := case_apply_submission_status(g[1], 'APPROVED');
  n := n + 1; failed := failed || pg_temp.vf_ok(b1 AND EXISTS (
      SELECT 1 FROM cases WHERE id = k[1] AND stage = 'Approved' AND outcome IS NULL AND closed_at IS NULL)
      AND EXISTS (SELECT 1 FROM case_stage_history WHERE case_id = k[1] AND from_stage = 'Submitted'
         AND to_stage = 'Approved' AND outcome IS NULL AND actor_id IS NULL AND actor_role = 'api'),
    'APPROVED did not move the case to an open Approved with no outcome as the API');
  SELECT count(*) INTO h0 FROM case_stage_history WHERE case_id = k[1];
  b1 := case_apply_submission_status(g[1], 'Awaiting Fulfillment');
  b2 := case_apply_submission_status(g[1], 'UNDER_REVIEW');
  n := n + 1; failed := failed || pg_temp.vf_ok(NOT b1 AND NOT b2 AND EXISTS (
      SELECT 1 FROM cases WHERE id = k[1] AND stage = 'Approved' AND outcome IS NULL AND closed_at IS NULL)
      AND (SELECT count(*) FROM case_stage_history WHERE case_id = k[1]) = h0,
    'an open status after Approved moved the case away from Approved');
  b1 := case_apply_submission_status(g[1], 'APPROVED');
  n := n + 1; failed := failed || pg_temp.vf_ok(NOT b1
      AND (SELECT count(*) FROM case_stage_history WHERE case_id = k[1]) = h0,
    'a repeated APPROVED moved the case again');
  SELECT x.state INTO st FROM case_claim_group_end_system(k[1], interval '0 seconds') x;
  n := n + 1; failed := failed || pg_temp.vf_ok(st = 'NOT_FINAL',
    format('an open case at Approved was claimed for its group end (%s)', st));
  b1 := case_apply_submission_status(g[1], 'FUNDED');
  n := n + 1; failed := failed || pg_temp.vf_ok(b1 AND EXISTS (
      SELECT 1 FROM cases WHERE id = k[1] AND stage = 'Funded' AND outcome = 'Approved' AND closed_at IS NOT NULL)
      AND EXISTS (SELECT 1 FROM case_stage_history WHERE case_id = k[1] AND from_stage = 'Approved'
         AND to_stage = 'Funded' AND outcome = 'Approved' AND actor_role = 'api'),
    'FUNDED did not close the case at Funded with the outcome Approved');
  SELECT x.state INTO st FROM case_claim_group_end_system(k[1], interval '0 seconds') x;
  n := n + 1; failed := failed || pg_temp.vf_ok(st = 'CLAIMED',
    format('a case closed by FUNDED was not claimed for its group end (%s)', st));

  b1 := case_apply_submission_status(g[2], 'APPROVED');
  b2 := case_apply_submission_status(g[2], 'Unfunded');
  n := n + 1; failed := failed || pg_temp.vf_ok(b1 AND b2 AND EXISTS (
      SELECT 1 FROM cases WHERE id = k[2] AND stage = 'Unfunded' AND outcome = 'Unfunded' AND closed_at IS NOT NULL),
    'UNFUNDED did not close the approved case at Unfunded with the outcome Unfunded');

  b1 := case_apply_submission_status(g[3], 'TERMINATED');
  n := n + 1; failed := failed || pg_temp.vf_ok(b1 AND EXISTS (
      SELECT 1 FROM cases WHERE id = k[3] AND stage = 'Withdrawn' AND outcome = 'Withdrawn' AND closed_at IS NOT NULL),
    'TERMINATED did not close the case as Withdrawn');

  b1 := case_apply_submission_status(g[4], 'APPROVED');
  b2 := case_apply_submission_status(g[4], 'DECLINED');
  n := n + 1; failed := failed || pg_temp.vf_ok(b1 AND b2 AND EXISTS (
      SELECT 1 FROM cases WHERE id = k[4] AND stage = 'Declined' AND outcome = 'Declined' AND closed_at IS NOT NULL),
    'DECLINED did not close a case at Approved as Declined');
  SELECT count(*) INTO h0 FROM case_stage_history WHERE case_id = k[4];
  b1 := case_apply_submission_status(g[4], 'FUNDED');
  b2 := case_apply_submission_status(g[4], 'APPROVED');
  n := n + 1; failed := failed || pg_temp.vf_ok(NOT b1 AND NOT b2 AND EXISTS (
      SELECT 1 FROM cases WHERE id = k[4] AND stage = 'Declined' AND outcome = 'Declined')
      AND (SELECT count(*) FROM case_stage_history WHERE case_id = k[4]) = h0,
    'a status changed a case already closed as Declined');

  -- ---------- 3. a person: Approved is open, Funded / Unfunded close ----------
  n := n + 1; failed := failed || pg_temp.vf_ok(
    pg_temp.vf_try(format('SELECT case_set_stage(%L, %L, ''Approved'', ''Approved'')', k[5], u_owner))
      = 'ERROR 23514 OUTCOME_STAGE_MISMATCH'
    AND pg_temp.vf_try(format('SELECT case_set_stage(%L, %L, ''Funded'', ''Unfunded'')', k[5], u_owner))
      = 'ERROR 23514 OUTCOME_STAGE_MISMATCH',
    'an outcome that does not go with the stage (Approved/Approved, Funded/Unfunded) was not OUTCOME_STAGE_MISMATCH');
  SELECT x.moved, x.end_group INTO b1, b2 FROM case_set_stage(k[5], u_owner, 'Approved') x;
  n := n + 1; failed := failed || pg_temp.vf_ok(b1 AND NOT b2 AND EXISTS (
      SELECT 1 FROM cases WHERE id = k[5] AND stage = 'Approved' AND outcome IS NULL AND closed_at IS NULL
         AND group_end_claimed_at IS NULL),
    'a person''s move to Approved closed the case, set an outcome or took the group-end claim');
  SELECT x.moved, x.end_group INTO b1, b2 FROM case_set_stage(k[5], u_owner, 'Funded', 'Approved', false) x;
  n := n + 1; failed := failed || pg_temp.vf_ok(b1 AND NOT b2 AND EXISTS (
      SELECT 1 FROM cases WHERE id = k[5] AND stage = 'Funded' AND outcome = 'Approved' AND closed_at IS NOT NULL),
    'a person''s move to Funded did not close the case with the outcome Approved');
  SELECT x.state INTO st FROM case_claim_group_end_system(k[5], interval '0 seconds') x;
  n := n + 1; failed := failed || pg_temp.vf_ok(st = 'CLAIMED',
    format('a case a person closed at Funded was not claimed for its group end (%s)', st));
  n := n + 1; failed := failed || pg_temp.vf_ok(
    pg_temp.vf_try(format('SELECT case_set_stage(%L, %L, ''Approved'')', k[5], u_owner)) = 'ERROR 23514 FINAL_STAGE',
    'a Funded case was moved back to Approved');

  SELECT x.moved, x.end_group INTO b1, b2 FROM case_set_stage(k[6], u_owner, 'Unfunded', 'Unfunded', false) x;
  n := n + 1; failed := failed || pg_temp.vf_ok(b1 AND EXISTS (
      SELECT 1 FROM cases WHERE id = k[6] AND stage = 'Unfunded' AND outcome = 'Unfunded' AND closed_at IS NOT NULL),
    'a person''s move to Unfunded did not close the case with the outcome Unfunded');
  SELECT x.state INTO st FROM case_claim_group_end_system(k[6], interval '0 seconds') x;
  n := n + 1; failed := failed || pg_temp.vf_ok(st = 'CLAIMED',
    format('a case a person closed at Unfunded was not claimed for its group end (%s)', st));

  -- ---------- 4. the CHECKs ----------
  n := n + 1; failed := failed || pg_temp.vf_ok(
    pg_temp.vf_try(format('UPDATE cases SET stage = ''Approved'', outcome = ''Approved'', closed_at = now() WHERE id = %L', k[7])) = 'ok',
    'a legacy closed approval (Approved / Approved / closed_at) was refused');
  n := n + 1; failed := failed || pg_temp.vf_ok(EXISTS (
      SELECT 1 FROM cases WHERE id = k[7] AND stage = 'Approved' AND outcome = 'Approved' AND closed_at IS NOT NULL)
    AND pg_temp.vf_try(format('SELECT case_set_stage(%L, %L, ''Funded'')', k[7], u_owner)) = 'ERROR 23514 FINAL_STAGE',
    'a legacy closed approval was not kept, or a person could still move it to Funded');
  n := n + 1; failed := failed || pg_temp.vf_ok(
    pg_temp.vf_try(format('UPDATE cases SET stage = ''Funded'', outcome = ''Approved'' WHERE id = %L', k[8]))
      = 'ERROR 23514 cases_closed_when_final',
    'an open case at Funded was not refused by cases_closed_when_final');
  n := n + 1; failed := failed || pg_temp.vf_ok(
    pg_temp.vf_try(format('UPDATE cases SET stage = ''Approved'', outcome = NULL, closed_at = now() WHERE id = %L', k[8]))
      = 'ERROR 23514 cases_closed_when_final'
    AND pg_temp.vf_try(format('UPDATE cases SET stage = ''Approved'', outcome = ''Approved'' WHERE id = %L', k[8]))
      = 'ERROR 23514 cases_closed_when_final',
    'a closed case at Approved without the outcome Approved, or an open one with it, was not refused');
  n := n + 1; failed := failed || pg_temp.vf_ok(
    pg_temp.vf_try(format('UPDATE cases SET stage = ''Funded'', outcome = ''Unfunded'', closed_at = now() WHERE id = %L', k[8]))
      = 'ERROR 23514 cases_outcome_at_stage'
    AND EXISTS (SELECT 1 FROM cases WHERE id = k[8] AND stage = 'Submitted' AND closed_at IS NULL),
    'Funded with the outcome Unfunded was not refused by cases_outcome_at_stage');
  -- The group end: a legacy closed approval (k[7], group not ended) is a
  -- sweep candidate, answers NOT_FINAL, keeps its group and is not offered
  -- again for 30 minutes (303's tried_at); a Funded case with a group is
  -- still claimed.
  b1 := EXISTS (SELECT 1 FROM case_pending_group_end(interval '0 seconds', 100000) x WHERE x.case_id = k[7]);
  SELECT x.state INTO st FROM case_claim_group_end_system(k[7], interval '0 seconds') x;
  n := n + 1; failed := failed || pg_temp.vf_ok(b1 AND st = 'NOT_FINAL'
      AND EXISTS (SELECT 1 FROM cases WHERE id = k[7] AND stage = 'Approved' AND closed_at IS NOT NULL
                     AND group_end_claimed_at IS NULL AND group_ended_at IS NULL AND group_end_tried_at IS NOT NULL)
      AND EXISTS (SELECT 1 FROM submission_groups WHERE id = g[7] AND status = 'ACTIVE')
      AND NOT EXISTS (SELECT 1 FROM case_pending_group_end(interval '0 seconds', 100000) x WHERE x.case_id = k[7]),
    format('a legacy closed approval with its group not ended was claimed for its group end, or offered again (%s, candidate before %s)', st, b1));
  PERFORM case_set_stage(k[8], u_owner, 'Funded', 'Approved', false);
  SELECT x.state INTO st FROM case_claim_group_end_system(k[8], interval '0 seconds') x;
  n := n + 1; failed := failed || pg_temp.vf_ok(st = 'CLAIMED'
      AND EXISTS (SELECT 1 FROM cases WHERE id = k[8] AND stage = 'Funded' AND group_end_claimed_at IS NOT NULL),
    format('a Funded case with its group not ended was not claimed for its group end (%s)', st));

  -- ---------- 5. stage lists ----------
  n := n + 1; failed := failed || pg_temp.vf_ok(case_default_stages() = defaults
    AND case_stages_for_bank(a_acct, 'ENBD') = defaults,
    format('the default list is %s', case_default_stages()));
  st := pg_temp.vf_stages(u_owner, a_acct, 'VFUNDB', ARRAY['Interested', 'Data collection', 'Review',
          'Received', 'Approved', 'Declined', 'Withdrawn', 'Closed']);
  n := n + 1; failed := failed || pg_temp.vf_ok(st = 'ERROR 23514 BANK_STAGES_MISSING_FINAL',
    format('a list without Funded and Unfunded was not refused (%s)', st));
  st := pg_temp.vf_stages(u_owner, a_acct, 'VFUNDB', ARRAY['Interested', 'Data collection', 'Review',
          'Received', 'Approved', 'Funded', 'unfunded', 'Declined', 'Withdrawn', 'Closed']);
  n := n + 1; failed := failed || pg_temp.vf_ok(st = 'ERROR 23514 BANK_STAGES_FINAL_SPELLING',
    format('a list misspelling Unfunded was not refused (%s)', st));
  st := pg_temp.vf_stages(u_owner, a_acct, 'VFUNDB', ARRAY['Interested', 'Data collection', 'Review',
          'Funded', 'Received', 'Approved', 'Unfunded', 'Declined', 'Withdrawn', 'Closed']);
  n := n + 1; failed := failed || pg_temp.vf_ok(st = 'ERROR 23514 BANK_STAGES_FIRST_FINAL',
    format('a list starting with Funded was not refused (%s)', st));
  st := pg_temp.vf_stages(u_owner, a_acct, 'VFUNDB', ARRAY['Interested', 'Data collection', 'Review',
          'Received', 'Approved', 'Funded', 'Unfunded', 'Declined', 'Withdrawn', 'Closed']);
  n := n + 1; failed := failed || pg_temp.vf_ok(st = 'ok:10',
    format('a valid list with Funded and Unfunded was refused (%s)', st));
  -- A list stored before 423 (the deferred check never runs here: the
  -- block is rolled back) gets both, right after Approved, once.
  INSERT INTO case_bank_stages (account_id, bank_code, position, stage)
  SELECT a_acct, 'VFUNDOLD', o, s FROM unnest(ARRAY['Interested', 'Data collection', 'Review', 'Received',
    'Approved', 'Declined', 'Withdrawn', 'Closed']) WITH ORDINALITY x(s, o);
  i := private.case_funded_add_bank_stages();
  h0 := private.case_funded_add_bank_stages();
  n := n + 1; failed := failed || pg_temp.vf_ok(i >= 1 AND h0 = 0 AND case_stages_for_bank(a_acct, 'VFUNDOLD')
      = ARRAY['Interested', 'Data collection', 'Review', 'Received', 'Approved', 'Funded', 'Unfunded',
              'Declined', 'Withdrawn', 'Closed']
    AND pg_temp.vf_try('SET CONSTRAINTS public.case_bank_stages_valid IMMEDIATE') = 'ok',
    format('423''s data step (private.case_funded_add_bank_stages) did not add Funded, Unfunded after Approved once (%s; changed %s then %s)',
      case_stages_for_bank(a_acct, 'VFUNDOLD'), i, h0));
  n := n + 1; failed := failed || pg_temp.vf_ok(
    NOT has_function_privilege('authenticated', 'private.case_funded_add_bank_stages()', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'private.case_funded_add_bank_stages()', 'EXECUTE')
    AND NOT has_function_privilege('service_role', 'private.case_funded_add_bank_stages()', 'EXECUTE'),
    'private.case_funded_add_bank_stages is executable by an API role');
  SET CONSTRAINTS public.case_bank_stages_valid DEFERRED;
  n := n + 1; failed := failed || pg_temp.vf_ok(NOT EXISTS (
      SELECT 1 FROM (SELECT s.account_id, s.bank_code,
                            max(s.position) FILTER (WHERE s.stage = 'Approved') AS p_app,
                            max(s.position) FILTER (WHERE s.stage = 'Funded') AS p_fun,
                            max(s.position) FILTER (WHERE s.stage = 'Unfunded') AS p_unf
                       FROM case_bank_stages s GROUP BY s.account_id, s.bank_code) l
       WHERE l.p_fun IS DISTINCT FROM l.p_app + 1 OR l.p_unf IS DISTINCT FROM l.p_app + 2),
    'a bank list does not carry Funded, Unfunded right after Approved');

  -- Undo every fixture; `failed` and `n` survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZT423', MESSAGE = 'verify-case-funded-unfunded rollback';
  EXCEPTION WHEN SQLSTATE 'ZT423' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'case funded / unfunded verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'case funded / unfunded verification passed (% checks)', n;
END
$verify$;
