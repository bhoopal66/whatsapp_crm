-- ============================================================
-- 461: a deal's next step and, when it is lost, why.
--
-- A pipeline review asks "what is the next step, and by when?" and a
-- loss review "why did we lose it?". Neither had a place: the next step
-- lived in notes or an open task, the reason in free notes.
--
--   * deals.next_step: what happens next, short text (<= 200).
--   * deals.next_step_due: by when (a date), optional; it needs a
--     next_step (a date with no step is refused).
--   * deals.lost_reason: one of price, competitor, timing, no_response,
--     not_eligible, other; deals.lost_note: a few words more (<= 500).
--     Both belong to a lost deal only: when a deal is not lost they are
--     cleared by deals_loss_reason_scope (a reopened deal forgets why it
--     was lost; a reason sent with a deal that is not lost is dropped).
--     Marking a deal lost does not require a reason: an old client, an
--     automation or the chat-tag trigger may close a deal without one.
--
-- Free text (next_step, lost_note) can name the customer, so a PDPL
-- erasure clears both, through a privacy_extensions erase function
-- (229); the export already carries them (221 exports the whole deals
-- row). Who may write them is who may write the deal (deals' own row
-- rules); nothing new to grant.
--
-- Re-runnable: IF NOT EXISTS / DROP ... IF EXISTS / CREATE OR REPLACE /
-- ON CONFLICT. Needs 229 (privacy_extensions). Asserted by
-- supabase/ci/verify-deal-next-step.sql.
-- ============================================================

DO $$
BEGIN
  IF to_regclass('public.privacy_extensions') IS NULL THEN
    RAISE EXCEPTION '461: apply 229 first (privacy_extensions)';
  END IF;
END $$;

SET lock_timeout = '5s';

ALTER TABLE public.deals ADD COLUMN IF NOT EXISTS next_step text NULL;
ALTER TABLE public.deals ADD COLUMN IF NOT EXISTS next_step_due date NULL;
ALTER TABLE public.deals ADD COLUMN IF NOT EXISTS lost_reason text NULL;
ALTER TABLE public.deals ADD COLUMN IF NOT EXISTS lost_note text NULL;

-- One statement per table: the table is never without its checks.
ALTER TABLE public.deals
  DROP CONSTRAINT IF EXISTS deals_next_step_check,
  ADD CONSTRAINT deals_next_step_check
    CHECK (next_step IS NULL OR char_length(next_step) BETWEEN 1 AND 200),
  DROP CONSTRAINT IF EXISTS deals_next_step_due_check,
  ADD CONSTRAINT deals_next_step_due_check
    CHECK (next_step_due IS NULL OR next_step IS NOT NULL),
  DROP CONSTRAINT IF EXISTS deals_lost_reason_check,
  ADD CONSTRAINT deals_lost_reason_check
    CHECK (lost_reason IS NULL OR lost_reason IN
      ('price', 'competitor', 'timing', 'no_response', 'not_eligible', 'other')),
  DROP CONSTRAINT IF EXISTS deals_lost_note_check,
  ADD CONSTRAINT deals_lost_note_check
    CHECK (lost_note IS NULL OR char_length(lost_note) BETWEEN 1 AND 500);

COMMENT ON COLUMN public.deals.next_step IS
  'What happens next on the deal, short text (461). NULL: none set.';
COMMENT ON COLUMN public.deals.next_step_due IS
  'When the next step is due (461); needs next_step.';
COMMENT ON COLUMN public.deals.lost_reason IS
  'Why a lost deal was lost (461): price, competitor, timing, no_response, not_eligible, other. Cleared when the deal is not lost.';
COMMENT ON COLUMN public.deals.lost_note IS
  'A few words on the loss (461). Cleared when the deal is not lost.';

-- A loss reason belongs to a lost deal only.
CREATE OR REPLACE FUNCTION public.deals_loss_reason_scope()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM 'lost' THEN
    NEW.lost_reason := NULL;
    NEW.lost_note := NULL;
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION public.deals_loss_reason_scope() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS deals_loss_reason_scope ON public.deals;
CREATE TRIGGER deals_loss_reason_scope
  BEFORE INSERT OR UPDATE ON public.deals
  FOR EACH ROW EXECUTE FUNCTION public.deals_loss_reason_scope();

-- ---------- PDPL: an erasure clears the free text ----------

-- The export carries both already (221 exports the whole deals row).
CREATE OR REPLACE FUNCTION public.privacy_deal_text_export(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT '{}'::jsonb
$$;

CREATE OR REPLACE FUNCTION public.privacy_deal_text_erase(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_n integer;
BEGIN
  UPDATE public.deals x
     SET next_step = NULL, next_step_due = NULL, lost_note = NULL
   WHERE x.account_id = p_account AND x.contact_id = p_contact
     AND (x.next_step IS NOT NULL OR x.lost_note IS NOT NULL);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN jsonb_build_object('counts', jsonb_build_object('deal_text', v_n),
                            'objects', '[]'::jsonb);
END
$$;

REVOKE ALL ON FUNCTION public.privacy_deal_text_export(uuid, uuid),
                       public.privacy_deal_text_erase(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

INSERT INTO public.privacy_extensions (name, export_fn, erase_fn, added_in)
VALUES ('deal_text', 'privacy_deal_text_export', 'privacy_deal_text_erase', '461')
ON CONFLICT (name) DO UPDATE SET export_fn = EXCLUDED.export_fn, erase_fn = EXCLUDED.erase_fn;

RESET lock_timeout;

-- The API answers "no such column" until it has read the schema again.
NOTIFY pgrst, 'reload schema';
