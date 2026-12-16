-- Behavioural regression suite for migration 444: the submission status
-- log and the Submissions report (submission_dashboard).
--
-- The log: a status change is one row at the status's own time; a change
-- of spelling only (same case_status_key) and a blank status are not
-- logged; the trigger's function lives in `private` and no client reads
-- the table. The report: owners and admins of the ACTIVE account only
-- (an agent gets NOT_ALLOWED), a bad period or stuck threshold
-- BAD_RANGE; open cases by status, stuck by days in status, approvals in
-- the period from approved_at or the first move into Approved, the exact
-- submit-to-approval time from the log, the open-to-approval time from
-- cases.submitted_at, the To Submit wait, per coordinator and per bank,
-- the reminder replies; nothing of another workspace. The reminder
-- purposes come with the coordinator reminders migration: when this
-- database does not have them yet, the suite widens the CHECK inside the
-- rolled-back block. ONE statement; fixtures are rolled back by a
-- sentinel; each read is its own statement after the writes (CLAUDE.md).

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000444001';
  u_agent UUID := '00000000-0000-4000-8000-000000444002';
  u_coord UUID := '00000000-0000-4000-8000-000000444003';
  u_other UUID := '00000000-0000-4000-8000-000000444004';
  a_acct UUID;
  b_acct UUID;
  w1 UUID; w2 UUID;
  c1 UUID; c2 UUID;
  acc JSONB := '[]'::jsonb;
  g1 UUID; g2 UUID; g3 UUID; g4 UUID; g5 UUID; gb UUID;
  k1 UUID; k2 UUID; k3 UUID; k4 UUID;
  chk1 UUID; chk2 UUID;
  t0 timestamptz := date_trunc('second', now());
  had_rem BOOLEAN;
  r TEXT;
  j JSONB;
  x JSONB;
  n INT := 0;
  failed TEXT[] := '{}';
  v_from TEXT := (now() - interval '30 days')::text;
  v_to   TEXT := (now() + interval '1 minute')::text;
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.sd_ok(p_ok boolean, p_msg text) RETURNS text LANGUAGE sql AS
    $body$ SELECT CASE WHEN p_ok IS TRUE THEN NULL ELSE p_msg END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.sd_as(p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text; h text;
    BEGIN
      BEGIN
        PERFORM set_config('request.jwt.claim.sub', p_uid::text, true);
        PERFORM set_config('request.jwt.claims',
          json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
        SET LOCAL ROLE authenticated;
        EXECUTE p_sql INTO v;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN coalesce(v, 'null');
      EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS h = PG_EXCEPTION_HINT;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ERROR: ' || SQLERRM || ' [' || coalesce(nullif(h, ''), SQLSTATE) || ']';
      END;
    END $body$
  $fn$;

  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'sd444-owner@example.invalid'),
    (u_agent, 'sd444-agent@example.invalid'),
    (u_coord, 'sd444-coord@example.invalid'),
    (u_other, 'sd444-other@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_other;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision separate accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent', full_name = 'SD Agent' WHERE user_id = u_agent;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent', full_name = 'SD Coord' WHERE user_id = u_coord;

  INSERT INTO case_banks (account_id, code, name)
  VALUES (a_acct, 'SD444A', 'Bank A'), (a_acct, 'SD444B', 'Bank B'), (b_acct, 'SD444A', 'Other A')
  ON CONFLICT DO NOTHING;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'SD444-1', 'x', 'connected', true) RETURNING id INTO w1;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_other, b_acct, 'whapi', 'SD444-2', 'x', 'connected', true) RETURNING id INTO w2;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_owner, '971500444001', 'SD one')
    RETURNING id INTO c1;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (b_acct, u_other, '971500444002', 'SD other')
    RETURNING id INTO c2;

  g1 := (SELECT o.group_id FROM sg_open(a_acct, 'SD444-G1', c1, w1, 'a', NULL, acc, NULL, 'group') o);
  g2 := (SELECT o.group_id FROM sg_open(a_acct, 'SD444-G2', c1, w1, 'b', NULL, acc, NULL, 'group') o);
  g3 := (SELECT o.group_id FROM sg_open(a_acct, 'SD444-G3', c1, w1, 'c', NULL, acc, NULL, 'group') o);
  g4 := (SELECT o.group_id FROM sg_open(a_acct, 'SD444-G4', c1, w1, 'd', NULL, acc, NULL, 'group') o);
  g5 := (SELECT o.group_id FROM sg_open(a_acct, 'SD444-G5', c1, w1, 'e', NULL, acc, NULL, 'group') o);
  gb := (SELECT o.group_id FROM sg_open(b_acct, 'SD444-GB', c2, w2, 'f', NULL, acc, NULL, 'group') o);

  -- ---------- 0. the trigger and the table ----------
  failed := array_append(failed, pg_temp.sd_ok((SELECT n.nspname = 'private'
    FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE t.tgname = 'submission_groups_status_log'), 'log: the trigger''s function lives in private')); n := n + 1;
  failed := array_append(failed, pg_temp.sd_ok(
    NOT has_function_privilege('authenticated', 'private.submission_groups_status_log()', 'EXECUTE'),
    'log: no client executes the trigger function')); n := n + 1;
  failed := array_append(failed, pg_temp.sd_ok(
    NOT has_table_privilege('authenticated', 'public.submission_status_log', 'SELECT')
    AND NOT has_table_privilege('anon', 'public.submission_status_log', 'SELECT')
    AND NOT has_table_privilege('authenticated', 'public.submission_status_log', 'INSERT'),
    'log: no client reads or writes the table')); n := n + 1;

  -- ---------- 1. the log ----------
  -- g5: a spelling change and a blank are not logged.
  UPDATE submission_groups SET submission_status = 'To Submit', submission_status_at = t0 - interval '3 days' WHERE id = g5;
  UPDATE submission_groups SET submission_status = 'TO_SUBMIT', submission_status_at = t0 - interval '2 days' WHERE id = g5;
  UPDATE submission_groups SET submission_status = '  ', submission_status_at = t0 - interval '1 days' WHERE id = g5;
  failed := array_append(failed, pg_temp.sd_ok((SELECT count(*) = 1 AND min(changed_at) = t0 - interval '3 days'
      AND bool_and(from_status IS NULL AND to_status = 'To Submit' AND NOT seeded)
    FROM submission_status_log WHERE group_id = g5),
    'log: one row for To Submit; spelling and blank changes add none')); n := n + 1;

  -- The fixtures. k1: To Submit for 10 days, coordinator, Bank A.
  UPDATE submission_groups SET submission_status = 'To Submit', submission_status_at = t0 - interval '10 days' WHERE id = g1;
  INSERT INTO cases (account_id, group_id, agent_id, coordinator_id, contact_id, bank_code, stage, amount, opened_at)
  VALUES (a_acct, g1, u_agent, u_coord, c1, 'SD444A', 'Submitted', 1000.00, t0 - interval '10 days') RETURNING id INTO k1;
  -- k2: To Submit 6 days ago, Submitted 5 days ago, Approved 1 day ago.
  INSERT INTO cases (account_id, group_id, agent_id, coordinator_id, contact_id, bank_code, stage, amount, opened_at)
  VALUES (a_acct, g2, u_agent, u_coord, c1, 'SD444A', 'Submitted', 500.00, t0 - interval '6 days') RETURNING id INTO k2;
  UPDATE submission_groups SET submission_status = 'To Submit', submission_status_at = t0 - interval '6 days' WHERE id = g2;
  UPDATE submission_groups SET submission_status = 'Submitted', submission_status_at = t0 - interval '5 days' WHERE id = g2;
  UPDATE submission_groups SET submission_status = 'Approved', submission_status_at = t0 - interval '1 days' WHERE id = g2;
  -- k3: no coordinator, Bank B, Bank Review for 2 days.
  UPDATE submission_groups SET submission_status = 'Bank Review', submission_status_at = t0 - interval '2 days' WHERE id = g3;
  INSERT INTO cases (account_id, group_id, agent_id, contact_id, bank_code, stage, opened_at)
  VALUES (a_acct, g3, u_agent, c1, 'SD444B', 'Submitted', t0 - interval '2 days') RETURNING id INTO k3;
  -- k4: no tracker status; moved into Approved 3 days ago (history only).
  INSERT INTO cases (account_id, group_id, agent_id, contact_id, bank_code, stage, opened_at)
  VALUES (a_acct, g4, u_agent, c1, 'SD444B', 'Approved', t0 - interval '13 days') RETURNING id INTO k4;
  INSERT INTO case_stage_history (case_id, account_id, from_stage, to_stage, actor_role, changed_at)
  VALUES (k4, a_acct, 'Submitted', 'Approved', 'api', t0 - interval '3 days');
  -- Another workspace: a case stuck in To Submit for 20 days.
  UPDATE submission_groups SET submission_status = 'To Submit', submission_status_at = t0 - interval '20 days' WHERE id = gb;
  INSERT INTO cases (account_id, group_id, agent_id, contact_id, bank_code, stage, opened_at)
  VALUES (b_acct, gb, u_other, c2, 'SD444A', 'Submitted', t0 - interval '20 days');

  failed := array_append(failed, pg_temp.sd_ok((SELECT string_agg(coalesce(from_status, '-') || '>' || to_status, ',' ORDER BY changed_at, id)
    FROM submission_status_log WHERE group_id = g2) = '->To Submit,To Submit>Submitted,Submitted>Approved',
    'log: g2 holds its three statuses in order')); n := n + 1;
  failed := array_append(failed, pg_temp.sd_ok((SELECT changed_at = t0 - interval '5 days'
    FROM submission_status_log WHERE group_id = g2 AND to_status = 'Submitted'),
    'log: changed_at is the status''s own time')); n := n + 1;

  -- The reminders: the purposes of the coordinator reminders migration.
  SELECT pg_get_constraintdef(c.oid) LIKE '%not_submitted%' INTO had_rem
    FROM pg_constraint c WHERE c.conname = 'case_agent_questions_purpose_check';
  IF NOT coalesce(had_rem, false) THEN
    ALTER TABLE case_agent_questions DROP CONSTRAINT IF EXISTS case_agent_questions_purpose_check;
    ALTER TABLE case_agent_questions ADD CONSTRAINT case_agent_questions_purpose_check
      CHECK (purpose IN ('withdrawal_interview', 'withdrawal_feedback', 'daily_followup', 'no_contact',
                         'abroad_return', 'not_submitted', 'bank_feedback'));
  END IF;
  INSERT INTO case_followup_checks (account_id, case_id, check_date, idle_days, contact_kind)
  VALUES (a_acct, k1, current_date, 0, 'none') RETURNING id INTO chk1;
  INSERT INTO case_followup_checks (account_id, case_id, check_date, idle_days, contact_kind)
  VALUES (a_acct, k2, current_date, 0, 'none') RETURNING id INTO chk2;
  INSERT INTO case_agent_questions (account_id, case_id, check_id, purpose, asked_user, asked_role, question,
                                    answer, answered_at, created_at)
  VALUES (a_acct, k1, chk1, 'not_submitted', u_coord, 'coordinator', 'Why is it not submitted yet?',
          'Waiting for the salary letter', t0 - interval '1 hour', t0 - interval '2 hours'),
         (a_acct, k2, chk2, 'bank_feedback', u_coord, 'coordinator', 'What did the bank say?',
          NULL, NULL, t0 - interval '3 hours'),
         (a_acct, k1, chk1, 'daily_followup', u_coord, 'coordinator', 'An unrelated follow-up',
          'Not a reminder', t0 - interval '30 minutes', t0 - interval '40 minutes');

  -- ---------- 2. access ----------
  r := pg_temp.sd_as(u_agent, format('SELECT submission_dashboard(%L, %L)::text', v_from, v_to));
  failed := array_append(failed, pg_temp.sd_ok(r LIKE '%[NOT_ALLOWED]%', 'access: an agent is refused (' || left(r, 120) || ')')); n := n + 1;
  r := pg_temp.sd_as(u_owner, format('SELECT submission_dashboard(%L, %L)::text', v_to, v_from));
  failed := array_append(failed, pg_temp.sd_ok(r LIKE '%[BAD_RANGE]%', 'access: a reversed period is BAD_RANGE')); n := n + 1;
  r := pg_temp.sd_as(u_owner, format('SELECT submission_dashboard(%L, %L, %L, 0)::text', v_from, v_to, 'UTC'));
  failed := array_append(failed, pg_temp.sd_ok(r LIKE '%[BAD_RANGE]%', 'access: a stuck threshold of 0 is BAD_RANGE')); n := n + 1;

  -- ---------- 3. the figures ----------
  r := pg_temp.sd_as(u_owner, format('SELECT submission_dashboard(%L, %L, %L, 7)::text', v_from, v_to, 'Asia/Dubai'));
  IF r LIKE 'ERROR:%' THEN
    failed := array_append(failed, 'report: the owner''s call failed: ' || r); n := n + 1;
  ELSE
    j := r::jsonb;
    x := j->'totals';
    failed := array_append(failed, pg_temp.sd_ok((j->>'reminders_installed')::boolean, 'report: reminders_installed')); n := n + 1;
    failed := array_append(failed, pg_temp.sd_ok((x->>'open')::int = 4 AND (x->>'to_submit')::int = 1
      AND (x->>'stuck')::int = 1, 'totals: open 4, to_submit 1, stuck 1 (' || x::text || ')')); n := n + 1;
    failed := array_append(failed, pg_temp.sd_ok((x->>'approved')::int = 2
      AND (x->>'avg_submit_days')::numeric = 4.0 AND (x->>'submit_measured')::int = 1
      AND (x->>'median_submit_days')::numeric = 4.0
      AND (x->>'avg_open_days')::numeric = 7.5 AND (x->>'median_open_days')::numeric = 7.5,
      'totals: two approvals, 4.0 days exact, 7.5 days from opening (' || x::text || ')')); n := n + 1;
    failed := array_append(failed, pg_temp.sd_ok((x->>'avg_to_submit_days')::numeric = 1.0
      AND (x->>'to_submit_measured')::int = 1, 'totals: the To Submit wait is 1.0 day')); n := n + 1;
    failed := array_append(failed, pg_temp.sd_ok(x->>'open_amount' = '1500.00', 'totals: open amount 1500.00')); n := n + 1;

    -- statuses: only cases count (g5 has none).
    failed := array_append(failed, pg_temp.sd_ok((SELECT (e->>'cases')::int = 1 AND (e->>'stuck')::int = 1
        AND (e->>'max_days')::numeric = 10.0 AND NOT (e->>'from_stage')::boolean
      FROM jsonb_array_elements(j->'statuses') e WHERE e->>'status' = 'To Submit'),
      'statuses: To Submit holds k1, 10 days, stuck (' || (j->'statuses')::text || ')')); n := n + 1;
    failed := array_append(failed, pg_temp.sd_ok((SELECT (e->>'from_stage')::boolean
      FROM jsonb_array_elements(j->'statuses') e WHERE e->>'status' = 'Approved' AND (e->>'from_stage')::boolean),
      'statuses: a case with no tracker status stands on its stage')); n := n + 1;

    -- coordinators
    failed := array_append(failed, pg_temp.sd_ok((SELECT e->>'name' = 'SD Coord' AND (e->>'open')::int = 2
        AND (e->>'to_submit')::int = 1 AND (e->>'stuck')::int = 1 AND (e->>'approved')::int = 1
        AND (e->>'avg_open_days')::numeric = 5.0
        AND (e->>'open_reminders')::int = 1 AND (e->>'answered_reminders')::int = 1
      FROM jsonb_array_elements(j->'coordinators') e WHERE e->>'user_id' = u_coord::text),
      'coordinators: the coordinator''s row (' || (j->'coordinators')::text || ')')); n := n + 1;
    failed := array_append(failed, pg_temp.sd_ok((SELECT (e->>'open')::int = 2 AND (e->>'approved')::int = 1
      FROM jsonb_array_elements(j->'coordinators') e WHERE e->'user_id' = 'null'::jsonb),
      'coordinators: cases with no coordinator have their own row')); n := n + 1;

    -- banks
    failed := array_append(failed, pg_temp.sd_ok((SELECT e->>'bank_name' = 'Bank B' AND (e->>'open')::int = 2
        AND (e->>'approved')::int = 1 AND (e->>'avg_open_days')::numeric = 10.0 AND e->'avg_submit_days' = 'null'::jsonb
      FROM jsonb_array_elements(j->'banks') e WHERE e->>'bank_code' = 'SD444B'),
      'banks: Bank B (' || (j->'banks')::text || ')')); n := n + 1;

    -- weeks
    failed := array_append(failed, pg_temp.sd_ok((SELECT sum((e->>'approved')::int) = 2
      FROM jsonb_array_elements(j->'weeks') e), 'weeks: the approvals add up')); n := n + 1;

    -- stuck
    failed := array_append(failed, pg_temp.sd_ok(jsonb_array_length(j->'stuck') = 1
      AND j->'stuck'->0->>'case_id' = k1::text AND j->'stuck'->0->>'coordinator' = 'SD Coord'
      AND j->'stuck'->0->>'bank_name' = 'Bank A'
      AND j->'stuck'->0->'reminder'->>'answer' = 'Waiting for the salary letter',
      'stuck: only k1, with its latest reminder; nothing of the other workspace (' || (j->'stuck')::text || ')')); n := n + 1;

    -- replies
    failed := array_append(failed, pg_temp.sd_ok(jsonb_array_length(j->'replies') = 1
      AND j->'replies'->0->>'purpose' = 'not_submitted' AND j->'replies'->0->>'coordinator' = 'SD Coord',
      'replies: the answered reminder only (' || (j->'replies')::text || ')')); n := n + 1;
  END IF;

  -- A higher threshold: nothing stuck.
  r := pg_temp.sd_as(u_owner, format('SELECT submission_dashboard(%L, %L, %L, 30)::text', v_from, v_to, 'UTC'));
  failed := array_append(failed, pg_temp.sd_ok(r NOT LIKE 'ERROR:%' AND (r::jsonb->'totals'->>'stuck')::int = 0
    AND jsonb_array_length(r::jsonb->'stuck') = 0, 'threshold: 30 days leaves nothing stuck')); n := n + 1;

  RAISE EXCEPTION 'sentinel';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM <> 'sentinel' THEN RAISE; END IF;
  END;

  failed := array_remove(failed, NULL);
  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-submission-dashboard: % of % checks failed: %', cardinality(failed), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'verify-submission-dashboard: all % checks passed', n;
END
$verify$;
