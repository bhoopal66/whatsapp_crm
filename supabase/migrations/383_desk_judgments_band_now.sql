-- ============================================================
-- 383_desk_judgments_band_now.sql — the band a sorter sees is the band
-- the answer earns NOW, under the workspace's current thresholds.
--
-- 373's desk_judgments_shown returned the band stored when Jev answered.
-- So when 367's daily precision check switched a question's Strong band
-- off (desk_judge_thresholds.demoted_at), uploads already waiting kept
-- showing "Strong" until they were sorted; and a threshold an owner
-- raised later left the older answers at their old band.
--
--  * desk_judgments_shown, restated: the same rows 373 returns (a sorter
--    in scope, an upload still waiting, its bank still in mode 'on', the
--    newest judgment per question that was shown when recorded), with
--    the band worked out again from p_answer and the question's current
--    thresholds: Strong only while its Strong threshold is set, not
--    demoted and met; else Possible while its Possible threshold is set
--    and met; else the answer is not returned. The current thresholds
--    decide both ways (one an owner lowers applies too), but an answer
--    that earned no band when it was recorded is never shown. Same
--    signature, columns and refusals as 373.
--
-- Restates 373's function: apply in order, once (re-running 373 after
-- this file brings the stored band back; re-run 383 after it).
-- PRIVILEGES: unchanged (CREATE OR REPLACE keeps 373's: service_role
-- only). Apply after 373. Re-runnable. Asserted by
-- supabase/ci/verify-desk-judgments-band-now.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF to_regprocedure('public.desk_judgments_shown(uuid, uuid, uuid)') IS NULL
     OR to_regclass('public.desk_judge_thresholds') IS NULL THEN
    RAISE EXCEPTION '383: apply 367 and 373 first';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.desk_judgments_shown(p_actor uuid, p_account uuid, p_item uuid)
RETURNS TABLE (question_id text, answer text, band text, mode text, shown boolean)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  i public.intake_items%ROWTYPE;
BEGIN
  IF p_actor IS NULL OR p_account IS NULL OR NOT public.intake_is_sorter(p_actor, p_account) THEN
    PERFORM public.desk_refuse('desk_judgments_shown', 'NOT_ALLOWED', 'not a sorter of this workspace');
  END IF;
  SELECT * INTO i FROM public.intake_items x WHERE x.id = p_item;
  IF NOT FOUND OR i.account_id IS DISTINCT FROM p_account OR i.state <> 'untagged'
     OR NOT public.intake_scope_ok(p_actor, p_account, i.queue_bank_code)
     OR public.desk_judge_mode_for(p_account, coalesce(i.bank_code, i.queue_bank_code)) <> 'on' THEN
    RETURN;
  END IF;
  RETURN QUERY
  WITH newest AS (
    SELECT DISTINCT ON (j.question_id) j.question_id, j.answer, j.p_answer, j.mode, j.shown
      FROM public.desk_judgments j
     WHERE j.item_id = i.id AND j.account_id = p_account
       AND j.shown AND j.mode = 'on' AND j.band IN ('strong', 'possible')
     ORDER BY j.question_id, j.created_at DESC, j.id
  ), now_band AS (
    SELECT n.*,
           CASE
             WHEN t.strong IS NOT NULL AND t.demoted_at IS NULL AND n.p_answer >= t.strong THEN 'strong'
             WHEN t.possible IS NOT NULL AND n.p_answer >= t.possible THEN 'possible'
             ELSE 'none'
           END AS band_now
      FROM newest n
      LEFT JOIN public.desk_judge_thresholds t
        ON t.account_id = p_account AND t.question_id = n.question_id
  )
  SELECT b.question_id, b.answer, b.band_now, b.mode, b.shown
    FROM now_band b
   WHERE b.band_now <> 'none'
   ORDER BY b.question_id;
END;
$$;

COMMENT ON FUNCTION public.desk_judgments_shown(uuid, uuid, uuid) IS
  'Jev''s shown judgments on one waiting upload, for a sorter who may sort it, while its bank is in mode on; the band is the one the answer earns under the current thresholds (373, 383). Advice only.';
