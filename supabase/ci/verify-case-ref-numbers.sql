-- Behavioural regression suite for migration 356: case numbers that say
-- whether a case is new or submitted, and the per-agent counts.
--
-- Asserts: a new case (no group) is numbered NEW-YY-NNNNN from its
-- workspace's own counter; the next case takes the next number; when the
-- submission attaches, the same number becomes SUB-YY-NNNNN and
-- submitted_at is stamped; nobody can write a number, change the running
-- number or clear submitted_at; a case that loses its group stays SUB; a
-- case born with a group is SUB at once; another workspace counts from 1;
-- cases_team_counts counts what the caller may read (agent: own, team
-- leader: their team, admin: all); the counter table is closed to the API
-- roles and anon cannot run the counts.
--
-- ONE statement on purpose (the pinned CLI rejects several); fixtures
-- are rolled back through a sentinel. Fixture emails: cr356-*.

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000334001';
  u_leader UUID := '00000000-0000-4000-8000-000000334002';
  u_agent1 UUID := '00000000-0000-4000-8000-000000334003';
  u_agent2 UUID := '00000000-0000-4000-8000-000000334004';
  u_owner2 UUID := '00000000-0000-4000-8000-000000334005';
  a_acct UUID; b_acct UUID; tm UUID; chan UUID; k1 UUID; k3 UUID;
  c1 UUID; c2 UUID; c3 UUID; c_b UUID; g1 UUID; g3 UUID;
  seq1 INT; yy TEXT; r TEXT; row_ RECORD;
  n INT := 0;
  failed TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.cr_try(p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text;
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
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ERROR: ' || SQLERRM;
      END;
    END $body$
  $fn$;

  INSERT INTO auth.users (id, email) VALUES
    (u_owner,  'cr356-owner@example.invalid'),
    (u_leader, 'cr356-leader@example.invalid'),
    (u_agent1, 'cr356-agent1@example.invalid'),
    (u_agent2, 'cr356-agent2@example.invalid'),
    (u_owner2, 'cr356-owner2@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_owner2;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision two accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id = u_leader;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_agent1, u_agent2);
  -- The leader leads agent1 only.
  INSERT INTO teams (account_id, name, leader_user_id) VALUES (a_acct, 'cr356 team', u_leader) RETURNING id INTO tm;
  INSERT INTO team_members (team_id, user_id, account_id) VALUES (tm, u_agent1, a_acct);

  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'CR-356-A1', 'x', 'connected', true) RETURNING id INTO chan;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent1, '971501334001', 'CR one') RETURNING id INTO k1;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent2, '971501334003', 'CR three') RETURNING id INTO k3;

  yy := to_char(now() AT TIME ZONE 'Asia/Dubai', 'YY');

  -- ---------- a new case is NEW-, the next one is the next number ----------
  INSERT INTO cases (account_id, agent_id, stage, contact_id) VALUES (a_acct, u_agent1, 'Interested', k1) RETURNING id INTO c1;
  SELECT ref_seq INTO seq1 FROM cases WHERE id = c1;
  SELECT * INTO row_ FROM cases WHERE id = c1;
  IF row_.ref_number IS DISTINCT FROM ('NEW-' || yy || '-' || lpad(seq1::text, 5, '0')) OR row_.submitted_at IS NOT NULL THEN
    failed := failed || ('new case number: ' || coalesce(row_.ref_number, 'null')); END IF; n := n + 1;
  INSERT INTO cases (account_id, agent_id, stage) VALUES (a_acct, u_agent2, 'Interested') RETURNING id INTO c2;
  IF (SELECT ref_seq FROM cases WHERE id = c2) <> seq1 + 1 THEN
    failed := failed || 'next case is not the next number'::text; END IF; n := n + 1;

  -- ---------- submitted: same number, SUB- prefix ----------
  INSERT INTO submission_groups (account_id, submission_ref, channel_id, contact_id) VALUES (a_acct, 'cr356-sub-1', chan, k1) RETURNING id INTO g1;
  UPDATE cases SET group_id = g1, stage = 'Submitted' WHERE id = c1;
  SELECT * INTO row_ FROM cases WHERE id = c1;
  IF row_.ref_number IS DISTINCT FROM ('SUB-' || yy || '-' || lpad(seq1::text, 5, '0'))
     OR row_.ref_seq <> seq1 OR row_.submitted_at IS NULL THEN
    failed := failed || ('submitted number: ' || coalesce(row_.ref_number, 'null')); END IF; n := n + 1;

  -- ---------- nobody writes a number ----------
  UPDATE cases SET ref_number = 'NEW-99-00001', ref_seq = 999999, ref_year = 1999, submitted_at = NULL WHERE id = c1;
  SELECT * INTO row_ FROM cases WHERE id = c1;
  IF row_.ref_number IS DISTINCT FROM ('SUB-' || yy || '-' || lpad(seq1::text, 5, '0'))
     OR row_.ref_seq <> seq1 OR row_.submitted_at IS NULL THEN
    failed := failed || ('number was rewritten: ' || coalesce(row_.ref_number, 'null')); END IF; n := n + 1;

  -- ---------- a case that loses its group stays submitted ----------
  UPDATE cases SET group_id = NULL, stage = 'Withdrawn', closed_at = now(), outcome = 'Withdrawn' WHERE id = c1;
  IF (SELECT ref_number FROM cases WHERE id = c1) NOT LIKE 'SUB-%' THEN
    failed := failed || 'losing the group made it NEW again'::text; END IF; n := n + 1;

  -- ---------- born with a group: SUB at once ----------
  INSERT INTO submission_groups (account_id, submission_ref, channel_id, contact_id) VALUES (a_acct, 'cr356-sub-3', chan, k3) RETURNING id INTO g3;
  INSERT INTO cases (account_id, agent_id, stage, group_id, contact_id) VALUES (a_acct, u_agent2, 'Submitted', g3, k3) RETURNING id INTO c3;
  SELECT * INTO row_ FROM cases WHERE id = c3;
  IF row_.ref_number NOT LIKE 'SUB-%' OR row_.submitted_at IS NULL OR row_.ref_seq <> seq1 + 2 THEN
    failed := failed || ('born submitted: ' || coalesce(row_.ref_number, 'null')); END IF; n := n + 1;

  -- ---------- another workspace counts on its own ----------
  INSERT INTO cases (account_id, agent_id, stage) VALUES (b_acct, u_owner2, 'Interested') RETURNING id INTO c_b;
  IF (SELECT ref_seq FROM cases WHERE id = c_b) <> 1 THEN
    failed := failed || 'another workspace did not start at 1'::text; END IF; n := n + 1;

  -- ---------- counts follow what the caller may read ----------
  -- Workspace A: c1 (agent1, opened, submitted, closed), c2 (agent2, open new),
  -- c3 (agent2, opened, submitted, open).
  r := pg_temp.cr_try(u_owner, $q$select string_agg(format('%s:%s/%s/%s/%s',
         CASE agent_id WHEN '00000000-0000-4000-8000-000000334003' THEN 'a1' ELSE 'a2' END,
         opened, submitted, open_new, open_submitted), ',' ORDER BY 1)
       from public.cases_team_counts(now() - interval '1 day')$q$);
  IF r IS DISTINCT FROM 'a1:1/1/0/0,a2:2/1/1/1' THEN failed := failed || ('owner counts: ' || r); END IF; n := n + 1;
  r := pg_temp.cr_try(u_leader, $q$select string_agg(agent_id::text || ':' || opened, ',') from public.cases_team_counts(now() - interval '1 day')$q$);
  IF r IS DISTINCT FROM ('00000000-0000-4000-8000-000000334003:1') THEN failed := failed || ('leader counts: ' || r); END IF; n := n + 1;
  r := pg_temp.cr_try(u_agent2, $q$select string_agg(agent_id::text || ':' || opened, ',') from public.cases_team_counts(now() - interval '1 day')$q$);
  IF r IS DISTINCT FROM ('00000000-0000-4000-8000-000000334004:2') THEN failed := failed || ('agent counts: ' || r); END IF; n := n + 1;
  r := pg_temp.cr_try(u_owner2, $q$select coalesce(sum(opened), 0)::text from public.cases_team_counts(now() - interval '1 day')$q$);
  IF r <> '1' THEN failed := failed || ('other workspace counts: ' || r); END IF; n := n + 1;
  r := pg_temp.cr_try(u_owner, $q$select count(*)::text from public.cases_team_counts(now() + interval '1 day') where opened > 0 or submitted > 0$q$);
  IF r <> '0' THEN failed := failed || ('future window counted: ' || r); END IF; n := n + 1;

  -- ---------- grants ----------
  r := pg_temp.cr_try(u_owner, 'select count(*)::text from public.case_ref_counters');
  IF r NOT LIKE 'ERROR:%' THEN failed := failed || ('counters readable: ' || r); END IF; n := n + 1;
  IF has_function_privilege('anon', 'public.cases_team_counts(timestamptz)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.cases_ref_number()', 'EXECUTE')
     OR has_table_privilege('service_role', 'public.case_ref_counters', 'UPDATE') THEN
    failed := failed || 'grants'::text; END IF; n := n + 1;

  RAISE EXCEPTION 'CR_ROLLBACK';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'CR_ROLLBACK' THEN RAISE; END IF;
  END;

  IF n <> 14 THEN RAISE EXCEPTION 'verify-case-ref-numbers: only % checks ran', n; END IF;
  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-case-ref-numbers failed: %', array_to_string(failed, '; ');
  END IF;
  RAISE NOTICE 'verify-case-ref-numbers: % checks passed', n;
END $verify$;
