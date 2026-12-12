-- Behavioural regression suite for migration 426, the one-time step of
-- "groups wait for Funded/Unfunded" (2026-12-12). It calls the migration's
-- own functions, private.funded_fix_refusals / funded_fix_apply, scoped to
-- this file's workspace, on fixtures built the way the old code left them:
-- a group ended on Approved (access rows closed at the end, the case a
-- closed approval with its history and CSAT request), and ACTIVE groups at
-- Terminated. Each refusal has its own workspace (p_account scoping), so
-- the positive checks still run. 423's precondition and step B's
-- postcondition are pinned by replacing a 423 function inside a block that
-- is always rolled back. ONE statement; the fixtures are rolled back by a sentinel,
-- the results survive in plpgsql variables. Each write is read back in a
-- statement of its own (CLAUDE.md).

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000426001';
  u_agent  UUID := '00000000-0000-4000-8000-000000426002';
  u_gone   UUID := '00000000-0000-4000-8000-000000426003';
  u_arch   UUID := '00000000-0000-4000-8000-000000426011';
  u_open   UUID := '00000000-0000-4000-8000-000000426012';
  u_hist   UUID := '00000000-0000-4000-8000-000000426013';
  u_open2  UUID := '00000000-0000-4000-8000-000000426014';
  r_arch   JSONB;
  r_open   JSONB;
  r_hist   JSONB;
  r_open2  JSONB;
  gR1 UUID; gR2 UUID; gR3 UUID; gR4 UUID; kR2 UUID; kR3 UUID; kR4 UUID; hR2 INT; hR3 INT;
  endR2    timestamptz;
  res3     JSONB;
  msg      TEXT;
  a_acct   UUID;
  w1       UUID;
  ct       UUID;
  acc      JSONB;
  gA UUID; gB UUID; gN UUID; gC UUID; gF UUID; gT UUID; gT2 UUID;
  kA UUID; kT UUID;
  -- Group A's status time is LATER than its end: approved_at must still
  -- be the end (fix 3).
  t1       timestamptz := clock_timestamp() + interval '1 hour';
  endA     timestamptz;
  endB     timestamptz;
  h0       INT;
  q0       INT;
  res      JSONB;
  res2     JSONB;
  refused  TEXT[];
  st       TEXT;
  hint     TEXT;
  n        INT := 0;
  failed   TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.vfix_ok(p_ok boolean, p_msg text) RETURNS text LANGUAGE sql AS
    $body$ SELECT CASE WHEN p_ok IS TRUE THEN NULL ELSE p_msg END $body$
  $fn$;
  -- A group as the old code left an approval: ACTIVE at Approved, its case
  -- moved to Approved (history + CSAT) then closed as a legacy approval,
  -- the group ended (sg_end closes every access row at ended_at).
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.vfix_group(p_acct uuid, p_ref text, p_contact uuid, p_channel uuid, p_access jsonb,
                                       p_mode text, p_wa text, p_case boolean, p_status_at timestamptz)
    RETURNS uuid LANGUAGE plpgsql AS $body$
    DECLARE g uuid; k uuid;
    BEGIN
      g := (SELECT o.group_id FROM public.sg_open(p_acct, p_ref, p_contact, CASE WHEN p_mode = 'none' THEN NULL ELSE p_channel END, p_ref, NULL, p_access, NULL, p_mode) o);
      IF p_wa IS NOT NULL THEN
        PERFORM public.sg_attach_wa_group(g, p_wa, NULL, public.sg_claim_create(g, 60000));
      END IF;
      IF p_case THEN
        k := (SELECT x.case_id FROM public.case_open(g, 'ENBD', NULL, 'Card', NULL, NULL) x);
        PERFORM public.case_apply_submission_status(g, 'APPROVED');
        UPDATE public.cases SET outcome = 'Approved', closed_at = clock_timestamp() WHERE id = k;
      END IF;
      UPDATE public.submission_groups SET submission_status = 'Approved', submission_status_at = p_status_at WHERE id = g;
      -- Before 422 nothing stamped approved_at.
      UPDATE public.submission_groups SET approved_at = NULL WHERE id = g;
      RETURN g;
    END $body$
  $fn$;

  -- A workspace of its own for each refusal fixture.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.vfix_acct(p_user uuid, p_email text, p_tag text)
    RETURNS jsonb LANGUAGE plpgsql AS $body$
    DECLARE a uuid; w uuid; c uuid;
    BEGIN
      INSERT INTO auth.users (id, email) VALUES (p_user, p_email);
      SELECT account_id INTO a FROM public.profiles WHERE user_id = p_user;
      IF a IS NULL THEN RAISE EXCEPTION 'fixture: no account provisioned for %', p_email; END IF;
      INSERT INTO public.whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
      VALUES (p_user, a, 'whapi', 'VFIX-426-' || p_tag, 'x', 'connected', true) RETURNING id INTO w;
      INSERT INTO public.case_banks (account_id, code, name) VALUES (a, 'ENBD', 'Emirates NBD') ON CONFLICT DO NOTHING;
      INSERT INTO public.contacts (account_id, user_id, phone, name) VALUES (a, p_user, '9715004260' || p_tag, 'VFIX ' || p_tag)
        RETURNING id INTO c;
      RETURN jsonb_build_object('acct', a, 'w', w, 'ct', c);
    END $body$
  $fn$;
  -- 'ok', or the SQLSTATE and HINT apply raised with (its work rolled back).
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.vfix_apply_err(p_acct uuid) RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE st text; hn text;
    BEGIN
      PERFORM private.funded_fix_apply(p_acct);
      RETURN 'ok';
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS st = RETURNED_SQLSTATE, hn = PG_EXCEPTION_HINT;
      RETURN st || '/' || coalesce(hn, '');
    END $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'vfix-owner@example.invalid'),
    (u_agent, 'vfix-agent@example.invalid'),
    (u_gone,  'vfix-gone@example.invalid');
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  IF a_acct IS NULL THEN RAISE EXCEPTION 'fixture: no account provisioned'; END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_agent, u_gone);
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'VFIX-426', 'x', 'connected', true) RETURNING id INTO w1;
  INSERT INTO case_banks (account_id, code, name) VALUES (a_acct, 'ENBD', 'Emirates NBD') ON CONFLICT DO NOTHING;
  INSERT INTO case_csat_settings (account_id, enabled, ask_on_submitted, ask_on_approved) VALUES (a_acct, true, false, true)
    ON CONFLICT (account_id) DO UPDATE SET enabled = true, ask_on_submitted = false, ask_on_approved = true;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_owner, '971500426001', 'VFIX one')
    RETURNING id INTO ct;
  acc := jsonb_build_array(jsonb_build_object('user_id', u_agent, 'label', 'agent'),
                           jsonb_build_object('user_id', u_gone, 'label', 'agent'));

  gA := pg_temp.vfix_group(a_acct, 'VFIX-A', ct, w1, acc, 'group', '120363000000426001@g.us', true, t1);
  gB := pg_temp.vfix_group(a_acct, 'VFIX-B', ct, w1, acc, 'group', '120363000000426002@g.us', false, NULL);
  gN := pg_temp.vfix_group(a_acct, 'VFIX-N', ct, w1, acc, 'none', NULL, false, NULL);
  gC := pg_temp.vfix_group(a_acct, 'VFIX-C', ct, w1, acc, 'group', '120363000000426003@g.us', false, NULL);
  gF := pg_temp.vfix_group(a_acct, 'VFIX-F', ct, w1, acc, 'group', '120363000000426004@g.us', false, NULL);
  SELECT id INTO kA FROM cases WHERE group_id = gA;
  PERFORM sg_end(gA, 'FINAL_STATUS:APPROVED');
  PERFORM sg_end(gB, 'CASE_APPROVED');
  PERFORM sg_end(gN, 'FINAL_STATUS:APPROVED');
  PERFORM sg_end(gC, 'FINAL_STATUS:APPROVED');
  PERFORM sg_end(gF, 'FINAL_STATUS:APPROVED');
  PERFORM sg_mark_wa_closed(gC);
  UPDATE cases c SET group_ended_at = g.ended_at, group_end_claimed_at = g.ended_at
    FROM submission_groups g WHERE c.id = kA AND g.id = gA;
  -- After the end: one person is no longer staff.
  UPDATE profiles SET deactivated_at = now() WHERE user_id = u_gone;

  -- Terminated, still ACTIVE: one with an open case, one without.
  gT := (SELECT o.group_id FROM sg_open(a_acct, 'VFIX-T', ct, w1, 't', NULL, jsonb_build_array(acc -> 0), NULL, 'group') o);
  kT := (SELECT x.case_id FROM case_open(gT, 'ENBD', NULL, 'Card', NULL, NULL) x);
  UPDATE submission_groups SET submission_status = 'Terminated' WHERE id = gT;
  gT2 := (SELECT o.group_id FROM sg_open(a_acct, 'VFIX-T2', ct, w1, 't2', NULL, jsonb_build_array(acc -> 0), NULL, 'group') o);
  UPDATE submission_groups SET submission_status = 'TERMINATED' WHERE id = gT2;

  -- Refusal fixtures, each a candidate in its own workspace that only one
  -- refusal names: an archived workspace (no case); a closed approval with
  -- a stage-history row after the one into Approved; a case open again at
  -- Submitted. And one that is NOT refused, in a workspace of its own: an
  -- approved case open at Approved, as the old build leaves a group it
  -- ended on Compass's APPROVED after 423 (its group is reopened, the case
  -- left as it is).
  r_arch := pg_temp.vfix_acct(u_arch, 'vfix-arch@example.invalid', '11');
  r_open := pg_temp.vfix_acct(u_open, 'vfix-open@example.invalid', '12');
  r_hist := pg_temp.vfix_acct(u_hist, 'vfix-hist@example.invalid', '13');
  r_open2 := pg_temp.vfix_acct(u_open2, 'vfix-open2@example.invalid', '14');
  gR1 := pg_temp.vfix_group((r_arch->>'acct')::uuid, 'VFIX-R1', (r_arch->>'ct')::uuid, (r_arch->>'w')::uuid,
                            jsonb_build_array(jsonb_build_object('user_id', u_arch, 'label', 'agent')),
                            'group', '120363000000426011@g.us', false, NULL);
  gR2 := pg_temp.vfix_group((r_open->>'acct')::uuid, 'VFIX-R2', (r_open->>'ct')::uuid, (r_open->>'w')::uuid,
                            jsonb_build_array(jsonb_build_object('user_id', u_open, 'label', 'agent')),
                            'group', '120363000000426012@g.us', true, NULL);
  gR3 := pg_temp.vfix_group((r_hist->>'acct')::uuid, 'VFIX-R3', (r_hist->>'ct')::uuid, (r_hist->>'w')::uuid,
                            jsonb_build_array(jsonb_build_object('user_id', u_hist, 'label', 'agent')),
                            'group', '120363000000426013@g.us', true, NULL);
  gR4 := pg_temp.vfix_group((r_open2->>'acct')::uuid, 'VFIX-R4', (r_open2->>'ct')::uuid, (r_open2->>'w')::uuid,
                            jsonb_build_array(jsonb_build_object('user_id', u_open2, 'label', 'agent')),
                            'group', '120363000000426014@g.us', true, NULL);
  PERFORM sg_end(gR1, 'FINAL_STATUS:APPROVED');
  PERFORM sg_end(gR2, 'CASE_APPROVED');
  PERFORM sg_end(gR3, 'FINAL_STATUS:APPROVED');
  PERFORM sg_end(gR4, 'FINAL_STATUS:APPROVED');
  UPDATE accounts SET archived_at = now() WHERE id = (r_arch->>'acct')::uuid;
  SELECT id INTO kR2 FROM cases WHERE group_id = gR2;
  SELECT id INTO kR3 FROM cases WHERE group_id = gR3;
  SELECT id INTO kR4 FROM cases WHERE group_id = gR4;
  -- Open again at Approved (423's CHECK: an open Approved case has no outcome).
  UPDATE cases SET closed_at = NULL, outcome = NULL WHERE id = kR2;
  -- Open again at Submitted, with no history row for it: only the case
  -- refusal names it.
  UPDATE cases SET stage = 'Submitted', closed_at = NULL, outcome = NULL WHERE id = kR4;
  SELECT ended_at INTO endR2 FROM submission_groups WHERE id = gR2;
  SELECT count(*) INTO hR2 FROM case_stage_history WHERE case_id = kR2;
  INSERT INTO case_stage_history (case_id, account_id, from_stage, to_stage, outcome, actor_id, actor_role, changed_at)
  VALUES (kR3, (r_hist->>'acct')::uuid, 'Approved', 'Submitted', 'Approved', NULL, 'api', clock_timestamp());
  SELECT count(*) INTO hR3 FROM case_stage_history WHERE case_id = kR3;

  SELECT ended_at INTO endA FROM submission_groups WHERE id = gA;
  SELECT ended_at INTO endB FROM submission_groups WHERE id = gB;
  SELECT count(*) INTO h0 FROM case_stage_history WHERE case_id = kA;
  SELECT count(*) INTO q0 FROM case_csat_requests WHERE case_id = kA;
  IF (SELECT count(*) FROM submission_groups WHERE id IN (gA, gB, gN, gC, gF) AND status = 'ENDED') <> 5
     OR (SELECT wa_closed_at IS NULL FROM submission_groups WHERE id = gC)
     OR (SELECT count(*) FROM submission_group_access WHERE group_id = gA AND removed_at = endA) <> 2
     OR NOT EXISTS (SELECT 1 FROM cases WHERE id = kA AND stage = 'Approved' AND outcome = 'Approved' AND closed_at IS NOT NULL)
     OR h0 < 1 OR q0 <> 1 OR t1 <= endA
     OR (SELECT count(*) FROM submission_groups WHERE id IN (gR1, gR2, gR3, gR4) AND status = 'ENDED') <> 4
     OR NOT EXISTS (SELECT 1 FROM cases WHERE id = kR4 AND stage = 'Submitted' AND outcome IS NULL AND closed_at IS NULL)
     OR NOT EXISTS (SELECT 1 FROM cases WHERE id = kR2 AND stage = 'Approved' AND outcome IS NULL AND closed_at IS NULL)
     OR NOT EXISTS (SELECT 1 FROM cases WHERE id = kR3 AND stage = 'Approved' AND outcome = 'Approved' AND closed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'fixture: the old state was not built (history %, csat %)', h0, q0;
  END IF;

  -- ---------- 0. the functions ----------
  failed := failed || pg_temp.vfix_ok(
    NOT has_function_privilege('authenticated', 'private.funded_fix_apply(uuid)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'private.funded_fix_apply(uuid)', 'EXECUTE')
    AND NOT has_function_privilege('service_role', 'private.funded_fix_apply(uuid)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'private.funded_fix_refusals(uuid)', 'EXECUTE')
    AND NOT has_function_privilege('service_role', 'private.funded_fix_refusals(uuid)', 'EXECUTE'),
    'grants: a client role executes a 426 function'); n := n + 1;

  -- ---------- 1. a candidate now at FUNDED refuses the whole step ----------
  PERFORM sg_note_submission_status(gF, 'Funded');
  refused := private.funded_fix_refusals(a_acct);
  failed := failed || pg_temp.vfix_ok(cardinality(refused) = 1 AND refused[1] LIKE '%' || gF || '%is now final%',
    'refusal: the FUNDED candidate is not listed (' || coalesce(array_to_string(refused, '; '), 'none') || ')'); n := n + 1;
  BEGIN
    PERFORM private.funded_fix_apply(a_acct);
    st := 'ok';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS st = RETURNED_SQLSTATE, hint = PG_EXCEPTION_HINT;
  END;
  failed := failed || pg_temp.vfix_ok(st = '55000' AND hint = 'FUNDED_FIX_REFUSED',
    format('refusal: apply did not raise FUNDED_FIX_REFUSED (%s, %s)', st, hint)); n := n + 1;
  failed := failed || pg_temp.vfix_ok((SELECT count(*) FROM submission_groups
      WHERE id IN (gA, gB, gF) AND status = 'ENDED') = 3
    AND (SELECT status FROM submission_groups WHERE id = gT) = 'ACTIVE'
    AND (SELECT closed_at IS NOT NULL FROM cases WHERE id = kA),
    'refusal: a refused apply changed something'); n := n + 1;
  -- Out of the candidates once its WhatsApp group is closed.
  PERFORM sg_mark_wa_closed(gF);
  refused := private.funded_fix_refusals(a_acct);
  failed := failed || pg_temp.vfix_ok(cardinality(refused) = 0,
    'refusal: still refused once the FUNDED group is closed'); n := n + 1;

  -- ---------- 1b. one refusal per workspace: archived, history after, open at another stage ----------
  refused := private.funded_fix_refusals((r_arch->>'acct')::uuid);
  failed := failed || pg_temp.vfix_ok(cardinality(refused) = 1 AND refused[1] LIKE '%' || gR1 || '%is archived%',
    'refusal archived: the archived workspace''s group is not listed (' || coalesce(array_to_string(refused, '; '), 'none') || ')'); n := n + 1;
  refused := private.funded_fix_refusals((r_open2->>'acct')::uuid);
  failed := failed || pg_temp.vfix_ok(cardinality(refused) = 1
      AND refused[1] LIKE '%' || gR4 || '%is neither a closed approval nor open at Approved%',
    'refusal not-closed: the case open at Submitted is not listed (' || coalesce(array_to_string(refused, '; '), 'none') || ')'); n := n + 1;
  refused := private.funded_fix_refusals((r_open->>'acct')::uuid);
  failed := failed || pg_temp.vfix_ok(cardinality(refused) = 0,
    'open at Approved: a case open at Approved (the old build ended its group after 423) is refused ('
      || coalesce(array_to_string(refused, '; '), 'none') || ')'); n := n + 1;
  refused := private.funded_fix_refusals((r_hist->>'acct')::uuid);
  failed := failed || pg_temp.vfix_ok(cardinality(refused) = 1 AND refused[1] LIKE '%' || gR3 || '%or one after it%',
    'refusal history: the case with a history row after Approved is not listed (' || coalesce(array_to_string(refused, '; '), 'none') || ')'); n := n + 1;
  st := pg_temp.vfix_apply_err((r_arch->>'acct')::uuid);
  failed := failed || pg_temp.vfix_ok(st = '55000/FUNDED_FIX_REFUSED', 'refusal archived: apply did not raise FUNDED_FIX_REFUSED (' || st || ')'); n := n + 1;
  st := pg_temp.vfix_apply_err((r_open2->>'acct')::uuid);
  failed := failed || pg_temp.vfix_ok(st = '55000/FUNDED_FIX_REFUSED', 'refusal not-closed: apply did not raise FUNDED_FIX_REFUSED (' || st || ')'); n := n + 1;
  st := pg_temp.vfix_apply_err((r_hist->>'acct')::uuid);
  failed := failed || pg_temp.vfix_ok(st = '55000/FUNDED_FIX_REFUSED', 'refusal history: apply did not raise FUNDED_FIX_REFUSED (' || st || ')'); n := n + 1;
  failed := failed || pg_temp.vfix_ok((SELECT count(*) FROM submission_groups WHERE id IN (gR1, gR3, gR4)
      AND status = 'ENDED' AND ended_at IS NOT NULL AND approved_at IS NULL) = 3
    AND NOT EXISTS (SELECT 1 FROM submission_group_access WHERE group_id IN (gR1, gR3, gR4) AND removed_at IS NULL)
    AND EXISTS (SELECT 1 FROM cases WHERE id = kR4 AND stage = 'Submitted' AND outcome IS NULL AND closed_at IS NULL)
    AND EXISTS (SELECT 1 FROM cases WHERE id = kR3 AND outcome = 'Approved' AND closed_at IS NOT NULL)
    AND (SELECT count(*) FROM case_stage_history WHERE case_id = kR3) = hR3
    AND NOT EXISTS (SELECT 1 FROM case_notes WHERE case_id IN (kR3, kR4)),
    'refusal: an apply refused for an archived workspace, a case open at another stage or a later history row changed something'); n := n + 1;

  -- Open at Approved: the group is reopened (tagged from its end), the case
  -- is left as it is: no note, no history row, not counted.
  res3 := private.funded_fix_apply((r_open->>'acct')::uuid);
  failed := failed || pg_temp.vfix_ok((res3->>'reopened_groups')::int = 1 AND (res3->>'reopened_cases')::int = 0
      AND (res3->>'terminated_ended')::int = 0 AND (res3->>'terminated_cases_closed')::int = 0,
    'open at Approved: the counts are not 1 group, 0 cases (' || coalesce(res3::text, 'null') || ')'); n := n + 1;
  failed := failed || pg_temp.vfix_ok(EXISTS (SELECT 1 FROM submission_groups WHERE id = gR2 AND status = 'ACTIVE'
      AND ended_at IS NULL AND end_reason IS NULL AND approved_at = endR2)
    AND EXISTS (SELECT 1 FROM submission_group_access WHERE group_id = gR2 AND user_id = u_open AND removed_at IS NULL),
    'open at Approved: its group is not ACTIVE, tagged from its end, with its access back'); n := n + 1;
  failed := failed || pg_temp.vfix_ok(EXISTS (SELECT 1 FROM cases WHERE id = kR2 AND stage = 'Approved'
      AND outcome IS NULL AND closed_at IS NULL AND group_ended_at IS NULL)
    AND (SELECT count(*) FROM case_stage_history WHERE case_id = kR2) = hR2
    AND NOT EXISTS (SELECT 1 FROM case_notes WHERE case_id = kR2),
    'open at Approved: its case changed (stage, outcome, history or a note)'); n := n + 1;

  -- ---------- 1c. 423 first: a pre-423 status map refuses the step ----------
  BEGIN
    EXECUTE $fn$
      CREATE OR REPLACE FUNCTION public.case_final_result_for_status(p text, OUT stage text, OUT outcome text)
      LANGUAGE sql IMMUTABLE SET search_path = '' AS $body$ SELECT NULL::text, NULL::text $body$
    $fn$;
    refused := private.funded_fix_refusals(a_acct);
    st := pg_temp.vfix_apply_err(a_acct);
    RAISE EXCEPTION 'VFIX_UNDO';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'VFIX_UNDO' THEN RAISE; END IF;
  END;
  failed := failed || pg_temp.vfix_ok(cardinality(refused) = 1 AND refused[1] LIKE '423 is not in place%'
      AND refused[1] LIKE '%HINT: re-apply 423_case_funded_unfunded.sql%',
    'precondition: a pre-423 map is not refused (' || coalesce(array_to_string(refused, '; '), 'none') || ')'); n := n + 1;
  failed := failed || pg_temp.vfix_ok(st = '55000/FUNDED_FIX_REFUSED',
    'precondition: apply under a pre-423 map did not raise FUNDED_FIX_REFUSED (' || st || ')'); n := n + 1;

  -- ---------- 1d. step B's postcondition: an older case_apply_submission_status ----------
  -- A body that does nothing leaves case T open: the whole call must raise.
  st := NULL; hint := NULL; msg := NULL;
  BEGIN
    EXECUTE $fn$
      CREATE OR REPLACE FUNCTION public.case_apply_submission_status(p_group uuid, p_status text)
      RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = ''
      AS $body$ BEGIN RETURN false; END $body$
    $fn$;
    BEGIN
      PERFORM private.funded_fix_apply(a_acct);
      st := 'ok';
    EXCEPTION WHEN OTHERS THEN
      GET STACKED DIAGNOSTICS st = RETURNED_SQLSTATE, hint = PG_EXCEPTION_HINT, msg = MESSAGE_TEXT;
    END;
    RAISE EXCEPTION 'VFIX_UNDO';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'VFIX_UNDO' THEN RAISE; END IF;
  END;
  failed := failed || pg_temp.vfix_ok(st = '55000' AND hint = 'FUNDED_FIX_NEEDS_423' AND msg LIKE '%' || kT || '%still open%',
    format('postcondition: a Terminated case left open did not stop the step (%s, %s, %s)', st, hint, msg)); n := n + 1;
  failed := failed || pg_temp.vfix_ok((SELECT count(*) FROM submission_groups WHERE id IN (gA, gB) AND status = 'ENDED') = 2
    AND (SELECT count(*) FROM submission_groups WHERE id IN (gT, gT2) AND status = 'ACTIVE') = 2
    AND EXISTS (SELECT 1 FROM cases WHERE id = kA AND closed_at IS NOT NULL)
    AND EXISTS (SELECT 1 FROM cases WHERE id = kT AND closed_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM case_notes WHERE case_id = kA)
    AND (SELECT prosrc LIKE '%case_final_result_for_status%' FROM pg_proc
          WHERE oid = 'public.case_apply_submission_status(uuid, text)'::regprocedure)
    AND (SELECT r.stage = 'Withdrawn' FROM case_final_result_for_status('TERMINATED') r),
    'postcondition: the stopped step changed something, or a 423 function was not restored'); n := n + 1;

  -- ---------- 2. apply ----------
  res := private.funded_fix_apply(a_acct);
  failed := failed || pg_temp.vfix_ok(res = '{"reopened_groups": 2, "access_readded": 2, "reopened_cases": 1, "terminated_ended": 2, "terminated_cases_closed": 1}'::jsonb,
    'apply: counts ' || res::text); n := n + 1;

  -- A: the group with a case.
  failed := failed || pg_temp.vfix_ok((SELECT status = 'ACTIVE' AND ended_at IS NULL AND end_reason IS NULL
      AND wa_close_error IS NULL AND approved_at = endA AND submission_status_at = t1
      AND wa_group_id = '120363000000426001@g.us'
    FROM submission_groups WHERE id = gA),
    'reopen: group A is not ACTIVE with approved_at = its old end (its later status time must not win)'); n := n + 1;
  failed := failed || pg_temp.vfix_ok((SELECT count(*) = 1 AND bool_and(label = 'agent')
    FROM submission_group_access WHERE group_id = gA AND user_id = u_agent AND removed_at IS NULL),
    'reopen: the live agent''s access was not re-added on group A'); n := n + 1;
  failed := failed || pg_temp.vfix_ok(NOT EXISTS (SELECT 1 FROM submission_group_access
      WHERE group_id = gA AND user_id = u_gone AND removed_at IS NULL),
    'reopen: a deactivated person''s access was re-added'); n := n + 1;
  failed := failed || pg_temp.vfix_ok((SELECT stage = 'Approved' AND outcome IS NULL AND closed_at IS NULL
      AND group_end_claimed_at IS NULL AND group_end_tried_at IS NULL AND group_ended_at IS NULL
    FROM cases WHERE id = kA), 'reopen: case A is not open at Approved with the group fields cleared'); n := n + 1;
  failed := failed || pg_temp.vfix_ok((SELECT count(*) FROM case_stage_history WHERE case_id = kA) = h0,
    'reopen: a stage-history row was written'); n := n + 1;
  failed := failed || pg_temp.vfix_ok((SELECT count(*) FROM case_csat_requests WHERE case_id = kA) = q0,
    'reopen: a second CSAT request was made'); n := n + 1;
  failed := failed || pg_temp.vfix_ok((SELECT count(*) = 1 FROM case_notes WHERE case_id = kA
      AND author_id IS NULL AND system_author = 'system:rules' AND body LIKE '%migration 426%' AND body LIKE '%2026-12-12%'),
    'reopen: no audit note on case A'); n := n + 1;
  failed := failed || pg_temp.vfix_ok((SELECT tgenabled = 'O' FROM pg_trigger
      WHERE tgrelid = 'public.submission_groups'::regclass AND tgname = 'submission_groups_guard'),
    'reopen: the group guard was left disabled'); n := n + 1;
  -- B: no case, no status time: approved_at is the old end.
  failed := failed || pg_temp.vfix_ok((SELECT status = 'ACTIVE' AND approved_at = endB FROM submission_groups WHERE id = gB)
    AND EXISTS (SELECT 1 FROM submission_group_access WHERE group_id = gB AND user_id = u_agent AND removed_at IS NULL),
    'reopen: group B (no case) is not ACTIVE with approved_at = its old end and the agent back'); n := n + 1;
  -- Not candidates.
  failed := failed || pg_temp.vfix_ok((SELECT count(*) FROM submission_groups WHERE id IN (gN, gC, gF)
      AND status = 'ENDED' AND end_reason = 'FINAL_STATUS:APPROVED' AND approved_at IS NULL) = 3
    AND NOT EXISTS (SELECT 1 FROM submission_group_access WHERE group_id IN (gN, gC, gF) AND removed_at IS NULL),
    'reopen: a wa_mode none, closed or refused group was touched'); n := n + 1;

  -- Terminated.
  failed := failed || pg_temp.vfix_ok((SELECT status = 'ENDED' AND end_reason = 'FINAL_STATUS:TERMINATED'
    FROM submission_groups WHERE id = gT), 'terminated: group T did not end FINAL_STATUS:TERMINATED'); n := n + 1;
  failed := failed || pg_temp.vfix_ok((SELECT c.stage = 'Withdrawn' AND c.outcome = 'Withdrawn' AND c.closed_at IS NOT NULL
      AND c.group_ended_at = g.ended_at
    FROM cases c JOIN submission_groups g ON g.id = c.group_id WHERE c.id = kT),
    'terminated: case T is not closed Withdrawn/Withdrawn with group_ended_at copied'); n := n + 1;
  failed := failed || pg_temp.vfix_ok(EXISTS (SELECT 1 FROM case_stage_history WHERE case_id = kT
      AND to_stage = 'Withdrawn' AND outcome = 'Withdrawn' AND actor_role = 'api'),
    'terminated: case T has no history row as the API'); n := n + 1;
  failed := failed || pg_temp.vfix_ok((SELECT status = 'ENDED' AND end_reason = 'FINAL_STATUS:TERMINATED'
    FROM submission_groups WHERE id = gT2), 'terminated: group T2 (no case) did not end'); n := n + 1;
  failed := failed || pg_temp.vfix_ok(NOT EXISTS (SELECT 1 FROM submission_group_access
      WHERE group_id IN (gT, gT2) AND removed_at IS NULL), 'terminated: access left open'); n := n + 1;

  -- ---------- 3. a second run changes nothing ----------
  res2 := private.funded_fix_apply(a_acct);
  failed := failed || pg_temp.vfix_ok(res2 = '{"reopened_groups": 0, "access_readded": 0, "reopened_cases": 0, "terminated_ended": 0, "terminated_cases_closed": 0}'::jsonb,
    'rerun: counts ' || res2::text); n := n + 1;
  failed := failed || pg_temp.vfix_ok((SELECT count(*) FROM submission_group_access WHERE group_id IN (gA, gB) AND removed_at IS NULL) = 2
    AND (SELECT count(*) FROM case_notes WHERE case_id = kA) = 1
    AND (SELECT count(*) FROM case_stage_history WHERE case_id = kA) = h0
    AND (SELECT status FROM submission_groups WHERE id = gA) = 'ACTIVE',
    'rerun: a second apply changed something'); n := n + 1;
  failed := failed || pg_temp.vfix_ok(cardinality(private.funded_fix_refusals(a_acct)) = 0,
    'rerun: refusals after the step'); n := n + 1;

  RAISE EXCEPTION 'VFIX_ROLLBACK';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'VFIX_ROLLBACK' THEN RAISE; END IF;
  END;

  failed := array_remove(failed, NULL);
  IF n < 35 THEN RAISE EXCEPTION 'verify-funded-fix: only % checks ran', n; END IF;
  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-funded-fix: % of % failed: %', cardinality(failed), n, array_to_string(failed, '; ');
  END IF;
  RAISE NOTICE 'verify-funded-fix: % checks passed', n;
END $verify$;
