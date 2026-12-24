-- ============================================================
-- 478: a deal's qualification checklist.
--
-- A deal review asked "is there budget, who signs, is the need real, by
-- when, is the customer eligible, are the papers in?" and Taamul had
-- nowhere to keep the answers: the sales plugin said MEDDICC-style
-- qualification is not in Taamul and read the deal's notes instead.
--
-- deal_qualification keeps one row per deal and criterion:
--   criterion  budget / authority / need / timeline / eligibility /
--              documents
--   status     yes / no / unknown
--   note       what backs it, 1-300 characters, optional
-- A criterion with no row is not yet assessed.
--
--   * Read: a row is visible exactly when its deal is (the policy asks
--     deals, so deals' own row rules decide).
--   * Write: an agent and up, in their active workspace, on a deal they
--     can see, sets, changes or clears a criterion. updated_by is
--     always the caller (NULL: the public API). Only the status and the
--     note change; the deal and the criterion are fixed.
--   * Deleting the deal deletes its checklist.
--   * The note is free text that can name the customer: exported with
--     the deal's customer and cleared on their erasure, through
--     privacy_extensions (229), as 'deal_qualification'.
--
-- Re-runnable: IF NOT EXISTS / CREATE OR REPLACE / DROP ... IF EXISTS /
-- ON CONFLICT. Needs 088, 229 and 332.
-- Asserted by supabase/ci/verify-deal-qualification.sql.
-- ============================================================

DO $$
BEGIN
  IF to_regclass('public.privacy_extensions') IS NULL THEN
    RAISE EXCEPTION '478: apply 229 first (privacy_extensions)';
  END IF;
  IF to_regclass('public.deals_id_account_key') IS NULL THEN
    RAISE EXCEPTION '478: apply 088 first (deals_id_account_key)';
  END IF;
  IF to_regprocedure('public.session_row_sane()') IS NULL THEN
    RAISE EXCEPTION '478: apply 332 first (public.session_row_sane)';
  END IF;
END $$;

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.deal_qualification (
  deal_id     uuid NOT NULL,
  account_id  uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  criterion   text NOT NULL,
  status      text NOT NULL,
  note        text NULL,
  updated_by  uuid NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (deal_id, criterion),
  CONSTRAINT deal_qualification_deal_fkey FOREIGN KEY (deal_id, account_id)
    REFERENCES public.deals (id, account_id) ON DELETE CASCADE,
  CONSTRAINT deal_qualification_criterion_check
    CHECK (criterion IN ('budget', 'authority', 'need', 'timeline', 'eligibility', 'documents')),
  CONSTRAINT deal_qualification_status_check
    CHECK (status IN ('yes', 'no', 'unknown')),
  CONSTRAINT deal_qualification_note_check
    CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 300)
);

COMMENT ON TABLE public.deal_qualification IS
  'A deal''s qualification checklist (478): budget, authority, need, timeline, eligibility, documents, each yes / no / unknown with a note. Read when the deal is readable; written by agents and up.';

-- 332's size and date check, as on every table a session writes.
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.deal_qualification
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('4096');

ALTER TABLE public.deal_qualification ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.deal_qualification FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.deal_qualification TO authenticated;
GRANT ALL ON public.deal_qualification TO service_role;

DROP POLICY IF EXISTS deal_qualification_select ON public.deal_qualification;
CREATE POLICY deal_qualification_select ON public.deal_qualification
  FOR SELECT TO authenticated
  USING (
    account_id = (SELECT current_account_id())
    AND EXISTS (SELECT 1 FROM public.deals d WHERE d.id = deal_qualification.deal_id)
  );

DROP POLICY IF EXISTS deal_qualification_insert ON public.deal_qualification;
CREATE POLICY deal_qualification_insert ON public.deal_qualification
  FOR INSERT TO authenticated
  WITH CHECK (
    account_id = (SELECT current_account_id())
    AND (SELECT current_role_rank()) >= 2
    AND updated_by = (SELECT auth.uid())
    AND EXISTS (SELECT 1 FROM public.deals d WHERE d.id = deal_qualification.deal_id)
  );

-- The deal and criterion stay fixed (the trigger below).
DROP POLICY IF EXISTS deal_qualification_update ON public.deal_qualification;
CREATE POLICY deal_qualification_update ON public.deal_qualification
  FOR UPDATE TO authenticated
  USING (
    account_id = (SELECT current_account_id())
    AND (SELECT current_role_rank()) >= 2
    AND EXISTS (SELECT 1 FROM public.deals d WHERE d.id = deal_qualification.deal_id)
  )
  WITH CHECK (
    account_id = (SELECT current_account_id())
    AND updated_by = (SELECT auth.uid())
  );

DROP POLICY IF EXISTS deal_qualification_delete ON public.deal_qualification;
CREATE POLICY deal_qualification_delete ON public.deal_qualification
  FOR DELETE TO authenticated
  USING (
    account_id = (SELECT current_account_id())
    AND (SELECT current_role_rank()) >= 2
    AND EXISTS (SELECT 1 FROM public.deals d WHERE d.id = deal_qualification.deal_id)
  );

-- updated_by is the caller (NULL for the service role); the deal, the
-- criterion and the account never change. Private (407).
CREATE OR REPLACE FUNCTION private.deal_qualification_stamp()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (
       NEW.deal_id IS DISTINCT FROM OLD.deal_id
    OR NEW.criterion IS DISTINCT FROM OLD.criterion
    OR NEW.account_id IS DISTINCT FROM OLD.account_id) THEN
    RAISE EXCEPTION 'deal_qualification: only the status and note can change'
      USING ERRCODE = 'check_violation', HINT = 'STATUS_ONLY';
  END IF;
  -- The PDPL erase clears a note without assessing anything: who set
  -- the criterion, and when, stay as they were.
  IF TG_OP = 'UPDATE' AND current_setting('taamul.qualification_erase', true) = 'on' THEN
    NEW.updated_by := OLD.updated_by;
    NEW.updated_at := OLD.updated_at;
    RETURN NEW;
  END IF;
  NEW.updated_by := auth.uid();
  NEW.updated_at := now();
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION private.deal_qualification_stamp() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS deal_qualification_stamp ON public.deal_qualification;
CREATE TRIGGER deal_qualification_stamp
  BEFORE INSERT OR UPDATE ON public.deal_qualification
  FOR EACH ROW EXECUTE FUNCTION private.deal_qualification_stamp();

-- ---------- PDPL: the notes go with the deal's customer ----------

CREATE OR REPLACE FUNCTION public.privacy_deal_qualification_export(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'deal_id', q.deal_id, 'criterion', q.criterion, 'status', q.status,
           'note', q.note, 'updated_at', q.updated_at)
           ORDER BY q.deal_id, q.criterion), '[]'::jsonb)
    FROM public.deal_qualification q
    JOIN public.deals d ON d.id = q.deal_id AND d.account_id = q.account_id
   WHERE q.account_id = p_account AND d.contact_id = p_contact
$$;

-- The statuses stay (fixed words about the deal); the notes go.
CREATE OR REPLACE FUNCTION public.privacy_deal_qualification_erase(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_n integer;
BEGIN
  PERFORM set_config('taamul.qualification_erase', 'on', true);
  UPDATE public.deal_qualification q
     SET note = NULL
    FROM public.deals d
   WHERE d.id = q.deal_id AND d.account_id = q.account_id
     AND q.account_id = p_account AND d.contact_id = p_contact
     AND q.note IS NOT NULL;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM set_config('taamul.qualification_erase', '', true);
  RETURN jsonb_build_object('counts', jsonb_build_object('deal_qualification', v_n),
                            'objects', '[]'::jsonb);
END
$$;

REVOKE ALL ON FUNCTION public.privacy_deal_qualification_export(uuid, uuid),
                       public.privacy_deal_qualification_erase(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

INSERT INTO public.privacy_extensions (name, export_fn, erase_fn, added_in)
VALUES ('deal_qualification', 'privacy_deal_qualification_export', 'privacy_deal_qualification_erase', '478')
ON CONFLICT (name) DO UPDATE SET export_fn = EXCLUDED.export_fn, erase_fn = EXCLUDED.erase_fn;

RESET lock_timeout;
