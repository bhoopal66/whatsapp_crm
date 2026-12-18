-- Migration 456: Compass's new status words. 'Approved UF' moves an open
-- case to Approved and stamps its group's approved_at; 'Approved F' closes
-- one as Funded from any open stage, Approved included; 'Rejected',
-- 'Cancelled' / 'Canceled' and 'Agency Withdrawal' are final (Declined,
-- Withdrawn); the earlier words read as before; no word reopens a closed
-- case; the funding reminders list a case at Approved only while its word
-- is 'Approved UF', never for plain 'Approved'.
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
