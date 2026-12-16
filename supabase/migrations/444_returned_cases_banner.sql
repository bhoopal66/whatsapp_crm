-- ============================================================
-- 444_returned_cases_banner.sql: a banner for cases in Returned to RO
--
-- A case whose status (submission_groups.submission_status, as the
-- submission app last said it) is Returned to RO waits for the person
-- who filed it: the case's agent. While staff_alert_returned is switched
-- on, each person sees a banner at the top of the CRM with their own such
-- cases. It goes when the cases move on. An owner or admin switches it on
-- in Settings -> Staff alerts, and may give it words of their own.
--
-- No client reads or writes the table: staff_alert_returned_get and _save
-- are for owners and admins of the active workspace, and
-- returned_cases_banner answers a signed-in person about their own cases.
--
-- Needs 151, 267 and 407. Apply as a superuser or a BYPASSRLS role,
-- before the new build is started. Safe to run twice.
-- Asserted by supabase/ci/verify-returned-cases-banner.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles r
     WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)
  ) THEN
    RAISE EXCEPTION '444 must be applied by a superuser or a BYPASSRLS role';
  END IF;
  IF to_regnamespace('private') IS NULL
     OR to_regprocedure('public.case_status_key(text)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'public' AND table_name = 'submission_groups'
                       AND column_name = 'submission_status_at') THEN
    RAISE EXCEPTION '444 needs 151, 267 and 407';
  END IF;
END $$;

-- ---------- 1. The settings, one row per workspace ----------

CREATE TABLE IF NOT EXISTS public.staff_alert_returned (
  account_id  uuid        PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  enabled     boolean     NOT NULL DEFAULT false,
  -- NULL: the built-in words, in each person's language.
  banner_text text        NULL,
  updated_by  uuid        NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT staff_alert_returned_text_check CHECK (
    char_length(banner_text) <= 300 AND banner_text ~ '[^[:space:]]')
);

ALTER TABLE public.staff_alert_returned ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.staff_alert_returned FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.staff_alert_returned FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE public.staff_alert_returned IS
  'Whether a workspace shows each person a banner about their own cases in Returned to RO, and its own words for it ({count}: how many). Read and written only through staff_alert_returned_get/_save and returned_cases_banner. Migration 444.';

-- ---------- 2. The cases ----------

-- A workspace's open cases whose status is Returned to RO. since is NULL
-- for a status stored before 267, which kept no time.
CREATE OR REPLACE FUNCTION private.returned_cases(p_account uuid)
RETURNS TABLE (case_id uuid, agent_id uuid, company text, bank_name text, since timestamptz)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT c.id, c.agent_id,
         coalesce(nullif(btrim(g.customer_name), ''), nullif(btrim(ct.name), ''),
                  c.ref_number, g.submission_ref),
         coalesce(b.name, c.bank_code, ''),
         g.submission_status_at
    FROM public.submission_groups g
    JOIN public.cases c ON c.group_id = g.id
    LEFT JOIN public.contacts ct ON ct.id = g.contact_id
    LEFT JOIN public.case_banks b ON b.account_id = c.account_id AND b.code = c.bank_code
   WHERE g.account_id = p_account
     AND g.status = 'ACTIVE'
     AND c.closed_at IS NULL
     AND public.case_status_key(g.submission_status) = 'RETURNED TO RO'
$$;

REVOKE ALL ON FUNCTION private.returned_cases(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- ---------- 3. The banner ----------

-- What the banner says to the caller, or NULL: their own cases, longest
-- waiting first.
CREATE OR REPLACE FUNCTION public.returned_cases_banner()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object('text', s.banner_text, 'cases', mine.cases)
    FROM public.staff_alert_returned s
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('id', r.case_id, 'company', r.company, 'bank', r.bank_name, 'since', r.since)
                       ORDER BY r.since NULLS FIRST, r.case_id) AS cases
        FROM private.returned_cases(s.account_id) r
       WHERE r.agent_id = auth.uid()
    ) mine
   WHERE s.account_id = public.current_account_id()
     AND s.enabled
     AND mine.cases IS NOT NULL
$$;

REVOKE ALL ON FUNCTION public.returned_cases_banner() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.returned_cases_banner() TO authenticated;

COMMENT ON FUNCTION public.returned_cases_banner() IS
  'The caller''s own cases in Returned to RO and the workspace''s words for the banner; NULL when there are none or it is switched off. Migration 444.';

-- ---------- 4. The settings page ----------

-- The settings, who has how many of these cases now, and how many have
-- nobody who sees the banner (unseen): no agent, or one without a login.
CREATE OR REPLACE FUNCTION public.staff_alert_returned_get()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_acct uuid := public.current_account_id();
  s      public.staff_alert_returned;
BEGIN
  IF v_acct IS NULL OR public.current_role_rank() < 4 THEN
    RAISE EXCEPTION 'Only a Superadmin or admin can see the banner settings' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO s FROM public.staff_alert_returned x WHERE x.account_id = v_acct;
  RETURN (
    WITH c AS (
      SELECT m.user_id, m.full_name, count(*) AS n
        FROM private.returned_cases(v_acct) r
        LEFT JOIN public.profiles m ON m.account_id = v_acct AND m.user_id = r.agent_id
         AND m.deactivated_at IS NULL AND m.account_role NOT IN ('viewer', 'bank_guest')
       GROUP BY m.user_id, m.full_name)
    SELECT jsonb_build_object(
      'enabled', coalesce(s.enabled, false),
      'banner_text', s.banner_text,
      'people', coalesce(jsonb_agg(jsonb_build_object('user_id', c.user_id, 'full_name', c.full_name, 'cases', c.n)
                                   ORDER BY c.n DESC, c.full_name, c.user_id) FILTER (WHERE c.user_id IS NOT NULL), '[]'::jsonb),
      'unseen', coalesce(max(c.n) FILTER (WHERE c.user_id IS NULL), 0))
      FROM c);
END;
$$;

REVOKE ALL ON FUNCTION public.staff_alert_returned_get() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.staff_alert_returned_get() TO authenticated;

-- NULL leaves a setting as it is; a blank text is the built-in words again.
CREATE OR REPLACE FUNCTION public.staff_alert_returned_save(
  p_enabled boolean DEFAULT NULL, p_banner_text text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_acct uuid := public.current_account_id();
BEGIN
  IF v_acct IS NULL OR public.current_role_rank() < 4 THEN
    RAISE EXCEPTION 'Only a Superadmin or admin can change the banner settings' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.staff_alert_returned AS x (account_id, enabled, banner_text, updated_by)
  VALUES (v_acct, coalesce(p_enabled, false), nullif(btrim(p_banner_text, E' \t\r\n'), ''), auth.uid())
  ON CONFLICT (account_id) DO UPDATE
    SET enabled = coalesce(p_enabled, x.enabled),
        banner_text = CASE WHEN p_banner_text IS NULL THEN x.banner_text ELSE excluded.banner_text END,
        updated_by = excluded.updated_by, updated_at = now();
END;
$$;

REVOKE ALL ON FUNCTION public.staff_alert_returned_save(boolean, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.staff_alert_returned_save(boolean, text) TO authenticated;

RESET lock_timeout;
