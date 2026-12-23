-- ============================================================
-- 474: the people on a deal, and their roles.
--
-- A deal names one customer (deals.contact_id). A bank account or a
-- loan often has more people behind it: the owner who signs, a partner
-- who decides, an accountant who gathers the papers. The sales plugin's
-- close plan and stakeholder map had nowhere to read them from.
--
-- deal_contacts links a deal to a contact with a role:
--   champion        argues for us inside the customer
--   decision_maker  signs or says yes
--   influencer      has a say
--   blocker         stands in the way
--   user            will use what is sold
--   other
-- One row per deal and contact. The deal's own customer may be listed
-- too, to give them a role.
--
--   * Read: a row is visible exactly when its deal is (the policy asks
--     deals, so deals' own row rules decide).
--   * Write: an agent and up, in their active workspace, on a deal they
--     can see, adds a contact they can see, changes a role or removes
--     a row. added_by is always the caller (NULL: the public API).
--   * Deleting the deal or the contact deletes the row.
--   * A role about a person is personal: exported with the contact and
--     deleted on their erasure, through privacy_extensions (229), as
--     'deal_contacts'.
--
-- Re-runnable: IF NOT EXISTS / CREATE OR REPLACE / DROP ... IF EXISTS /
-- ON CONFLICT. Needs 088 (deals (id, account_id)), 229 and 332.
-- Asserted by supabase/ci/verify-deal-contacts.sql.
-- ============================================================

DO $$
BEGIN
  IF to_regclass('public.privacy_extensions') IS NULL THEN
    RAISE EXCEPTION '474: apply 229 first (privacy_extensions)';
  END IF;
  IF to_regclass('public.deals_id_account_key') IS NULL THEN
    RAISE EXCEPTION '474: apply 088 first (deals_id_account_key)';
  END IF;
  IF to_regprocedure('public.session_row_sane()') IS NULL THEN
    RAISE EXCEPTION '474: apply 332 first (public.session_row_sane)';
  END IF;
END $$;

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.deal_contacts (
  deal_id     uuid NOT NULL,
  contact_id  uuid NOT NULL,
  account_id  uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  role        text NOT NULL,
  added_by    uuid NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (deal_id, contact_id),
  CONSTRAINT deal_contacts_deal_fkey FOREIGN KEY (deal_id, account_id)
    REFERENCES public.deals (id, account_id) ON DELETE CASCADE,
  CONSTRAINT deal_contacts_contact_fkey FOREIGN KEY (contact_id, account_id)
    REFERENCES public.contacts (id, account_id) ON DELETE CASCADE,
  CONSTRAINT deal_contacts_role_check
    CHECK (role IN ('champion', 'decision_maker', 'influencer', 'blocker', 'user', 'other'))
);

COMMENT ON TABLE public.deal_contacts IS
  'The people on a deal and their roles (474). Read when the deal is readable; written by agents and up on a deal and contact they can see.';

CREATE INDEX IF NOT EXISTS idx_deal_contacts_contact
  ON public.deal_contacts (account_id, contact_id);

-- 332's size and date check, as on every table a session writes.
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.deal_contacts
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('4096');

ALTER TABLE public.deal_contacts ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.deal_contacts FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.deal_contacts TO authenticated;
GRANT ALL ON public.deal_contacts TO service_role;

DROP POLICY IF EXISTS deal_contacts_select ON public.deal_contacts;
CREATE POLICY deal_contacts_select ON public.deal_contacts
  FOR SELECT TO authenticated
  USING (
    account_id = (SELECT current_account_id())
    AND EXISTS (SELECT 1 FROM public.deals d WHERE d.id = deal_contacts.deal_id)
  );

DROP POLICY IF EXISTS deal_contacts_insert ON public.deal_contacts;
CREATE POLICY deal_contacts_insert ON public.deal_contacts
  FOR INSERT TO authenticated
  WITH CHECK (
    account_id = (SELECT current_account_id())
    AND (SELECT current_role_rank()) >= 2
    AND added_by = (SELECT auth.uid())
    AND EXISTS (SELECT 1 FROM public.deals d WHERE d.id = deal_contacts.deal_id)
    AND EXISTS (SELECT 1 FROM public.contacts c WHERE c.id = deal_contacts.contact_id)
  );

-- A role change keeps the row's deal and contact (the trigger below).
DROP POLICY IF EXISTS deal_contacts_update ON public.deal_contacts;
CREATE POLICY deal_contacts_update ON public.deal_contacts
  FOR UPDATE TO authenticated
  USING (
    account_id = (SELECT current_account_id())
    AND (SELECT current_role_rank()) >= 2
    AND EXISTS (SELECT 1 FROM public.deals d WHERE d.id = deal_contacts.deal_id)
  )
  WITH CHECK (account_id = (SELECT current_account_id()));

DROP POLICY IF EXISTS deal_contacts_delete ON public.deal_contacts;
CREATE POLICY deal_contacts_delete ON public.deal_contacts
  FOR DELETE TO authenticated
  USING (
    account_id = (SELECT current_account_id())
    AND (SELECT current_role_rank()) >= 2
    AND EXISTS (SELECT 1 FROM public.deals d WHERE d.id = deal_contacts.deal_id)
  );

-- added_by is the caller on insert (NULL for the service role); an
-- update changes the role alone. Private (407), empty search_path.
CREATE OR REPLACE FUNCTION private.deal_contacts_stamp()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.added_by := auth.uid();
    NEW.created_at := now();
  ELSE
    IF NEW.deal_id IS DISTINCT FROM OLD.deal_id
       OR NEW.contact_id IS DISTINCT FROM OLD.contact_id
       OR NEW.account_id IS DISTINCT FROM OLD.account_id THEN
      RAISE EXCEPTION 'deal_contacts: only the role can change'
        USING ERRCODE = 'check_violation', HINT = 'ROLE_ONLY';
    END IF;
    NEW.added_by := OLD.added_by;
    NEW.created_at := OLD.created_at;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION private.deal_contacts_stamp() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS deal_contacts_stamp ON public.deal_contacts;
CREATE TRIGGER deal_contacts_stamp
  BEFORE INSERT OR UPDATE ON public.deal_contacts
  FOR EACH ROW EXECUTE FUNCTION private.deal_contacts_stamp();

-- ---------- PDPL: exported and erased with the contact ----------

CREATE OR REPLACE FUNCTION public.privacy_deal_contacts_export(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'deal_id', l.deal_id, 'role', l.role, 'added_at', l.created_at)
           ORDER BY l.created_at), '[]'::jsonb)
    FROM public.deal_contacts l
   WHERE l.account_id = p_account AND l.contact_id = p_contact
$$;

CREATE OR REPLACE FUNCTION public.privacy_deal_contacts_erase(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_n integer;
BEGIN
  DELETE FROM public.deal_contacts l
   WHERE l.account_id = p_account AND l.contact_id = p_contact;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN jsonb_build_object('counts', jsonb_build_object('deal_contacts', v_n),
                            'objects', '[]'::jsonb);
END
$$;

REVOKE ALL ON FUNCTION public.privacy_deal_contacts_export(uuid, uuid),
                       public.privacy_deal_contacts_erase(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

INSERT INTO public.privacy_extensions (name, export_fn, erase_fn, added_in)
VALUES ('deal_contacts', 'privacy_deal_contacts_export', 'privacy_deal_contacts_erase', '474')
ON CONFLICT (name) DO UPDATE SET export_fn = EXCLUDED.export_fn, erase_fn = EXCLUDED.erase_fn;

RESET lock_timeout;
