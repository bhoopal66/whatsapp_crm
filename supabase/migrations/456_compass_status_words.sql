-- ============================================================
-- 456: Compass's new status words.
--
-- Compass (the bank-submission tracker that calls the public API) wrote on
-- 2026-12-18 that it now sends these words, and the product owner decided
-- the same day how the CRM reads them:
--   'Approved UF'  approved, not funded: the word a case gets when it is
--                  approved. Moves an open case to Approved, like plain
--                  'Approved', and stamps its group's approved_at.
--   'Approved F'   approved AND funded: final, read as Funded ('Funded'
--                  itself may never arrive). Closes an open case from any
--                  stage, Approved included.
--   'Approved'     sent only for cases submitted before 2026-08-01. Still
--                  moves a case to Approved, but it does not say whether
--                  the case was funded, so the funding reminders (451) are
--                  not sent for it.
--   Final at any point, besides 423's words: 'Rejected' (Declined),
--   'Cancelled' / 'Canceled' and 'Agency Withdrawal' (Withdrawn).
--
-- What changes (each body is its latest definition with only this edit):
--   * case_final_result_for_status (423): arms for APPROVED F, REJECTED,
--     CANCELLED, CANCELED and AGENCY WITHDRAWAL.
--   * case_apply_submission_status (423): APPROVED UF moves to Approved
--     like APPROVED; APPROVED F reaches Funded through the final branch.
--   * private.submission_groups_stamp_approved (422): stamps approved_at
--     for APPROVED, APPROVED UF and APPROVED F.
--   * private.unfunded_cases (451): only cases whose group's word is
--     APPROVED UF; a case at Approved without a group, or with plain
--     Approved, gets no funding reminder.
--   * case_status_map_set, case_status_map_overview, case_status_map_apply
--     (424): APPROVED UF is refused and left off the lists like APPROVED.
-- Then a one-time catch-up (private.compass_words_456_catchup) for words
-- stored before 456, on ACTIVE groups only: a group whose word is one of
-- the five new final words is ended as a PATCH would end it, through
-- sg_end, and its open case closed (nothing is posted to the WhatsApp
-- group; as with a PATCH, 134's trigger queues a submission_group.ended
-- webhook for each, to any endpoint subscribed); an Approved UF group's
-- open case moves to Approved; ACTIVE
-- groups with Approved or Approved UF get approved_at. Apply once; a
-- re-run finds nothing left to do.
--
-- CREATE OR REPLACE keeps each function's grants; none are added.
-- The TypeScript mirror (DEFAULT_FINAL_STATUSES / FINAL_STATUS_STAGES in
-- src/lib/submission-groups/rules.ts) changes with this file.
--
-- Apply after 455, in order, once: re-applying 422, 423 or 451 would undo
-- it (each restates one of these functions).
-- Asserted by supabase/ci/verify-compass-status-words.sql.
-- ============================================================

-- ---------- 1. Final words (423's body + five arms) ----------

CREATE OR REPLACE FUNCTION public.case_final_result_for_status(p text, OUT stage text, OUT outcome text)
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT m.s, public.case_outcome_for_stage(m.s)
    FROM (SELECT CASE public.case_status_key(p)
                   WHEN 'FUNDED'             THEN 'Funded'
                   WHEN 'APPROVED F'         THEN 'Funded'
                   WHEN 'UNFUNDED'           THEN 'Unfunded'
                   WHEN 'DECLINED'           THEN 'Declined'
                   WHEN 'REJECTED'           THEN 'Declined'
                   WHEN 'WITHDRAWN'          THEN 'Withdrawn'
                   WHEN 'CUSTOMER WITHDRAWN' THEN 'Withdrawn'
                   WHEN 'AGENCY WITHDRAWN'   THEN 'Withdrawn'
                   WHEN 'AGENCY WITHDRAWAL'  THEN 'Withdrawn'
                   WHEN 'CANCELLED'          THEN 'Withdrawn'
                   WHEN 'CANCELED'           THEN 'Withdrawn'
                   WHEN 'TERMINATED'         THEN 'Withdrawn'
                   WHEN 'CLOSED'             THEN 'Closed'
                 END AS s) m
$$;

COMMENT ON FUNCTION public.case_final_result_for_status(text) IS
  'The final stage and outcome a Compass submission status closes its case at (FUNDED and APPROVED F, UNFUNDED, DECLINED and REJECTED, WITHDRAWN, CUSTOMER/AGENCY WITHDRAWN, AGENCY WITHDRAWAL, CANCELLED/CANCELED, TERMINATED, CLOSED), else NULLs. APPROVED and APPROVED UF are not final. Mirrored by DEFAULT_FINAL_STATUSES / FINAL_STATUS_STAGES in src/lib/submission-groups/rules.ts. Migrations 423, 456.';

-- ---------- 2. Compass status -> case (423's body, APPROVED UF) ----------

CREATE OR REPLACE FUNCTION public.case_apply_submission_status(p_group uuid, p_status text)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  c         public.cases%ROWTYPE;
  v_norm    text := upper(btrim(coalesce(p_status, '')));
  v_stage   text;
  v_outcome text;
BEGIN
  SELECT r.stage, r.outcome INTO v_stage, v_outcome FROM public.case_final_result_for_status(p_status) r;
  IF v_stage IS NOT NULL THEN
    SELECT * INTO c FROM public.cases x WHERE x.group_id = p_group FOR UPDATE;
    IF NOT FOUND OR c.closed_at IS NOT NULL THEN
      RETURN false;
    END IF;
    UPDATE public.cases x
       SET stage = v_stage,
           outcome = coalesce(v_outcome, x.outcome),
           closed_at = now(),
           group_ended_at = coalesce(x.group_ended_at,
             (SELECT g.ended_at FROM public.submission_groups g
               WHERE g.id = c.group_id AND g.status = 'ENDED'))
     WHERE x.id = c.id;
    INSERT INTO public.case_stage_history (case_id, account_id, from_stage, to_stage, outcome, actor_id, actor_role)
    VALUES (c.id, c.account_id, c.stage, v_stage, coalesce(v_outcome, c.outcome), NULL, 'api');
    RETURN true;
  END IF;

  -- 137: a non-final status names a stage.
  IF v_norm = '' THEN
    RETURN false;
  END IF;
  SELECT * INTO c FROM public.cases x WHERE x.group_id = p_group FOR UPDATE;
  IF NOT FOUND OR c.closed_at IS NOT NULL THEN
    RETURN false;
  END IF;
  IF public.case_status_key(p_status) IN ('APPROVED', 'APPROVED UF') THEN
    -- 423: Approved is in every list (case_bank_stages_check).
    -- 456: Approved UF (approved, not funded) is Compass's word for it.
    v_stage := 'Approved';
  ELSIF c.stage = 'Approved' THEN
    -- 423: an approved case waits there for Funded or Unfunded.
    RETURN false;
  ELSE
    -- 151: the account's map first, when its stage is in this case's list,
    -- else 137's name rule.
    v_stage := public.case_status_target_stage(c.account_id, c.bank_code, p_status);
  END IF;
  -- A final stage is reached only through the final branch above.
  IF v_stage IS NULL OR v_stage = c.stage OR public.case_stage_is_final(v_stage) THEN
    RETURN false;
  END IF;
  UPDATE public.cases x SET stage = v_stage WHERE x.id = c.id;
  INSERT INTO public.case_stage_history (case_id, account_id, from_stage, to_stage, outcome, actor_id, actor_role)
  VALUES (c.id, c.account_id, c.stage, v_stage, c.outcome, NULL, 'api');
  RETURN true;
END;
$$;

COMMENT ON FUNCTION public.case_apply_submission_status(uuid, text) IS
  'Applies a Compass submission status to its case as the API (actor NULL, role api): a final status (case_final_result_for_status, 423, 456) closes it; APPROVED or APPROVED UF moves an open case to Approved; another moves it to the account''s mapped stage when that is in the case''s bank list (151), else to the stage of the same name (137), never away from Approved. Migrations 423, 456.';

-- ---------- 3. approved_at (422's body, three approval words) ----------

CREATE OR REPLACE FUNCTION private.submission_groups_stamp_approved()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.approved_at IS NULL
     AND NEW.status = 'ACTIVE'
     AND (TG_OP = 'INSERT' OR OLD.status = 'ACTIVE')
     AND public.case_status_key(NEW.submission_status) IN ('APPROVED', 'APPROVED UF', 'APPROVED F') THEN
    NEW.approved_at := coalesce(NEW.submission_status_at, now());
  END IF;
  RETURN NEW;
END;
$$;

-- ---------- 4. Funding reminders (451's body, Approved UF only) ----------

-- A workspace's open cases at Approved whose Compass word is Approved UF
-- (456: plain Approved, sent for cases from before August, does not say
-- whether the case was funded), since when, who hears of them, and how
-- the customer can be reached. blocked says why no message goes to the
-- customer; NULL when one can. Without a contact there is no opt-out and
-- no daily cap to check, so there is no route either.
CREATE OR REPLACE FUNCTION private.unfunded_cases(p_account uuid)
RETURNS TABLE (case_id uuid, ref text, company text, bank_code text, bank_name text, product text,
               since timestamptz, person_id uuid, contact_id uuid, contact_name text,
               route text, group_id uuid, conversation_id uuid, blocked text)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT c.id, c.ref_number,
         coalesce(nullif(btrim(g.customer_name), ''), nullif(btrim(ct.name), ''),
                  c.ref_number, g.submission_ref),
         c.bank_code,
         coalesce(b.name, c.bank_code, ''),
         c.product,
         a.since,
         private.case_banner_viewer(c.account_id, c.agent_id),
         ct.id, ct.name,
         r.route, g.id, v.id,
         CASE WHEN s.stopped_at >= a.since THEN 'stopped'
              -- The bank pays a loan out: nothing to deposit.
              WHEN c.product ~* '\mloan' THEN 'loan'
              WHEN ct.opted_out_at IS NOT NULL THEN 'opted_out'
              WHEN ct.do_not_contact_at IS NOT NULL THEN 'do_not_contact'
              WHEN r.route IS NULL THEN 'no_chat' END
    FROM public.cases c
    LEFT JOIN public.submission_groups g ON g.id = c.group_id
    LEFT JOIN public.contacts ct ON ct.id = coalesce(c.contact_id, g.contact_id)
    LEFT JOIN public.case_banks b ON b.account_id = c.account_id AND b.code = c.bank_code
    LEFT JOIN public.case_funding_stops s ON s.case_id = c.id
    CROSS JOIN LATERAL (
      SELECT coalesce((SELECT max(h.changed_at) FROM public.case_stage_history h
                        WHERE h.case_id = c.id AND h.to_stage = 'Approved'),
                      g.approved_at, c.opened_at) AS since) a
    -- Their one company chat (191), unless its number may not write to them.
    LEFT JOIN public.conversations v
      ON v.account_id = c.account_id AND v.contact_id = ct.id AND v.personal_owner_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM public.whatsapp_config w
                      WHERE w.id = coalesce(v.send_channel_id, v.channel_id)
                        AND (w.is_personal OR w.automation_only))
    CROSS JOIN LATERAL (
      SELECT CASE WHEN ct.id IS NULL THEN NULL
                  WHEN g.status = 'ACTIVE' AND g.wa_mode = 'group' AND g.wa_group_id IS NOT NULL
                       AND g.channel_id IS NOT NULL AND g.customer_membership = 'joined' THEN 'group'
                  WHEN v.id IS NOT NULL THEN 'chat' END AS route) r
   WHERE c.account_id = p_account
     AND c.closed_at IS NULL
     AND c.stage = 'Approved'
     AND public.case_status_key(g.submission_status) = 'APPROVED UF'
$$;

-- ---------- 5. Status map (424's bodies, APPROVED UF) ----------

-- case_status_map_set and case_status_map_apply refuse APPROVED UF as they
-- refuse APPROVED (case_apply_submission_status sends it to Approved before
-- the map is read, so a mapping would never be used), and
-- case_status_map_overview lists it under neither mapped nor unmapped.
-- Each body is 424's with only APPROVED UF added next to APPROVED.

CREATE OR REPLACE FUNCTION public.case_status_map_set(p_actor uuid, p_status text, p_stage text, p_source text, p_suggested_p real)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_acct uuid := public.case_status_map_account(p_actor);
  v_key  text := public.case_status_key(p_status);
  m      public.case_status_stage_map%ROWTYPE;
BEGIN
  IF v_key IS NULL OR v_key = '' OR char_length(p_status) > 64 THEN
    RAISE EXCEPTION 'STATUS_INVALID: a status is 1-64 characters'
      USING ERRCODE = 'check_violation', HINT = 'STATUS_INVALID';
  END IF;
  -- 424: every status 423 closes a case on, and APPROVED (423 sends it to
  -- Approved before the map is read).
  IF v_key IN ('APPROVED', 'APPROVED UF') OR (SELECT f.stage FROM public.case_final_result_for_status(p_status) f) IS NOT NULL THEN
    RAISE EXCEPTION 'STATUS_FINAL: % closes the case (or is APPROVED) and cannot be mapped', p_status
      USING ERRCODE = 'check_violation', HINT = 'STATUS_FINAL';
  END IF;
  IF p_stage IS NULL OR public.case_stage_is_presub(p_stage)
     OR public.case_stage_is_final(p_stage) OR p_stage = 'Approved' THEN   -- 424: Approved is never a map target (as 151)
    RAISE EXCEPTION 'STAGE_NOT_ALLOWED: % is a pre-submission or final stage', p_stage
      USING ERRCODE = 'check_violation', HINT = 'STAGE_NOT_ALLOWED';
  END IF;
  IF NOT (p_stage = ANY (public.case_status_map_targets(v_acct))) THEN
    RAISE EXCEPTION 'STAGE_NOT_CONFIGURED: % is in none of the account''s stage lists', p_stage
      USING ERRCODE = 'check_violation', HINT = 'STAGE_NOT_CONFIGURED';
  END IF;
  IF p_source IS NULL OR p_source NOT IN ('admin', 'suggestion')
     OR (p_suggested_p IS NOT NULL AND NOT (p_suggested_p >= 0 AND p_suggested_p <= 1)) THEN
    RAISE EXCEPTION 'SETTING_INVALID: source is admin or suggestion, suggested_p is 0..1'
      USING ERRCODE = 'check_violation', HINT = 'SETTING_INVALID';
  END IF;
  INSERT INTO public.case_status_stage_map AS s
    (account_id, status_key, status_label, stage, source, suggested_p, created_by)
  VALUES (v_acct, v_key, p_status, p_stage, p_source, p_suggested_p, p_actor)
  ON CONFLICT (account_id, status_key) DO UPDATE
    SET status_label = EXCLUDED.status_label, stage = EXCLUDED.stage, source = EXCLUDED.source,
        suggested_p = EXCLUDED.suggested_p, updated_at = now()
  RETURNING * INTO m;
  RETURN jsonb_build_object('status_key', m.status_key, 'status_label', m.status_label,
    'stage', m.stage, 'source', m.source, 'suggested_p', m.suggested_p);
END;
$function$
;

CREATE OR REPLACE FUNCTION public.case_status_map_overview(p_actor uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_acct    uuid := public.case_status_map_account(p_actor);
  v_targets text[] := public.case_status_map_targets(v_acct);
  v_mapped  jsonb;
  v_unmap   jsonb;
BEGIN
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'status_key', m.status_key, 'status_label', m.status_label, 'stage', m.stage,
           'source', m.source, 'suggested_p', m.suggested_p,
           'open_cases', o.open_cases, 'unresolved_open_cases', o.unresolved)
         ORDER BY m.status_key), '[]'::jsonb)
    INTO v_mapped
    FROM public.case_status_stage_map m
    CROSS JOIN LATERAL (
      SELECT count(*) AS open_cases,
             count(*) FILTER (WHERE public.case_status_target_stage(c.account_id, c.bank_code,
                                                                     g.submission_status) IS NULL) AS unresolved
        FROM public.cases c
        JOIN public.submission_groups g ON g.id = c.group_id AND g.account_id = c.account_id
       WHERE c.account_id = v_acct AND c.closed_at IS NULL
         AND public.case_status_key(g.submission_status) = m.status_key
    ) o
   WHERE m.account_id = v_acct
     -- 424: a now-final status is never applied
     AND m.status_key NOT IN ('APPROVED', 'APPROVED UF')
     AND (SELECT f.stage FROM public.case_final_result_for_status(m.status_key) f) IS NULL;

  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'status_key', u.status_key, 'sample_label', u.sample_label, 'open_cases', u.open_cases)
         ORDER BY u.open_cases DESC, u.status_key), '[]'::jsonb)
    INTO v_unmap
    FROM (
      SELECT h.status_key, min(h.submission_status) AS sample_label, count(*) AS open_cases
        FROM (
          SELECT public.case_status_key(g.submission_status) AS status_key, g.submission_status,
                 c.account_id, c.bank_code
            FROM public.cases c
            JOIN public.submission_groups g ON g.id = c.group_id AND g.account_id = c.account_id
           WHERE c.account_id = v_acct AND c.closed_at IS NULL
             AND g.submission_status IS NOT NULL
        ) h
       WHERE h.status_key <> ''
         -- 424: the refusal case_status_map_set makes (STATUS_FINAL)
         AND h.status_key NOT IN ('APPROVED', 'APPROVED UF')
         AND (SELECT f.stage FROM public.case_final_result_for_status(h.status_key) f) IS NULL
         -- a mapped status is listed under mapped, never here
         AND NOT EXISTS (SELECT 1 FROM public.case_status_stage_map m
                          WHERE m.account_id = v_acct AND m.status_key = h.status_key)
         -- 137's name rule leaves it unresolved for this case's list
         AND public.case_status_target_stage(h.account_id, h.bank_code, h.submission_status) IS NULL
       GROUP BY h.status_key
    ) u;

  RETURN jsonb_build_object('stages', to_jsonb(v_targets), 'mapped', v_mapped, 'unmapped', v_unmap);
END;
$function$
;

COMMENT ON FUNCTION public.case_status_map_overview(uuid) IS
  'Owner/admin of the actor''s active account: {stages, mapped, unmapped} for the status map settings card. Migration 151; 424 leaves out APPROVED and every status that closes a case, 456 APPROVED UF too.';

CREATE OR REPLACE FUNCTION public.case_status_map_apply(p_actor uuid, p_status text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_acct  uuid := public.case_status_map_account(p_actor);
  v_key   text := public.case_status_key(p_status);
  r        record;
  v_status text;
  v_stage  text;
  v_stages text[];
  v_target text;
  v_moved  integer := 0;
  v_same   integer := 0;
BEGIN
  IF v_key IS NULL OR v_key = '' THEN
    RAISE EXCEPTION 'STATUS_INVALID: a status is required'
      USING ERRCODE = 'check_violation', HINT = 'STATUS_INVALID';
  END IF;
  -- 424: as case_status_map_set.
  IF v_key IN ('APPROVED', 'APPROVED UF') OR (SELECT f.stage FROM public.case_final_result_for_status(p_status) f) IS NOT NULL THEN
    RAISE EXCEPTION 'STATUS_FINAL: % closes the case (or is APPROVED) and is not re-applied here', p_status
      USING ERRCODE = 'check_violation', HINT = 'STATUS_FINAL';
  END IF;
  -- Hold the mapping still while it is applied: a re-map committed in
  -- the middle of the loop would otherwise make case_apply_submission_status
  -- resolve a different stage than the one the forward check compared.
  PERFORM 1 FROM public.case_status_stage_map m
   WHERE m.account_id = v_acct AND m.status_key = v_key
     FOR SHARE;
  FOR r IN
    SELECT c.id AS case_id, g.id
      FROM public.cases c
      JOIN public.submission_groups g ON g.id = c.group_id AND g.account_id = c.account_id
     WHERE c.account_id = v_acct AND c.closed_at IS NULL
       AND public.case_status_key(g.submission_status) = v_key
     ORDER BY c.id
       FOR UPDATE OF c
  LOOP
    -- Re-read under the case lock, in a new statement: the loop's rows
    -- come from its opening snapshot, and Compass may have reported a
    -- newer status for this case since (sg_note_submission_status writes
    -- the group, then case_apply_submission_status moves the case). A
    -- case whose status no longer has this key is left alone, so a fresh
    -- Compass status is never overridden by a stale one. The group is
    -- read, not locked: the PATCH writes the group before the case, so
    -- locking it after the case could deadlock.
    SELECT g.submission_status, c.stage,
           public.case_stages_for_bank(c.account_id, c.bank_code),
           public.case_status_target_stage(c.account_id, c.bank_code, g.submission_status)
      INTO v_status, v_stage, v_stages, v_target
      FROM public.cases c
      JOIN public.submission_groups g ON g.id = c.group_id AND g.account_id = c.account_id
     WHERE c.id = r.case_id AND c.closed_at IS NULL;
    IF NOT FOUND OR public.case_status_key(v_status) IS DISTINCT FROM v_key THEN
      v_same := v_same + 1;
      CONTINUE;
    END IF;
    -- Forward only; a NULL position never compares true.
    IF array_position(v_stages, v_target) > array_position(v_stages, v_stage)
       AND public.case_apply_submission_status(r.id, v_status) THEN
      v_moved := v_moved + 1;
    ELSE
      v_same := v_same + 1;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('moved', v_moved, 'unchanged', v_same);
END;
$function$
;

-- ---------- 6. Catch-up for words stored before 456 ----------

-- For words Compass sent before 456 was applied; apply once (a re-run
-- finds nothing left to do). Only ACTIVE groups. Nobody calls the function
-- but the block below and its verify file (no grant).
-- (a) An ACTIVE group whose word is one of the five new final words is
--     ended as the PATCH path ends it on a final status:
--     sg_end(group, 'FINAL_STATUS:<KEY>') first (170's two-day WhatsApp
--     close hold; the cron's close retry closes the WhatsApp group after,
--     as for any ended group), then case_apply_submission_status, which
--     closes an open case and copies group_ended_at (426's step B). Nothing
--     is posted to the WhatsApp group.
-- (b) An ACTIVE group whose word is Approved UF: its open case moves to
--     Approved (case_apply_submission_status leaves a closed case, or one
--     already at Approved, alone).
-- (c) An ACTIVE group with Approved or Approved UF and no approved_at gets
--     one, as 422's own catch-up did for APPROVED. Approved F is not
--     stamped here: (a) has ended those groups.
-- cases_moved counts the cases (a) and (b) changed.
CREATE OR REPLACE FUNCTION private.compass_words_456_catchup()
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET search_path = ''
AS $$
DECLARE
  g       record;
  v_ended int := 0;
  v_moved int := 0;
  v_dated int;
BEGIN
  FOR g IN
    SELECT s.id, s.submission_status, public.case_status_key(s.submission_status) AS k
      FROM public.submission_groups s
     WHERE s.status = 'ACTIVE'
       AND public.case_status_key(s.submission_status)
           IN ('APPROVED F', 'REJECTED', 'CANCELLED', 'CANCELED', 'AGENCY WITHDRAWAL')
     ORDER BY s.id
  LOOP
    IF public.sg_end(g.id, 'FINAL_STATUS:' || g.k) THEN
      v_ended := v_ended + 1;
    END IF;
    IF public.case_apply_submission_status(g.id, g.submission_status) THEN
      v_moved := v_moved + 1;
    END IF;
  END LOOP;

  FOR g IN
    SELECT s.id, s.submission_status
      FROM public.submission_groups s
     WHERE s.status = 'ACTIVE'
       AND public.case_status_key(s.submission_status) = 'APPROVED UF'
     ORDER BY s.id
  LOOP
    IF public.case_apply_submission_status(g.id, g.submission_status) THEN
      v_moved := v_moved + 1;
    END IF;
  END LOOP;

  UPDATE public.submission_groups s
     SET approved_at = coalesce(s.submission_status_at, now())
   WHERE s.status = 'ACTIVE'
     AND s.approved_at IS NULL
     AND public.case_status_key(s.submission_status) IN ('APPROVED', 'APPROVED UF');
  GET DIAGNOSTICS v_dated = ROW_COUNT;

  RETURN jsonb_build_object('groups_ended', v_ended, 'cases_moved', v_moved, 'groups_dated', v_dated);
END;
$$;

COMMENT ON FUNCTION private.compass_words_456_catchup() IS
  'The one-time catch-up of 456 for Compass words stored before it: ends each ACTIVE group with a new final word (sg_end, then case_apply_submission_status), moves the open case of each ACTIVE Approved UF group to Approved, and stamps approved_at on ACTIVE Approved / Approved UF groups. Returns {groups_ended, cases_moved, groups_dated}; a second call returns zeros. Migration 456.';

REVOKE ALL ON FUNCTION private.compass_words_456_catchup() FROM PUBLIC, anon, authenticated, service_role;

DO $catchup$
DECLARE
  v jsonb := private.compass_words_456_catchup();
BEGIN
  RAISE NOTICE '456: %', v;
END
$catchup$;
