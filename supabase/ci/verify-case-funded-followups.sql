-- Behavioural regression suite for migration 424: the SQL that still
-- treated Approved as closing after 423. The status map refuses a status
-- 423 closes on, a closing target and Approved (never a target); a rule's
-- advance into a closing stage is FINAL_STAGE (never the raw
-- cases_closed_when_final 23514) and an open Approved case is not
-- refused as closed; File ready refuses Funded; an Unfunded close from
-- Compass drops an outcome reason; a macro may set Unfunded; CSAT asks
-- once across Approved -> Funded; the status map overview offers and lists
-- no status that closes a case; File ready never moves into Funded even
-- from a forced setting. One statement, rolled back by a
-- sentinel (as verify-case-funded-unfunded.sql); every row is read back
-- in a statement after the call that wrote it.

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000424001';
  u_agent  UUID := '00000000-0000-4000-8000-000000424002';
  a_acct   UUID;
  w1       UUID;
  ct       UUID;
  g        UUID[] := '{}';
  k        UUID[] := '{}';
  j        JSONB;
  st       TEXT;
  i        INT;
  n        INT := 0;
  failed   TEXT[] := '{}';
  mv       BOOLEAN;
  fid      UUID;
  seq      INT;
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

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'vf424-owner@example.invalid'), (u_agent, 'vf424-agent@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id = u_agent;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'VF424-A1', 'x', 'connected', true) RETURNING id INTO w1;
  INSERT INTO case_banks (account_id, code, name) VALUES (a_acct, 'ENBD', 'Emirates NBD'), (a_acct, 'VF424X', 'Funded early')
  ON CONFLICT DO NOTHING;
  -- Funded right after an open custom stage.
  INSERT INTO case_bank_stages (account_id, bank_code, position, stage)
  SELECT a_acct, 'VF424X', o, s FROM unnest(ARRAY['Interested', 'Data collection', 'Review', 'Submitted', 'Bank check',
    'Funded', 'Approved', 'Unfunded', 'Declined', 'Withdrawn', 'Closed']) WITH ORDINALITY x(s, o);
  SET CONSTRAINTS ALL IMMEDIATE;
  FOR i IN 1 .. 5 LOOP
    INSERT INTO contacts (account_id, user_id, phone, name)
    VALUES (a_acct, u_agent, '97150042400' || i, 'VF424 ' || i) RETURNING id INTO ct;
    g := g || (SELECT x.group_id FROM sg_open(a_acct, 'VF424-' || i, ct, w1, 'case ' || i, NULL,
                 jsonb_build_array(jsonb_build_object('user_id', u_agent, 'label', 'agent')), NULL) x);
    k := k || (SELECT x.case_id FROM case_open(g[i], CASE WHEN i = 2 THEN 'VF424X' ELSE 'ENBD' END, NULL, 'Card', NULL, NULL) x);
  END LOOP;
  IF array_position(k, NULL) IS NOT NULL OR array_length(k, 1) IS DISTINCT FROM 5 THEN
    RAISE EXCEPTION 'fixture: five cases were not opened';
  END IF;

  -- ---------- 1. Status map (151) ----------
  n := n + 1; failed := failed || pg_temp.vf_ok(
    pg_temp.vf_try(format('SELECT case_status_map_set(%L, ''To Submit'', ''Funded'', ''admin'', NULL)', u_owner)) = 'ERROR 23514 STAGE_NOT_ALLOWED'
    AND pg_temp.vf_try(format('SELECT case_status_map_set(%L, ''To Submit'', ''Unfunded'', ''admin'', NULL)', u_owner)) = 'ERROR 23514 STAGE_NOT_ALLOWED',
    'a status was mapped to Funded or Unfunded');
  n := n + 1; failed := failed || pg_temp.vf_ok(
    pg_temp.vf_try(format('SELECT case_status_map_set(%L, ''Terminated'', ''Submitted'', ''admin'', NULL)', u_owner)) = 'ERROR 23514 STATUS_FINAL'
    AND pg_temp.vf_try(format('SELECT case_status_map_set(%L, ''funded'', ''Submitted'', ''admin'', NULL)', u_owner)) = 'ERROR 23514 STATUS_FINAL',
    'a status 423 closes on was mapped');
  st := pg_temp.vf_try(format('SELECT case_status_map_set(%L, ''Sanctioned'', ''Approved'', ''admin'', NULL)', u_owner));
  n := n + 1; failed := failed || pg_temp.vf_ok(st = 'ERROR 23514 STAGE_NOT_ALLOWED'
    AND NOT EXISTS (SELECT 1 FROM case_status_stage_map WHERE account_id = a_acct AND status_key = 'SANCTIONED')
    AND NOT ('Approved' = ANY (case_status_map_targets(a_acct))) AND NOT ('Funded' = ANY (case_status_map_targets(a_acct))),
    format('a status was mapped to Approved, or Approved was offered as a target (%s)', st));
  n := n + 1; failed := failed || pg_temp.vf_ok(
    pg_temp.vf_try(format('INSERT INTO case_status_stage_map (account_id, status_key, status_label, stage, source) VALUES (%L, ''X'', ''x'', ''Funded'', ''admin'')', a_acct))
      = 'ERROR 23514 case_status_stage_map_stage_not_final',
    'the map table took a closing stage');

  -- ---------- 2. Rule advance (214) ----------
  PERFORM case_set_stage(k[2], u_owner, 'Bank check');
  st := pg_temp.vf_try(format('SELECT case_rule_act_advance_stage(%L, now())', k[2]));
  n := n + 1; failed := failed || pg_temp.vf_ok(st = 'ERROR 23514 FINAL_STAGE'
    AND EXISTS (SELECT 1 FROM cases WHERE id = k[2] AND stage = 'Bank check' AND closed_at IS NULL),
    format('advancing into Funded after an open stage was not FINAL_STAGE (%s)', st));
  PERFORM case_set_stage(k[3], u_owner, 'Approved');
  st := pg_temp.vf_try(format('SELECT case_rule_act_advance_stage(%L, now())', k[3]));
  n := n + 1; failed := failed || pg_temp.vf_ok(st = 'ERROR 23514 FINAL_STAGE'
    AND EXISTS (SELECT 1 FROM cases WHERE id = k[3] AND stage = 'Approved' AND closed_at IS NULL),
    format('an open Approved case advanced into Funded (%s)', st));

  -- ---------- 3. File ready stages (181) ----------
  n := n + 1; failed := failed || pg_temp.vf_ok(
    pg_temp.vf_try(format('SELECT case_settings_set_files_ready_stages(%L, %L, ''Under review'', ''Funded'')', u_owner, a_acct)) = 'ERROR 23514 SETTING_INVALID'
    AND pg_temp.vf_try(format('SELECT case_settings_set_files_ready_stages(%L, %L, ''Submitted'', ''Under review'')', u_owner, a_acct)) = 'ok',
    'File ready took Funded, or refused two open stages');

  -- ---------- 4. Unfunded close with a reason (sync) ----------
  j := case_sync_from_submission(g[4], now(), '{"stage": "Unfunded", "outcome_code": "CREDIT_POLICY"}');
  n := n + 1; failed := failed || pg_temp.vf_ok((j ->> 'applied')::boolean AND j -> 'rejected' = '[]'::jsonb
    AND EXISTS (SELECT 1 FROM cases WHERE id = k[4] AND stage = 'Unfunded' AND outcome = 'Unfunded' AND closed_at IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM case_outcome_reasons WHERE case_id = k[4]),
    format('an Unfunded close with a reason did not close cleanly (%s)', j));
  j := case_sync_from_submission(g[5], now(), '{"stage": "Declined", "outcome_code": "CREDIT_POLICY"}');
  n := n + 1; failed := failed || pg_temp.vf_ok(j -> 'rejected' = '[]'::jsonb
    AND EXISTS (SELECT 1 FROM case_outcome_reasons WHERE case_id = k[5] AND reason_code = 'CREDIT_POLICY'),
    format('a Declined close lost its reason (%s)', j));

  -- ---------- 5. Macros (186) ----------
  n := n + 1; failed := failed || pg_temp.vf_ok(
    pg_temp.vf_try($q$SELECT case_macro_validate_actions('[{"kind": "set_stage", "stage": "Unfunded", "outcome": "Unfunded"}]')$q$) = 'ok'
    AND pg_temp.vf_try($q$SELECT case_macro_validate_actions('[{"kind": "set_stage", "stage": "X", "outcome": "Lost"}]')$q$) <> 'ok',
    'a macro could not set the outcome Unfunded, or took any outcome');

  -- ---------- 6. CSAT once across Approved -> Funded (246/281) ----------
  st := pg_temp.vf_try(format('SELECT case_csat_settings_set(%L, %L, true, true, true, ''case_csat_submitted'', ''case_csat_approved'', ''en'', 7, 9, 20, NULL)', u_owner, a_acct));
  PERFORM case_set_stage(k[1], u_owner, 'Approved');
  n := n + 1; failed := failed || pg_temp.vf_ok(st = 'ok'
    AND (SELECT count(*) FROM case_csat_requests WHERE case_id = k[1] AND trigger = 'approved') = 1,
    format('CSAT (%s) did not ask once on reaching Approved', st));
  st := pg_temp.vf_try(format('SELECT case_set_stage(%L, %L, ''Funded'', ''Approved'')', k[1], u_owner));
  n := n + 1; failed := failed || pg_temp.vf_ok(st = 'ok'
    AND (SELECT count(*) FROM case_csat_requests WHERE case_id = k[1]) = 1
    AND EXISTS (SELECT 1 FROM cases WHERE id = k[1] AND stage = 'Funded' AND closed_at IS NOT NULL),
    format('Approved -> Funded failed or asked CSAT twice (%s)', st));

  -- ---------- 7. CSAT: Unfunded is a loss (246/281, restated by 424) ----------
  -- k[1] closed at Funded (outcome Approved) in section 6, k[4] at Unfunded
  -- in section 4; both read back by the calls below, not by a write.
  n := n + 1; failed := failed || pg_temp.vf_ok(
    public.case_csat_trigger_for('Review', 'Unfunded', 'Unfunded') IS NULL
    AND public.case_csat_trigger_for('Under review', 'Funded', 'Approved') = 'approved',
    'a move into Unfunded queued a survey, or Funded did not ask the approved one');
  n := n + 1; failed := failed || pg_temp.vf_ok(
    EXISTS (SELECT 1 FROM cases WHERE id = k[1] AND stage = 'Funded' AND outcome = 'Approved')
    AND EXISTS (SELECT 1 FROM cases WHERE id = k[4] AND stage = 'Unfunded')
    AND public.case_csat_still_due(a_acct, k[4], 'submitted') IS FALSE
    AND public.case_csat_still_due(a_acct, k[1], 'submitted') IS TRUE,
    'a submitted survey was due for a case at Unfunded, or not due at Funded');
  n := n + 1; failed := failed || pg_temp.vf_ok(
    public.case_csat_still_due(a_acct, k[1], 'approved') IS TRUE
    AND public.case_csat_still_due(a_acct, k[4], 'approved') IS FALSE,
    'an approved survey was not due at Funded, or was due at Unfunded');

  -- ---------- 8. Status map overview (151, restated by 424) ----------
  -- An open case whose group holds TERMINATED (closes a case since 423) and
  -- one holding an ordinary unmapped status; a stored row for the now-final
  -- FUNDED and one for an ordinary status. Rows written first, read after.
  UPDATE submission_groups SET submission_status = 'TERMINATED' WHERE id = g[3];
  UPDATE submission_groups SET submission_status = 'Sanctioned' WHERE id = g[2];
  INSERT INTO case_status_stage_map (account_id, status_key, status_label, stage, source)
  VALUES (a_acct, 'FUNDED', 'Funded', 'Submitted', 'admin'), (a_acct, 'ON HOLD', 'On hold', 'Submitted', 'admin');
  j := case_status_map_overview(u_owner);
  n := n + 1; failed := failed || pg_temp.vf_ok(
    EXISTS (SELECT 1 FROM cases WHERE id = k[3] AND closed_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(j -> 'unmapped') e WHERE e ->> 'status_key' = 'TERMINATED')
    AND EXISTS (SELECT 1 FROM jsonb_array_elements(j -> 'unmapped') e WHERE e ->> 'status_key' = 'SANCTIONED'),
    format('the overview offered TERMINATED, or dropped an ordinary unmapped status (%s)', j -> 'unmapped'));
  n := n + 1; failed := failed || pg_temp.vf_ok(
    NOT EXISTS (SELECT 1 FROM jsonb_array_elements(j -> 'mapped') e WHERE e ->> 'status_key' = 'FUNDED')
    AND EXISTS (SELECT 1 FROM jsonb_array_elements(j -> 'mapped') e WHERE e ->> 'status_key' = 'ON HOLD'),
    format('the overview listed a stored row for a final status, or dropped an ordinary one (%s)', j -> 'mapped'));

  -- ---------- 9. File ready never moves into a closing stage (181, restated by 424) ----------
  -- k[2] (bank VF424X, open at Bank check) with every required document
  -- passed; the settings are forced to Funded by a direct UPDATE, past the setter.
  INSERT INTO case_doc_requirements (account_id, bank_code, product, doc_key, label, position)
  VALUES (a_acct, 'VF424X', 'Card', 'passport', 'Passport', 1);
  fid := case_document_file_register(u_agent, k[2], (SELECT x.document_id FROM customer_documents_record_internal(
    a_acct, (SELECT contact_id FROM cases WHERE id = k[2]), 'staff_upload', 'document', 'case-files',
    'v424/' || gen_random_uuid()::text || '.pdf', now(), 'application/pdf', 'scan.pdf', NULL, u_agent) x));
  SELECT x.classify_seq INTO seq FROM case_document_file_classify(u_agent, fid, 'passport') x;
  PERFORM case_document_file_check_result(fid, 'passport', seq,
    jsonb_build_array(jsonb_build_object('name', 'size', 'ok', true, 'detail', 'ok')), 1, NULL);
  UPDATE case_account_settings SET files_ready_move = true, files_ready_from_stage = 'Bank check',
    files_ready_to_stage = 'Funded' WHERE account_id = a_acct;
  BEGIN
    mv := case_files_ready_move(k[2]);
  EXCEPTION WHEN OTHERS THEN
    mv := NULL;
  END;
  n := n + 1; failed := failed || pg_temp.vf_ok(
    case_file_ready(k[2]) AND (SELECT files_ready_to_stage FROM case_files_settings(a_acct)) = 'Funded',
    'fixture: the case is not file ready, or the forced setting is not Funded');
  n := n + 1; failed := failed || pg_temp.vf_ok(mv IS FALSE
    AND EXISTS (SELECT 1 FROM cases WHERE id = k[2] AND stage = 'Bank check' AND closed_at IS NULL),
    format('File ready moved a case into Funded from a forced setting (%s)', mv));

  RAISE EXCEPTION USING ERRCODE = 'ZT424', MESSAGE = 'verify-case-funded-followups rollback';
  EXCEPTION WHEN SQLSTATE 'ZT424' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'case funded follow-ups verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'case funded follow-ups verification passed (% checks)', n;
END
$verify$;
