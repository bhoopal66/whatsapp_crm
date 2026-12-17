-- Behavioural regression suite for migration 440: the customer documents
-- expiring on open cases, for the home page.
--
-- Asserts: only passed files with an expiry on or before the day asked,
-- on OPEN cases, already expired first then soonest; a superseded or
-- failed version, a closed case and a later expiry are left out; the
-- case's agent and an owner read them, an agent not on the case and
-- another workspace read nothing, nor does a NULL actor; a team leader
-- reads their team's documents, the leader of another team and a bank
-- guest read nothing, and the leader still reads those of a case whose
-- agent has left their team (446); each row names the customer as the
-- Cases card does (the group's customer name, else the contact's); the
-- limit holds; only service_role may execute it.
--
-- ONE statement on purpose (`supabase db query --file` rejects several);
-- fixtures are rolled back by a sentinel exception. Fixture emails: cde-*.

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000440001';
  u_agent  UUID := '00000000-0000-4000-8000-000000440002';
  u_peer   UUID := '00000000-0000-4000-8000-000000440003';
  u_other  UUID := '00000000-0000-4000-8000-000000440004';
  u_lead   UUID := '00000000-0000-4000-8000-000000440005';  -- leads the team of u_agent
  u_lead2  UUID := '00000000-0000-4000-8000-000000440006';  -- leads another team
  u_guest  UUID := '00000000-0000-4000-8000-000000440007';  -- a bank guest
  u_leaver UUID := '00000000-0000-4000-8000-000000440008';  -- left the first team, deactivated
  t_one    UUID;
  t_two    UUID;
  c_lv     UUID;
  cv_lv    UUID;
  k_lv     UUID;
  a_acct   UUID;
  a_other  UUID;
  c_own    UUID;
  cv_own   UUID;
  c_two    UUID;
  cv_two   UUID;
  k_open   UUID;
  k_closed UUID;
  today    DATE := current_date;
  r        TEXT;
  n        INT := 0;
  failed   TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ce_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  -- A chat document on the case, classified (bypassing the checker).
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ce_file(p_account uuid, p_contact uuid, p_conv uuid, p_case uuid, p_key text,
      p_version int, p_status text, p_expires date)
    RETURNS uuid LANGUAGE plpgsql AS $body$
    DECLARE m uuid; u text := 'https://x.invalid/cde-' || gen_random_uuid() || '.pdf'; d uuid; f uuid;
    BEGIN
      INSERT INTO messages (conversation_id, sender_type, content_type, media_url)
      VALUES (p_conv, 'customer', 'document', u) RETURNING id INTO m;
      PERFORM customer_documents_record(p_account, p_contact, 'chat', 'document', u, now(), p_conv, m, NULL,
                                        'application/pdf', 'doc.pdf', NULL);
      SELECT x.id INTO d FROM customer_documents x WHERE x.message_id = m;
      f := case_document_file_register(NULL, p_case, d);
      UPDATE case_document_files SET status = p_status, doc_key = p_key, version = p_version,
             renamed_name = p_key || '-' || p_version || '.pdf', classified_at = now(), expires_on = p_expires
       WHERE id = f;
      RETURN f;
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ce_list(p_actor uuid, p_account uuid, p_until date, p_limit int DEFAULT 50)
    RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce(string_agg(e.doc_key || '@' || (e.expires_on - current_date), ','
                                 ORDER BY e.expires_on, e.file_id), '')
        FROM case_documents_expiring(p_actor, p_account, p_until, p_limit) e
    $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'cde-owner@example.invalid'), (u_agent, 'cde-agent@example.invalid'),
    (u_peer, 'cde-peer@example.invalid'), (u_other, 'cde-other@example.invalid'),
    (u_lead, 'cde-lead@example.invalid'), (u_lead2, 'cde-lead2@example.invalid'),
    (u_guest, 'cde-guest@example.invalid'), (u_leaver, 'cde-leaver@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO a_other FROM profiles WHERE user_id = u_other;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_agent, u_peer, u_leaver);
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id IN (u_lead, u_lead2);
  UPDATE profiles SET account_id = a_acct, account_role = 'bank_guest', bank_code = 'RAK' WHERE user_id = u_guest;
  INSERT INTO teams (account_id, name, leader_user_id) VALUES (a_acct, 'cde-one', u_lead) RETURNING id INTO t_one;
  INSERT INTO teams (account_id, name, leader_user_id) VALUES (a_acct, 'cde-two', u_lead2) RETURNING id INTO t_two;
  INSERT INTO team_members (team_id, user_id, account_id) VALUES (t_one, u_agent, a_acct), (t_one, u_leaver, a_acct);
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500440001', 'CDE kite')
    RETURNING id INTO c_own;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a_acct, u_agent, c_own) RETURNING id INTO cv_own;
  -- One open case per customer and bank: the second case has its own.
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500440002', 'CDE two')
    RETURNING id INTO c_two;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a_acct, u_agent, c_two) RETURNING id INTO cv_two;
  INSERT INTO case_banks (account_id, code, name) VALUES (a_acct, 'RAK', 'RAKBANK') ON CONFLICT DO NOTHING;
  PERFORM desk_bank_code_set(u_owner, a_acct, 'RAK', 'RAK');
  SELECT x.case_id INTO k_open
    FROM desk_case_open(a_acct, 'CDE-1', 'Kite General Trading', 'RAK', 'Business account', c_own, u_agent,
                        NULL, now()) x;
  SELECT x.case_id INTO k_closed
    FROM desk_case_open(a_acct, 'CDE-2', 'Kite Two Trading', 'RAK', 'Business account', c_two, u_agent,
                        NULL, now()) x;
  -- A third customer's case belongs to somebody who then leaves the team
  -- and is deactivated (446: their leader keeps it).
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500440003', 'CDE leaver')
    RETURNING id INTO c_lv;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a_acct, u_agent, c_lv) RETURNING id INTO cv_lv;
  SELECT x.case_id INTO k_lv
    FROM desk_case_open(a_acct, 'CDE-3', 'Kite Leaver Trading', 'RAK', 'Business account', c_lv, u_agent,
                        NULL, now()) x;
  UPDATE cases SET agent_id = u_leaver WHERE id = k_lv;
  PERFORM pg_temp.ce_file(a_acct, c_lv, cv_lv, k_lv, 'moa', 1, 'passed', today + 20);
  DELETE FROM team_members WHERE team_id = t_one AND user_id = u_leaver;
  UPDATE profiles SET deactivated_at = now() WHERE user_id = u_leaver;
  -- On the open case: an expired passport, a licence due in 10 days, an
  -- Emirates ID due in 60, an old licence version due in 3 (superseded)
  -- and a failed MOA due in 4.
  PERFORM pg_temp.ce_file(a_acct, c_own, cv_own, k_open, 'passport', 1, 'passed', today - 5);
  PERFORM pg_temp.ce_file(a_acct, c_own, cv_own, k_open, 'trade_licence', 1, 'superseded', today + 3);
  PERFORM pg_temp.ce_file(a_acct, c_own, cv_own, k_open, 'trade_licence', 2, 'passed', today + 10);
  PERFORM pg_temp.ce_file(a_acct, c_own, cv_own, k_open, 'emirates_id', 1, 'passed', today + 60);
  PERFORM pg_temp.ce_file(a_acct, c_own, cv_own, k_open, 'moa', 1, 'failed', today + 4);
  -- A licence due in 2 days on a case that is then closed.
  PERFORM pg_temp.ce_file(a_acct, c_two, cv_two, k_closed, 'trade_licence', 1, 'passed', today + 2);
  UPDATE cases SET stage = 'Withdrawn', closed_at = now() WHERE id = k_closed;

  -- ---------- 1. what is listed, in what order ----------
  r := pg_temp.ce_list(u_owner, a_acct, today + 30);
  n := n + 1; failed := failed || pg_temp.ce_ok(r = 'passport@-5,trade_licence@10,moa@20',
    format('the owner did not read exactly the expired passport, the licence, then the leaver''s MOA (%s)', r));
  n := n + 1; failed := failed || pg_temp.ce_ok(pg_temp.ce_list(u_owner, a_acct, today + 60)
      = 'passport@-5,trade_licence@10,moa@20,emirates_id@60',
    'a wider window did not add the later expiry');
  n := n + 1; failed := failed || pg_temp.ce_ok(pg_temp.ce_list(u_owner, a_acct, today + 60, 1) = 'passport@-5',
    'the limit did not keep the most urgent');

  -- ---------- 2. who reads it ----------
  n := n + 1; failed := failed || pg_temp.ce_ok(pg_temp.ce_list(u_agent, a_acct, today + 30)
      = 'passport@-5,trade_licence@10',
    'the case''s agent did not read exactly their own cases'' documents');
  n := n + 1; failed := failed || pg_temp.ce_ok(pg_temp.ce_list(u_peer, a_acct, today + 30) = '',
    'an agent not on the case read its documents');
  n := n + 1; failed := failed || pg_temp.ce_ok(pg_temp.ce_list(u_other, a_acct, today + 30) = ''
      AND pg_temp.ce_list(u_other, a_other, today + 30) = '',
    'another workspace read the documents');
  n := n + 1; failed := failed || pg_temp.ce_ok(pg_temp.ce_list(NULL, a_acct, today + 30) = '',
    'a NULL actor read the documents');

  -- A team leader: their team's, and a leaver's case after the leaver went
  -- (446); not another team's leader, not a bank guest.
  n := n + 1; failed := failed || pg_temp.ce_ok(pg_temp.ce_list(u_lead, a_acct, today + 30) = r,
    format('the team leader did not read the team''s documents and the leaver''s (%s)',
           pg_temp.ce_list(u_lead, a_acct, today + 30)));
  n := n + 1; failed := failed || pg_temp.ce_ok(pg_temp.ce_list(u_lead, a_acct, today + 30) LIKE '%moa@20%',
    'the team leader lost the case of somebody who left their team');
  n := n + 1; failed := failed || pg_temp.ce_ok(pg_temp.ce_list(u_lead2, a_acct, today + 30) = '',
    'the leader of another team read the documents');
  n := n + 1; failed := failed || pg_temp.ce_ok(pg_temp.ce_list(u_guest, a_acct, today + 30) = ''
      AND pg_temp.ce_list(u_guest, NULL, today + 30) = '',
    'a bank guest read the documents');

  -- ---------- 2b. the customer's name, as the Cases card shows it ----------
  r := (SELECT string_agg(e.doc_key || '=' || coalesce(e.customer_name, '-'), ',' ORDER BY e.expires_on, e.file_id)
          FROM case_documents_expiring(u_owner, a_acct, today + 30, 50) e);
  n := n + 1; failed := failed || pg_temp.ce_ok(r = (
      SELECT string_agg(e.doc_key || '=' || coalesce(i.contact_name, '-'), ',' ORDER BY e.expires_on, e.file_id)
        FROM case_documents_expiring(u_owner, a_acct, today + 30, 50) e
        JOIN case_inbox(u_owner, a_acct, '{}'::jsonb, now(), 50, NULL) i ON i.case_id = e.case_id)
    AND r LIKE 'passport=%' AND r NOT LIKE '%=-%',
    format('the customer name is not the one case_inbox shows (%s)', r));

  -- ---------- 3. grants ----------
  n := n + 1; failed := failed || pg_temp.ce_ok(
    NOT has_function_privilege('anon', 'public.case_documents_expiring(uuid, uuid, date, integer)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.case_documents_expiring(uuid, uuid, date, integer)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.case_documents_expiring(uuid, uuid, date, integer)', 'EXECUTE')
    AND (SELECT p.prosecdef AND p.proconfig @> ARRAY['search_path=""'] FROM pg_proc p
          WHERE p.oid = 'public.case_documents_expiring(uuid, uuid, date, integer)'::regprocedure),
    'grants');

  RAISE EXCEPTION 'CDE_ROLLBACK';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'CDE_ROLLBACK' THEN RAISE; END IF;
  END;

  IF n <> 13 THEN RAISE EXCEPTION 'verify-case-documents-expiring: only % checks ran', n; END IF;
  failed := array_remove(failed, NULL);
  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-case-documents-expiring failed: %', array_to_string(failed, '; ');
  END IF;
  RAISE NOTICE 'verify-case-documents-expiring: % checks passed', n;
END $verify$;
