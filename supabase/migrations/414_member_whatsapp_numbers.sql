-- ============================================================
-- 414: a personal WhatsApp number for each member (information only)
--
-- The product owner asked on 2026-12-11 for a field on every member
-- holding their personal WhatsApp number, "just to store it, not doing
-- anything with that now". So nothing in the app sends to, calls,
-- connects or matches this number: it is a note on the person. It is
-- NOT 190's personal number (whatsapp_config.is_personal, a connected
-- OpenWA session); personal_number_visible_ids() knows nothing of it.
--
-- Who (the owner's decisions, 2026-12-11):
--   read  - the workspace's owners and admins (shown as Superadmin and
--           Admin), and each person their own row;
--   write - owners and admins only (Settings → Members), through
--           set_member_whatsapp_number(); the person cannot change it.
-- A table of its own, not a profiles column: every member of a
-- workspace reads every profile of it (profiles_select, 017).
--
-- One number per person per workspace. It goes when the person leaves
-- the workspace (profile deleted or moved), by this file's own trigger:
-- 330's profiles_left_workspace() is left alone, so re-running 330
-- cannot drop this cleanup.
--
-- Apply as a superuser or a BYPASSRLS role: the table is RLS-forced and
-- the SECURITY DEFINER functions write it as their owner (as 142).
-- Re-runnable: IF NOT EXISTS, a guarded constraint, DROP POLICY /
-- TRIGGER IF EXISTS, CREATE OR REPLACE. Asserted by
-- supabase/ci/verify-member-whatsapp-numbers.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles r
     WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)
  ) THEN
    RAISE EXCEPTION '414 must be applied by a superuser or a BYPASSRLS role';
  END IF;
END $$;

-- ---------- 1. The numbers ----------

CREATE TABLE IF NOT EXISTS public.member_whatsapp_numbers (
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  phone      text NOT NULL,
  updated_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT member_whatsapp_numbers_pkey PRIMARY KEY (account_id, user_id)
);

-- Digits in international form, as coordinator_phones (142).
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'member_whatsapp_numbers_phone_check'
       AND conrelid = 'public.member_whatsapp_numbers'::regclass
  ) THEN
    ALTER TABLE public.member_whatsapp_numbers
      ADD CONSTRAINT member_whatsapp_numbers_phone_check CHECK (phone ~ '^[0-9]{5,25}$');
  END IF;
END $$;

ALTER TABLE public.member_whatsapp_numbers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.member_whatsapp_numbers FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.member_whatsapp_numbers FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.member_whatsapp_numbers TO authenticated, service_role;

-- Owners and admins of the active workspace read every row of it; any
-- other member reads only their own. A bank guest or a deactivated
-- login has no active workspace, so reads nothing.
DROP POLICY IF EXISTS member_whatsapp_numbers_select ON public.member_whatsapp_numbers;
CREATE POLICY member_whatsapp_numbers_select ON public.member_whatsapp_numbers
  FOR SELECT
  USING (
    account_id = (SELECT public.current_account_id())
    AND ((SELECT public.current_role_rank()) >= 4
         OR user_id = (SELECT auth.uid()))
  );

COMMENT ON TABLE public.member_whatsapp_numbers IS
  'A member''s personal WhatsApp number (digits, international form), one per person per workspace. Information only: nothing sends to, calls or connects it. Owner/admin read every row, the person their own. Written only by set_member_whatsapp_number(). Migration 414.';

-- ---------- 2. The write RPC ----------

-- Owners and admins set or clear anyone's number in their active
-- workspace, their own included. Blank (or NULL) clears. Returns the
-- digits stored, or NULL when cleared.
CREATE OR REPLACE FUNCTION public.set_member_whatsapp_number(p_user_id uuid, p_phone text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_acct uuid := public.current_account_id();
BEGIN
  IF auth.uid() IS NULL OR v_acct IS NULL OR public.current_role_rank() < 4 THEN
    RAISE EXCEPTION 'Only a superadmin or admin can set a member''s WhatsApp number'
      USING ERRCODE = '42501';
  END IF;
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'A person is required' USING ERRCODE = '22023';
  END IF;

  -- The person's row in this workspace, locked: a number is never
  -- written for someone leaving it at the same moment (the leaving
  -- trigger below runs under the same row lock).
  PERFORM 1 FROM public.profiles p
    WHERE p.user_id = p_user_id AND p.account_id = v_acct
    FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'That person is not a member of this workspace'
      USING ERRCODE = '22023', HINT = 'not_a_member';
  END IF;

  -- Blank clears: never btrim(x) = '' (spaces only).
  IF p_phone IS NULL OR p_phone ~ '^[[:space:]]*$' THEN
    DELETE FROM public.member_whatsapp_numbers n
     WHERE n.account_id = v_acct AND n.user_id = p_user_id;
    RETURN NULL;
  END IF;

  IF p_phone !~ '^[0-9]{5,25}$' THEN
    RAISE EXCEPTION 'A number is 5 to 25 digits'
      USING ERRCODE = '22023', HINT = 'invalid_phone';
  END IF;

  INSERT INTO public.member_whatsapp_numbers (account_id, user_id, phone, updated_by, updated_at)
  VALUES (v_acct, p_user_id, p_phone, auth.uid(), now())
  ON CONFLICT (account_id, user_id) DO UPDATE
    SET phone = EXCLUDED.phone, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at;

  RETURN p_phone;
END;
$$;

REVOKE ALL ON FUNCTION public.set_member_whatsapp_number(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_member_whatsapp_number(uuid, text) TO authenticated;

-- ---------- 3. Leaving the workspace ----------

-- The number goes with the profile: deleted, or moved to another
-- workspace (remove_account_member).
CREATE OR REPLACE FUNCTION public.member_whatsapp_number_left_workspace()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF OLD.account_id IS NULL
     OR (TG_OP = 'UPDATE' AND NEW.account_id IS NOT DISTINCT FROM OLD.account_id) THEN
    RETURN NULL;
  END IF;
  DELETE FROM public.member_whatsapp_numbers n
   WHERE n.account_id = OLD.account_id AND n.user_id = OLD.user_id;
  RETURN NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.member_whatsapp_number_left_workspace() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS profiles_left_workspace_whatsapp_number ON public.profiles;
CREATE TRIGGER profiles_left_workspace_whatsapp_number
  AFTER DELETE OR UPDATE OF account_id ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.member_whatsapp_number_left_workspace();
