-- Behavioural regression suite for migration 445: the submission status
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
-- the reminder replies; nothing of another workspace. A case past To
-- Submit when the log began is never measured, also after it went back;
-- a tracker that goes straight to Funded still counts as an approval; a
-- status that cannot be logged is saved all the same. The reminder
-- purposes come with the coordinator reminders migration: when this
-- database does not have them yet, the suite widens the CHECK inside the
-- rolled-back block. ONE statement; fixtures are rolled back by a
-- sentinel; each read is its own statement after the writes (CLAUDE.md).

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000445001';
  u_agent UUID := '00000000-0000-4000-8000-000000445002';
  u_coord UUID := '00000000-0000-4000-8000-000000445003';
  u_other UUID := '00000000-0000-4000-8000-000000445004';
  a_acct UUID;
  b_acct UUID;
  w1 UUID; w2 UUID;
  c1 UUID; c2 UUID;
  acc JSONB := '[]'::jsonb;
  g1 UUID; g2 UUID; g3 UUID; g4 UUID; g5 UUID; gb UUID;
  k1 UUID; k2 UUID; k3 UUID; k4 UUID;
  chk1 UUID; chk2 UUID;
  g6 UUID; g7 UUID; g8 UUID; g9 UUID;
  k6 UUID; k7 UUID; k8 UUID; k9 UUID;
  v_role TEXT;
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
    (u_owner, 'sd445-owner@example.invalid'),
    (u_agent, 'sd445-agent@example.invalid'),
    (u_coord, 'sd445-coord@example.invalid'),
    (u_other, 'sd445-other@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_other;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision separate accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent', full_name = 'SD Agent' WHERE user_id = u_agent;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent', full_name = 'SD Coord' WHERE user_id = u_coord;

  INSERT INTO case_banks (account_id, code, name)
  VALUES (a_acct, 'SD445A', 'Bank A'), (a_acct, 'SD445B', 'Bank B'), (b_acct, 'SD445A', 'Other A')
  ON CONFLICT DO NOTHING;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'SD445-1', 'x', 'connected', true) RETURNING id INTO w1;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_other, b_acct, 'whapi', 'SD445-2', 'x', 'connected', true) RETURNING id INTO w2;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_owner, '971500445001', 'SD one')
    RETURNING id INTO c1;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (b_acct, u_other, '971500445002', 'SD other')
    RETURNING id INTO c2;

  g1 := (SELECT o.group_id FROM sg_open(a_acct, 'SD445-G1', c1, w1, 'a', NULL, acc, NULL, 'group') o);
  g2 := (SELECT o.group_id FROM sg_open(a_acct, 'SD445-G2', c1, w1, 'b', NULL, acc, NULL, 'group') o);
  g3 := (SELECT o.group_id FROM sg_open(a_acct, 'SD445-G3', c1, w1, 'c', NULL, acc, NULL, 'group') o);
  g4 := (SELECT o.group_id FROM sg_open(a_acct, 'SD445-G4', c1, w1, 'd', NULL, acc, NULL, 'group') o);
  g5 := (SELECT o.group_id FROM sg_open(a_acct, 'SD445-G5', c1, w1, 'e', NULL, acc, NULL, 'group') o);
  g6 := (SELECT o.group_id FROM sg_open(a_acct, 'SD445-G6', c1, w1, 'g', NULL, acc, NULL, 'group') o);
  g7 := (SELECT o.group_id FROM sg_open(a_acct, 'SD445-G7', c1, w1, 'h', NULL, acc, NULL, 'group') o);
  g8 := (SELECT o.group_id FROM sg_open(a_acct, 'SD445-G8', c1, w1, 'i', NULL, acc, NULL, 'group') o);
  g9 := (SELECT o.group_id FROM sg_open(a_acct, 'SD445-G9', c1, w1, 'j', NULL, acc, NULL, 'group') o);
  gb := (SELECT o.group_id FROM sg_open(b_acct, 'SD445-GB', c2, w2, 'f', NULL, acc, NULL, 'group') o);

  -- ---------- 0. the trigger and the table ----------
  failed := array_append(failed, pg_temp.sd_ok((SELECT n.nspname = 'private'
    FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE t.tgname = 'submission_groups_status_log'), 'log: the trigger''s function lives in private')); n := n + 1;
  failed := array_append(failed, pg_temp.sd_ok(
    NOT has_function_privilege('authenticated', 'private.submission_groups_status_log()', 'EXECUTE'),
    'log: no client executes the trigger function')); n := n + 1;
  -- EXCEPTION WHEN OTHERS does not catch a statement timeout: a wait in the
  -- log must end before it, or the tracker's own write goes with it.
  failed := array_append(failed, pg_temp.sd_ok((SELECT p.proconfig @> ARRAY['lock_timeout=1s']
    FROM pg_proc p WHERE p.oid = 'private.submission_groups_status_log()'::regprocedure),
    'log: a wait in the trigger ends after a second')); n := n + 1;
  failed := array_append(failed, pg_temp.sd_ok(
    NOT has_table_privilege('authenticated', 'public.submission_status_log', 'SELECT')
    AND NOT has_table_privilege('anon', 'public.submission_status_log', 'SELECT')
    AND NOT has_table_privilege('authenticated', 'public.submission_status_log', 'INSERT')
    AND NOT has_sequence_privilege('authenticated', 'public.submission_status_log_id_seq', 'USAGE, SELECT, UPDATE'),
    'log: no client reads or writes the table, nor its counter')); n := n + 1;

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
  VALUES (a_acct, g1, u_agent, u_coord, c1, 'SD445A', 'Submitted', 1000.00, t0 - interval '10 days') RETURNING id INTO k1;
  -- k2: To Submit 6 days ago, Submitted 5 days ago, Approved 1 day ago.
  INSERT INTO cases (account_id, group_id, agent_id, coordinator_id, contact_id, bank_code, stage, amount, opened_at)
  VALUES (a_acct, g2, u_agent, u_coord, c1, 'SD445A', 'Submitted', 500.00, t0 - interval '6 days') RETURNING id INTO k2;
  UPDATE submission_groups SET submission_status = 'To Submit', submission_status_at = t0 - interval '6 days' WHERE id = g2;
  UPDATE submission_groups SET submission_status = 'Submitted', submission_status_at = t0 - interval '5 days' WHERE id = g2;
  UPDATE submission_groups SET submission_status = 'Approved', submission_status_at = t0 - interval '1 days' WHERE id = g2;
  -- k3: no coordinator, Bank B, Bank Review for 2 days.
  UPDATE submission_groups SET submission_status = 'Bank Review', submission_status_at = t0 - interval '2 days' WHERE id = g3;
  INSERT INTO cases (account_id, group_id, agent_id, contact_id, bank_code, stage, opened_at)
  VALUES (a_acct, g3, u_agent, c1, 'SD445B', 'Submitted', t0 - interval '2 days') RETURNING id INTO k3;
  -- k4: no tracker status; moved into Approved 3 days ago (history only).
  INSERT INTO cases (account_id, group_id, agent_id, contact_id, bank_code, stage, opened_at)
  VALUES (a_acct, g4, u_agent, c1, 'SD445B', 'Approved', t0 - interval '13 days') RETURNING id INTO k4;
  INSERT INTO case_stage_history (case_id, account_id, from_stage, to_stage, actor_role, changed_at)
  VALUES (k4, a_acct, 'Submitted', 'Approved', 'api', t0 - interval '3 days');
  -- Another workspace: a case stuck in To Submit for 20 days.
  UPDATE submission_groups SET submission_status = 'To Submit', submission_status_at = t0 - interval '20 days' WHERE id = gb;
  INSERT INTO cases (account_id, group_id, agent_id, contact_id, bank_code, stage, opened_at)
  VALUES (b_acct, gb, u_other, c2, 'SD445A', 'Submitted', t0 - interval '20 days');

  failed := array_append(failed, pg_temp.sd_ok((SELECT string_agg(coalesce(from_status, '-') || '>' || to_status, ',' ORDER BY changed_at, id)
    FROM submission_status_log WHERE group_id = g2) = '->To Submit,To Submit>Submitted,Submitted>Approved',
    'log: g2 holds its three statuses in order')); n := n + 1;
  failed := array_append(failed, pg_temp.sd_ok((SELECT changed_at = t0 - interval '5 days'
    FROM submission_status_log WHERE group_id = g2 AND to_status = 'Submitted'),
    'log: changed_at is the status''s own time')); n := n + 1;

  -- The reminders: the purposes of the coordinator reminders migration.
  SELECT pg_get_constraintdef(c.oid) LIKE '%not_submitted%' INTO had_rem
    FROM pg_constraint c WHERE c.conname = 'case_agent_questions_purpose_check';
  -- Before that migration the report says so.
  r := pg_temp.sd_as(u_owner, format('SELECT submission_dashboard(%L, %L)::text', v_from, v_to));
  failed := array_append(failed, pg_temp.sd_ok(r NOT LIKE 'ERROR:%'
    AND (r::jsonb->>'reminders_installed')::boolean = coalesce(had_rem, false)
    AND jsonb_array_length(r::jsonb->'replies') = 0, 'report: whether the reminders exist (' || left(r, 120) || ')')); n := n + 1;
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
      FROM jsonb_array_elements(j->'banks') e WHERE e->>'bank_code' = 'SD445B'),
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

  -- ---------- 4. who, whose first exit, straight to Funded, and a log that fails ----------
  FOREACH v_role IN ARRAY ARRAY['team_leader', 'viewer', 'bank_guest'] LOOP
    UPDATE profiles SET account_role = v_role::account_role_enum,
                        bank_code = CASE WHEN v_role = 'bank_guest' THEN 'SD445A' END WHERE user_id = u_agent;
    r := pg_temp.sd_as(u_agent, format('SELECT submission_dashboard(%L, %L)::text', v_from, v_to));
    failed := array_append(failed, pg_temp.sd_ok(r LIKE '%[NOT_ALLOWED]%', 'access: ' || v_role || ' is refused (' || left(r, 120) || ')')); n := n + 1;
  END LOOP;
  UPDATE profiles SET account_role = 'agent', bank_code = NULL WHERE user_id = u_agent;

  -- k6 was in Bank Review when the log began (as the seed writes it), went
  -- back to To Submit and left it again: its first exit is not known.
  UPDATE submission_groups SET submission_status = 'Bank Review', submission_status_at = t0 - interval '20 days' WHERE id = g6;
  UPDATE submission_status_log SET seeded = true WHERE group_id = g6;
  UPDATE submission_groups SET submission_status = 'To Submit', submission_status_at = t0 - interval '4 days' WHERE id = g6;
  UPDATE submission_groups SET submission_status = 'Submitted', submission_status_at = t0 - interval '3 days' WHERE id = g6;
  UPDATE submission_groups SET submission_status = 'Approved', submission_status_at = t0 - interval '1 days' WHERE id = g6;
  INSERT INTO cases (account_id, group_id, agent_id, contact_id, bank_code, stage, opened_at)
  VALUES (a_acct, g6, u_agent, c1, 'SD445B', 'Submitted', t0 - interval '30 days') RETURNING id INTO k6;
  -- k7 did the same, but its log begins in To Submit: 9 days from its first exit.
  UPDATE submission_groups SET submission_status = 'To Submit', submission_status_at = t0 - interval '12 days' WHERE id = g7;
  UPDATE submission_groups SET submission_status = 'Submitted', submission_status_at = t0 - interval '10 days' WHERE id = g7;
  UPDATE submission_groups SET submission_status = 'To Submit', submission_status_at = t0 - interval '5 days' WHERE id = g7;
  UPDATE submission_groups SET submission_status = 'Submitted', submission_status_at = t0 - interval '4 days' WHERE id = g7;
  UPDATE submission_groups SET submission_status = 'Approved', submission_status_at = t0 - interval '1 days' WHERE id = g7;
  INSERT INTO cases (account_id, group_id, agent_id, contact_id, bank_code, stage, opened_at)
  VALUES (a_acct, g7, u_agent, c1, 'SD445B', 'Submitted', t0 - interval '12 days') RETURNING id INTO k7;
  -- k8 went straight to Funded: no Approved anywhere.
  INSERT INTO cases (account_id, group_id, agent_id, contact_id, bank_code, stage, opened_at)
  VALUES (a_acct, g8, u_agent, c1, 'SD445B', 'Submitted', t0 - interval '8 days') RETURNING id INTO k8;
  INSERT INTO case_stage_history (case_id, account_id, from_stage, to_stage, actor_role, changed_at)
  VALUES (k8, a_acct, 'Submitted', 'Funded', 'api', t0 - interval '2 days');
  -- k9 has sat 6 days and 23 hours: not 7 days yet, though it rounds to 7.0.
  UPDATE submission_groups SET submission_status = 'Bank Review', submission_status_at = t0 - interval '6 days 23 hours' WHERE id = g9;
  INSERT INTO cases (account_id, group_id, agent_id, contact_id, bank_code, stage, opened_at)
  VALUES (a_acct, g9, u_agent, c1, 'SD445B', 'Submitted', t0 - interval '7 days') RETURNING id INTO k9;

  r := pg_temp.sd_as(u_owner, format('SELECT submission_dashboard(%L, %L, %L, 7)::text', v_from, v_to, 'UTC'));
  IF r LIKE 'ERROR:%' THEN
    failed := array_append(failed, 'report: the second call failed: ' || r); n := n + 1;
  ELSE
    j := r::jsonb;
    x := j->'totals';
    -- k2 4.0 and k7 9.0 measured; k4, k6 and k8 approved without a known exit.
    failed := array_append(failed, pg_temp.sd_ok((x->>'approved')::int = 5 AND (x->>'submit_measured')::int = 2
      AND (x->>'avg_submit_days')::numeric = 6.5,
      'totals: only a first exit that is known is measured, and Funded is an approval (' || x::text || ')')); n := n + 1;
    failed := array_append(failed, pg_temp.sd_ok((x->>'stuck')::int = 1 AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(j->'stuck') e WHERE e->>'case_id' = k9::text),
      'stuck: 6 days and 23 hours is not 7 days (' || x::text || ')')); n := n + 1;
  END IF;

  -- k7's first row lost, as when its status changed between the trigger and
  -- the seed: the log then begins with a move out of To Submit.
  DELETE FROM submission_status_log WHERE group_id = g7 AND from_status IS NULL;
  r := pg_temp.sd_as(u_owner, format('SELECT submission_dashboard(%L, %L, %L, 7)::text', v_from, v_to, 'UTC'));
  failed := array_append(failed, pg_temp.sd_ok(r NOT LIKE 'ERROR:%' AND (r::jsonb->'totals'->>'submit_measured')::int = 2
      AND (r::jsonb->'totals'->>'avg_submit_days')::numeric = 6.5,
    'totals: a log that begins with a move out of To Submit is measured (' || left(r, 200) || ')')); n := n + 1;

  -- A row the log refuses: the tracker's own write is saved all the same.
  ALTER TABLE submission_status_log ADD CONSTRAINT sd445_refuse CHECK (to_status <> 'SD445 refused') NOT VALID;
  UPDATE submission_groups SET submission_status = 'SD445 refused', submission_status_at = t0 WHERE id = g9;
  failed := array_append(failed, pg_temp.sd_ok((SELECT submission_status = 'SD445 refused' FROM submission_groups WHERE id = g9)
    AND NOT EXISTS (SELECT 1 FROM submission_status_log WHERE group_id = g9 AND to_status = 'SD445 refused'),
    'log: a change that cannot be logged is saved all the same')); n := n + 1;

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
