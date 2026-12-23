-- ============================================================
-- 472: the sales activity log.
--
-- A rep who had a call, a meeting or a WhatsApp exchange with a customer
-- had nowhere in Taamul to record it against the deal: the deal's notes
-- are one free field, chat notes (243) belong to a chat and stay out of
-- the public API, and deal_history (455) records field changes only.
-- The sales plugin's log-activity skill could only hand back paste-ready
-- text.
--
-- sales_activities keeps one row per logged activity:
--   kind         call / meeting / whatsapp / email / other
--   occurred_at  when it happened (the past; the API refuses a time more
--                than a day ahead)
--   title        a short line, 1-200 characters
--   summary      what was said or agreed, 1-2000 characters, optional
--   deal_id      the deal it belongs to, or NULL
--   contact_id   the customer, or NULL; at least one of the two. An
--                activity on a deal always carries the deal's contact
--                as it was when logged; another contact is refused.
--
--   * Read: an activity on a deal is visible exactly when its deal is;
--     one on a customer alone exactly when the customer is (the policy
--     asks deals or contacts, so their own row rules decide).
--   * Write: an agent and up logs an activity on a deal or customer they
--     can see, in their active workspace. created_by is always the
--     caller (the trigger sets it): NULL means it came through the
--     public API. No one edits an activity; its author or an admin
--     deletes it.
--   * Deleting the deal or the customer deletes its activities.
--   * Personal (free text that can name a customer): exported and
--     erased with the customer through privacy_extensions (229), as
--     'sales_activities'.
--
-- Re-runnable: IF NOT EXISTS / CREATE OR REPLACE / DROP ... IF EXISTS /
-- ON CONFLICT. Needs 088 (deals (id, account_id)), 229
-- (privacy_extensions) and 332 (session_row_sane). Asserted by supabase/ci/verify-sales-activities.sql.
-- ============================================================

DO $$
BEGIN
  IF to_regclass('public.privacy_extensions') IS NULL THEN
    RAISE EXCEPTION '472: apply 229 first (privacy_extensions)';
  END IF;
  IF to_regclass('public.deals_id_account_key') IS NULL THEN
    RAISE EXCEPTION '472: apply 088 first (deals_id_account_key)';
  END IF;
  IF to_regprocedure('public.session_row_sane()') IS NULL THEN
    RAISE EXCEPTION '472: apply 332 first (public.session_row_sane)';
  END IF;
END $$;

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.sales_activities (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  deal_id      uuid NULL,
  contact_id   uuid NULL,
  kind         text NOT NULL,
  occurred_at  timestamptz NOT NULL,
  title        text NOT NULL,
  summary      text NULL,
  created_by   uuid NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sales_activities_deal_fkey FOREIGN KEY (deal_id, account_id)
    REFERENCES public.deals (id, account_id) ON DELETE CASCADE,
  CONSTRAINT sales_activities_contact_fkey FOREIGN KEY (contact_id, account_id)
    REFERENCES public.contacts (id, account_id) ON DELETE CASCADE,
  CONSTRAINT sales_activities_target_check
    CHECK (deal_id IS NOT NULL OR contact_id IS NOT NULL),
  CONSTRAINT sales_activities_kind_check
    CHECK (kind IN ('call', 'meeting', 'whatsapp', 'email', 'other')),
  CONSTRAINT sales_activities_title_check
    CHECK (char_length(title) BETWEEN 1 AND 200),
  CONSTRAINT sales_activities_summary_check
    CHECK (summary IS NULL OR char_length(summary) BETWEEN 1 AND 2000)
);

COMMENT ON TABLE public.sales_activities IS
  'Logged calls, meetings, WhatsApp exchanges and emails on a deal or customer (472). Read when the deal (or, with no deal, the customer) is readable; written by agents and up; never edited.';

CREATE INDEX IF NOT EXISTS idx_sales_activities_deal
  ON public.sales_activities (deal_id, occurred_at DESC) WHERE deal_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sales_activities_contact
  ON public.sales_activities (contact_id, occurred_at DESC) WHERE contact_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sales_activities_account
  ON public.sales_activities (account_id, occurred_at DESC);

-- 332's size and date check, as on every table a session writes. The
-- largest row the CHECKs allow (a 200-character title and a
-- 2000-character summary, up to 4 bytes a character) is about 9 kB as
-- JSON, so the cap is 16 kB.
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.sales_activities
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('16384');

ALTER TABLE public.sales_activities ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.sales_activities FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON public.sales_activities TO authenticated;
GRANT ALL ON public.sales_activities TO service_role;

-- Who sees an activity: its deal's readers, or with no deal its
-- customer's. The EXISTS reads run under the caller's own RLS.
DROP POLICY IF EXISTS sales_activities_select ON public.sales_activities;
CREATE POLICY sales_activities_select ON public.sales_activities
  FOR SELECT TO authenticated
  USING (
    account_id = (SELECT current_account_id())
    AND CASE WHEN deal_id IS NOT NULL
      THEN EXISTS (SELECT 1 FROM public.deals d WHERE d.id = sales_activities.deal_id)
      ELSE EXISTS (SELECT 1 FROM public.contacts c WHERE c.id = sales_activities.contact_id)
    END
  );

DROP POLICY IF EXISTS sales_activities_insert ON public.sales_activities;
CREATE POLICY sales_activities_insert ON public.sales_activities
  FOR INSERT TO authenticated
  WITH CHECK (
    account_id = (SELECT current_account_id())
    AND (SELECT current_role_rank()) >= 2
    AND created_by = (SELECT auth.uid())
    AND CASE WHEN deal_id IS NOT NULL
      THEN EXISTS (SELECT 1 FROM public.deals d WHERE d.id = sales_activities.deal_id)
      ELSE EXISTS (SELECT 1 FROM public.contacts c WHERE c.id = sales_activities.contact_id)
    END
  );

DROP POLICY IF EXISTS sales_activities_delete ON public.sales_activities;
CREATE POLICY sales_activities_delete ON public.sales_activities
  FOR DELETE TO authenticated
  USING (
    account_id = (SELECT current_account_id())
    AND (created_by = (SELECT auth.uid()) OR (SELECT current_role_rank()) >= 4)
    AND CASE WHEN deal_id IS NOT NULL
      THEN EXISTS (SELECT 1 FROM public.deals d WHERE d.id = sales_activities.deal_id)
      ELSE EXISTS (SELECT 1 FROM public.contacts c WHERE c.id = sales_activities.contact_id)
    END
  );

-- created_by is the caller, whatever was sent (NULL for the service
-- role: the public API). An activity on a deal is about the deal's
-- customer: it takes the deal's contact, and another contact is refused
-- (otherwise a note on one customer's deal could be filed under, and
-- exported or erased with, any customer of the workspace). SECURITY DEFINER to read the deal's contact; private (407),
-- an empty search_path and every name in full.
CREATE OR REPLACE FUNCTION private.sales_activities_stamp()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_contact uuid;
BEGIN
  NEW.created_by := auth.uid();
  NEW.created_at := now();
  IF NEW.deal_id IS NOT NULL THEN
    SELECT d.contact_id INTO v_contact
      FROM public.deals d
     WHERE d.id = NEW.deal_id AND d.account_id = NEW.account_id;
    IF NEW.contact_id IS NOT NULL AND NEW.contact_id IS DISTINCT FROM v_contact THEN
      RAISE EXCEPTION 'sales_activities: the contact is not the deal''s customer'
        USING ERRCODE = 'check_violation', HINT = 'CONTACT_NOT_DEALS';
    END IF;
    NEW.contact_id := v_contact;
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION private.sales_activities_stamp() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS sales_activities_stamp ON public.sales_activities;
CREATE TRIGGER sales_activities_stamp
  BEFORE INSERT ON public.sales_activities
  FOR EACH ROW EXECUTE FUNCTION private.sales_activities_stamp();

-- ---------- PDPL: exported and erased with the customer ----------

-- The customer's activities: logged on them, or on a deal of theirs.
CREATE OR REPLACE FUNCTION public.privacy_sales_activities_export(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'kind', a.kind, 'occurred_at', a.occurred_at, 'title', a.title,
           'summary', a.summary, 'deal_id', a.deal_id, 'logged_at', a.created_at)
           ORDER BY a.occurred_at), '[]'::jsonb)
    FROM public.sales_activities a
   WHERE a.account_id = p_account
     AND (a.contact_id = p_contact
          OR a.deal_id IN (SELECT d.id FROM public.deals d
                            WHERE d.account_id = p_account AND d.contact_id = p_contact))
$$;

CREATE OR REPLACE FUNCTION public.privacy_sales_activities_erase(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_n integer;
BEGIN
  DELETE FROM public.sales_activities a
   WHERE a.account_id = p_account
     AND (a.contact_id = p_contact
          OR a.deal_id IN (SELECT d.id FROM public.deals d
                            WHERE d.account_id = p_account AND d.contact_id = p_contact));
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN jsonb_build_object('counts', jsonb_build_object('sales_activities', v_n),
                            'objects', '[]'::jsonb);
END
$$;

REVOKE ALL ON FUNCTION public.privacy_sales_activities_export(uuid, uuid),
                       public.privacy_sales_activities_erase(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

INSERT INTO public.privacy_extensions (name, export_fn, erase_fn, added_in)
VALUES ('sales_activities', 'privacy_sales_activities_export', 'privacy_sales_activities_erase', '472')
ON CONFLICT (name) DO UPDATE SET export_fn = EXCLUDED.export_fn, erase_fn = EXCLUDED.erase_fn;

RESET lock_timeout;
