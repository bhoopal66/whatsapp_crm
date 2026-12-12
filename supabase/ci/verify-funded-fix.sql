-- Behavioural regression suite for migration 426, the one-time step of
-- "groups wait for Funded/Unfunded" (2026-12-12). It calls the migration's
-- own functions, private.funded_fix_refusals / funded_fix_apply, scoped to
-- this file's workspace, on fixtures built the way the old code left them:
-- a group ended on Approved (access rows closed at the end, the case a
-- closed approval with its history and CSAT request), and ACTIVE groups at
-- Terminated. ONE statement; the fixtures are rolled back by a sentinel,
-- the results survive in plpgsql variables. Each write is read back in a
-- statement of its own (CLAUDE.md).

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000426001';
  u_agent  UUID := '00000000-0000-4000-8000-000000426002';
  u_gone   UUID := '00000000-0000-4000-8000-000000426003';
  a_acct   UUID;
  w1       UUID;
  ct       UUID;
  acc      JSONB;
  gA UUID; gB UUID; gN UUID; gC UUID; gF UUID; gT UUID; gT2 UUID;
  kA UUID; kT UUID;
  t1       timestamptz := '2026-12-01 10:00:00+00';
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

  SELECT ended_at INTO endA FROM submission_groups WHERE id = gA;
  SELECT ended_at INTO endB FROM submission_groups WHERE id = gB;
  SELECT count(*) INTO h0 FROM case_stage_history WHERE case_id = kA;
  SELECT count(*) INTO q0 FROM case_csat_requests WHERE case_id = kA;
  IF (SELECT count(*) FROM submission_groups WHERE id IN (gA, gB, gN, gC, gF) AND status = 'ENDED') <> 5
     OR (SELECT wa_closed_at IS NULL FROM submission_groups WHERE id = gC)
     OR (SELECT count(*) FROM submission_group_access WHERE group_id = gA AND removed_at = endA) <> 2
     OR NOT EXISTS (SELECT 1 FROM cases WHERE id = kA AND stage = 'Approved' AND outcome = 'Approved' AND closed_at IS NOT NULL)
     OR h0 < 1 OR q0 <> 1 THEN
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

  -- ---------- 2. apply ----------
  res := private.funded_fix_apply(a_acct);
  failed := failed || pg_temp.vfix_ok(res = '{"reopened_groups": 2, "access_readded": 2, "reopened_cases": 1, "terminated_ended": 2, "terminated_cases_closed": 1}'::jsonb,
    'apply: counts ' || res::text); n := n + 1;

  -- A: the group with a case.
  failed := failed || pg_temp.vfix_ok((SELECT status = 'ACTIVE' AND ended_at IS NULL AND end_reason IS NULL
      AND wa_close_error IS NULL AND approved_at = t1 AND wa_group_id = '120363000000426001@g.us'
    FROM submission_groups WHERE id = gA), 'reopen: group A is not ACTIVE with approved_at = its status time'); n := n + 1;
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
  IF n < 22 THEN RAISE EXCEPTION 'verify-funded-fix: only % checks ran', n; END IF;
  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-funded-fix: % of % failed: %', cardinality(failed), n, array_to_string(failed, '; ');
  END IF;
  RAISE NOTICE 'verify-funded-fix: % checks passed', n;
END $verify$;
