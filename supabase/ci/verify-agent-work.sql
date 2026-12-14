-- Behavioural regression suite for Agent work (428).
--
-- Trust: a missing row is 'ask'; agent_tool_trust_set lets an owner or
-- admin of the ACTIVE workspace lower a tool ('suggest', 'ask') at any
-- time, refuses a team leader, an agent, anon, an unknown level and
-- never reaches another workspace's row; 'auto' is refused below the
-- track record (fewer than 20 decided, under 95% approved, or decided
-- outside the 90-day window), taken at exactly 20 decided and 95%
-- approved (a failed run counts as approved; an approval not yet run,
-- approved or running, counts neither way), and refused for a
-- never-auto tool whatever its record; a stored 'auto' on a never-auto
-- tool still reads 'ask'. Proposals: agent_proposal_create (service
-- role only) refuses an assignee who is not a live staff member and a
-- case of another workspace; the CHECKs refuse a long reason, a bad hash
-- and a too-late expiry. agent_proposal_decide: the assignee, an admin
-- and a team leader who reads the case decide; an unrelated agent, the
-- owner of another workspace and anon cannot; approve is refused on a
-- 'suggest' tool (reject is not); a decided or expired proposal cannot
-- be decided. agent_proposal_expire sweeps, an approval that never ran
-- past its time too (keeping its decider), and agent_proposal_claim
-- (service role only) never claims one past its time or on a tool lowered to 'suggest' after the approval; it moves an
-- approved proposal to running exactly once
-- and nothing else; agent_proposal_release gives a running one back;
-- agent_proposal_mark moves only a running proposal to executed or
-- failed (an approved one that was never claimed is refused). RLS: the assignee,
-- admins and readers of the case see a proposal; an agent who neither
-- reads the case nor is its assignee sees nothing, nor does a bank
-- guest or another workspace; no client writes either table. An access
-- request exports the customer's proposals (privacy_agent_proposals_
-- export), never another workspace's or contact's, without staff ids. An
-- assignee who cannot read the case sees and decides nothing. One login
-- in A and B, B active, reads, decides and sets trust in B only.
--
-- ONE statement, as verify-change-checks.sql: the fixtures (aw428-)
-- are rolled back by a sentinel exception and the collected results
-- survive. A writing call's result is taken first and its effect read in
-- a later statement.

DO $verify$
DECLARE
  u_aown   UUID := '00000000-0000-4000-8000-000000428001';
  u_aadm   UUID := '00000000-0000-4000-8000-000000428002';
  u_alead  UUID := '00000000-0000-4000-8000-000000428003';
  u_amk    UUID := '00000000-0000-4000-8000-000000428004';
  u_aoth   UUID := '00000000-0000-4000-8000-000000428005';
  u_aguest UUID := '00000000-0000-4000-8000-000000428006';
  u_bown   UUID := '00000000-0000-4000-8000-000000428007';
  a_acct   UUID;
  b_acct   UUID;
  w1       UUID;
  ct       UUID;
  grp      UUID;
  k        UUID;
  tm       UUID;
  p1       UUID;
  p2       UUID;
  p3       UUID;
  p4       UUID;
  p5       UUID;
  p6       UUID;
  p7       UUID;
  p8       UUID;
  p9       UUID;
  hx       TEXT := repeat('ab', 32);  -- p1's hash; every other open proposal on case k has its own (431: one open per agent, case and hash)
  r        TEXT;
  j        JSONB;
  n        INT := 0;
  failed   TEXT[] := '{}';
BEGIN
  BEGIN
  -- Run a statement as p_role (NULL: as the current user) signed in as
  -- p_uid: a SELECT's value, 'ok', or 'ERROR <sqlstate>: <message>'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.aw_try(p_role text, p_uid uuid, p_sql text)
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
        IF p_sql ILIKE 'select%' THEN
          EXECUTE p_sql INTO v;
        ELSE
          EXECUTE p_sql;
        END IF;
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
    CREATE FUNCTION pg_temp.aw_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  -- A proposal as the superuser reads it: 'status/decided_by/executed-is-set'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.aw_row(p_id uuid)
    RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce((SELECT p.status || '/' || coalesce(p.decided_by::text, '-') || '/' || (p.executed_at IS NOT NULL)::text
                         FROM public.agent_proposals p WHERE p.id = p_id), 'none')
    $body$
  $fn$;
  -- p_n decided proposals of a tool, p_approved of them approved and
  -- run (executed), the rest rejected, decided p_ago before now.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.aw_seed(p_account uuid, p_tool text, p_case uuid, p_who uuid,
                                    p_n int, p_approved int, p_ago interval)
    RETURNS void LANGUAGE sql AS $body$
      INSERT INTO public.agent_proposals (account_id, agent, tool, args, action_hash, concept, record_id,
                                          case_id, reason, assignee_user_id, status, created_at, expires_at,
                                          decided_by, decided_at, executed_at)
      SELECT p_account, 'case_agent', p_tool, jsonb_build_object('i', g),
             encode(sha256(convert_to(p_tool || g::text, 'UTF8')), 'hex'), 'case', p_case, p_case,
             'aw428 seed', p_who, CASE WHEN g <= p_approved THEN 'executed' ELSE 'rejected' END,
             now() - p_ago - interval '1 hour', now() - p_ago + interval '1 day', p_who, now() - p_ago,
             CASE WHEN g <= p_approved THEN now() - p_ago END
        FROM generate_series(1, p_n) g
    $body$
  $fn$;
  -- p_n approvals of a tool that have not run (p_status: approved or
  -- running), decided p_ago before now.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.aw_seed_unrun(p_account uuid, p_tool text, p_case uuid, p_who uuid,
                                          p_n int, p_status text, p_ago interval)
    RETURNS void LANGUAGE sql AS $body$
      INSERT INTO public.agent_proposals (account_id, agent, tool, args, action_hash, concept, record_id,
                                          case_id, reason, assignee_user_id, status, created_at, expires_at,
                                          decided_by, decided_at)
      SELECT p_account, 'case_agent', p_tool, jsonb_build_object('u', g),
             encode(sha256(convert_to(p_tool || 'u' || p_status || g::text, 'UTF8')), 'hex'), 'case', p_case, p_case,
             'aw428 seed unrun', p_who, p_status,
             now() - p_ago - interval '1 hour', now() - p_ago + interval '1 day', p_who, now() - p_ago
        FROM generate_series(1, p_n) g
    $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_aown, 'aw428-aown@example.invalid'), (u_aadm, 'aw428-aadm@example.invalid'),
    (u_alead, 'aw428-alead@example.invalid'), (u_amk, 'aw428-amk@example.invalid'),
    (u_aoth, 'aw428-aoth@example.invalid'), (u_aguest, 'aw428-aguest@example.invalid'),
    (u_bown, 'aw428-bown@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_aown;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_bown;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision two accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'admin' WHERE user_id = u_aadm;
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id = u_alead;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_amk, u_aoth);
  UPDATE profiles SET account_id = a_acct, account_role = 'bank_guest', bank_code = 'ENBD' WHERE user_id = u_aguest;
  DELETE FROM public.agent_tool_trust WHERE account_id IN (a_acct, b_acct);
  INSERT INTO teams (account_id, name, leader_user_id) VALUES (a_acct, 'aw428 team', u_alead) RETURNING id INTO tm;
  INSERT INTO team_members (team_id, user_id, account_id) VALUES (tm, u_amk, a_acct);
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_aown, a_acct, 'whapi', 'AW428-A1', 'x', 'connected', true) RETURNING id INTO w1;
  INSERT INTO contacts (account_id, user_id, phone, name)
  VALUES (a_acct, u_amk, '971500428001', 'AW428 1') RETURNING id INTO ct;
  SET CONSTRAINTS ALL IMMEDIATE;
  grp := (SELECT x.group_id FROM sg_open(a_acct, 'AW428-1', ct, w1, 'case 1', NULL,
            jsonb_build_array(jsonb_build_object('user_id', u_amk, 'label', 'agent')), NULL) x);
  k := (SELECT x.case_id FROM case_open(grp, 'ENBD', NULL, 'Card', NULL, NULL) x);
  IF k IS NULL OR NOT EXISTS (SELECT 1 FROM cases WHERE id = k AND agent_id = u_amk) THEN
    RAISE EXCEPTION 'fixture: the case was not opened with the maker as its agent';
  END IF;

  -- ---------- 1. the rule's constants ----------
  r := array_to_string(agent_tool_never_auto(), ',');
  n := n + 1; failed := failed || pg_temp.aw_ok(
    r = 'bulk_send,change_role,delete_contact,end_group,export_contacts,send_message',
    'agent_tool_never_auto() is not the expected list: ' || r);
  n := n + 1; failed := failed || pg_temp.aw_ok(
    (SELECT min_decided = 20 AND min_approved_ratio = 0.95 AND window_length = interval '90 days'
       FROM agent_trust_raise_rule()),
    'agent_trust_raise_rule() is not 20 / 0.95 / 90 days');

  -- ---------- 2. a missing row is 'ask' ----------
  n := n + 1; failed := failed || pg_temp.aw_ok(
    agent_tool_trust_level(a_acct, 'case_move_stage') = 'ask'
    AND agent_tool_trust_level(a_acct, 'no_such_tool') = 'ask',
    'with no row a tool is not ask');

  -- ---------- 3. setting trust: who, and lowering ----------
  r := pg_temp.aw_try('authenticated', u_aadm, 'SELECT public.agent_tool_trust_set(''case_add_note'', ''suggest'')');
  n := n + 1; failed := failed || pg_temp.aw_ok(r::jsonb ->> 'level' = 'suggest', 'admin of A could not lower (' || r || ')');
  n := n + 1; failed := failed || pg_temp.aw_ok(
    agent_tool_trust_level(a_acct, 'case_add_note') = 'suggest'
    AND agent_tool_trust_level(b_acct, 'case_add_note') = 'ask'
    AND (SELECT set_by FROM agent_tool_trust WHERE account_id = a_acct AND tool = 'case_add_note') = u_aadm,
    'after lowering: the level, another workspace or set_by is wrong');
  r := pg_temp.aw_try('authenticated', u_aown, 'SELECT public.agent_tool_trust_set(''case_move_stage'', ''ask'')');
  n := n + 1; failed := failed || pg_temp.aw_ok(r::jsonb ->> 'level' = 'ask', 'owner of A could not set ask (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_amk, 'SELECT public.agent_tool_trust_set(''case_move_stage'', ''suggest'')');
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 42501%AGENT_TRUST_ROLE%', 'an agent of A set trust (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_alead, 'SELECT public.agent_tool_trust_set(''case_move_stage'', ''suggest'')');
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 42501%AGENT_TRUST_ROLE%', 'a team leader of A set trust (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_aguest, 'SELECT public.agent_tool_trust_set(''case_move_stage'', ''suggest'')');
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 42501%', 'a bank guest set trust (' || r || ')');
  r := pg_temp.aw_try('anon', NULL, 'SELECT public.agent_tool_trust_set(''case_move_stage'', ''suggest'')');
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 42501%', 'anon set trust (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_aadm, 'SELECT public.agent_tool_trust_set(''case_move_stage'', ''always'')');
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 22023%AGENT_TRUST_INVALID%', 'an unknown level was taken (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_aadm, 'SELECT public.agent_tool_trust_set(''Bad Tool'', ''ask'')');
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 22023%', 'a malformed tool name was taken (' || r || ')');
  n := n + 1; failed := failed || pg_temp.aw_ok(agent_tool_trust_level(a_acct, 'case_move_stage') = 'ask',
    'a refused call moved the level');
  -- The owner of B writes B's row, never A's.
  r := pg_temp.aw_try('authenticated', u_bown, 'SELECT public.agent_tool_trust_set(''case_move_stage'', ''suggest'')');
  n := n + 1; failed := failed || pg_temp.aw_ok(r::jsonb ->> 'level' = 'suggest', 'owner of B could not lower (' || r || ')');
  n := n + 1; failed := failed || pg_temp.aw_ok(
    agent_tool_trust_level(b_acct, 'case_move_stage') = 'suggest'
    AND agent_tool_trust_level(a_acct, 'case_move_stage') = 'ask',
    'the owner of B reached A, or B''s level did not move');
  r := pg_temp.aw_try('authenticated', u_aadm, format(
    'INSERT INTO public.agent_tool_trust (account_id, tool, level) VALUES (%L, ''chat_set_tag'', ''auto'')', a_acct));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 42501%', 'a direct INSERT by an admin was not refused (' || r || ')');

  -- Who reads the levels.
  r := pg_temp.aw_try('authenticated', u_amk, format(
    'SELECT count(*)::text FROM public.agent_tool_trust WHERE account_id = %L', a_acct));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = '2', 'an agent of A cannot read A''s levels (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_aguest, 'SELECT count(*)::text FROM public.agent_tool_trust');
  n := n + 1; failed := failed || pg_temp.aw_ok(r = '0', 'a bank guest reads levels (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_bown, format(
    'SELECT count(*)::text FROM public.agent_tool_trust WHERE account_id = %L', a_acct));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = '0', 'a member of B reads A''s levels (' || r || ')');

  -- ---------- 4. proposals: create ----------
  r := pg_temp.aw_try('service_role', NULL, format(
    'SELECT public.agent_proposal_create(%L, ''case_agent'', ''case_move_stage'', %L::jsonb, %L, ''case'', %L, %L, ''Docs are in'', %L)',
    a_acct, jsonb_build_object('caseId', k, 'from', 'Submitted', 'to', 'Under review'), hx, k, k, u_amk));
  n := n + 1; failed := failed || pg_temp.aw_ok(r ~ '^[0-9a-f-]{36}$', 'the service role could not create a proposal (' || r || ')');
  p1 := CASE WHEN r ~ '^[0-9a-f-]{36}$' THEN r::uuid END;
  n := n + 1; failed := failed || pg_temp.aw_ok(pg_temp.aw_row(p1) = 'proposed/-/false', 'a new proposal is ' || pg_temp.aw_row(p1));
  r := pg_temp.aw_try('authenticated', u_aadm, format(
    'SELECT public.agent_proposal_create(%L, ''case_agent'', ''case_move_stage'', ''{}''::jsonb, %L, ''case'', %L, %L, ''x'', %L)',
    a_acct, hx, k, k, u_amk));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 42501%', 'an admin created a proposal (' || r || ')');
  r := pg_temp.aw_try(NULL, NULL, format(
    'SELECT public.agent_proposal_create(%L, ''case_agent'', ''case_move_stage'', ''{}''::jsonb, %L, ''case'', %L, %L, ''x'', %L)',
    a_acct, hx, k, k, u_bown));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 22023%AGENT_PROPOSAL_INVALID%', 'an assignee of another workspace was taken (' || r || ')');
  r := pg_temp.aw_try(NULL, NULL, format(
    'SELECT public.agent_proposal_create(%L, ''case_agent'', ''case_move_stage'', ''{}''::jsonb, %L, ''case'', %L, %L, ''x'', %L)',
    a_acct, hx, k, k, u_aguest));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 22023%', 'a bank guest assignee was taken (' || r || ')');
  r := pg_temp.aw_try(NULL, NULL, format(
    'SELECT public.agent_proposal_create(%L, ''case_agent'', ''case_move_stage'', ''{}''::jsonb, %L, ''case'', %L, %L, ''x'', %L)',
    b_acct, hx, k, k, u_bown));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 22023%', 'a case of A in a proposal of B was taken (' || r || ')');
  r := pg_temp.aw_try(NULL, NULL, format(
    'SELECT public.agent_proposal_create(%L, ''case_agent'', ''case_move_stage'', ''{}''::jsonb, %L, ''case'', %L, %L, %L, %L)',
    a_acct, hx, k, k, repeat('x', 281), u_amk));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 23514%', 'a 281-character reason was taken (' || r || ')');
  r := pg_temp.aw_try(NULL, NULL, format(
    'SELECT public.agent_proposal_create(%L, ''case_agent'', ''case_move_stage'', ''{}''::jsonb, ''nothex'', ''case'', %L, %L, ''x'', %L)',
    a_acct, k, k, u_amk));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 23514%', 'a malformed action hash was taken (' || r || ')');
  r := pg_temp.aw_try(NULL, NULL, format(
    'SELECT public.agent_proposal_create(%L, ''case_agent'', ''case_move_stage'', ''{}''::jsonb, %L, ''case'', %L, %L, ''x'', %L, now() + interval ''8 days'')',
    a_acct, hx, k, k, u_amk));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 23514%', 'an expiry beyond 7 days was taken (' || r || ')');
  r := pg_temp.aw_try(NULL, NULL, format(
    'SELECT public.agent_proposal_create(%L, ''case_agent'', ''case_move_stage'', ''"text"''::jsonb, %L, ''case'', %L, %L, ''x'', %L)',
    a_acct, hx, k, k, u_amk));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 23514%', 'args that are not an object were taken (' || r || ')');

  p2 := agent_proposal_create(a_acct, 'case_agent', 'case_move_stage', '{}'::jsonb, repeat('c2', 32), 'case', k, k, 'p2', u_amk);
  p3 := agent_proposal_create(a_acct, 'case_agent', 'case_move_stage', '{}'::jsonb, repeat('c3', 32), 'case', k, k, 'p3', u_amk);
  p4 := agent_proposal_create(a_acct, 'case_agent', 'case_add_note', '{}'::jsonb, repeat('c4', 32), 'case', k, k, 'p4', u_amk);
  -- No case, assigned to the other agent: only they (and admins) see it.
  p5 := agent_proposal_create(a_acct, 'contact_agent', 'chat_set_tag', '{}'::jsonb, repeat('c5', 32), 'contact', ct, NULL, 'p5', u_aoth);
  -- Proposed a week and a day ago, expired yesterday, never swept.
  INSERT INTO agent_proposals (account_id, agent, tool, args, action_hash, concept, record_id, case_id, reason,
                               assignee_user_id, created_at, expires_at)
  VALUES (a_acct, 'case_agent', 'case_move_stage', '{}', repeat('c6', 32), 'case', k, k, 'p6', u_amk,
          now() - interval '8 days', now() - interval '1 day')
  RETURNING id INTO p6;

  -- ---------- 5. proposals: who sees them ----------
  r := pg_temp.aw_try('authenticated', u_amk, format(
    'SELECT count(*)::text FROM public.agent_proposals WHERE id IN (%L, %L)', p1, p5));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = '1', 'the assignee does not see exactly their case proposal (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_aoth, 'SELECT string_agg(id::text, '','') FROM public.agent_proposals');
  n := n + 1; failed := failed || pg_temp.aw_ok(r = p5::text, 'an agent who cannot read the case sees other than their own (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_alead, format(
    'SELECT count(*)::text FROM public.agent_proposals WHERE id IN (%L, %L, %L, %L, %L, %L)', p1, p2, p3, p4, p5, p6));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = '5', 'a reader of the case does not see its five, or sees the caseless one (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_aadm, format(
    'SELECT count(*)::text FROM public.agent_proposals WHERE id IN (%L, %L, %L, %L, %L, %L)', p1, p2, p3, p4, p5, p6));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = '6', 'an admin of A does not see all six (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_aguest, 'SELECT count(*)::text FROM public.agent_proposals');
  n := n + 1; failed := failed || pg_temp.aw_ok(r = '0', 'a bank guest sees proposals (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_bown, format(
    'SELECT count(*)::text FROM public.agent_proposals WHERE account_id = %L', a_acct));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = '0', 'the owner of B sees A''s proposals (' || r || ')');
  r := pg_temp.aw_try('anon', NULL, 'SELECT count(*)::text FROM public.agent_proposals');
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 42501%', 'anon reads proposals (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_amk, format(
    'UPDATE public.agent_proposals SET status = ''approved'', decided_by = %L, decided_at = now() WHERE id = %L', u_amk, p2));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 42501%', 'the assignee updated a proposal directly (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_aadm, format(
    'INSERT INTO public.agent_proposals (account_id, agent, tool, action_hash, concept, record_id, reason, assignee_user_id) VALUES (%L, ''a'', ''t'', %L, ''case'', %L, ''x'', %L)',
    a_acct, hx, k, u_aadm));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 42501%', 'an admin inserted a proposal directly (' || r || ')');

  -- ---------- 6. deciding ----------
  r := pg_temp.aw_try('authenticated', u_aoth, format('SELECT public.agent_proposal_decide(%L, true)', p1));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 42501%AGENT_PROPOSAL_NOT_ALLOWED%', 'a stranger decided (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_bown, format('SELECT public.agent_proposal_decide(%L, true)', p1));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 42501%', 'the owner of B decided A''s proposal (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_aguest, format('SELECT public.agent_proposal_decide(%L, true)', p1));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 42501%', 'a bank guest decided (' || r || ')');
  r := pg_temp.aw_try('anon', NULL, format('SELECT public.agent_proposal_decide(%L, true)', p1));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 42501%', 'anon decided (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_amk, format('SELECT public.agent_proposal_decide(%L, NULL)', p1));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 22023%', 'a NULL decision was taken (' || r || ')');
  n := n + 1; failed := failed || pg_temp.aw_ok(pg_temp.aw_row(p1) = 'proposed/-/false', 'a refused decide changed p1: ' || pg_temp.aw_row(p1));
  r := pg_temp.aw_try('authenticated', u_amk, format('SELECT public.agent_proposal_decide(%L, true)', p1));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = 'approved', 'the assignee could not approve (' || r || ')');
  n := n + 1; failed := failed || pg_temp.aw_ok(pg_temp.aw_row(p1) = 'approved/' || u_amk || '/false', 'after the assignee approved: ' || pg_temp.aw_row(p1));
  r := pg_temp.aw_try('authenticated', u_aadm, format('SELECT public.agent_proposal_decide(%L, false)', p1));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 55000%AGENT_PROPOSAL_DECIDED%', 'a decided proposal was decided again (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_alead, format('SELECT public.agent_proposal_decide(%L, false)', p2));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = 'rejected', 'a team leader who reads the case could not reject (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_aadm, format('SELECT public.agent_proposal_decide(%L, true)', p3));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = 'approved', 'an admin could not approve (' || r || ')');
  -- case_add_note is at 'suggest': no approve, a reject still works.
  r := pg_temp.aw_try('authenticated', u_amk, format('SELECT public.agent_proposal_decide(%L, true)', p4));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 55000%AGENT_TRUST_SUGGEST%', 'approve on a suggest tool was taken (' || r || ')');
  n := n + 1; failed := failed || pg_temp.aw_ok(pg_temp.aw_row(p4) = 'proposed/-/false', 'a refused approve changed p4: ' || pg_temp.aw_row(p4));
  r := pg_temp.aw_try('authenticated', u_amk, format('SELECT public.agent_proposal_decide(%L, false)', p4));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = 'rejected', 'reject on a suggest tool was refused (' || r || ')');
  -- Expired by time, before and after the sweep.
  r := pg_temp.aw_try('authenticated', u_amk, format('SELECT public.agent_proposal_decide(%L, true)', p6));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 55000%AGENT_PROPOSAL_EXPIRED%', 'an expired proposal was decided (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_aadm, 'SELECT public.agent_proposal_expire()::text');
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 42501%', 'an admin ran the sweep (' || r || ')');
  r := pg_temp.aw_try('service_role', NULL, 'SELECT public.agent_proposal_expire()::text');
  n := n + 1; failed := failed || pg_temp.aw_ok(r = '1', 'the sweep did not expire exactly one (' || r || ')');
  n := n + 1; failed := failed || pg_temp.aw_ok(pg_temp.aw_row(p6) = 'expired/-/false'
    AND pg_temp.aw_row(p5) = 'proposed/-/false',
    'after the sweep: ' || pg_temp.aw_row(p6) || ' ' || pg_temp.aw_row(p5));
  r := pg_temp.aw_try('authenticated', u_amk, format('SELECT public.agent_proposal_decide(%L, true)', p6));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 55000%', 'a swept proposal was decided (' || r || ')');

  -- ---------- 7. marking the outcome ----------
  r := pg_temp.aw_try('service_role', NULL, format(
    'SELECT public.agent_proposal_mark(%L, ''executed'', NULL, ''case_stage_history'', ''1'')', p2));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 55000%AGENT_PROPOSAL_NOT_APPROVED%', 'a rejected proposal was marked (' || r || ')');
  r := pg_temp.aw_try('service_role', NULL, format(
    'SELECT public.agent_proposal_mark(%L, ''executed'', NULL, ''case_stage_history'', ''1'')', p5));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 55000%', 'a proposed proposal was marked (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_aadm, format(
    'SELECT public.agent_proposal_mark(%L, ''executed'', NULL, ''case_stage_history'', ''1'')', p1));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 42501%', 'an admin marked a proposal (' || r || ')');
  r := pg_temp.aw_try('service_role', NULL, format(
    'SELECT public.agent_proposal_mark(%L, ''approved'', NULL, NULL, NULL)', p1));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 22023%', 'mark took a status other than executed or failed (' || r || ')');
  -- Claiming: approved -> running, once; the service role's only.
  r := pg_temp.aw_try('service_role', NULL, format(
    'SELECT public.agent_proposal_mark(%L, ''executed'', NULL, ''case_stage_history'', ''1'')', p1));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 55000%AGENT_PROPOSAL_NOT_APPROVED%', 'an unclaimed approved proposal was marked (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_amk, format('SELECT public.agent_proposal_claim(%L)::text', p1));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 42501%', 'the decider claimed a proposal directly (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_aadm, format('SELECT public.agent_proposal_release(%L)::text', p1));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 42501%', 'an admin released a proposal (' || r || ')');
  r := pg_temp.aw_try('service_role', NULL, format('SELECT public.agent_proposal_claim(%L)::text', p2));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = 'false', 'a rejected proposal was claimed (' || r || ')');
  r := pg_temp.aw_try('service_role', NULL, format('SELECT public.agent_proposal_claim(%L)::text', p5));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = 'false', 'a proposed proposal was claimed (' || r || ')');
  r := pg_temp.aw_try('service_role', NULL, format('SELECT public.agent_proposal_claim(%L)::text', p1));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = 'true', 'an approved proposal could not be claimed (' || r || ')');
  n := n + 1; failed := failed || pg_temp.aw_ok(pg_temp.aw_row(p1) = 'running/' || u_amk || '/false', 'after the claim: ' || pg_temp.aw_row(p1));
  r := pg_temp.aw_try('service_role', NULL, format('SELECT public.agent_proposal_claim(%L)::text', p1));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = 'false', 'a running proposal was claimed a second time (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_amk, format('SELECT public.agent_proposal_decide(%L, true)', p1));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 55000%AGENT_PROPOSAL_DECIDED%', 'a running proposal was decided again (' || r || ')');
  r := pg_temp.aw_try('service_role', NULL, format(
    'SELECT public.agent_proposal_mark(%L, ''executed'', NULL, ''case_stage_history'', ''1'')', p1));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = 'executed', 'a running proposal could not be marked executed (' || r || ')');
  n := n + 1; failed := failed || pg_temp.aw_ok(pg_temp.aw_row(p1) = 'executed/' || u_amk || '/true'
    AND (SELECT result_table = 'case_stage_history' AND result_id = '1' FROM agent_proposals WHERE id = p1),
    'after executed: ' || pg_temp.aw_row(p1));
  r := pg_temp.aw_try('service_role', NULL, format(
    'SELECT public.agent_proposal_mark(%L, ''failed'', ''HANDLER_ERROR'', NULL, NULL)', p1));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 55000%', 'an executed proposal was marked again (' || r || ')');
  -- Released: running -> approved, so the decider can try again.
  r := pg_temp.aw_try('service_role', NULL, format('SELECT public.agent_proposal_release(%L)::text', p3));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = 'false', 'an approved (unclaimed) proposal was released (' || r || ')');
  -- Lowered to 'suggest' after the approval: the claim refuses it and
  -- it stays approved; raised back to 'ask', it can be claimed.
  r := pg_temp.aw_try('authenticated', u_aadm, 'SELECT public.agent_tool_trust_set(''case_move_stage'', ''suggest'')');
  n := n + 1; failed := failed || pg_temp.aw_ok(r::jsonb ->> 'level' = 'suggest', 'admin of A could not lower case_move_stage (' || r || ')');
  r := pg_temp.aw_try('service_role', NULL, format('SELECT public.agent_proposal_claim(%L)::text', p3));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 55000%AGENT_TRUST_SUGGEST%', 'an approval on a tool lowered to suggest was claimed (' || r || ')');
  n := n + 1; failed := failed || pg_temp.aw_ok(pg_temp.aw_row(p3) = 'approved/' || u_aadm || '/false', 'a refused claim changed p3: ' || pg_temp.aw_row(p3));
  r := pg_temp.aw_try('authenticated', u_aadm, 'SELECT public.agent_tool_trust_set(''case_move_stage'', ''ask'')');
  n := n + 1; failed := failed || pg_temp.aw_ok(r::jsonb ->> 'level' = 'ask', 'admin of A could not set case_move_stage back to ask (' || r || ')');
  r := pg_temp.aw_try('service_role', NULL, format('SELECT public.agent_proposal_claim(%L)::text', p3));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = 'true', 'p3 could not be claimed (' || r || ')');
  r := pg_temp.aw_try('service_role', NULL, format('SELECT public.agent_proposal_release(%L)::text', p3));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = 'true', 'a running proposal could not be released (' || r || ')');
  n := n + 1; failed := failed || pg_temp.aw_ok(pg_temp.aw_row(p3) = 'approved/' || u_aadm || '/false', 'after the release: ' || pg_temp.aw_row(p3));
  r := pg_temp.aw_try('service_role', NULL, format('SELECT public.agent_proposal_claim(%L)::text', p3));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = 'true', 'a released proposal could not be claimed again (' || r || ')');
  r := pg_temp.aw_try('service_role', NULL, format(
    'SELECT public.agent_proposal_mark(%L, ''failed'', NULL, NULL, NULL)', p3));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 23514%', 'a failed run without an error code was taken (' || r || ')');
  r := pg_temp.aw_try('service_role', NULL, format(
    'SELECT public.agent_proposal_mark(%L, ''failed'', ''HANDLER_ERROR'', NULL, NULL)', p3));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = 'failed', 'an approved proposal could not be marked failed (' || r || ')');
  n := n + 1; failed := failed || pg_temp.aw_ok(pg_temp.aw_row(p3) = 'failed/' || u_aadm || '/true', 'after failed: ' || pg_temp.aw_row(p3));

  -- ---------- 7b. an approval that never ran expires ----------
  -- Approved yesterday's proposal (a week and a day old), never run: not
  -- claimable past its time, and the sweep expires it, decider kept.
  INSERT INTO agent_proposals (account_id, agent, tool, args, action_hash, concept, record_id, case_id, reason,
                               assignee_user_id, status, created_at, expires_at, decided_by, decided_at)
  VALUES (a_acct, 'case_agent', 'case_add_note', '{}', repeat('c7', 32), 'case', k, k, 'p7', u_amk, 'approved',
          now() - interval '8 days', now() - interval '1 day', u_amk, now() - interval '2 days')
  RETURNING id INTO p7;
  r := pg_temp.aw_try('service_role', NULL, format('SELECT public.agent_proposal_claim(%L)::text', p7));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = 'false', 'an approval past its time was claimed (' || r || ')');
  r := pg_temp.aw_try('service_role', NULL, 'SELECT public.agent_proposal_expire()::text');
  n := n + 1; failed := failed || pg_temp.aw_ok(r = '1', 'the sweep did not expire exactly the stale approval (' || r || ')');
  n := n + 1; failed := failed || pg_temp.aw_ok(pg_temp.aw_row(p7) = 'expired/' || u_amk || '/false',
    'after the sweep, the stale approval is ' || pg_temp.aw_row(p7));
  r := pg_temp.aw_try('service_role', NULL, format('SELECT public.agent_proposal_claim(%L)::text', p7));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = 'false', 'an expired approval was claimed (' || r || ')');
  r := pg_temp.aw_try(NULL, NULL, format(
    'UPDATE public.agent_proposals SET decided_by = NULL, decided_at = NULL WHERE id = %L', p1));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 23514%', 'an executed proposal without a decider was taken (' || r || ')');

  -- ---------- 7c. an assignee who cannot read the case ----------
  -- u_aoth is a live agent of A who cannot read case k (section 5): as
  -- the assignee of a proposal on it they neither see nor decide it.
  p8 := agent_proposal_create(a_acct, 'case_agent', 'case_move_stage', '{}'::jsonb, repeat('c8', 32), 'case', k, k, 'p8', u_aoth);
  r := pg_temp.aw_try('authenticated', u_aoth, format(
    'SELECT count(*)::text FROM public.agent_proposals WHERE id = %L', p8));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = '0', 'an assignee who cannot read the case sees its proposal (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_aoth, format('SELECT public.agent_proposal_decide(%L, true)', p8));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 42501%AGENT_PROPOSAL_NOT_ALLOWED%',
    'an assignee who cannot read the case decided (' || r || ')');
  n := n + 1; failed := failed || pg_temp.aw_ok(pg_temp.aw_row(p8) = 'proposed/-/false', 'a refused decide changed p8: ' || pg_temp.aw_row(p8));
  -- A reader of the case still sees and decides it.
  r := pg_temp.aw_try('authenticated', u_alead, format(
    'SELECT count(*)::text FROM public.agent_proposals WHERE id = %L', p8));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = '1', 'a reader of the case does not see p8 (' || r || ')');

  -- ---------- 8. raising to 'auto' ----------
  -- case_move_stage so far: p1 executed, p2 rejected, p3 failed (3 decided).
  r := pg_temp.aw_try('authenticated', u_aadm, 'SELECT public.agent_tool_trust_set(''case_move_stage'', ''auto'')');
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 55000%AGENT_TRUST_TRACK_RECORD%', 'auto with 3 decided was taken (' || r || ')');
  -- 16 more approved: 19 decided, 18 approved (p1, p3 and 16). Below 20.
  PERFORM pg_temp.aw_seed(a_acct, 'case_move_stage', k, u_amk, 16, 16, interval '1 day');
  r := pg_temp.aw_try('authenticated', u_aadm, 'SELECT public.agent_tool_trust_set(''case_move_stage'', ''auto'')');
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 55000%AGENT_TRUST_TRACK_RECORD%', 'auto with 19 decided was taken (' || r || ')');
  -- Approvals that have not run count neither way: with 2 approved and 1
  -- running more, counting them would be 22 decided and 21 approved
  -- (95.4%), enough; the rule still sees 19.
  PERFORM pg_temp.aw_seed_unrun(a_acct, 'case_move_stage', k, u_amk, 2, 'approved', interval '1 day');
  PERFORM pg_temp.aw_seed_unrun(a_acct, 'case_move_stage', k, u_amk, 1, 'running', interval '1 day');
  r := pg_temp.aw_try('authenticated', u_aadm, 'SELECT public.agent_tool_trust_set(''case_move_stage'', ''auto'')');
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 55000%AGENT_TRUST_TRACK_RECORD%', 'approvals that never ran were counted (' || r || ')');
  -- One more approved: 20 decided, 19 approved = 95%: taken.
  PERFORM pg_temp.aw_seed(a_acct, 'case_move_stage', k, u_amk, 1, 1, interval '2 days');
  r := pg_temp.aw_try('authenticated', u_aadm, 'SELECT public.agent_tool_trust_set(''case_move_stage'', ''auto'')');
  n := n + 1; failed := failed || pg_temp.aw_ok(r::jsonb ->> 'level' = 'auto', 'auto at 20 decided and 95% was refused (' || r || ')');
  n := n + 1; failed := failed || pg_temp.aw_ok(agent_tool_trust_level(a_acct, 'case_move_stage') = 'auto', 'the level is not auto after the raise');
  -- Lowering is always allowed.
  r := pg_temp.aw_try('authenticated', u_aadm, 'SELECT public.agent_tool_trust_set(''case_move_stage'', ''suggest'')');
  n := n + 1; failed := failed || pg_temp.aw_ok(r::jsonb ->> 'level' = 'suggest', 'lowering from auto was refused (' || r || ')');
  -- One more rejection: 21 decided, 19 approved < 95%: refused again.
  PERFORM pg_temp.aw_seed(a_acct, 'case_move_stage', k, u_amk, 1, 0, interval '3 days');
  r := pg_temp.aw_try('authenticated', u_aown, 'SELECT public.agent_tool_trust_set(''case_move_stage'', ''auto'')');
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 55000%AGENT_TRUST_TRACK_RECORD%', 'auto under 95% was taken (' || r || ')');
  -- A record older than the window counts for nothing.
  PERFORM pg_temp.aw_seed(a_acct, 'chat_assign', k, u_amk, 25, 25, interval '91 days');
  r := pg_temp.aw_try('authenticated', u_aadm, 'SELECT public.agent_tool_trust_set(''chat_assign'', ''auto'')');
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 55000%AGENT_TRUST_TRACK_RECORD%', 'a record outside the window was counted (' || r || ')');
  -- Another workspace's record counts for nothing.
  r := pg_temp.aw_try('authenticated', u_bown, 'SELECT public.agent_tool_trust_set(''case_move_stage'', ''auto'')');
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 55000%AGENT_TRUST_TRACK_RECORD%', 'B was raised on A''s record (' || r || ')');
  -- Never-auto: refused with a perfect record; a stored auto reads 'ask'.
  PERFORM pg_temp.aw_seed(a_acct, 'send_message', k, u_amk, 30, 30, interval '1 day');
  r := pg_temp.aw_try('authenticated', u_aown, 'SELECT public.agent_tool_trust_set(''send_message'', ''auto'')');
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 55000%AGENT_TRUST_NEVER_AUTO%', 'a never-auto tool was raised (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_aown, 'SELECT public.agent_tool_trust_set(''delete_contact'', ''auto'')');
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 55000%AGENT_TRUST_NEVER_AUTO%', 'a DANGEROUS tool was raised (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_aown, 'SELECT public.agent_tool_trust_set(''send_message'', ''suggest'')');
  n := n + 1; failed := failed || pg_temp.aw_ok(r::jsonb ->> 'level' = 'suggest', 'lowering a never-auto tool was refused (' || r || ')');
  UPDATE agent_tool_trust SET level = 'auto' WHERE account_id = a_acct AND tool = 'send_message';
  n := n + 1; failed := failed || pg_temp.aw_ok(agent_tool_trust_level(a_acct, 'send_message') = 'ask',
    'a stored auto on a never-auto tool does not read ask');

  -- ---------- 8b. one login in two workspaces, B active ----------
  -- u_bown (owner of B, B active) also holds an admin profile in A, not
  -- active: A's proposals and trust are out of reach until A is active.
  INSERT INTO profiles (user_id, account_id, account_role, full_name, email, is_active)
  VALUES (u_bown, a_acct, 'admin', 'AW428 bown in A', 'aw428-bown@example.invalid', false);
  p9 := agent_proposal_create(a_acct, 'case_agent', 'case_move_stage', '{}'::jsonb, repeat('c9', 32), 'case', k, k, 'p9', u_amk);
  r := pg_temp.aw_try('authenticated', u_bown, format(
    'SELECT count(*)::text FROM public.agent_proposals WHERE account_id = %L', a_acct));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = '0', 'with B active, A''s proposals are read (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_bown, format('SELECT public.agent_proposal_decide(%L, false)', p9));
  n := n + 1; failed := failed || pg_temp.aw_ok(r LIKE 'ERROR 42501%AGENT_PROPOSAL_NOT_ALLOWED%',
    'with B active, A''s proposal was decided (' || r || ')');
  n := n + 1; failed := failed || pg_temp.aw_ok(pg_temp.aw_row(p9) = 'proposed/-/false', 'a refused decide changed p9: ' || pg_temp.aw_row(p9));
  r := pg_temp.aw_try('authenticated', u_bown, 'SELECT public.agent_tool_trust_set(''chat_assign'', ''suggest'')');
  n := n + 1; failed := failed || pg_temp.aw_ok(r::jsonb ->> 'level' = 'suggest'
    AND agent_tool_trust_level(b_acct, 'chat_assign') = 'suggest'
    AND agent_tool_trust_level(a_acct, 'chat_assign') = 'ask',
    'with B active, trust was set in A, or not in B (' || r || ')');
  -- The control: with A active, the same login reads and decides in A.
  UPDATE profiles SET is_active = false WHERE user_id = u_bown AND account_id = b_acct;
  UPDATE profiles SET is_active = true WHERE user_id = u_bown AND account_id = a_acct;
  r := pg_temp.aw_try('authenticated', u_bown, format(
    'SELECT count(*)::text FROM public.agent_proposals WHERE id = %L', p9));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = '1', 'with A active, its admin does not see p9 (' || r || ')');
  r := pg_temp.aw_try('authenticated', u_bown, format('SELECT public.agent_proposal_decide(%L, false)', p9));
  n := n + 1; failed := failed || pg_temp.aw_ok(r = 'rejected', 'with A active, its admin could not decide (' || r || ')');
  UPDATE profiles SET is_active = false WHERE user_id = u_bown AND account_id = a_acct;
  UPDATE profiles SET is_active = true WHERE user_id = u_bown AND account_id = b_acct;

  -- ---------- 9. privacy: proposals go out on an access request ----------
  -- Every proposal of A on the customer's case, nothing for another
  -- contact or for the same contact id asked in B, staff ids and the
  -- hash stripped; and the access request carries the section.
  j := privacy_agent_proposals_export(a_acct, ct);
  n := n + 1; failed := failed || pg_temp.aw_ok(
    jsonb_array_length(j) > 0
    AND jsonb_array_length(j) = (SELECT count(*) FROM agent_proposals WHERE account_id = a_acct AND case_id = k),
    'the export did not carry every proposal on the customer''s case (' || coalesce(jsonb_array_length(j)::text, 'null') || ')');
  n := n + 1; failed := failed || pg_temp.aw_ok(
    NOT EXISTS (SELECT 1 FROM jsonb_array_elements(j) e
                 WHERE e ? 'decided_by' OR e ? 'assignee_user_id' OR e ? 'action_hash'),
    'the export kept a staff id or the hash');
  n := n + 1; failed := failed || pg_temp.aw_ok(
    privacy_agent_proposals_export(b_acct, ct) = '[]'::jsonb
    AND privacy_agent_proposals_export(a_acct, gen_random_uuid()) = '[]'::jsonb,
    'the export reached another workspace or another contact');
  j := privacy_subject_export(u_aown, a_acct, ct);
  n := n + 1; failed := failed || pg_temp.aw_ok(
    jsonb_array_length(j->'data'->'agent_proposals')
      = (SELECT count(*) FROM agent_proposals WHERE account_id = a_acct AND case_id = k),
    'the access request did not carry the agent_proposals section');

  -- ---------- 10. grants ----------
  n := n + 1; failed := failed || pg_temp.aw_ok(
    NOT has_function_privilege('anon', 'public.agent_tool_trust_set(text, text)', 'EXECUTE')
    AND has_function_privilege('authenticated', 'public.agent_tool_trust_set(text, text)', 'EXECUTE')
    AND has_function_privilege('authenticated', 'public.agent_proposal_decide(uuid, boolean)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.agent_proposal_decide(uuid, boolean)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated',
      'public.agent_proposal_create(uuid, text, text, jsonb, text, text, uuid, uuid, text, uuid, timestamptz)', 'EXECUTE')
    AND has_function_privilege('service_role',
      'public.agent_proposal_create(uuid, text, text, jsonb, text, text, uuid, uuid, text, uuid, timestamptz)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.agent_proposal_mark(uuid, text, text, text, text)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.agent_proposal_claim(uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.agent_proposal_claim(uuid)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.agent_proposal_claim(uuid)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.agent_proposal_release(uuid)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.agent_proposal_release(uuid)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.agent_proposal_expire()', 'EXECUTE')
    AND NOT has_table_privilege('authenticated', 'public.agent_tool_trust', 'INSERT')
    AND NOT has_table_privilege('authenticated', 'public.agent_proposals', 'UPDATE')
    AND NOT has_table_privilege('anon', 'public.agent_proposals', 'SELECT')
    AND (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.agent_proposals'::regclass)
    AND (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.agent_tool_trust'::regclass),
    'grants: a client may write, anon may call or read, the service role may not create, or RLS is off');

  -- Undo every fixture; `failed` and `n` survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZT428', MESSAGE = 'verify-agent-work rollback';
  EXCEPTION WHEN SQLSTATE 'ZT428' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'agent work verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'agent work verification passed (% checks)', n;
END
$verify$;
