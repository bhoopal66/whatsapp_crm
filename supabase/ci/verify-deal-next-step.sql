-- Migration 461: a deal's next step (text <= 200, optional due date that
-- needs a step) and loss reason (a fixed list, a note <= 500). The
-- reason and note stay only on a lost deal; a PDPL erasure clears the
-- free text through privacy_deal_text_erase, which privacy_extensions
-- registers. Rolled back.
DO $verify$
DECLARE
  u_own  uuid := '00000000-0000-4000-8000-000000461001';
  a_acct uuid;
  p_id   uuid;
  s_id   uuid;
  c_id   uuid;
  d_id   uuid;
  r      record;
  n      int := 0;
  failed text[] := '{}';
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES (u_own, 'dn461-own@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT id INTO a_acct FROM accounts WHERE owner_user_id = u_own;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  INSERT INTO pipelines (account_id, user_id, name) VALUES (a_acct, u_own, 'DN461') RETURNING id INTO p_id;
  INSERT INTO pipeline_stages (pipeline_id, name, position) VALUES (p_id, 'Lead', 0) RETURNING id INTO s_id;
  INSERT INTO contacts (account_id, user_id, name, phone)
  VALUES (a_acct, u_own, 'DN461 Customer', '971500461001') RETURNING id INTO c_id;

  -- 1. A next step with a due date is kept.
  n := n + 1;
  INSERT INTO deals (account_id, user_id, pipeline_id, stage_id, contact_id, title, next_step, next_step_due)
  VALUES (a_acct, u_own, p_id, s_id, c_id, 'next step deal', 'Send the offer to Omar', '2026-12-31')
  RETURNING id INTO d_id;
  SELECT next_step, next_step_due INTO r FROM deals WHERE id = d_id;
  IF r.next_step IS DISTINCT FROM 'Send the offer to Omar' OR r.next_step_due IS DISTINCT FROM DATE '2026-12-31' THEN
    failed := failed || 'the next step was not kept'::text;
  END IF;

  -- 2. Refusals: a due date with no step, an empty or too-long step, an
  --    unknown reason, a too-long note.
  n := n + 1;
  BEGIN
    UPDATE deals SET next_step = NULL WHERE id = d_id;
    failed := failed || 'a due date stayed without a step'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  n := n + 1;
  BEGIN
    UPDATE deals SET next_step = '' WHERE id = d_id;
    failed := failed || 'an empty next step was kept'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  n := n + 1;
  BEGIN
    UPDATE deals SET next_step = repeat('x', 201) WHERE id = d_id;
    failed := failed || 'a 201-character next step was kept'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  n := n + 1;
  BEGIN
    UPDATE deals SET status = 'lost', lost_reason = 'weather' WHERE id = d_id;
    failed := failed || 'an unknown loss reason was kept'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  n := n + 1;
  BEGIN
    UPDATE deals SET status = 'lost', lost_reason = 'other', lost_note = repeat('x', 501) WHERE id = d_id;
    failed := failed || 'a 501-character loss note was kept'::text;
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- 3. A reason on a deal that is not lost is dropped; on a lost deal
  --    it is kept; reopening clears it.
  n := n + 1;
  UPDATE deals SET lost_reason = 'price', lost_note = 'too dear' WHERE id = d_id;
  SELECT lost_reason, lost_note INTO r FROM deals WHERE id = d_id;
  IF r.lost_reason IS NOT NULL OR r.lost_note IS NOT NULL THEN
    failed := failed || 'an open deal kept a loss reason'::text;
  END IF;
  n := n + 1;
  UPDATE deals SET status = 'lost', lost_reason = 'competitor', lost_note = 'went with another bank' WHERE id = d_id;
  SELECT lost_reason, lost_note INTO r FROM deals WHERE id = d_id;
  IF r.lost_reason IS DISTINCT FROM 'competitor' OR r.lost_note IS DISTINCT FROM 'went with another bank' THEN
    failed := failed || 'a lost deal did not keep its reason'::text;
  END IF;
  n := n + 1;
  UPDATE deals SET status = 'open' WHERE id = d_id;
  SELECT lost_reason, lost_note INTO r FROM deals WHERE id = d_id;
  IF r.lost_reason IS NOT NULL OR r.lost_note IS NOT NULL THEN
    failed := failed || 'reopening kept the loss reason'::text;
  END IF;

  -- 4. Erasure clears the free text (the next step and the note) and
  --    is registered with the PDPL erase.
  UPDATE deals SET status = 'lost', lost_reason = 'other', lost_note = 'Omar moved abroad' WHERE id = d_id;
  n := n + 1;
  PERFORM public.privacy_deal_text_erase(a_acct, c_id);
  SELECT next_step, next_step_due, lost_reason, lost_note INTO r FROM deals WHERE id = d_id;
  IF r.next_step IS NOT NULL OR r.next_step_due IS NOT NULL OR r.lost_note IS NOT NULL THEN
    failed := failed || 'erasure left the deal''s free text'::text;
  END IF;
  n := n + 1;
  IF r.lost_reason IS DISTINCT FROM 'other' THEN
    failed := failed || 'erasure cleared the loss reason (not personal)'::text;
  END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM privacy_extensions
                  WHERE name = 'deal_text' AND erase_fn = 'privacy_deal_text_erase') THEN
    failed := failed || 'the erase is not registered in privacy_extensions'::text;
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT461', MESSAGE = 'verify-deal-next-step rollback';
  EXCEPTION WHEN SQLSTATE 'ZT461' THEN NULL;
  END;
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'deal next step verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'deal next step verification passed (% checks)', n;
END
$verify$;
