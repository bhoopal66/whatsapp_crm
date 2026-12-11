-- ============================================================
-- 417_staff_alert_rules_session_rows.sql — staff alert rules carry
-- 332's size and date check.
--
-- Owners and admins write staff_alert_rules through their own database
-- session (415), so the table carries 332's check like every table a
-- session may write; supabase/ci/verify-session-rows.sql refuses one
-- without it. 415's CHECKs bound most columns, but roles and departments
-- may repeat a value without limit. The largest row the rules otherwise
-- allow (three lists of 200 people or teams and a 1,000-character
-- message) is about 32 kB as JSON, so the cap is 64 kB.
--
-- Needs 332 and 415. Safe to run twice.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF to_regprocedure('public.session_row_sane()') IS NULL THEN
    RAISE EXCEPTION '417 needs 332 (public.session_row_sane)';
  END IF;
  IF to_regclass('public.staff_alert_rules') IS NULL THEN
    RAISE EXCEPTION '417 needs 415 (public.staff_alert_rules)';
  END IF;
END $$;

CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.staff_alert_rules
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('65536');
