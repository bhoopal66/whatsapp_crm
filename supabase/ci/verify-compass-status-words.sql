-- Migration 456: Compass's new status words. 'Approved UF' moves an open
-- case to Approved and stamps its group's approved_at; 'Approved F' closes
-- one as Funded from any open stage, Approved included; 'Rejected',
-- 'Cancelled' / 'Canceled' and 'Agency Withdrawal' are final (Declined,
-- Withdrawn); the earlier words read as before; no word reopens a closed
-- case; the funding reminders list a case at Approved only while its word
-- is 'Approved UF', never for plain 'Approved'. The one-time catch-up
-- (private.compass_words_456_catchup) ends an ACTIVE group with a new final
-- word through sg_end and closes its case, moves an Approved UF group's open
-- case to Approved and dates the group, leaves a closed case alone, and
-- finds nothing on a second call. The status map refuses 'Approved UF' and
-- lists it nowhere, as it does 'Approved'.
--
-- ONE statement: the fixtures (csw456-) are rolled back by a sentinel
-- exception and the collected results survive. A writing call's result is
-- taken first and its effect read in a later statement.
DO $verify$
DECLARE
  u_own   uuid := '00000000-0000-4000-8000-000000456001';
  a_acct  uuid;
  w_ch    uuid;
  t1      timestamptz := '2026-12-10 09:00:00+00';
  k_uf    uuid; k_af1 uuid; k_af2 uuid; k_rej uuid; k_can uuid; k_aw uuid;
  k_shut  uuid; k_u1 uuid; k_u2 uuid;
  k_crej  uuid; k_caf uuid; k_cuf uuid; k_cshut uuid;
  t_shut  timestamptz;
  v       jsonb;
  st      text;
  w       text;
  b       boolean;
  r       record;
  x       record;
  n       int := 0;
  failed  text[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.csw_ok(p_cond boolean, p_name text)
    RETURNS text[] LANGUAGE sql AS $body$
      SELECT CASE WHEN p_cond IS TRUE THEN '{}'::text[] ELSE ARRAY[p_name] END
    $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.csw_try(p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE h text;
    BEGIN
      EXECUTE p_sql;
      RETURN 'ok';
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS h = PG_EXCEPTION_HINT;
      RETURN 'ERROR ' || SQLSTATE || ' ' || coalesce(nullif(h, ''), '-');
    END $body$
  $fn$;
  -- A contact, an ACTIVE group with word p_word and its case at p_stage
  -- (closed when p_stage is final).
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.csw_case(p_acct uuid, p_channel uuid, p_agent uuid, p_name text,
                                     p_stage text, p_word text DEFAULT 'Submitted')
    RETURNS uuid LANGUAGE plpgsql AS $body$
    DECLARE g uuid; k uuid; ct uuid;
    BEGIN
      INSERT INTO public.contacts (account_id, user_id, phone, name)
      VALUES (p_acct, p_agent, '9715456' || lpad((SELECT count(*) FROM public.contacts WHERE account_id = p_acct)::text, 5, '0'), 'Person ' || p_name)
      RETURNING id INTO ct;
      INSERT INTO public.submission_groups (account_id, submission_ref, contact_id, channel_id, subject, customer_name, submission_status)
      VALUES (p_acct, 'CSW456-' || p_name, ct, p_channel, 'csw456', p_name, p_word) RETURNING id INTO g;
      INSERT INTO public.cases (account_id, group_id, agent_id, contact_id, bank_code, product, stage, closed_at, outcome)
      VALUES (p_acct, g, p_agent, ct, 'W1', 'Bank account', p_stage,
              CASE WHEN p_stage = 'Withdrawn' THEN now() END,
              CASE WHEN p_stage = 'Withdrawn' THEN 'Withdrawn' END)
      RETURNING id INTO k;
      RETURN k;
    END $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES (u_own, 'csw456-own@example.invalid');
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_own;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  INSERT INTO case_banks (account_id, code, name) VALUES (a_acct, 'W1', 'Mashreq') ON CONFLICT DO NOTHING;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_own, a_acct, 'whapi', 'CSW456-A', 'x', 'connected', true) RETURNING id INTO w_ch;

  k_uf   := pg_temp.csw_case(a_acct, w_ch, u_own, 'Uf', 'Submitted');
  k_af1  := pg_temp.csw_case(a_acct, w_ch, u_own, 'FundedFromApproved', 'Approved');
  k_af2  := pg_temp.csw_case(a_acct, w_ch, u_own, 'FundedFromSubmitted', 'Submitted');
  k_rej  := pg_temp.csw_case(a_acct, w_ch, u_own, 'Rejected', 'Submitted');
  k_can  := pg_temp.csw_case(a_acct, w_ch, u_own, 'Cancelled', 'Approved');
  k_aw   := pg_temp.csw_case(a_acct, w_ch, u_own, 'AgencyWithdrawal', 'Submitted');
  k_shut := pg_temp.csw_case(a_acct, w_ch, u_own, 'Shut', 'Withdrawn');
  k_u1   := pg_temp.csw_case(a_acct, w_ch, u_own, 'StillUnfunded', 'Approved', 'Approved UF');
  k_u2   := pg_temp.csw_case(a_acct, w_ch, u_own, 'PreAugust', 'Approved', 'Approved');

  -- ---------- 1. the words through case_final_result_for_status ----------
  FOR x IN SELECT * FROM (VALUES
      ('Approved F', 'Funded', 'Approved'), ('APPROVED_F', 'Funded', 'Approved'),
      ('Rejected', 'Declined', 'Declined'),
      ('Cancelled', 'Withdrawn', 'Withdrawn'), ('canceled', 'Withdrawn', 'Withdrawn'),
      ('Agency Withdrawal', 'Withdrawn', 'Withdrawn'), ('AGENCY_WITHDRAWAL', 'Withdrawn', 'Withdrawn'),
      ('Funded', 'Funded', 'Approved'), ('Unfunded', 'Unfunded', 'Unfunded'),
      ('Declined', 'Declined', 'Declined'), ('Withdrawn', 'Withdrawn', 'Withdrawn'),
      ('Customer Withdrawn', 'Withdrawn', 'Withdrawn'), ('Agency Withdrawn', 'Withdrawn', 'Withdrawn'),
      ('Terminated', 'Withdrawn', 'Withdrawn'), ('Closed', 'Closed', NULL),
      ('Approved UF', NULL, NULL), ('approved_uf', NULL, NULL), ('Approved', NULL, NULL),
      ('Submitted', NULL, NULL)) v(word, st, oc)
  LOOP
    SELECT f.stage, f.outcome INTO r FROM public.case_final_result_for_status(x.word) f;
    n := n + 1;
    failed := failed || pg_temp.csw_ok(r.stage IS NOT DISTINCT FROM x.st AND r.outcome IS NOT DISTINCT FROM x.oc,
      format('final: %L read as %s/%s, expected %s/%s', x.word,
             coalesce(r.stage, 'NULL'), coalesce(r.outcome, 'NULL'), coalesce(x.st, 'NULL'), coalesce(x.oc, 'NULL')));
  END LOOP;

  -- ---------- 2. Approved UF: Submitted -> Approved, approved_at stamped ----------
  UPDATE submission_groups SET submission_status = 'Approved UF', submission_status_at = t1
   WHERE id = (SELECT group_id FROM cases WHERE id = k_uf);
  b := public.case_apply_submission_status((SELECT group_id FROM cases WHERE id = k_uf), 'Approved UF');
  n := n + 1; failed := failed || pg_temp.csw_ok(b, 'Approved UF: the call did not move the case');
  n := n + 1; failed := failed || pg_temp.csw_ok(
    (SELECT stage = 'Approved' AND closed_at IS NULL FROM cases WHERE id = k_uf),
    'Approved UF: an open case at Submitted is not open at Approved');
  n := n + 1; failed := failed || pg_temp.csw_ok(
    (SELECT g.approved_at = t1 FROM submission_groups g JOIN cases c ON c.group_id = g.id WHERE c.id = k_uf),
    'Approved UF: the group''s approved_at was not stamped');

  -- ---------- 3. Approved F: Funded from Approved and from Submitted ----------
  FOR x IN SELECT * FROM (VALUES (k_af1, 'Approved'), (k_af2, 'Submitted')) v(k, st) LOOP
    UPDATE submission_groups SET submission_status = 'Approved F', submission_status_at = t1
     WHERE id = (SELECT group_id FROM cases WHERE id = x.k);
    b := public.case_apply_submission_status((SELECT group_id FROM cases WHERE id = x.k), 'Approved F');
    n := n + 1; failed := failed || pg_temp.csw_ok(b, 'Approved F: the call did not close the case at ' || x.st);
  END LOOP;
  FOR x IN SELECT * FROM (VALUES (k_af1, 'Approved'), (k_af2, 'Submitted')) v(k, st) LOOP
    n := n + 1; failed := failed || pg_temp.csw_ok(
      (SELECT stage = 'Funded' AND outcome = 'Approved' AND closed_at IS NOT NULL FROM cases WHERE id = x.k),
      'Approved F: an open case at ' || x.st || ' is not closed as Funded');
  END LOOP;
  n := n + 1; failed := failed || pg_temp.csw_ok(
    (SELECT g.approved_at = t1 FROM submission_groups g JOIN cases c ON c.group_id = g.id WHERE c.id = k_af2),
    'Approved F: the group''s approved_at was not stamped');

  -- ---------- 4. Rejected, Cancelled, Agency Withdrawal ----------
  FOR x IN SELECT * FROM (VALUES (k_rej, 'Rejected'), (k_can, 'Cancelled'), (k_aw, 'Agency Withdrawal')) v(k, word) LOOP
    b := public.case_apply_submission_status((SELECT group_id FROM cases WHERE id = x.k), x.word);
    n := n + 1; failed := failed || pg_temp.csw_ok(b, x.word || ': the call did not close the case');
  END LOOP;
  FOR x IN SELECT * FROM (VALUES (k_rej, 'Rejected', 'Declined'), (k_can, 'Cancelled', 'Withdrawn'),
                                 (k_aw, 'Agency Withdrawal', 'Withdrawn')) v(k, word, st) LOOP
    n := n + 1; failed := failed || pg_temp.csw_ok(
      (SELECT stage = x.st AND outcome = x.st AND closed_at IS NOT NULL FROM cases WHERE id = x.k),
      x.word || ': the case is not closed at ' || x.st);
  END LOOP;

  -- ---------- 5. a closed case stays closed ----------
  FOREACH w IN ARRAY ARRAY['Approved UF', 'Approved F', 'Rejected', 'Cancelled', 'Canceled', 'Agency Withdrawal'] LOOP
    b := public.case_apply_submission_status((SELECT group_id FROM cases WHERE id = k_shut), w);
    n := n + 1; failed := failed || pg_temp.csw_ok(b IS FALSE, w || ': the call changed a closed case');
  END LOOP;
  n := n + 1; failed := failed || pg_temp.csw_ok(
    (SELECT stage = 'Withdrawn' AND outcome = 'Withdrawn' AND closed_at IS NOT NULL FROM cases WHERE id = k_shut),
    'a closed case was reopened or moved');

  -- ---------- 6. funding reminders only for Approved UF ----------
  n := n + 1; failed := failed || pg_temp.csw_ok(
    EXISTS (SELECT 1 FROM private.unfunded_cases(a_acct) u WHERE u.case_id = k_u1),
    'unfunded_cases: a case at Approved with Approved UF is not listed');
  n := n + 1; failed := failed || pg_temp.csw_ok(
    NOT EXISTS (SELECT 1 FROM private.unfunded_cases(a_acct) u WHERE u.case_id = k_u2),
    'unfunded_cases: a case at Approved with plain Approved is listed');

  -- ---------- 7. the catch-up for words stored before 456 ----------
  -- Stored as before 456: no approved_at on the Approved UF group.
  k_crej  := pg_temp.csw_case(a_acct, w_ch, u_own, 'CatchRejected', 'Submitted', 'Rejected');
  k_caf   := pg_temp.csw_case(a_acct, w_ch, u_own, 'CatchFunded', 'Approved', 'Approved F');
  k_cuf   := pg_temp.csw_case(a_acct, w_ch, u_own, 'CatchUf', 'Submitted', 'Approved UF');
  k_cshut := pg_temp.csw_case(a_acct, w_ch, u_own, 'CatchShut', 'Withdrawn', 'Approved UF');
  UPDATE submission_groups SET submission_status_at = t1, approved_at = NULL
   WHERE id = (SELECT group_id FROM cases WHERE id = k_cuf);
  SELECT closed_at INTO t_shut FROM cases WHERE id = k_cshut;

  v := private.compass_words_456_catchup();
  n := n + 1; failed := failed || pg_temp.csw_ok(
    (v ->> 'groups_ended')::int >= 2 AND (v ->> 'cases_moved')::int >= 3 AND (v ->> 'groups_dated')::int >= 1,
    format('catch-up: the first call counted too little (%s)', v));
  n := n + 1; failed := failed || pg_temp.csw_ok(
    (SELECT g.status = 'ENDED' AND g.end_reason = 'FINAL_STATUS:REJECTED'
       FROM submission_groups g JOIN cases c ON c.group_id = g.id WHERE c.id = k_crej),
    'catch-up: an ACTIVE Rejected group was not ended with FINAL_STATUS:REJECTED');
  n := n + 1; failed := failed || pg_temp.csw_ok(
    (SELECT c.stage = 'Declined' AND c.outcome = 'Declined' AND c.closed_at IS NOT NULL
            AND c.group_ended_at = g.ended_at
       FROM cases c JOIN submission_groups g ON g.id = c.group_id WHERE c.id = k_crej),
    'catch-up: the Rejected group''s open case is not closed at Declined with the group''s end time');
  n := n + 1; failed := failed || pg_temp.csw_ok(
    (SELECT g.status = 'ENDED' AND g.end_reason = 'FINAL_STATUS:APPROVED F'
       FROM submission_groups g JOIN cases c ON c.group_id = g.id WHERE c.id = k_caf),
    'catch-up: an ACTIVE Approved F group was not ended with FINAL_STATUS:APPROVED F');
  n := n + 1; failed := failed || pg_temp.csw_ok(
    (SELECT c.stage = 'Funded' AND c.outcome = 'Approved' AND c.closed_at IS NOT NULL
            AND c.group_ended_at = g.ended_at
       FROM cases c JOIN submission_groups g ON g.id = c.group_id WHERE c.id = k_caf),
    'catch-up: the Approved F group''s case at Approved is not closed at Funded with the group''s end time');
  n := n + 1; failed := failed || pg_temp.csw_ok(
    (SELECT c.stage = 'Approved' AND c.closed_at IS NULL FROM cases c WHERE c.id = k_cuf),
    'catch-up: the Approved UF group''s case at Submitted did not move to Approved');
  n := n + 1; failed := failed || pg_temp.csw_ok(
    (SELECT g.status = 'ACTIVE' AND g.approved_at = t1
       FROM submission_groups g JOIN cases c ON c.group_id = g.id WHERE c.id = k_cuf),
    'catch-up: the Approved UF group is not ACTIVE with approved_at at its status time');
  n := n + 1; failed := failed || pg_temp.csw_ok(
    (SELECT c.stage = 'Withdrawn' AND c.outcome = 'Withdrawn' AND c.closed_at = t_shut AND g.status = 'ACTIVE'
            AND NOT EXISTS (SELECT 1 FROM case_stage_history h WHERE h.case_id = c.id)
       FROM cases c JOIN submission_groups g ON g.id = c.group_id WHERE c.id = k_cshut),
    'catch-up: a closed case (or its group) was changed');
  v := private.compass_words_456_catchup();
  n := n + 1; failed := failed || pg_temp.csw_ok(
    v = '{"groups_ended": 0, "cases_moved": 0, "groups_dated": 0}'::jsonb,
    format('catch-up: a second call did something (%s)', v));

  -- ---------- 8. the status map leaves Approved UF alone ----------
  st := pg_temp.csw_try(format('SELECT public.case_status_map_set(%L, ''Approved UF'', ''Submitted'', ''admin'', NULL)', u_own));
  n := n + 1; failed := failed || pg_temp.csw_ok(
    st = 'ERROR 23514 STATUS_FINAL'
    AND NOT EXISTS (SELECT 1 FROM case_status_stage_map WHERE account_id = a_acct AND status_key = 'APPROVED UF'),
    format('status map: Approved UF was not refused as STATUS_FINAL (%s)', st));
  v := public.case_status_map_overview(u_own);
  n := n + 1; failed := failed || pg_temp.csw_ok(
    NOT ((v -> 'unmapped') @> '[{"status_key": "APPROVED UF"}]'::jsonb),
    format('status map: Approved UF is listed as unmapped (%s)', v -> 'unmapped'));
  -- A row stored before 456 is never applied, so never listed as mapped.
  INSERT INTO case_status_stage_map (account_id, status_key, status_label, stage, source)
  VALUES (a_acct, 'APPROVED UF', 'Approved UF', 'Submitted', 'admin')
  ON CONFLICT (account_id, status_key) DO NOTHING;
  v := public.case_status_map_overview(u_own);
  n := n + 1; failed := failed || pg_temp.csw_ok(
    NOT ((v -> 'mapped') @> '[{"status_key": "APPROVED UF"}]'::jsonb),
    format('status map: a stored Approved UF row is listed as mapped (%s)', v -> 'mapped'));
  st := pg_temp.csw_try(format('SELECT public.case_status_map_apply(%L, ''Approved UF'')', u_own));
  n := n + 1; failed := failed || pg_temp.csw_ok(
    st = 'ERROR 23514 STATUS_FINAL',
    format('status map: case_status_map_apply did not refuse Approved UF (%s)', st));

  RAISE EXCEPTION USING ERRCODE = 'ZT456', MESSAGE = 'verify-compass-status-words rollback';
  EXCEPTION WHEN SQLSTATE 'ZT456' THEN NULL;
  END;
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'compass status words verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'compass status words verification passed (% checks)', n;
END
$verify$;
