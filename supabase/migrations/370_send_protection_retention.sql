-- ============================================================
-- 370_send_protection_retention.sql — a retention purge for 360's
-- send_protection_decisions. The send guard writes one row for every
-- guarded send (each broadcast recipient, automation template, CSAT,
-- desk digest, HR automsg, call service details), in watch mode too,
-- and nothing removed them: the table only grew.
--
--   1. send_protection_decisions_at_idx  an index on `at` alone, so the
--      purge finds the oldest rows without walking every account (360's
--      index leads with account_id).
--   2. RESTATES 360's send_protection_decisions_append_only(): a DELETE
--      passes while the transaction-local setting
--      wacrm.send_protection_purge is 'on', which only the purge sets
--      (and clears again after its own DELETE). Every UPDATE, every
--      TRUNCATE and every other DELETE is still refused.
--   3. send_protection_decisions_purge(p_before, p_limit)  deletes up to
--      p_limit rows older than p_before, oldest first; returns how many.
--      Service role only. The automations cron calls it daily in batches
--      with p_before = now() - 90 days (the constant lives in the job).
--
-- Restates 360's trigger function: apply in order, once. Re-applying
-- 360 after this file puts back the body without the purge exemption
-- (the purge then fails and the cron only logs it); re-apply 370 after.
--
-- Re-runnable: IF NOT EXISTS, CREATE OR REPLACE. The purge deletes from
-- an RLS-forced table with no DELETE policy, so (as 360) this must be
-- applied by a superuser or BYPASSRLS role: as any other owner its
-- DELETE would silently match no rows.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '370 must be applied by a superuser or BYPASSRLS role (its purge deletes from an RLS-forced table)';
  END IF;
END $$;

-- ------------------------------------------------------------
-- 1. Oldest-first index
-- ------------------------------------------------------------

CREATE INDEX IF NOT EXISTS send_protection_decisions_at_idx
  ON public.send_protection_decisions (at);

-- ------------------------------------------------------------
-- 2. Append-only, except the account cascade (360) and the purge (370)
-- ------------------------------------------------------------

-- The setting is no capability by itself: any session can set a custom
-- setting, but no client role (anon, authenticated, service_role) holds
-- DELETE on the table (360 grants SELECT only), so a session that turns
-- it on still cannot delete a row. Only the purge below, SECURITY
-- DEFINER, reaches a DELETE, and it switches the setting off again
-- right after it. A role that can bypass grants can drop the trigger
-- anyway.
CREATE OR REPLACE FUNCTION public.send_protection_decisions_append_only()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1
     AND NOT EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = OLD.account_id) THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'DELETE'
     AND current_setting('wacrm.send_protection_purge', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'send_protection_decisions is append-only (% refused)', TG_OP
    USING ERRCODE = 'insufficient_privilege', HINT = 'APPEND_ONLY';
END;
$$;

REVOKE ALL ON FUNCTION public.send_protection_decisions_append_only()
  FROM PUBLIC, anon, authenticated, service_role;

-- ------------------------------------------------------------
-- 3. The purge
-- ------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.send_protection_decisions_purge(
  p_before timestamptz, p_limit integer DEFAULT 5000)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_deleted integer;
BEGIN
  IF p_before IS NULL OR p_limit IS NULL OR p_limit < 1 OR p_limit > 50000 THEN
    RAISE EXCEPTION 'send_protection_decisions_purge: p_before is required and p_limit must be 1-50000'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  PERFORM pg_catalog.set_config('wacrm.send_protection_purge', 'on', true);
  DELETE FROM public.send_protection_decisions d
   WHERE d.id IN (
     SELECT s.id
       FROM public.send_protection_decisions s
      WHERE s.at < p_before
      ORDER BY s.at
      LIMIT p_limit);
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  PERFORM pg_catalog.set_config('wacrm.send_protection_purge', 'off', true);
  RETURN v_deleted;
END;
$$;

REVOKE ALL ON FUNCTION public.send_protection_decisions_purge(timestamptz, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.send_protection_decisions_purge(timestamptz, integer)
  TO service_role;

COMMENT ON FUNCTION public.send_protection_decisions_purge(timestamptz, integer) IS
  'Deletes up to p_limit send_protection_decisions rows older than p_before, oldest first; returns the count. Service role only; the automations cron keeps 90 days. Migration 370.';
