-- ============================================================
-- 251_case_csat_daily_cap.sql — CSAT counts toward the shared daily cap.
--
-- 246's rating requests were outside the cap of 3 automated messages per
-- person per Dubai day. From here case_csat_claim counts HR automated
-- messages (203), desk digests (234) and its own requests, and a request
-- over the cap waits for the next day (it still expires after 3 days).
-- One-way, as 234's digests are: HR's and the digests' claims are not
-- restated, so those two do not count CSAT.
--
-- This file restates ONE function, 246's own case_csat_claim (same
-- feature). Its body here is identical to 246's (src/lib/cases/
-- csat-cap.test.ts compares the two), so re-running either file in any
-- order leaves the same function.
--
-- PRIVILEGES: unchanged from 246 (service_role only). Apply as a superuser
-- or BYPASSRLS role after 203, 234 and 246. Re-runnable. Asserted by
-- supabase/ci/verify-case-csat.sql (section 3b).
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '251 must be applied by a superuser or BYPASSRLS role';
  END IF;
  IF to_regclass('public.case_csat_requests') IS NULL OR to_regclass('public.hr_automsg_outbox') IS NULL
     OR to_regclass('public.desk_digest_outbox') IS NULL THEN
    RAISE EXCEPTION '251 needs migrations 203, 234 and 246 applied first';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.case_csat_claim(p_now timestamptz DEFAULT NULL, p_limit integer DEFAULT 50)
RETURNS TABLE (id uuid, account_id uuid, case_id uuid, trigger text, contact_id uuid, conversation_id uuid,
               contact_name text, bank_name text, product text, template_name text, language text)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_now   timestamptz := coalesce(p_now, now());
  v_hour  integer := extract(hour FROM v_now AT TIME ZONE 'Asia/Dubai')::integer;
  o       public.case_csat_requests%ROWTYPE;
  s       public.case_csat_settings%ROWTYPE;
  ct      public.contacts%ROWTYPE;
  v_bank  text;
  v_prod  text;
  v_n     integer := 0;
  v_max   integer := least(greatest(coalesce(p_limit, 50), 1), 200);
BEGIN
  -- A claim with no result for 10 minutes may have reached the gateway:
  -- never resent.
  UPDATE public.case_csat_requests x SET status = 'unconfirmed'
   WHERE x.status = 'sending' AND x.claimed_at < v_now - interval '10 minutes';
  -- Not sent within 3 days: too late to ask.
  UPDATE public.case_csat_requests x SET status = 'cancelled', status_reason = 'expired'
   WHERE x.status IN ('queued', 'held') AND x.created_at < v_now - interval '3 days';

  IF v_hour < 8 OR v_hour >= 21 THEN
    RETURN;  -- quiet hours everywhere: nothing leaves, the rows wait
  END IF;

  FOR o IN SELECT * FROM public.case_csat_requests x
            WHERE x.status = 'queued' OR (x.status = 'held' AND coalesce(x.next_attempt_at, x.created_at) <= v_now)
            ORDER BY x.created_at
            LIMIT 500
            FOR UPDATE SKIP LOCKED LOOP
    EXIT WHEN v_n >= v_max;
    SELECT * INTO s FROM public.case_csat_settings x WHERE x.account_id = o.account_id;
    IF NOT coalesce(s.enabled, false)
       OR (o.trigger = 'submitted' AND NOT s.ask_on_submitted)
       OR (o.trigger = 'approved' AND NOT s.ask_on_approved) THEN
      UPDATE public.case_csat_requests x SET status = 'cancelled', status_reason = 'switched_off' WHERE x.id = o.id;
      CONTINUE;
    END IF;
    -- The workspace's own send hours (Dubai): the row waits.
    CONTINUE WHEN v_hour < s.send_start_hour OR v_hour >= s.send_end_hour;
    IF o.contact_id IS NULL OR o.conversation_id IS NULL THEN
      UPDATE public.case_csat_requests x SET status = 'cancelled', status_reason = 'no_chat' WHERE x.id = o.id;
      CONTINUE;
    END IF;
    -- One claimer per person at a time: the per-person count below holds.
    PERFORM pg_advisory_xact_lock(hashtextextended('case_csat:' || o.contact_id::text, 0));
    SELECT * INTO ct FROM public.contacts x WHERE x.id = o.contact_id;
    IF NOT FOUND OR ct.opted_out_at IS NOT NULL OR ct.do_not_contact_at IS NOT NULL THEN
      UPDATE public.case_csat_requests x SET status = 'cancelled', status_reason = 'opted_out' WHERE x.id = o.id;
      CONTINUE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.conversations v
                    WHERE v.id = o.conversation_id AND v.account_id = o.account_id
                      AND v.contact_id = o.contact_id AND v.personal_owner_id IS NULL) THEN
      UPDATE public.case_csat_requests x SET status = 'cancelled', status_reason = 'no_chat' WHERE x.id = o.id;
      CONTINUE;
    END IF;
    -- At most one rating request per person per 24 hours: the row waits.
    CONTINUE WHEN EXISTS (SELECT 1 FROM public.case_csat_requests d
                           WHERE d.contact_id = o.contact_id AND d.id <> o.id
                             AND d.status IN ('sending', 'sent', 'unconfirmed')
                             AND d.claimed_at > v_now - interval '24 hours');
    -- The shared daily cap: 3 automated messages per person per Dubai day,
    -- HR automated messages, desk digests and these requests together. Over
    -- it, the row waits for tomorrow.
    CONTINUE WHEN (SELECT count(*) FROM public.hr_automsg_outbox h
                    WHERE h.contact_id = o.contact_id AND h.status = 'sent'
                      AND (h.sent_at AT TIME ZONE 'Asia/Dubai')::date = (v_now AT TIME ZONE 'Asia/Dubai')::date)
                + (SELECT count(*) FROM public.desk_digest_outbox d
                    WHERE d.contact_id = o.contact_id
                      AND d.local_day = (v_now AT TIME ZONE 'Asia/Dubai')::date
                      AND d.status IN ('sent', 'sending', 'unconfirmed'))
                + (SELECT count(*) FROM public.case_csat_requests c
                    WHERE c.contact_id = o.contact_id AND c.id <> o.id
                      AND c.status IN ('sending', 'sent', 'unconfirmed')
                      AND (c.claimed_at AT TIME ZONE 'Asia/Dubai')::date = (v_now AT TIME ZONE 'Asia/Dubai')::date)
               >= 3;
    SELECT b.name INTO v_bank FROM public.case_banks b WHERE b.account_id = o.account_id AND b.code = o.bank_code;
    SELECT k.product INTO v_prod FROM public.cases k WHERE k.id = o.case_id;
    UPDATE public.case_csat_requests x
       SET status = 'sending', attempts = x.attempts + 1, claimed_at = v_now, status_reason = NULL
     WHERE x.id = o.id;
    v_n := v_n + 1;
    RETURN QUERY SELECT o.id, o.account_id, o.case_id, o.trigger, o.contact_id, o.conversation_id,
                        ct.name, coalesce(v_bank, o.bank_code), v_prod,
                        CASE o.trigger WHEN 'approved' THEN s.template_approved ELSE s.template_submitted END,
                        s.language;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.case_csat_claim(timestamptz, integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.case_csat_claim(timestamptz, integer) TO service_role;
