-- Behavioural regression suite for the suggestion agreement figure
-- (migration 341).
--
-- A suggestion is recorded only for an open tray item the actor may
-- sort, and only for one of its candidates. The outcome is read from the
-- tray item itself, for the person who sorted it: same case, different
-- case, new case (opened after the suggestion was shown), rejected
-- (dismissed). A decided record is never changed by a later one. The
-- weekly figure is owners and admins only. Closed to API roles. Without
-- 341 the first call fails and so does this file.
--
-- ONE statement on purpose: `supabase db query --file` sends the file as
-- a single prepared statement and rejects several. Fixtures are rolled
-- back by a sentinel exception; failures are named in the final one.

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000341001';
  u_lead  UUID := '00000000-0000-4000-8000-000000341002';
  u_agent UUID := '00000000-0000-4000-8000-000000341003';
  a_acct  UUID;
  c_own   UUID;
  cv_own  UUID;
  k_r     UUID;
  k_e     UUID;
  k_new   UUID;
  m       UUID;
  d       UUID;
  t1      UUID;
  t2      UUID;
  t3      UUID;
  t4      UUID;
  ts      UUID[];
  i       INT;
  b       BOOLEAN;
  j       JSONB;
  v       TEXT;
  n       INT := 0;
  failed  TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ag_try(p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text; h text;
    BEGIN
      EXECUTE p_sql INTO v;
      RETURN coalesce(v, 'ok');
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS h = PG_EXCEPTION_HINT;
      RETURN 'ERROR ' || SQLSTATE || ' ' || coalesce(nullif(h, ''), '-') || ': ' || SQLERRM;
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ag_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ag_as(p_role text, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text;
    BEGIN
      BEGIN
        EXECUTE format('SET LOCAL ROLE %I', p_role);
        EXECUTE p_sql INTO v;
        RESET ROLE;
        RETURN coalesce(v, 'ok');
      EXCEPTION WHEN OTHERS THEN
        RESET ROLE;
        RETURN 'ERROR ' || SQLSTATE;
      END;
    END $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'ag341-owner@example.invalid'), (u_lead, 'ag341-lead@example.invalid'),
    (u_agent, 'ag341-agent@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id = u_lead;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id = u_agent;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500341001', 'AG kite')
    RETURNING id INTO c_own;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a_acct, u_agent, c_own) RETURNING id INTO cv_own;
  INSERT INTO case_banks (account_id, code, name) VALUES
    (a_acct, 'RAK', 'RAKBANK'), (a_acct, 'ENBD', 'Emirates NBD'), (a_acct, 'ADCB', 'ADCB')
  ON CONFLICT DO NOTHING;
  PERFORM desk_bank_code_set(u_owner, a_acct, 'RAK', 'RAK');
  PERFORM desk_bank_code_set(u_owner, a_acct, 'ENBD', 'ENB');
  PERFORM desk_bank_code_set(u_owner, a_acct, 'ADCB', 'ADC');
  SELECT x.case_id INTO k_r
    FROM desk_case_open(a_acct, 'AG-1', 'Kite General Trading', 'RAK', 'Business account', c_own, u_agent, NULL, now()) x;
  SELECT x.case_id INTO k_e
    FROM desk_case_open(a_acct, 'AG-1', NULL, 'ENBD', 'Business account', c_own, u_agent, NULL, now()) x;
  PERFORM desk_settings_set(u_owner, a_acct, true, '{}', 120);
  FOR i IN 1..4 LOOP
    INSERT INTO messages (conversation_id, sender_type, content_type, media_url, content_text)
    VALUES (cv_own, 'customer', 'document', format('https://x.invalid/ag%s.pdf', i), 'a document') RETURNING id INTO m;
    PERFORM customer_documents_record(a_acct, c_own, 'chat', 'document', format('https://x.invalid/ag%s.pdf', i),
                                      now(), cv_own, m, NULL, 'application/pdf', format('ag%s.pdf', i), 'a document');
    SELECT x.id INTO d FROM customer_documents x WHERE x.message_id = m;
    PERFORM desk_route_customer_document(a_acct, d, NULL, now());
  END LOOP;
  SELECT array_agg(y.id ORDER BY y.received_at, y.id) INTO ts FROM desk_tray y WHERE y.account_id = a_acct;
  t1 := ts[1]; t2 := ts[2]; t3 := ts[3]; t4 := ts[4];
  n := n + 1; failed := failed || pg_temp.ag_ok(t4 IS NOT NULL, 'the fixture did not put four documents in the tray');

  -- ---------- 1. what may be recorded ----------
  b := desk_suggestion_shown(u_agent, a_acct, t1, k_r, now());
  n := n + 1; failed := failed || pg_temp.ag_ok(b IS FALSE, 'someone who may not sort the item recorded a suggestion');
  b := desk_suggestion_shown(u_owner, a_acct, t1, gen_random_uuid(), now());
  n := n + 1; failed := failed || pg_temp.ag_ok(b IS FALSE, 'a case that is not a candidate was recorded');
  n := n + 1; failed := failed || pg_temp.ag_ok(NOT EXISTS (SELECT 1 FROM desk_suggestion_outcomes o WHERE o.tray_id = t1),
    'a refused suggestion left a row');
  b := desk_suggestion_shown(u_owner, a_acct, t1, k_r, now());
  n := n + 1; failed := failed || pg_temp.ag_ok(b IS TRUE, 'a sorter''s suggestion was not recorded');
  n := n + 1; failed := failed || pg_temp.ag_ok(EXISTS (SELECT 1 FROM desk_suggestion_outcomes o
    WHERE o.tray_id = t1 AND o.suggested_case_id = k_r AND o.shown_by = u_owner AND o.outcome IS NULL),
    'the recorded suggestion does not read back');
  v := desk_suggestion_outcome(u_owner, a_acct, t1, now());
  n := n + 1; failed := failed || pg_temp.ag_ok(v IS NULL, 'an open item was given an outcome');

  -- ---------- 2. outcomes, read from the tray ----------
  PERFORM desk_tray_file(u_owner, a_acct, t1, k_e, NULL, now());
  v := desk_suggestion_outcome(u_agent, a_acct, t1, now());
  n := n + 1; failed := failed || pg_temp.ag_ok(v IS NULL, 'someone who did not sort the item set its outcome');
  v := desk_suggestion_outcome(u_owner, a_acct, t1, now());
  n := n + 1; failed := failed || pg_temp.ag_ok(EXISTS (SELECT 1 FROM desk_suggestion_outcomes o
    WHERE o.tray_id = t1 AND o.outcome = 'different_case' AND o.filed_case_id = k_e AND o.decided_by = u_owner),
    format('filing another candidate was not a different case (%s)', v));

  PERFORM desk_suggestion_shown(u_owner, a_acct, t2, k_r, now());
  PERFORM desk_tray_file(u_owner, a_acct, t2, k_r, NULL, now());
  PERFORM desk_suggestion_outcome(u_owner, a_acct, t2, now());
  n := n + 1; failed := failed || pg_temp.ag_ok(EXISTS (SELECT 1 FROM desk_suggestion_outcomes o
    WHERE o.tray_id = t2 AND o.outcome = 'same_case' AND o.filed_case_id = k_r),
    'filing the suggested case was not the same case');

  -- Shown an hour ago; the case it is filed on was opened since.
  PERFORM desk_suggestion_shown(u_owner, a_acct, t3, k_r, now() - interval '1 hour');
  SELECT x.case_id INTO k_new
    FROM desk_case_open(a_acct, 'AG-1', NULL, 'ADCB', 'Business account', c_own, u_agent, NULL, now()) x;
  -- Asked for again after the case was opened: still judged against the
  -- first time it was shown.
  PERFORM desk_suggestion_shown(u_owner, a_acct, t3, k_r, now());
  PERFORM desk_tray_file(u_owner, a_acct, t3, k_new, NULL, now());
  PERFORM desk_suggestion_outcome(u_owner, a_acct, t3, now());
  n := n + 1; failed := failed || pg_temp.ag_ok(EXISTS (SELECT 1 FROM desk_suggestion_outcomes o
    WHERE o.tray_id = t3 AND o.outcome = 'new_case' AND o.filed_case_id = k_new),
    'filing a case opened after the suggestion was not a new case');

  PERFORM desk_suggestion_shown(u_owner, a_acct, t4, k_e, now());
  PERFORM desk_tray_dismiss(u_owner, a_acct, t4, 'not a case document');
  PERFORM desk_suggestion_outcome(u_owner, a_acct, t4, now());
  n := n + 1; failed := failed || pg_temp.ag_ok(EXISTS (SELECT 1 FROM desk_suggestion_outcomes o
    WHERE o.tray_id = t4 AND o.outcome = 'rejected' AND o.filed_case_id IS NULL),
    'dismissing the item was not rejected');

  -- A decided record is never changed afterwards.
  b := desk_suggestion_shown(u_owner, a_acct, t4, k_r, now());
  v := desk_suggestion_outcome(u_owner, a_acct, t4, now());
  n := n + 1; failed := failed || pg_temp.ag_ok(b IS FALSE AND v IS NULL, 'a sorted item accepted another record');
  n := n + 1; failed := failed || pg_temp.ag_ok(EXISTS (SELECT 1 FROM desk_suggestion_outcomes o
    WHERE o.tray_id = t4 AND o.suggested_case_id = k_e AND o.outcome = 'rejected'),
    'a decided record was changed');

  -- ---------- 3. the weekly figure ----------
  j := desk_suggestion_agreement(u_owner, a_acct, now());
  n := n + 1; failed := failed || pg_temp.ag_ok((j->>'shown')::int = 4 AND (j->>'same_case')::int = 1
    AND (j->>'different_case')::int = 1 AND (j->>'new_case')::int = 1 AND (j->>'rejected')::int = 1,
    format('the weekly counts are wrong (%s)', j));
  j := desk_suggestion_agreement(u_owner, a_acct, now() + interval '8 days');
  n := n + 1; failed := failed || pg_temp.ag_ok((j->>'shown')::int = 0 AND (j->>'same_case')::int = 0,
    format('the weekly counts reach back more than 7 days (%s)', j));
  n := n + 1; failed := failed || pg_temp.ag_ok(pg_temp.ag_try(format(
    'SELECT desk_suggestion_agreement(%L, %L)::text', u_lead, a_acct)) LIKE 'ERROR % NOT_ALLOWED:%',
    'a team leader read the agreement figure');
  n := n + 1; failed := failed || pg_temp.ag_ok(pg_temp.ag_try(format(
    'SELECT desk_suggestion_agreement(%L, %L)::text', u_agent, a_acct)) LIKE 'ERROR % NOT_ALLOWED:%',
    'an agent read the agreement figure');

  -- ---------- 4. closed to API roles ----------
  n := n + 1; failed := failed || pg_temp.ag_ok(pg_temp.ag_as('authenticated', format(
    'SELECT desk_suggestion_shown(%L, %L, %L, %L)::text', u_owner, a_acct, t1, k_r)) LIKE 'ERROR 42501',
    'authenticated called desk_suggestion_shown');
  n := n + 1; failed := failed || pg_temp.ag_ok(pg_temp.ag_as('authenticated', format(
    'SELECT desk_suggestion_agreement(%L, %L)::text', u_owner, a_acct)) LIKE 'ERROR 42501',
    'authenticated called desk_suggestion_agreement');
  n := n + 1; failed := failed || pg_temp.ag_ok(pg_temp.ag_as('authenticated',
    'SELECT count(*)::text FROM desk_suggestion_outcomes') LIKE 'ERROR 42501',
    'authenticated read desk_suggestion_outcomes');

  RAISE EXCEPTION USING ERRCODE = 'ZT341', MESSAGE = 'verify-desk-suggestion-agreement rollback';
  EXCEPTION WHEN SQLSTATE 'ZT341' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'desk suggestion agreement verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'desk suggestion agreement verification passed (% checks)', n;
END
$verify$;
