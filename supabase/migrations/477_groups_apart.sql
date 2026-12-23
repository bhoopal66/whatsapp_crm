-- 477: a safe interval between two WhatsApp groups of a workspace, whichever of
-- its numbers make them.
--
-- Since 476 the company's phones take turns in making the groups of
-- submissions. Each keeps its own pace (457), but nothing kept two phones
-- apart: the four that were free on the evening it went live would have made
-- four groups within eight minutes, most with the same bank's people in them.
-- The product owner's rule of that evening, 2026-12-23: "only create in a safe
-- interval".
--
--   wa_group_spaced_slot(account, channel, min gap s, per hour, per day,
--                        between s)
--     takes a slot as wa_group_create_slot does (457, 476), but none sooner
--     than `between` after the workspace's last one, on any of its numbers.
--     The same answers: {"ok": true, "slot": ...}, or {"ok": false,
--     "next_at": ...} with the time from which both rules allow one.
--
-- wa_group_create_slot stays the pace of one number: this function asks it, and
-- the previous build goes on calling it. Nothing is restated. Needs 457. Safe
-- to run twice. The role that applied 457 applies it.
-- supabase/ci/verify-groups-apart.sql asserts it.

DO $needs$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '477 must be applied by a superuser or BYPASSRLS role (its function reads an RLS-forced table)';
  END IF;
  IF to_regprocedure('public.wa_group_create_slot(uuid, uuid, integer, integer, integer, timestamptz)') IS NULL THEN
    RAISE EXCEPTION '477: apply 457 first';
  END IF;
  IF NOT has_function_privilege('public.wa_group_create_slot(uuid, uuid, integer, integer, integer, timestamptz)', 'EXECUTE') THEN
    RAISE EXCEPTION '477: apply it with the role that applied 457 (% may not run wa_group_create_slot)', current_user;
  END IF;
END
$needs$;

CREATE OR REPLACE FUNCTION public.wa_group_spaced_slot(
  p_account uuid,
  p_channel uuid,
  p_min_gap_seconds integer,
  p_per_hour integer,
  p_per_day integer,
  p_between_seconds integer,
  p_now timestamptz DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $fn$
DECLARE
  v_now  timestamptz := coalesce(p_now, now());
  v_free timestamptz;
  v_own  jsonb;
BEGIN
  IF p_between_seconds IS NULL OR p_between_seconds < 0 THEN
    RAISE EXCEPTION 'wa_group_spaced_slot: bad interval (%)', p_between_seconds
      USING ERRCODE = '22023';
  END IF;

  -- Two cases that arrive in the same second ask for different numbers, and
  -- one number's lock does not hold the other back. Always before that lock.
  PERFORM pg_advisory_xact_lock(hashtextextended('wa_group_space:' || p_account::text, 0));

  -- No end at v_now, as in wa_group_create_slot: one taken by a call that began
  -- later but got the lock first counts too.
  SELECT max(g.taken_at) + make_interval(secs => p_between_seconds) INTO v_free
    FROM public.wa_group_creates g
   WHERE g.account_id = p_account
     AND g.taken_at > v_now - make_interval(secs => p_between_seconds);
  IF v_free IS NULL THEN
    RETURN public.wa_group_create_slot(
      p_account, p_channel, p_min_gap_seconds, p_per_hour, p_per_day, v_now);
  END IF;

  -- By then the number's own pace or the quiet hours may still say no. Only
  -- asked: what the question writes is undone.
  BEGIN
    v_own := public.wa_group_create_slot(
      p_account, p_channel, p_min_gap_seconds, p_per_hour, p_per_day, v_free);
    RAISE EXCEPTION USING ERRCODE = 'ZT477', MESSAGE = 'only asked';
  EXCEPTION WHEN SQLSTATE 'ZT477' THEN
    NULL;
  END;
  RETURN CASE WHEN (v_own ->> 'ok')::boolean
              THEN jsonb_build_object('ok', false, 'next_at', v_free)
              ELSE v_own END;
END;
$fn$;

COMMENT ON FUNCTION public.wa_group_spaced_slot(uuid, uuid, integer, integer, integer, integer, timestamptz) IS
  'A slot to make one WhatsApp group on a number: some time after the workspace''s last one on any number, and within the number''s own pace (477, 457). Service role only.';

REVOKE ALL ON FUNCTION public.wa_group_spaced_slot(uuid, uuid, integer, integer, integer, integer, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.wa_group_spaced_slot(uuid, uuid, integer, integer, integer, integer, timestamptz)
  TO service_role;

NOTIFY pgrst, 'reload schema';
