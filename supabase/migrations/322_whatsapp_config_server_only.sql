-- 322: whatsapp_config (the connected numbers) is written by the server only.
--
-- Any workspace's admin could insert, change and delete its rows straight
-- through PostgREST: a row naming any phone stopped that phone from being
-- connected in every other workspace, rows without end filled the webhook
-- secret index every workspace shares, and a colleague's personal number
-- (190) could be changed. The app writes with the service role after its own
-- checks, so nobody's session needs to.
--   1. No INSERT, UPDATE or DELETE for anon and authenticated (the column
--      SELECT grants of 285/314 stay: no tokens).
--   2. Restrictive policies, so a grant given back by mistake still leaves a
--      personal number to its person and the workspace owner.
--   3. At most 200 numbers per workspace, and bounded secrets.
--   4. The admin RPCs that lock or write the table run as their owner. Each
--      checks the caller's active workspace and admin role itself, as RLS did.
--
-- The app that writes with the service role must be live first. Re-run after
-- 062, 071, 190, 314 (they put the functions back) or any file that grants
-- again. Safe to run twice.
-- supabase/ci/verify-whatsapp-config-server-only.sql asserts it.

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '322 must be applied by a superuser or BYPASSRLS role';
  END IF;
  IF to_regprocedure('public.set_channel_access(uuid,uuid[],uuid[],uuid[],uuid[])') IS NULL THEN
    RAISE EXCEPTION '322: apply 314_number_access.sql first';
  END IF;
END $$;

-- ---------- 4. first: the RPCs, so they never run without the grant ----------
ALTER FUNCTION public.set_channel_members(uuid, uuid[]) SECURITY DEFINER SET search_path = public, pg_temp;
ALTER FUNCTION public.set_channel_teams(uuid, uuid[]) SECURITY DEFINER SET search_path = public, pg_temp;
ALTER FUNCTION public.set_channel_access(uuid, uuid[], uuid[]) SECURITY DEFINER SET search_path = public, pg_temp;
ALTER FUNCTION public.set_primary_channel(uuid) SECURITY DEFINER SET search_path = public, pg_temp;
REVOKE ALL ON FUNCTION public.set_channel_members(uuid, uuid[]), public.set_channel_teams(uuid, uuid[]),
  public.set_channel_access(uuid, uuid[], uuid[]), public.set_primary_channel(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_channel_members(uuid, uuid[]), public.set_channel_teams(uuid, uuid[]),
  public.set_channel_access(uuid, uuid[], uuid[]), public.set_primary_channel(uuid) TO authenticated;

-- ---------- 1. Grants ----------
REVOKE INSERT, UPDATE, DELETE ON TABLE public.whatsapp_config FROM PUBLIC, anon, authenticated;

-- ---------- 2. A personal number, even with a grant ----------
DROP POLICY IF EXISTS whatsapp_config_personal_insert ON public.whatsapp_config;
CREATE POLICY whatsapp_config_personal_insert ON public.whatsapp_config AS RESTRICTIVE FOR INSERT
  WITH CHECK (NOT is_personal OR user_id = (SELECT auth.uid()) OR is_account_member(account_id, 'owner'));
DROP POLICY IF EXISTS whatsapp_config_personal_update ON public.whatsapp_config;
CREATE POLICY whatsapp_config_personal_update ON public.whatsapp_config AS RESTRICTIVE FOR UPDATE
  USING (NOT is_personal OR user_id = (SELECT auth.uid()) OR is_account_member(account_id, 'owner'));
DROP POLICY IF EXISTS whatsapp_config_personal_delete ON public.whatsapp_config;
CREATE POLICY whatsapp_config_personal_delete ON public.whatsapp_config AS RESTRICTIVE FOR DELETE
  USING (NOT is_personal OR user_id = (SELECT auth.uid()) OR is_account_member(account_id, 'owner'));

-- ---------- 3. Bounds ----------
CREATE OR REPLACE FUNCTION public.whatsapp_config_cap()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.account_id = OLD.account_id THEN
    RETURN NEW;
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('whatsapp_config_cap:' || NEW.account_id::text, 0));
  IF (SELECT count(*) FROM public.whatsapp_config w WHERE w.account_id = NEW.account_id) >= 200 THEN
    RAISE EXCEPTION 'This workspace already has 200 WhatsApp numbers'
      USING ERRCODE = '54000', HINT = 'TOO_MANY_NUMBERS';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.whatsapp_config_cap() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS whatsapp_config_cap ON public.whatsapp_config;
CREATE TRIGGER whatsapp_config_cap BEFORE INSERT OR UPDATE OF account_id ON public.whatsapp_config
  FOR EACH ROW EXECUTE FUNCTION public.whatsapp_config_cap();
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'whatsapp_config_secret_length'
                  AND conrelid = 'public.whatsapp_config'::regclass) THEN
    ALTER TABLE public.whatsapp_config ADD CONSTRAINT whatsapp_config_secret_length CHECK (
      char_length(access_token) <= 16384 AND char_length(coalesce(verify_token, '')) <= 4096
      AND char_length(coalesce(app_secret, '')) <= 4096
    ) NOT VALID;
  END IF;
END $$;

RESET lock_timeout;
