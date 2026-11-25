-- 336: more of what only the server writes (327's list, continued).
--
-- 1. message_templates: an admin's own session could write any text with any
--    Meta id and an APPROVED status past the routes; what was checked and
--    shown was then not what WhatsApp sent. The routes write it now.
-- 2. contacts.user_id: whose customer it is follows the chat (169). An agent
--    could make themselves the owner with one request and manage a deal room
--    they had been taken out of.
-- 3. bank_guest_policies: who checked a bank's agreement is who writes it.
-- 4. deal_rooms: one person opens at most 10 rooms an hour and 30 a day: each
--    is a WhatsApp group on the company's number, with paid invitations.
-- 5. hr_stage_history: a person moves one chat at most 20 times an hour: every
--    move queues a message and a task.
--
-- DEPLOY THE BUILD FIRST: the one before it writes templates with the admin's
-- own session. Safe to run twice. supabase/ci/verify-server-rows-two.sql.

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '336 must be applied by a superuser or BYPASSRLS role';
  END IF;
END $$;

-- ---------- 1. Templates ----------
REVOKE INSERT, UPDATE, DELETE ON public.message_templates FROM PUBLIC, anon, authenticated;

-- ---------- 2. Whose customer ----------
CREATE OR REPLACE FUNCTION public.contacts_owner_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon') AND NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    RAISE EXCEPTION 'A customer''s owner follows their chat'
      USING ERRCODE = '42501', HINT = 'OWNER_FOLLOWS_CHAT';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.contacts_owner_guard() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS contacts_owner_guard ON public.contacts;
CREATE TRIGGER contacts_owner_guard BEFORE UPDATE OF user_id ON public.contacts
  FOR EACH ROW EXECUTE FUNCTION public.contacts_owner_guard();

-- ---------- 3. Who checked a bank's agreement ----------
CREATE OR REPLACE FUNCTION public.bank_guest_policies_checked_by()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.dsa_checked_by := CASE WHEN NEW.dsa_checked_at IS NOT NULL THEN auth.uid() END;
  ELSIF NEW.dsa_checked_at IS DISTINCT FROM OLD.dsa_checked_at
     OR NEW.dsa_checked_by IS DISTINCT FROM OLD.dsa_checked_by THEN
    NEW.dsa_checked_by := CASE WHEN NEW.dsa_checked_at IS NOT NULL THEN auth.uid() END;
  END IF;
  IF NEW.dsa_checked_at > now() + interval '1 day' THEN
    RAISE EXCEPTION 'An agreement cannot have been checked in the future' USING ERRCODE = '22008';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.bank_guest_policies_checked_by() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS bank_guest_policies_checked_by ON public.bank_guest_policies;
CREATE TRIGGER bank_guest_policies_checked_by BEFORE INSERT OR UPDATE ON public.bank_guest_policies
  FOR EACH ROW EXECUTE FUNCTION public.bank_guest_policies_checked_by();

-- ---------- 4. Deal rooms ----------
CREATE OR REPLACE FUNCTION public.deal_rooms_rate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_hour integer;
  v_day  integer;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('deal-rooms:' || auth.uid()::text, 336));
  SELECT count(*) FILTER (WHERE r.created_at > now() - interval '1 hour'), count(*)
    INTO v_hour, v_day
    FROM public.deal_rooms r
   WHERE r.account_id = NEW.account_id AND r.created_by = auth.uid()
     AND r.created_at > now() - interval '24 hours';
  IF v_hour >= 10 OR v_day >= 30 THEN
    RAISE EXCEPTION 'You have opened many deal rooms. Try again later.'
      USING ERRCODE = 'P0001', HINT = 'RATE_LIMITED';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.deal_rooms_rate() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS deal_rooms_rate ON public.deal_rooms;
CREATE TRIGGER deal_rooms_rate BEFORE INSERT ON public.deal_rooms
  FOR EACH ROW EXECUTE FUNCTION public.deal_rooms_rate();

-- ---------- 5. HR moves ----------
CREATE OR REPLACE FUNCTION public.hr_stage_history_rate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND (
       SELECT count(*) FROM (
         SELECT 1 FROM public.hr_stage_history s
          WHERE s.conversation_id = NEW.conversation_id AND s.actor = auth.uid()
            AND s.at > now() - interval '1 hour'
          LIMIT 20) x) >= 20 THEN
    RAISE EXCEPTION 'This chat was moved many times in the last hour. Try again later.'
      USING ERRCODE = 'P0001', HINT = 'RATE_LIMITED';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.hr_stage_history_rate() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS hr_stage_history_rate ON public.hr_stage_history;
CREATE TRIGGER hr_stage_history_rate BEFORE INSERT ON public.hr_stage_history
  FOR EACH ROW EXECUTE FUNCTION public.hr_stage_history_rate();

RESET lock_timeout;
