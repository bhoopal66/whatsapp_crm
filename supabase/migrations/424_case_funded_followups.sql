-- ============================================================
-- 424_case_funded_followups.sql — the SQL that still treated Approved
-- as a closing stage after 423 (Funded / Unfunded close a case now).
--
-- Each function is restated from its live body (pg_get_functiondef on a
-- replayed stack) with only the lines named here changed; grants,
-- SECURITY, search_path and every other behaviour are kept.
--
--  * 151's status map (case_status_map_set, _apply, _targets,
--    case_status_target_stage, case_status_map_overview): a status that 423 closes a case on
--    (case_final_result_for_status: FUNDED, UNFUNDED, TERMINATED, ...) or
--    APPROVED is refused (STATUS_FINAL); a target that closes a case
--    (case_stage_is_final) is refused (STAGE_NOT_ALLOWED). Approved is
--    still never a target (as 151): only Compass's own APPROVED status
--    moves a case there (423). case_status_stage_map_stage_not_final is
--    re-made on the new final list plus Approved; the status-key CHECK is left as is
--    (a stored row for a now-final status is never read: 423's final
--    branch runs before the map). The overview offers no status that
--    case_status_map_set would refuse (APPROVED or one that closes a
--    case) and lists no stored row for one.
--  * 214 case_rule_act_advance_stage: a closed case (closed_at) is
--    refused FINAL_STAGE as before; advancing INTO a closing stage or
--    Approved is refused FINAL_STAGE (a rule closes nothing and decides no
--    approval), so a bank list with Funded after an open custom stage no
--    longer hits cases_closed_when_final.
--  * 181 case files: case_files_ready_move decides "closed" by
--    closed_at; case_settings_set_files_ready_stages refuses a closing
--    stage or Approved.
--  * case_sync_from_submission (134 + 303 + 423): an Unfunded close drops
--    an outcome reason (no reason list exists for Unfunded yet) instead of
--    reporting OUTCOME_NOT_DECLINED. case_set_stage takes no reason, and
--    case_outcome_reason_set is a person's separate call, refused as
--    before for an Unfunded case.
--  * 186 case_macro_validate_actions: a set_stage outcome may be Unfunded.
--
--  * 246 case_csat_trigger_for and 281 case_csat_still_due (last section):
--    Unfunded is a loss like Declined, so no 'submitted' survey is queued
--    for a move into it and a queued one is no longer due once the case
--    is there.
--
-- Unchanged on purpose: a survey is still asked once per (case, trigger),
-- so Approved -> Funded queues no second request (verify file). 137's
-- case_apply_submission_status is superseded by 423's.
--
-- Apply in order, once. Re-applying 151 (also its overview), 181, 186, 214, 246, 281, 303 or
-- 423 restores an older body of a function restated here: re-run 424 after
-- it. Must be applied by a superuser or BYPASSRLS role that is also a
-- member of the role owning each function and the table it replaces (a
-- restored copy once had them owned by supabase_admin: 423 stopped partway
-- with "must be owner"); the scan below refuses first, hint FUNCTION_OWNER.
-- Asserted by supabase/ci/verify-case-funded-followups.sql.
-- ============================================================

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '424 must be applied by a superuser or BYPASSRLS role (it reads RLS-forced tables)';
  END IF;
END $$;

SET lock_timeout = '10s';

-- ---------- 0. Refusal, before any change (as 423) ----------

DO $$
DECLARE
  r      record;
  v_msg  text;
  v_hint text;
  -- every function this file creates or replaces
  v_fns  text[] := ARRAY[
    'public.case_status_map_set(uuid,text,text,text,real)',
    'public.case_status_map_targets(uuid)',
    'public.case_status_target_stage(uuid,text,text)',
    'public.case_status_map_overview(uuid)',
    'public.case_status_map_apply(uuid,text)',
    'public.case_rule_act_advance_stage(uuid,timestamp with time zone)',
    'public.case_files_ready_move(uuid)',
    'public.case_settings_set_files_ready_stages(uuid,uuid,text,text)',
    'public.case_sync_from_submission(uuid,timestamp with time zone,jsonb)',
    'public.case_macro_validate_actions(jsonb)',
    'public.case_csat_trigger_for(text,text,text)',
    'public.case_csat_still_due(uuid,uuid,text)'];
  v_sig  text;
BEGIN
  -- An object that exists under an owner whose rights this role does not
  -- hold (USAGE: a member that inherits, as replacing it needs)
  -- cannot be replaced or altered: refuse before the first change.
  FOREACH v_sig IN ARRAY v_fns LOOP
    SELECT format('function %s is owned by %s, which %s is not a member of; as %s or a superuser: ALTER FUNCTION %s OWNER TO %s; then re-run 424',
                  p.oid::regprocedure, pg_get_userbyid(p.proowner), current_user,
                  pg_get_userbyid(p.proowner), p.oid::regprocedure, current_user)
      INTO v_msg
      FROM pg_proc p
     WHERE p.oid = to_regprocedure(v_sig) AND NOT pg_has_role(current_user, p.proowner, 'USAGE');
    EXIT WHEN v_msg IS NOT NULL;
  END LOOP;
  IF v_msg IS NULL THEN
    SELECT format('table %s is owned by %s, which %s is not a member of; as %s or a superuser: ALTER TABLE %s OWNER TO %s; then re-run 424',
                  c.oid::regclass, pg_get_userbyid(c.relowner), current_user,
                  pg_get_userbyid(c.relowner), c.oid::regclass, current_user)
      INTO v_msg
      FROM pg_class c
     WHERE c.oid = to_regclass('public.case_status_stage_map') AND NOT pg_has_role(current_user, c.relowner, 'USAGE');
  END IF;
  IF v_msg IS NOT NULL THEN
    v_hint := 'FUNCTION_OWNER';
  ELSE
    SELECT m.account_id, m.status_key, m.stage INTO r FROM public.case_status_stage_map m
     WHERE m.stage IN ('Funded', 'Unfunded') LIMIT 1;
    -- (No scan for Approved: 151's CHECK has always refused it as a target, so
    -- no row can point there.)
    IF FOUND THEN
      v_msg := format('account %s maps status %s to the closing stage %s; remap or delete it, then re-run 424',
                      r.account_id, r.status_key, r.stage);
      v_hint := 'STATUS_MAP_FINAL_STAGE';
    END IF;
  END IF;
  PERFORM set_config('wacrm.m424_refused', coalesce(v_msg, ''), false);
  PERFORM set_config('wacrm.m424_hint', coalesce(v_hint, ''), false);
  IF v_msg IS NOT NULL THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF current_setting('wacrm.m424_refused', true) <> '' THEN
    RAISE EXCEPTION '424 refused, nothing changed (this session is now read-only; reconnect): %',
      current_setting('wacrm.m424_refused')
      USING ERRCODE = 'object_not_in_prerequisite_state', HINT = current_setting('wacrm.m424_hint');
  END IF;
END $$;

-- ---------- 1. The status map's target CHECK ----------

-- One statement: the DROP and the ADD commit together, so a lock timeout
-- leaves the old CHECK in place instead of none.
ALTER TABLE public.case_status_stage_map
  DROP CONSTRAINT IF EXISTS case_status_stage_map_stage_not_final,
  ADD CONSTRAINT case_status_stage_map_stage_not_final
    CHECK (stage NOT IN ('Approved', 'Funded', 'Unfunded', 'Declined', 'Withdrawn', 'Closed'));

-- ---------- 2. Functions, live bodies ----------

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
  IF v_key = 'APPROVED' OR (SELECT f.stage FROM public.case_final_result_for_status(p_status) f) IS NOT NULL THEN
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

-- 424: 151's body; the unmapped list leaves out APPROVED and every status
-- case_status_map_set refuses as final, and the mapped list a stored row for
-- such a status (it is never applied).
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
     AND m.status_key <> 'APPROVED'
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
         AND h.status_key <> 'APPROVED'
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
  'Owner/admin of the actor''s active account: {stages, mapped, unmapped} for the status map settings card. Migration 151; 424 leaves out APPROVED and every status that closes a case.';

CREATE OR REPLACE FUNCTION public.case_status_map_targets(p_account uuid)
 RETURNS text[]
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT coalesce(array_agg(t.stage ORDER BY t.rank, t.pos, t.stage), '{}')
    FROM (
      SELECT x.stage, min(x.rank) AS rank, min(x.pos) AS pos
        FROM (
          SELECT d.s AS stage, 0 AS rank, d.o::int AS pos
            FROM unnest(public.case_default_stages()) WITH ORDINALITY d(s, o)
          UNION ALL
          SELECT b.stage, 1, b.position FROM public.case_bank_stages b
           WHERE b.account_id = p_account
        ) x
       WHERE NOT public.case_stage_is_presub(x.stage)
         AND NOT public.case_stage_is_final(x.stage) AND x.stage <> 'Approved'   -- 424
       GROUP BY x.stage
    ) t
$function$
;

CREATE OR REPLACE FUNCTION public.case_status_target_stage(p_account uuid, p_bank text, p_status text)
 RETURNS text
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  WITH l AS (SELECT public.case_stages_for_bank(p_account, p_bank) AS stages)
  SELECT coalesce(
    (SELECT m.stage
       FROM public.case_status_stage_map m, l
      WHERE m.account_id = p_account
        AND m.status_key = public.case_status_key(p_status)
        AND m.stage = ANY (l.stages)
        AND NOT public.case_stage_is_presub(m.stage)
        AND NOT public.case_stage_is_final(m.stage) AND m.stage <> 'Approved'),   -- 424
    (SELECT s.stage
       FROM l, unnest(l.stages) AS s(stage)
      WHERE upper(s.stage) = regexp_replace(replace(upper(btrim(coalesce(p_status, ''))), '_', ' '),
                                            '[[:space:]]+', ' ', 'g')
        AND NOT public.case_stage_is_presub(s.stage)
        AND NOT public.case_stage_is_final(s.stage) AND s.stage <> 'Approved'   -- 424
      LIMIT 1))
$function$
;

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
  IF v_key = 'APPROVED' OR (SELECT f.stage FROM public.case_final_result_for_status(p_status) f) IS NOT NULL THEN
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

CREATE OR REPLACE FUNCTION public.case_rule_act_advance_stage(p_case uuid, p_now timestamp with time zone)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  c        public.cases%ROWTYPE;
  v_stages text[];
  v_pos    integer;
  v_next   text;
  v_done   text := coalesce(current_setting('app.case_rules_advanced', true), '');
BEGIN
  SELECT * INTO c FROM public.cases x WHERE x.id = p_case FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'case % not found', p_case USING ERRCODE = 'no_data_found', HINT = 'CASE_NOT_FOUND';
  END IF;
  -- 424: closed = final (cases_closed_when_final); an open case at Approved may advance.
  IF c.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'case % is at final stage %', p_case, c.stage USING ERRCODE = 'check_violation', HINT = 'FINAL_STAGE';
  END IF;
  c := public.case_rule_action_case(p_case);   -- MANAGED_EXTERNALLY
  IF p_case::text = ANY (string_to_array(nullif(v_done, ''), ',')) THEN
    RAISE EXCEPTION 'case % was already advanced in this transaction', p_case
      USING ERRCODE = 'check_violation', HINT = 'ADVANCE_CHAINED';
  END IF;
  IF c.bank_code IS NOT NULL THEN
    -- Holds off case_bank_stages_set until this move commits (as case_set_stage).
    PERFORM 1 FROM public.case_banks b WHERE b.account_id = c.account_id AND b.code = c.bank_code FOR SHARE;
  END IF;
  v_stages := public.case_stages_for_bank(c.account_id, c.bank_code);
  v_pos := array_position(v_stages, c.stage);
  v_next := CASE WHEN v_pos IS NOT NULL THEN v_stages[v_pos + 1] END;
  IF v_next IS NULL THEN
    RAISE EXCEPTION 'case %: stage % has no next stage', p_case, c.stage
      USING ERRCODE = 'check_violation', HINT = 'NO_NEXT_STAGE';
  END IF;
  -- 424: a rule never closes a case (it sets no closed_at or outcome), nor
  -- decides an approval: Approved comes from Compass or a person.
  IF public.case_stage_is_final(v_next) OR v_next = 'Approved' THEN
    RAISE EXCEPTION 'case %: next stage % is an outcome', p_case, v_next
      USING ERRCODE = 'check_violation', HINT = 'FINAL_STAGE';
  END IF;
  -- 130's rules, with case_set_stage's hints.
  IF public.case_stage_is_presub(v_next) AND NOT public.case_stage_is_presub(c.stage) THEN
    RAISE EXCEPTION 'case %: pre-submission stage % cannot be re-entered after submission', p_case, v_next
      USING ERRCODE = 'check_violation', HINT = 'PRESUB_REENTRY';
  END IF;
  IF c.group_id IS NULL AND NOT public.case_stage_is_presub(v_next) THEN
    RAISE EXCEPTION 'case %: stage % needs a submission', p_case, v_next
      USING ERRCODE = 'check_violation', HINT = 'SUBMISSION_REQUIRED';
  END IF;
  PERFORM set_config('app.case_rules_advanced', concat_ws(',', nullif(v_done, ''), p_case::text), true);
  UPDATE public.cases x SET stage = v_next, closed_at = NULL WHERE x.id = p_case;
  INSERT INTO public.case_stage_history (case_id, account_id, from_stage, to_stage, outcome, actor_id, actor_role)
  VALUES (p_case, c.account_id, c.stage, v_next, c.outcome, NULL, 'system:rules');
  -- The hooks skip while rules fire, so the move's own rules fire here;
  -- like the hook, a failure there never undoes the move.
  BEGIN
    PERFORM public.case_rules_fire('stage_changed', p_case, p_now);
    PERFORM public.case_rules_fire('stage_entered', p_case, p_now, v_next);
  EXCEPTION WHEN others THEN
    RAISE WARNING 'case rules after advancing case % failed: %', p_case, SQLERRM;
  END;
  RETURN v_next;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.case_files_ready_move(p_case uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  c  public.cases%ROWTYPE;
  st record;
BEGIN
  SELECT * INTO c FROM public.cases x WHERE x.id = p_case FOR NO KEY UPDATE;
  IF NOT FOUND OR c.closed_at IS NOT NULL THEN   -- 424: closed = final; Approved is open
    RETURN false;
  END IF;
  SELECT * INTO st FROM public.case_files_settings(c.account_id);
  IF NOT st.files_ready_move OR st.files_ready_from_stage IS NULL OR st.files_ready_to_stage IS NULL
     OR public.case_managed_externally(c.account_id)
     OR c.stage <> st.files_ready_from_stage
     OR st.files_ready_to_stage = 'Approved' OR public.case_stage_is_final(st.files_ready_to_stage)   -- 424: as the setter
     OR NOT (st.files_ready_to_stage = ANY (public.case_stages_for_bank(c.account_id, c.bank_code)))
     OR NOT public.case_file_ready(c.id) THEN
    RETURN false;
  END IF;
  UPDATE public.cases x SET stage = st.files_ready_to_stage WHERE x.id = c.id;
  INSERT INTO public.case_stage_history (case_id, account_id, from_stage, to_stage, outcome, actor_id, actor_role)
  VALUES (c.id, c.account_id, c.stage, st.files_ready_to_stage, c.outcome, NULL, 'system:files');
  PERFORM public.case_note_add_system(c.id, 'system:files',
    coalesce('@' || c.coordinator_id::text || ' ', '')
    || 'File ready: every required document is received and checked; the case moved to '
    || st.files_ready_to_stage || '.');
  RETURN true;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.case_settings_set_files_ready_stages(p_actor uuid, p_account uuid, p_from text, p_to text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_role   text;
  v_stages text[];
  v_from   integer;
  v_to     integer;
BEGIN
  v_role := public.case_account_role(p_account, p_actor);
  IF v_role IS NULL OR v_role NOT IN ('super_admin', 'admin') THEN
    RAISE EXCEPTION 'NOT_ALLOWED: % may not change the case settings of %', p_actor, p_account
      USING ERRCODE = 'insufficient_privilege', HINT = 'NOT_ALLOWED';
  END IF;
  IF (p_from IS NULL) <> (p_to IS NULL) THEN
    RAISE EXCEPTION 'SETTING_INVALID: set both File ready stages or neither'
      USING ERRCODE = 'check_violation', HINT = 'SETTING_INVALID';
  END IF;
  IF p_from IS NOT NULL THEN
    v_stages := public.case_stages_for_bank(p_account, NULL);
    v_from := array_position(v_stages, p_from);
    v_to := array_position(v_stages, p_to);
    IF v_from IS NULL OR v_to IS NULL THEN
      RAISE EXCEPTION 'SETTING_INVALID: % / % is not in the default stage list', p_from, p_to
        USING ERRCODE = 'check_violation', HINT = 'SETTING_INVALID';
    END IF;
    IF public.case_stage_is_presub(p_from) OR public.case_stage_is_presub(p_to) THEN
      RAISE EXCEPTION 'SETTING_INVALID: a pre-submission stage cannot be a File ready stage'
        USING ERRCODE = 'check_violation', HINT = 'SETTING_INVALID';
    END IF;
    -- 424: a closing stage, or Approved (automation never decides an approval).
    IF public.case_stage_is_final(p_from) OR public.case_stage_is_final(p_to) OR 'Approved' IN (p_from, p_to) THEN
      RAISE EXCEPTION 'SETTING_INVALID: a final stage cannot be a File ready stage'
        USING ERRCODE = 'check_violation', HINT = 'SETTING_INVALID';
    END IF;
    IF v_from >= v_to THEN
      RAISE EXCEPTION 'SETTING_INVALID: % must come before %', p_from, p_to
        USING ERRCODE = 'check_violation', HINT = 'SETTING_INVALID';
    END IF;
  END IF;
  INSERT INTO public.case_account_settings AS s (account_id, files_ready_from_stage, files_ready_to_stage,
    updated_at, updated_by)
  VALUES (p_account, p_from, p_to, now(), p_actor)
  ON CONFLICT (account_id) DO UPDATE
    SET files_ready_from_stage = EXCLUDED.files_ready_from_stage,
        files_ready_to_stage = EXCLUDED.files_ready_to_stage,
        updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by;
  RETURN p_from IS NOT NULL;
END;
$function$
;

CREATE OR REPLACE FUNCTION public.case_sync_from_submission(p_group uuid, p_changed_at timestamp with time zone, p_patch jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  c          public.cases%ROWTYPE;
  v_patch    jsonb := coalesce(p_patch, '{}'::jsonb);
  v_bank     text;
  v_product  text;
  v_amount   numeric;
  v_url      text;
  v_stage    text;
  v_target   text;
  v_final    boolean := false;
  v_outcome  text;
  v_code     text;
  v_text     text;
  v_changes  text[] := '{}';
  v_rejected jsonb := '[]'::jsonb;
  d          jsonb;
  v_key      text;
  v_status   text;
  v_file     text;
  v_at       timestamptz;
  v_old      public.case_documents%ROWTYPE;
  v_ended    timestamptz;
  v_claim    boolean := false;
  v_token    timestamptz;
BEGIN
  SELECT * INTO c FROM public.cases x WHERE x.group_id = p_group FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('applied', false, 'reason', 'no_case');
  END IF;
  -- Validated before the stale comparison, so an invalid changed_at is
  -- refused even when it would also be stale.
  IF p_changed_at IN ('infinity'::timestamptz, '-infinity'::timestamptz) THEN
    RAISE EXCEPTION 'CHANGED_AT_INVALID: changed_at % is not a date', p_changed_at
      USING ERRCODE = 'P0001', HINT = 'CHANGED_AT_INVALID';
  END IF;
  IF p_changed_at IS NOT NULL AND c.external_changed_at IS NOT NULL AND p_changed_at < c.external_changed_at THEN
    RETURN jsonb_build_object('applied', false, 'reason', 'stale');
  END IF;

  -- Validate every scalar before the first write.
  v_bank := nullif(v_patch->>'bank', '');
  IF v_bank IS NOT NULL AND v_bank !~ '^[A-Z0-9_]{2,32}$' THEN
    RAISE EXCEPTION 'BANK_INVALID: bank % is not a bank code', v_bank USING ERRCODE = 'P0001', HINT = 'BANK_INVALID';
  END IF;
  v_product := v_patch->>'product';
  IF v_product IS NOT NULL AND (v_product ~ '^[[:space:]]*$' OR char_length(v_product) > 200) THEN
    RAISE EXCEPTION 'PRODUCT_INVALID: product must be 1-200 characters' USING ERRCODE = 'P0001', HINT = 'PRODUCT_INVALID';
  END IF;
  IF v_patch ? 'amount' AND jsonb_typeof(v_patch->'amount') <> 'null' THEN
    BEGIN
      v_amount := (v_patch->>'amount')::numeric;
    EXCEPTION WHEN OTHERS THEN
      v_amount := NULL;
    END;
    IF v_amount IS NULL OR v_amount < 0 OR v_amount = 'NaN'::numeric OR round(v_amount, 2) >= 1e16 THEN
      RAISE EXCEPTION 'AMOUNT_INVALID: amount % is not an amount', v_patch->>'amount'
        USING ERRCODE = 'P0001', HINT = 'AMOUNT_INVALID';
    END IF;
  END IF;
  v_url := v_patch->>'external_url';
  IF v_url IS NOT NULL AND (v_url !~ '^https://[^[:space:]]+$' OR char_length(v_url) > 2048) THEN
    RAISE EXCEPTION 'EXTERNAL_URL_INVALID: external_url must be an https URL of at most 2048 characters'
      USING ERRCODE = 'P0001', HINT = 'EXTERNAL_URL_INVALID';
  END IF;
  v_stage := v_patch->>'stage';

  -- Details. The stage the case will be at decides the bank check.
  IF v_bank IS NOT NULL AND v_bank IS DISTINCT FROM c.bank_code THEN
    INSERT INTO public.case_banks (account_id, code, name) VALUES (c.account_id, v_bank, v_bank)
    ON CONFLICT ON CONSTRAINT case_banks_pkey DO NOTHING;
    PERFORM 1 FROM public.case_banks b WHERE b.account_id = c.account_id AND b.code = v_bank FOR SHARE;
    v_target := coalesce(v_stage, c.stage);
    IF NOT (v_target = ANY (public.case_stages_for_bank(c.account_id, v_bank))) THEN
      RAISE EXCEPTION 'STAGE_NOT_IN_BANK: stage % is not in bank %''s list', v_target, v_bank
        USING ERRCODE = 'P0001', HINT = 'STAGE_NOT_IN_BANK';
    END IF;
    UPDATE public.cases SET bank_code = v_bank WHERE id = c.id;
    INSERT INTO public.case_detail_log (case_id, account_id, field, from_value, to_value, actor_id, actor_role)
    VALUES (c.id, c.account_id, 'bank_code', c.bank_code, v_bank, NULL, 'api');
    v_changes := v_changes || 'bank_code'::text;
    c.bank_code := v_bank;
  ELSIF c.bank_code IS NOT NULL THEN
    PERFORM 1 FROM public.case_banks b WHERE b.account_id = c.account_id AND b.code = c.bank_code FOR SHARE;
  END IF;
  IF v_product IS NOT NULL AND v_product IS DISTINCT FROM c.product THEN
    UPDATE public.cases SET product = v_product WHERE id = c.id;
    INSERT INTO public.case_detail_log (case_id, account_id, field, from_value, to_value, actor_id, actor_role)
    VALUES (c.id, c.account_id, 'product', c.product, v_product, NULL, 'api');
    v_changes := v_changes || 'product'::text;
    c.product := v_product;
  END IF;
  IF v_amount IS NOT NULL AND round(v_amount, 2) IS DISTINCT FROM c.amount THEN
    UPDATE public.cases SET amount = v_amount WHERE id = c.id;
    INSERT INTO public.case_detail_log (case_id, account_id, field, from_value, to_value, actor_id, actor_role)
    VALUES (c.id, c.account_id, 'amount', c.amount::text, round(v_amount, 2)::text, NULL, 'api');
    v_changes := v_changes || 'amount'::text;
  END IF;
  IF v_url IS NOT NULL AND v_url IS DISTINCT FROM c.external_url THEN
    UPDATE public.cases SET external_url = v_url WHERE id = c.id;
    v_changes := v_changes || 'external_url'::text;
  END IF;

  -- Stage (122/130's move rules, the API's actor).
  IF v_stage IS NOT NULL AND v_stage IS DISTINCT FROM c.stage THEN
    IF NOT (v_stage = ANY (public.case_stages_for_bank(c.account_id, c.bank_code))) THEN
      RAISE EXCEPTION 'UNKNOWN_STAGE: stage % is not configured for bank %', v_stage, coalesce(c.bank_code, '(default)')
        USING ERRCODE = 'P0001', HINT = 'UNKNOWN_STAGE';
    END IF;
    IF public.case_stage_is_presub(v_stage) THEN
      RAISE EXCEPTION 'PRESUB_REENTRY: pre-submission stage % cannot be re-entered after submission', v_stage
        USING ERRCODE = 'P0001', HINT = 'PRESUB_REENTRY';
    END IF;
    IF c.stage = 'Closed' THEN
      RAISE EXCEPTION 'CASE_CLOSED: case % is closed', c.id USING ERRCODE = 'P0001', HINT = 'CASE_CLOSED';
    END IF;
    -- 423: a closed case at a final stage other than Closed (a legacy approval too).
    IF c.closed_at IS NOT NULL AND v_stage <> 'Closed' THEN
      RAISE EXCEPTION 'FINAL_STAGE: case % is at final stage %', c.id, c.stage
        USING ERRCODE = 'P0001', HINT = 'FINAL_STAGE';
    END IF;
    v_final := public.case_stage_is_final(v_stage);   -- 423
    v_outcome := coalesce(public.case_outcome_for_stage(v_stage), c.outcome);
    SELECT g.ended_at INTO v_ended FROM public.submission_groups g
     WHERE g.id = c.group_id AND g.status = 'ENDED';
    -- case_set_stage's claim: a final move on a group not yet ended takes
    -- the group-end claim in this locked update, so the case sweeper
    -- (case_pending_group_end) never ends the same group concurrently.
    -- The route ends it with the returned token (CaseStore.endClaimedGroup).
    v_claim := v_final AND c.group_end_claimed_at IS NULL AND c.group_ended_at IS NULL AND v_ended IS NULL;
    v_token := CASE WHEN v_claim THEN now() END;
    UPDATE public.cases x
       SET stage = v_stage,
           outcome = v_outcome,
           closed_at = CASE WHEN v_final THEN coalesce(x.closed_at, now()) ELSE NULL END,
           group_ended_at = CASE WHEN v_final THEN coalesce(x.group_ended_at, v_ended) ELSE x.group_ended_at END,
           group_end_claimed_at = CASE WHEN v_claim THEN v_token ELSE x.group_end_claimed_at END
     WHERE x.id = c.id;
    INSERT INTO public.case_stage_history (case_id, account_id, from_stage, to_stage, outcome, actor_id, actor_role)
    VALUES (c.id, c.account_id, c.stage, v_stage, v_outcome, NULL, 'api');
    v_changes := v_changes || 'stage'::text;
    c.stage := v_stage;
    c.outcome := v_outcome;
  END IF;

  -- Outcome reason: once, 127/130's rules; refusals are reported.
  -- 424: an Unfunded close drops a reason, neither stored nor refused:
  -- case_outcome_reasons holds Declined/Withdrawn reasons only, and no
  -- reason list exists for Unfunded yet.
  v_code := v_patch->>'outcome_code';
  IF v_code IS NOT NULL AND c.outcome IS DISTINCT FROM 'Unfunded' THEN
    v_text := CASE WHEN v_patch->>'outcome_text' ~ '^[[:space:]]*$' THEN NULL ELSE v_patch->>'outcome_text' END;
    IF v_code NOT IN ('INCOMPLETE_DOCS', 'CREDIT_POLICY', 'INCOME_INSUFFICIENT', 'KYC_AML',
                      'CUSTOMER_WITHDREW', 'OTHER', 'NO_RESPONSE') THEN
      v_rejected := v_rejected || jsonb_build_object('key', 'outcome_reason', 'error', 'REASON_INVALID');
    ELSIF char_length(v_text) > 500 THEN
      v_rejected := v_rejected || jsonb_build_object('key', 'outcome_reason', 'error', 'REASON_TEXT_TOO_LONG');
    ELSIF c.outcome IS NULL OR c.outcome NOT IN ('Declined', 'Withdrawn') THEN
      v_rejected := v_rejected || jsonb_build_object('key', 'outcome_reason', 'error', 'OUTCOME_NOT_DECLINED');
    ELSIF v_code = 'NO_RESPONSE' AND c.outcome <> 'Withdrawn' THEN
      v_rejected := v_rejected || jsonb_build_object('key', 'outcome_reason', 'error', 'OUTCOME_REASON');
    ELSE
      INSERT INTO public.case_outcome_reasons (case_id, account_id, reason_code, reason_text, outcome, actor_id, actor_role)
      VALUES (c.id, c.account_id, v_code, v_text, c.outcome, NULL, 'api')
      ON CONFLICT (case_id) DO NOTHING;
      IF FOUND THEN
        v_changes := v_changes || 'outcome_reason'::text;
      ELSE
        v_rejected := v_rejected || jsonb_build_object('key', 'outcome_reason', 'error', 'REASON_ALREADY_SET');
      END IF;
    END IF;
  END IF;

  -- Documents.
  IF jsonb_typeof(v_patch->'documents') = 'array' THEN
    FOR d IN SELECT x FROM jsonb_array_elements(v_patch->'documents') x LOOP
      v_key := CASE WHEN jsonb_typeof(d) = 'object' THEN d->>'key' END;
      v_status := CASE WHEN jsonb_typeof(d) = 'object' THEN d->>'status' END;
      v_file := CASE WHEN jsonb_typeof(d) = 'object' THEN nullif(d->>'file_ref', '') END;
      IF v_key IS NULL OR v_key !~ '^[a-z0-9_]{1,64}$' THEN
        v_rejected := v_rejected || jsonb_build_object('key', v_key, 'error', 'DOC_KEY_INVALID');
        CONTINUE;
      END IF;
      IF v_status IS NULL OR v_status NOT IN ('requested', 'received', 'rejected') THEN
        v_rejected := v_rejected || jsonb_build_object('key', v_key, 'error', 'STATUS_INVALID');
        CONTINUE;
      END IF;
      SELECT * INTO v_old FROM public.case_documents o WHERE o.case_id = c.id AND o.doc_key = v_key;
      IF NOT FOUND AND NOT EXISTS (
           SELECT 1 FROM public.case_doc_requirements r
            WHERE r.account_id = c.account_id AND r.bank_code = c.bank_code
              AND lower(btrim(r.product)) = lower(btrim(c.product)) AND r.doc_key = v_key) THEN
        v_rejected := v_rejected || jsonb_build_object('key', v_key, 'error', 'DOC_NOT_REQUIRED');
        CONTINUE;
      END IF;
      IF v_status = 'received' THEN
        v_file := coalesce(v_file, 'external');
      ELSE
        v_file := NULL;
      END IF;
      IF v_file IS NOT NULL AND v_file !~ '^[A-Za-z0-9_:-][A-Za-z0-9._:-]{0,127}$' THEN
        v_rejected := v_rejected || jsonb_build_object('key', v_key, 'error', 'FILE_REF_INVALID');
        CONTINUE;
      END IF;
      v_at := NULL;
      IF d ? 'received_at' AND jsonb_typeof(d->'received_at') = 'string' THEN
        BEGIN
          v_at := (d->>'received_at')::timestamptz;
        EXCEPTION WHEN OTHERS THEN
          v_at := NULL;
        END;
        IF v_at IS NULL OR v_at IN ('infinity'::timestamptz, '-infinity'::timestamptz) THEN
          v_rejected := v_rejected || jsonb_build_object('key', v_key, 'error', 'RECEIVED_AT_INVALID');
          CONTINUE;
        END IF;
      END IF;
      IF v_old.case_id IS NOT NULL AND v_old.status = v_status AND v_old.file_ref IS NOT DISTINCT FROM v_file THEN
        CONTINUE;  -- same status: no-op
      END IF;
      INSERT INTO public.case_documents AS o (case_id, account_id, doc_key, status, file_ref, updated_by, updated_at)
      VALUES (c.id, c.account_id, v_key, v_status, v_file, NULL, coalesce(v_at, now()))
      ON CONFLICT ON CONSTRAINT case_documents_pkey DO UPDATE
        SET status = EXCLUDED.status, file_ref = EXCLUDED.file_ref,
            updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at;
      v_changes := v_changes || ('document:' || v_key);
    END LOOP;
  END IF;

  IF p_changed_at IS NOT NULL THEN
    UPDATE public.cases x SET external_changed_at = greatest(x.external_changed_at, p_changed_at) WHERE x.id = c.id;
  END IF;

  RETURN jsonb_build_object('applied', true, 'case_id', c.id, 'stage', c.stage, 'outcome', c.outcome, 'final', v_final,
                            'group_end_token', v_token, 'rejected', v_rejected, 'changes', to_jsonb(v_changes));
END;
$function$
;

CREATE OR REPLACE FUNCTION public.case_macro_validate_actions(p_actions jsonb)
 RETURNS void
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO ''
AS $function$
DECLARE
  a         jsonb;
  i         int := 0;
  k         text;
  v_kind    text;
  v_allowed text[];
BEGIN
  IF p_actions IS NULL OR jsonb_typeof(p_actions) <> 'array' THEN
    PERFORM public.case_macro_action_refuse(0, 'actions must be an array');
  END IF;
  IF jsonb_array_length(p_actions) NOT BETWEEN 1 AND 10 THEN
    PERFORM public.case_macro_action_refuse(0, 'a macro has 1..10 actions');
  END IF;
  FOR a IN SELECT x FROM jsonb_array_elements(p_actions) x LOOP
    IF jsonb_typeof(a) <> 'object' OR jsonb_typeof(a -> 'kind') IS DISTINCT FROM 'string' THEN
      PERFORM public.case_macro_action_refuse(i, 'an action is an object with a string kind');
    END IF;
    v_kind := a ->> 'kind';
    v_allowed := CASE v_kind
      WHEN 'add_task'          THEN ARRAY['kind', 'templateKey', 'dueHours', 'ownerRole']
      WHEN 'add_note'          THEN ARRAY['kind', 'body']
      WHEN 'set_stage'         THEN ARRAY['kind', 'stage', 'outcome']
      WHEN 'request_documents' THEN ARRAY['kind']
    END;
    IF v_allowed IS NULL THEN
      PERFORM public.case_macro_action_refuse(i, format('unknown kind %s', left(v_kind, 64)));
    END IF;
    FOR k IN SELECT jsonb_object_keys(a) LOOP
      IF NOT (k = ANY (v_allowed)) THEN
        PERFORM public.case_macro_action_refuse(i, format('unknown key %s for %s', left(k, 64), v_kind));
      END IF;
    END LOOP;

    IF v_kind = 'add_task' THEN
      -- 123's template key shape; a title-only task could never run
      IF jsonb_typeof(a -> 'templateKey') IS DISTINCT FROM 'string'
         OR (a ->> 'templateKey') !~ '^[a-z0-9_]{1,64}$' THEN
        PERFORM public.case_macro_action_refuse(i, 'add_task needs a templateKey (a-z, 0-9, _; 1..64)');
      END IF;
      -- CASE, not OR: OR does not promise to skip the cast on a non-integer
      IF a ? 'dueHours' AND NOT (CASE
           WHEN jsonb_typeof(a -> 'dueHours') = 'number' AND (a ->> 'dueHours') ~ '^[0-9]{1,4}$'
             THEN (a ->> 'dueHours')::int BETWEEN 1 AND 8760
           ELSE false END) THEN
        PERFORM public.case_macro_action_refuse(i, 'dueHours must be an integer 1..8760');
      END IF;
      IF jsonb_typeof(a -> 'ownerRole') IS DISTINCT FROM 'string'
         OR (a ->> 'ownerRole') NOT IN ('agent', 'coordinator', 'me') THEN
        PERFORM public.case_macro_action_refuse(i, 'ownerRole must be agent, coordinator or me');
      END IF;
    ELSIF v_kind = 'add_note' THEN
      IF jsonb_typeof(a -> 'body') IS DISTINCT FROM 'string'
         OR (a ->> 'body') ~ '^[[:space:]]*$' OR char_length(a ->> 'body') > 4000 THEN
        PERFORM public.case_macro_action_refuse(i, 'body must be 1..4000 characters');
      END IF;
    ELSIF v_kind = 'set_stage' THEN
      IF jsonb_typeof(a -> 'stage') IS DISTINCT FROM 'string'
         OR (a ->> 'stage') ~ '^[[:space:]]*$' OR char_length(a ->> 'stage') > 60 THEN
        PERFORM public.case_macro_action_refuse(i, 'stage must be 1..60 characters');
      END IF;
      IF a ? 'outcome' AND (jsonb_typeof(a -> 'outcome') <> 'string'
                            OR (a ->> 'outcome') NOT IN ('Approved', 'Declined', 'Withdrawn', 'Unfunded')) THEN   -- 424
        PERFORM public.case_macro_action_refuse(i, 'outcome must be Approved, Declined, Withdrawn or Unfunded');
      END IF;
    END IF;
    i := i + 1;
  END LOOP;
END;
$function$
;

-- ============================================================
-- CSAT (246 case_csat_trigger_for, 281 case_csat_still_due): Unfunded is
-- a loss. Restated from the live bodies; only the lines marked 424 differ.
-- ============================================================

-- 'submitted' when a stage write takes a case out of the pre-submission
-- stages to a stage that does not close it (case_stage_is_final: Funded,
-- Unfunded, Declined, Withdrawn, Closed); 'approved' on Approved, stage or
-- outcome (Funded closes with the outcome Approved). Mirrored by
-- csatTriggerFor (src/lib/cases/csat.ts).
CREATE OR REPLACE FUNCTION public.case_csat_trigger_for(p_from text, p_to text, p_outcome text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
           WHEN p_to = 'Approved' OR p_outcome = 'Approved' THEN 'approved'
           WHEN p_to IS NOT NULL AND NOT public.case_stage_is_presub(p_to)
                AND NOT public.case_stage_is_final(p_to)   -- 424
                AND (p_from IS NULL OR public.case_stage_is_presub(p_from)) THEN 'submitted'
         END
$$;

-- The case as it is now, by the rules of case_csat_trigger_for. A
-- 'submitted' request stays due at Funded (outcome Approved, as an
-- approved case's did) but not at Unfunded, Declined, Withdrawn or Closed.
-- An 'approved' request is due only while the case is approved: one moved
-- on to Unfunded before it went out has outcome Unfunded, so it is not due.
CREATE OR REPLACE FUNCTION public.case_csat_still_due(p_account uuid, p_case uuid, p_trigger text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce((
    SELECT CASE
             WHEN k.stage = 'Approved' OR k.outcome = 'Approved' THEN true
             WHEN p_trigger = 'approved' THEN false
             ELSE NOT public.case_stage_is_presub(k.stage)
                  AND k.stage NOT IN ('Unfunded', 'Declined', 'Withdrawn', 'Closed')   -- 424
           END
      FROM public.cases k WHERE k.id = p_case AND k.account_id = p_account), false)
$$;

RESET lock_timeout;
