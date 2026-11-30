-- ============================================================
-- 373_desk_judgments_read.sql — the sorter's read of Jev's SHOWN
-- judgments on one upload (367 stored them; nothing could read them).
--
--  * desk_judgments_shown(p_actor, p_account, p_item): the newest
--    judgment per question of one upload that 367 stored as shown
--    (mode 'on', band Strong or Possible), and only while the upload's
--    bank is STILL in mode 'on' (desk_judge_mode_for): a bank switched
--    back to shadow or off, or Jev switched off, shows nothing again.
--    Option labels and the band only: no probabilities, no hash.
--  * Who: a sorter of the workspace (intake_is_sorter, else NOT_ALLOWED,
--    like intake_queue_list), for an upload still waiting to be sorted
--    in a queue they may sort (intake_scope_ok). Any other upload (another
--    workspace's, another bank's queue, already sorted, unknown) answers
--    no rows, so the read tells nobody anything about it.
--
-- Advice only: this reads; nothing here files, links, rejects, changes a
-- stage or sends anything. A person always decides.
-- PRIVILEGES: SECURITY DEFINER, search_path '', service_role only (the
-- app calls it with the caller's ACTIVE account). Apply after 367.
-- Re-runnable. Asserted by supabase/ci/verify-desk-judgments-read.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF to_regclass('public.desk_judgments') IS NULL
     OR to_regprocedure('public.desk_judge_mode_for(uuid, text)') IS NULL THEN
    RAISE EXCEPTION '373: apply 367 first';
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
  SELECT DISTINCT ON (j.question_id) j.question_id, j.answer, j.band, j.mode, j.shown
    FROM public.desk_judgments j
   WHERE j.item_id = i.id AND j.account_id = p_account
     AND j.shown AND j.mode = 'on' AND j.band IN ('strong', 'possible')
   ORDER BY j.question_id, j.created_at DESC, j.id;
END;
$$;

COMMENT ON FUNCTION public.desk_judgments_shown(uuid, uuid, uuid) IS
  'Jev''s shown judgments on one waiting upload, for a sorter who may sort it, while its bank is in mode on (373). Advice only.';

REVOKE ALL ON FUNCTION public.desk_judgments_shown(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.desk_judgments_shown(uuid, uuid, uuid) TO service_role;
