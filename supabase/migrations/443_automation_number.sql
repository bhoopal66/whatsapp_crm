-- 443: one WhatsApp number for the automatic messages to staff alone.
--
-- A workspace may scan one number (OpenWA) that only the CRM itself sends
-- from: the staff alert rules and their test, the To submit summaries, the
-- case follow-up questions and digest. Every one of them then goes out
-- from it, and nothing else does: no chat, campaign, group or routing.
--
--   automation_only      that number. One per workspace, OpenWA, never the
--                        default, never anybody's personal one, allocated
--                        to nobody.
--   automation_fallback  while it cannot send, the other company numbers
--                        may. Off: the messages are not sent meanwhile.
--
-- No session reads the row, admins included, so no picker, list or chat
-- can offer it. The server does: loadAutomationNumber (channels.ts) for
-- the senders, /api/staff-alerts/number for the admin who scans it, the
-- health check. loadChannels leaves it out for everybody else.
--
-- refuse_personal_number_config is 190's with this number refused as well:
-- re-running 190 needs 443 again, and so does 285 (the column grants).
-- Apply before the build that reads it. Safe to run twice.
-- Asserted by supabase/ci/verify-automation-number.sql.

SET lock_timeout = '5s';

ALTER TABLE public.whatsapp_config
  ADD COLUMN IF NOT EXISTS automation_only boolean NOT NULL DEFAULT false;
ALTER TABLE public.whatsapp_config
  ADD COLUMN IF NOT EXISTS automation_fallback boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.whatsapp_config.automation_only IS
  'The number only the automatic messages to staff go out from. Hidden from every session, never routed or allocated. Migration 443.';
COMMENT ON COLUMN public.whatsapp_config.automation_fallback IS
  'With automation_only: the other company numbers may send while this one cannot. Migration 443.';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'whatsapp_config_automation_check'
                  AND conrelid = 'public.whatsapp_config'::regclass) THEN
    ALTER TABLE public.whatsapp_config ADD CONSTRAINT whatsapp_config_automation_check CHECK (
      CASE WHEN automation_only
           THEN provider = 'openwa' AND NOT is_primary AND NOT is_personal AND access_restricted
           ELSE NOT automation_fallback END);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_config_one_automation
  ON public.whatsapp_config (account_id) WHERE automation_only;

-- loadChannels names the column on a session too (285: column by column).
GRANT SELECT (automation_only) ON public.whatsapp_config TO authenticated;

DROP POLICY IF EXISTS whatsapp_config_automation_select ON public.whatsapp_config;
CREATE POLICY whatsapp_config_automation_select ON public.whatsapp_config
  AS RESTRICTIVE FOR SELECT TO authenticated USING (NOT automation_only);

CREATE OR REPLACE FUNCTION public.refuse_personal_number_config()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.whatsapp_config w
     WHERE w.id = NEW.config_id AND w.is_personal
  ) THEN
    RAISE EXCEPTION 'A personal number cannot be routed or allocated (%)', TG_TABLE_NAME
      USING ERRCODE = '22023', HINT = 'PERSONAL_NUMBER';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.whatsapp_config w
     WHERE w.id = NEW.config_id AND w.automation_only
  ) THEN
    RAISE EXCEPTION 'The number for automatic messages cannot be routed or allocated (%)', TG_TABLE_NAME
      USING ERRCODE = '22023', HINT = 'AUTOMATION_NUMBER';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.refuse_personal_number_config() FROM PUBLIC, anon, authenticated;

RESET lock_timeout;
NOTIFY pgrst, 'reload schema';
