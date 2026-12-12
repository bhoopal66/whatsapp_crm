-- Regression suite for 423's refusal scan, private.case_funded_refusals.
--
-- 423 is applied by hand in autocommit, so a refusal has to stop it
-- before its first change (130's pattern). The scan is one function that
-- lists every refusal as 'HINT_CODE: message': cases closed at Approved
-- without the outcome Approved (LEGACY_APPROVAL_OUTCOME), open cases at
-- a custom Funded / Unfunded stage (FUNDED_STAGE_IN_USE), bank lists
-- whose Funded / Unfunded are misspelled, doubled or not right after
-- Approved (FUNDED_STAGES_CONFLICT), bank lists without Approved
-- (BANK_LIST_NO_APPROVED), a missing submission_groups.approved_at
-- (APPLY_422_FIRST), and a function 423 replaces, or public.cases, owned
-- by a role the applying role cannot act as (FUNCTION_OWNER; a production
-- copy stopped half-applied on that). Runs after the whole stack: the
-- baseline is empty, and each shape, made inside a rolled-back block,
-- gives its own code.
--
-- ONE statement on purpose: `supabase db query --file` sends the file
-- as a single prepared statement and rejects several. The CLI drops
-- NOTICE output, so failing assertions are named in the final
-- exception. Every fixture is rolled back: each shape inside a block
-- that ends by raising a sentinel, the whole run inside another. Every
-- row is read back in a statement after the call that wrote it.

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000423101';
  a_acct   UUID;
  w1       UUID;
  ct       UUID;
  g        UUID;
  k        UUID;
  v        TEXT[];
  v_owner  NAME;
  n        INT := 0;
  failed   TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.vf_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  -- The codes of a refusal list, in order.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.vf_codes(p text[])
    RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce(string_agg(split_part(x, ': ', 1), ',' ORDER BY o), '') FROM unnest(p) WITH ORDINALITY u(x, o)
    $body$
  $fn$;
  -- A stage list for a bank, stored without its (deferred) check.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.vf_list(p_account uuid, p_bank text, p_stages text[], p_step int)
    RETURNS void LANGUAGE sql AS $body$
      INSERT INTO public.case_bank_stages (account_id, bank_code, position, stage)
      SELECT p_account, p_bank, (x.o * p_step)::int, x.s FROM unnest(p_stages) WITH ORDINALITY x(s, o)
    $body$
  $fn$;

  -- ---------- 1. baseline ----------
  v := private.case_funded_refusals();
  n := n + 1; failed := failed || pg_temp.vf_ok(v = '{}'::text[],
    format('the applied stack is refused: %s', v));
  n := n + 1; failed := failed || pg_temp.vf_ok(
    NOT has_function_privilege('authenticated', 'private.case_funded_refusals(name)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'private.case_funded_refusals(name)', 'EXECUTE')
    AND NOT has_function_privilege('service_role', 'private.case_funded_refusals(name)', 'EXECUTE'),
    'a client role may run private.case_funded_refusals');

  -- ---------- fixture: own account, one case at Approved ----------
  INSERT INTO auth.users (id, email) VALUES (u_owner, 'vf423r-owner@example.invalid') ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'VF423R-A1', 'x', 'connected', true) RETURNING id INTO w1;
  INSERT INTO case_banks (account_id, code, name) VALUES (a_acct, 'ENBD', 'Emirates NBD'),
    (a_acct, 'VF423RL', 'Refusal list bank')
  ON CONFLICT DO NOTHING;
  INSERT INTO contacts (account_id, user_id, phone, name)
  VALUES (a_acct, u_owner, '971500423101', 'VF423R 1') RETURNING id INTO ct;
  g := (SELECT x.group_id FROM sg_open(a_acct, 'VF423R-1', ct, w1, 'case 1', NULL,
          jsonb_build_array(jsonb_build_object('user_id', u_owner, 'label', 'agent')), NULL) x);
  k := (SELECT x.case_id FROM case_open(g, 'ENBD', NULL, 'Card', NULL, NULL) x);
  PERFORM case_apply_submission_status(g, 'APPROVED');
  IF NOT EXISTS (SELECT 1 FROM cases WHERE id = k AND stage = 'Approved' AND outcome IS NULL AND closed_at IS NULL) THEN
    RAISE EXCEPTION 'fixture: the case is not open at Approved';
  END IF;
  v := private.case_funded_refusals();
  n := n + 1; failed := failed || pg_temp.vf_ok(v = '{}'::text[],
    format('an open case at Approved is refused: %s', v));

  -- ---------- 2. each shape, rolled back ----------
  -- A case closed at Approved with no outcome (the CHECK 423 adds forbids it).
  BEGIN
    ALTER TABLE public.cases DROP CONSTRAINT cases_closed_when_final;
    UPDATE public.cases SET closed_at = now() WHERE id = k;
    v := private.case_funded_refusals();
    RAISE EXCEPTION USING ERRCODE = 'ZT4R1', MESSAGE = 'shape rollback';
  EXCEPTION WHEN SQLSTATE 'ZT4R1' THEN NULL;
  END;
  n := n + 1; failed := failed || pg_temp.vf_ok(pg_temp.vf_codes(v) = 'LEGACY_APPROVAL_OUTCOME'
      AND v[1] LIKE format('LEGACY_APPROVAL_OUTCOME: case %s is closed at Approved without the outcome Approved;%%', k),
    format('a closed Approved case without the outcome is not refused LEGACY_APPROVAL_OUTCOME: %s', v));

  -- An open case at Funded (a custom stage before 423).
  BEGIN
    ALTER TABLE public.cases DROP CONSTRAINT cases_closed_when_final;
    UPDATE public.cases SET stage = 'Funded' WHERE id = k;
    v := private.case_funded_refusals();
    RAISE EXCEPTION USING ERRCODE = 'ZT4R1', MESSAGE = 'shape rollback';
  EXCEPTION WHEN SQLSTATE 'ZT4R1' THEN NULL;
  END;
  n := n + 1; failed := failed || pg_temp.vf_ok(pg_temp.vf_codes(v) = 'FUNDED_STAGE_IN_USE'
      AND v[1] LIKE format('FUNDED_STAGE_IN_USE: open case %s is at a custom stage Funded%%', k),
    format('an open case at Funded is not refused FUNDED_STAGE_IN_USE: %s', v));

  -- Bank lists: misspelled, elsewhere, first after Review, no Approved.
  BEGIN
    PERFORM pg_temp.vf_list(a_acct, 'VF423RL', ARRAY['Interested', 'Data collection', 'Review', 'Submitted',
      'Approved', 'funded', 'Declined', 'Withdrawn', 'Closed'], 1);
    v := private.case_funded_refusals();
    RAISE EXCEPTION USING ERRCODE = 'ZT4R1', MESSAGE = 'shape rollback';
  EXCEPTION WHEN SQLSTATE 'ZT4R1' THEN NULL;
  END;
  n := n + 1; failed := failed || pg_temp.vf_ok(pg_temp.vf_codes(v) = 'FUNDED_STAGES_CONFLICT'
      AND v[1] LIKE '%bank VF423RL of account % already has a stage named like Funded/Unfunded%',
    format('a list with "funded" is not refused FUNDED_STAGES_CONFLICT: %s', v));

  -- Funded and Unfunded elsewhere are refused only before 423's first run,
  -- while case_bank_stages_check is an older body (seen here by a stand-in
  -- that does not name Unfunded, as 130's): after it, an admin may move
  -- them past Approved, and a re-run must not refuse that.
  BEGIN
    PERFORM pg_temp.vf_list(a_acct, 'VF423RL', ARRAY['Interested', 'Data collection', 'Review', 'Submitted',
      'Approved', 'Declined', 'Funded', 'Unfunded', 'Withdrawn', 'Closed'], 1);
    CREATE OR REPLACE FUNCTION public.case_bank_stages_check() RETURNS trigger
      LANGUAGE plpgsql AS $stub$ BEGIN RETURN NULL; END $stub$;
    v := private.case_funded_refusals();
    RAISE EXCEPTION USING ERRCODE = 'ZT4R1', MESSAGE = 'shape rollback';
  EXCEPTION WHEN SQLSTATE 'ZT4R1' THEN NULL;
  END;
  n := n + 1; failed := failed || pg_temp.vf_ok(pg_temp.vf_codes(v) = 'FUNDED_STAGES_CONFLICT'
      AND v[1] LIKE '%bank VF423RL of account % has Funded and Unfunded but not right after Approved%',
    format('before the first run, a list with Funded, Unfunded after Declined is not refused FUNDED_STAGES_CONFLICT: %s', v));

  BEGIN
    PERFORM pg_temp.vf_list(a_acct, 'VF423RL', ARRAY['Interested', 'Data collection', 'Review', 'Submitted',
      'Approved', 'Declined', 'Funded', 'Unfunded', 'Withdrawn', 'Closed'], 1);
    v := private.case_funded_refusals();
    RAISE EXCEPTION USING ERRCODE = 'ZT4R1', MESSAGE = 'shape rollback';
  EXCEPTION WHEN SQLSTATE 'ZT4R1' THEN NULL;
  END;
  n := n + 1; failed := failed || pg_temp.vf_ok(v = '{}'::text[],
    format('on a re-run, a list an admin reordered (Funded, Unfunded after Declined) is refused: %s', v));

  BEGIN
    PERFORM pg_temp.vf_list(a_acct, 'VF423RL', ARRAY['Interested', 'Data collection', 'Review', 'Funded', 'Unfunded',
      'Submitted', 'Approved', 'Declined', 'Withdrawn', 'Closed'], 1);
    CREATE OR REPLACE FUNCTION public.case_bank_stages_check() RETURNS trigger
      LANGUAGE plpgsql AS $stub$ BEGIN RETURN NULL; END $stub$;
    v := private.case_funded_refusals();
    RAISE EXCEPTION USING ERRCODE = 'ZT4R1', MESSAGE = 'shape rollback';
  EXCEPTION WHEN SQLSTATE 'ZT4R1' THEN NULL;
  END;
  n := n + 1; failed := failed || pg_temp.vf_ok(pg_temp.vf_codes(v) = 'FUNDED_STAGES_CONFLICT',
    format('a list with Funded first after Review is not refused FUNDED_STAGES_CONFLICT: %s', v));

  BEGIN
    PERFORM pg_temp.vf_list(a_acct, 'VF423RL', ARRAY['Interested', 'Data collection', 'Review', 'Submitted',
      'Declined', 'Withdrawn', 'Closed'], 1);
    v := private.case_funded_refusals();
    RAISE EXCEPTION USING ERRCODE = 'ZT4R1', MESSAGE = 'shape rollback';
  EXCEPTION WHEN SQLSTATE 'ZT4R1' THEN NULL;
  END;
  n := n + 1; failed := failed || pg_temp.vf_ok(pg_temp.vf_codes(v) = 'BANK_LIST_NO_APPROVED'
      AND v[1] LIKE '%bank VF423RL of account % has no stage Approved%',
    format('a list without Approved is not refused BANK_LIST_NO_APPROVED: %s', v));

  -- Right after Approved in order, positions with gaps: not refused; nor
  -- a list without Funded/Unfunded yet (the data step adds them).
  BEGIN
    PERFORM pg_temp.vf_list(a_acct, 'VF423RL', ARRAY['Interested', 'Data collection', 'Review', 'Submitted',
      'Approved', 'Funded', 'Unfunded', 'Declined', 'Withdrawn', 'Closed'], 10);
    INSERT INTO case_banks (account_id, code, name) VALUES (a_acct, 'VF423RO', 'Old list bank');
    PERFORM pg_temp.vf_list(a_acct, 'VF423RO', ARRAY['Interested', 'Data collection', 'Review', 'Submitted',
      'Approved', 'Declined', 'Withdrawn', 'Closed'], 1);
    v := private.case_funded_refusals();
    RAISE EXCEPTION USING ERRCODE = 'ZT4R1', MESSAGE = 'shape rollback';
  EXCEPTION WHEN SQLSTATE 'ZT4R1' THEN NULL;
  END;
  n := n + 1; failed := failed || pg_temp.vf_ok(v = '{}'::text[],
    format('a well-placed list with gaps, or an old list, is refused: %s', v));

  -- 422 missing.
  BEGIN
    ALTER TABLE public.submission_groups DROP COLUMN approved_at CASCADE;
    v := private.case_funded_refusals();
    RAISE EXCEPTION USING ERRCODE = 'ZT4R1', MESSAGE = 'shape rollback';
  EXCEPTION WHEN SQLSTATE 'ZT4R1' THEN NULL;
  END;
  n := n + 1; failed := failed || pg_temp.vf_ok(pg_temp.vf_codes(v) = 'APPLY_422_FIRST',
    format('a missing submission_groups.approved_at is not refused APPLY_422_FIRST: %s', v));

  -- Owners: a role that owns nothing and belongs to no one is refused
  -- for every replaced function and the table; the real owner is not.
  BEGIN
    CREATE ROLE vf423_not_owner NOLOGIN;
    v := private.case_funded_refusals('vf423_not_owner');
    RAISE EXCEPTION USING ERRCODE = 'ZT4R1', MESSAGE = 'shape rollback';
  EXCEPTION WHEN SQLSTATE 'ZT4R1' THEN NULL;
  END;
  n := n + 1; failed := failed || pg_temp.vf_ok(
    pg_temp.vf_codes(v) ~ '^(FUNCTION_OWNER,)*FUNCTION_OWNER$'
    AND EXISTS (SELECT 1 FROM unnest(v) x WHERE x LIKE 'FUNCTION_OWNER: function public.case_set_stage(uuid,uuid,text,text,boolean) is owned by %'
                  AND x LIKE '%: ALTER FUNCTION public.case_set_stage(uuid,uuid,text,text,boolean) OWNER TO vf423_not_owner; then re-run 423')
    AND EXISTS (SELECT 1 FROM unnest(v) x WHERE x LIKE 'FUNCTION_OWNER: function public.case_final_stage_for_status(text) is owned by %')
    AND EXISTS (SELECT 1 FROM unnest(v) x WHERE x LIKE 'FUNCTION_OWNER: table public.cases is owned by %'
                  AND x LIKE '%: ALTER TABLE public.cases OWNER TO vf423_not_owner; then re-run 423'),
    format('a role that owns nothing is not refused FUNCTION_OWNER for case_set_stage, case_final_stage_for_status and cases: %s', v));

  SELECT pg_get_userbyid(p.proowner) INTO v_owner FROM pg_proc p
   WHERE p.oid = 'public.case_set_stage(uuid,uuid,text,text,boolean)'::regprocedure;
  v := private.case_funded_refusals(v_owner);
  n := n + 1; failed := failed || pg_temp.vf_ok(NOT EXISTS (SELECT 1 FROM unnest(v) x WHERE x LIKE 'FUNCTION_OWNER:%'),
    format('the owner of case_set_stage (%s) is refused FUNCTION_OWNER: %s', v_owner, v));

  -- Undo every fixture; `failed` and `n` survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZT4R0', MESSAGE = 'verify-case-funded-refusals rollback';
  EXCEPTION WHEN SQLSTATE 'ZT4R0' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'case funded refusals verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'case funded refusals verification passed (% checks)', n;
END
$verify$;
