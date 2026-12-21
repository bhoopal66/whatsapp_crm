-- 464: since when a WhatsApp number has been linked, or not linked.
--
-- Settings -> WhatsApp says "Not linked since Friday 18 Dec, 14:05". Nothing
-- stored that moment. updated_at moves with every rename, new token and
-- change of the default number, and making another number the default is the
-- first thing an admin does when one goes down.
--
-- status_changed_at is kept by a trigger, so every writer of the status (the
-- five-minute check, the connect and the scan routes) sets it without
-- knowing about it, and nobody can write another time into it. A row from
-- before this file gets the best time known, the one 391 goes by, the first
-- time anything on it is saved; until then the screen works the same thing
-- out itself (statusSince in lib/whatsapp/number-overview.ts: change both).
--
-- A column without a default: no row is rewritten. Safe to run twice.
-- supabase/ci/verify-number-status-since.sql asserts it.

SET lock_timeout = '5s';

ALTER TABLE public.whatsapp_config
  ADD COLUMN IF NOT EXISTS status_changed_at timestamptz;

COMMENT ON COLUMN public.whatsapp_config.status_changed_at IS
  'When status last changed: linked since, or not linked since. Set by the trigger whatsapp_config_status_since; NULL on a row not saved since migration 464.';

-- A session may read named columns only (285).
GRANT SELECT (status_changed_at) ON public.whatsapp_config TO authenticated;

CREATE OR REPLACE FUNCTION private.whatsapp_config_status_since()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.status_changed_at := pg_catalog.now();
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    NEW.status_changed_at := pg_catalog.now();
  ELSE
    -- OLD: read before set_updated_at moves it.
    NEW.status_changed_at := COALESCE(
      OLD.status_changed_at,
      CASE WHEN OLD.status = 'connected' THEN OLD.connected_at END,
      OLD.updated_at
    );
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION private.whatsapp_config_status_since() FROM PUBLIC, anon, authenticated, service_role;

-- psql goes on after an error, and this trigger without its column would
-- refuse every write to the table: made only where the column is.
DO $guard$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute
    WHERE attrelid = 'public.whatsapp_config'::regclass
      AND attname = 'status_changed_at'
      AND NOT attisdropped
  ) THEN
    RAISE EXCEPTION '464: status_changed_at was not added; run this file again';
  END IF;
  DROP TRIGGER IF EXISTS whatsapp_config_status_since ON public.whatsapp_config;
  CREATE TRIGGER whatsapp_config_status_since
    BEFORE INSERT OR UPDATE ON public.whatsapp_config
    FOR EACH ROW EXECUTE FUNCTION private.whatsapp_config_status_since();
END
$guard$;

RESET lock_timeout;
