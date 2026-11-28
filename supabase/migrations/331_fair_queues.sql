-- 331: queues every workspace shares are not held up by one of them.
--
-- 1. broadcasts, broadcast_recipients: a session writes a campaign's own
--    fields and its recipients, as the wizard does. The delivery lock, the
--    counters, the sent/failed stamps and a recipient's status are the
--    server's; so is a campaign's status once it is written. (An admin of
--    any workspace could lock five past campaigns for ever and head the
--    cron's queue.) broadcast_stop (301) writes the status for its caller,
--    so it checks the caller itself now.
-- 2. hr_automsg_due_page: turns per account and channel, not per channel;
--    hr_automsg_settings_set: a canonical time zone name only.
-- 3. case_csat_claim, desk_digest_claim: accounts take turns.
--
-- DEPLOY THE BUILD FIRST: the one before it writes the counters, the lock
-- and the status with the person's own session, and is refused after 331
-- (sending and resuming campaigns). The new build works on either side.
--
-- RESTATES hr_automsg_settings_set (203), desk_digest_claim (263),
-- case_csat_claim (281), broadcast_stop (301), hr_automsg_due_page (302):
-- re-run 331 after any of them. 301 also makes broadcast_stop the caller's
-- own again, which 331's grants then refuse.
-- 346 RESTATES case_csat_claim and desk_digest_claim again (331's bodies
-- plus the shared daily cap): apply in order, once. Re-running 331 after
-- 346 drops that cap; re-run 346 after it.
-- Needs 302. Safe to run twice. supabase/ci/verify-fair-queues.sql.

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '331 must be applied by a superuser or BYPASSRLS role';
  END IF;
  IF to_regprocedure('public.broadcast_stop(uuid)') IS NULL
     OR to_regprocedure('public.hr_automsg_due_page(integer, uuid, uuid[])') IS NULL
     OR to_regprocedure('public.case_csat_claim(timestamptz, integer)') IS NULL
     OR to_regprocedure('public.desk_digest_claim(timestamptz, integer)') IS NULL THEN
    RAISE EXCEPTION '331: apply 302 first';
  END IF;
END $$;

-- ---------- 1. Campaigns ----------
-- First the function: a Stop between the two statements still works.
CREATE OR REPLACE FUNCTION public.broadcast_stop(p_broadcast uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account uuid;
  v_status  text;
BEGIN
  SELECT b.account_id, b.status INTO v_account, v_status
    FROM public.broadcasts b WHERE b.id = p_broadcast FOR UPDATE;
  IF v_account IS NULL OR NOT coalesce(public.is_account_member(v_account), false) THEN
    RAISE EXCEPTION 'Campaign not found' USING ERRCODE = 'P0002';
  ELSIF v_status NOT IN ('sending', 'scheduled') THEN
    RAISE EXCEPTION 'This campaign is not being sent or scheduled' USING ERRCODE = '55000';
  ELSIF NOT coalesce(public.is_account_member(v_account, 'admin'), false) THEN
    RAISE EXCEPTION 'Only an admin can stop a campaign' USING ERRCODE = '42501';
  END IF;
  UPDATE public.broadcasts b SET status = 'stopped', updated_at = now() WHERE b.id = p_broadcast;
  -- A marked row is the message being sent now: it is not left to send.
  RETURN (SELECT jsonb_build_object(
      'sent', count(*) FILTER (WHERE r.status IN ('sent', 'delivered', 'read', 'replied')),
      'remaining', count(*) FILTER (WHERE r.status = 'pending' AND r.error_message IS DISTINCT FROM
        'May have been sent - WhatsApp did not confirm it so it is not sent again'))
    FROM public.broadcast_recipients r WHERE r.broadcast_id = p_broadcast);
END $$;
REVOKE ALL ON FUNCTION public.broadcast_stop(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.broadcast_stop(uuid) TO authenticated, service_role;

-- One statement: between them nobody could write a campaign.
DO $$ BEGIN
  -- DELETE stays: an admin deletes a campaign or a draft (RLS).
  REVOKE INSERT, UPDATE ON public.broadcasts FROM PUBLIC, anon, authenticated;
  GRANT INSERT (account_id, user_id, name, template_name, template_language, template_variables, audience_filter,
                header_media_url, quiet_hours, follow_up_flow_id, scheduled_at, status, total_recipients,
                skip_recent_days)
    ON public.broadcasts TO authenticated;
  -- A saved draft's fields.
  GRANT UPDATE (name, template_name, template_language, template_variables, audience_filter, header_media_url,
                quiet_hours, follow_up_flow_id)
    ON public.broadcasts TO authenticated;

  REVOKE INSERT, UPDATE, DELETE ON public.broadcast_recipients FROM PUBLIC, anon, authenticated;
  GRANT INSERT (broadcast_id, contact_id, template_params) ON public.broadcast_recipients TO authenticated;
END $$;

-- ---------- 2. HR automated messages ----------
CREATE OR REPLACE FUNCTION public.hr_automsg_due_page(p_limit integer, p_account_id uuid, p_exclude uuid[])
 RETURNS SETOF hr_automsg_outbox
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  -- 331: the channels of every account take turns (263: channels only),
  -- each in 203's order, so neither a backlog on one channel (SMS waiting
  -- for the gateway) nor one workspace's starves another. With one channel
  -- of one account this is 203's order exactly.
  SELECT o.* FROM hr_automsg_outbox o
    JOIN (SELECT x.id, row_number() OVER (
                   PARTITION BY x.account_id, x.channel
                   ORDER BY CASE x.status WHEN 'queued' THEN 0 WHEN 'failed' THEN 1 ELSE 2 END,
                            x.created_at, x.id) AS turn
            FROM hr_automsg_outbox x
           WHERE x.status IN ('queued', 'held', 'failed') AND x.claim_state IS NULL AND x.attempts < 3
             AND (p_account_id IS NULL OR x.account_id = p_account_id)
             AND x.id <> ALL (COALESCE(p_exclude, '{}'::uuid[]))) q ON q.id = o.id
   -- Queued first, then failed, then held, each oldest first: many held
   -- rows must not starve newly queued ones under the limit.
   ORDER BY q.turn, CASE o.status WHEN 'queued' THEN 0 WHEN 'failed' THEN 1 ELSE 2 END,
            o.created_at, o.id
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500)
$function$;
REVOKE ALL ON FUNCTION public.hr_automsg_due_page(integer, uuid, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hr_automsg_due_page(integer, uuid, uuid[]) TO service_role;

CREATE OR REPLACE FUNCTION public.hr_automsg_settings_set(p_kill_switch boolean, p_quiet_start text, p_quiet_end text, p_tz text, p_requires_consent boolean, p_daily_cap integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_account uuid;
  v_role text;
  s hr_automsg_settings;
  v_changed jsonb := '{}'::jsonb;
BEGIN
  SELECT o_account, o_role INTO v_account, v_role FROM hr_automsg_caller();
  IF v_role IS DISTINCT FROM 'admin' THEN
    PERFORM hr_refuse('NOT_ALLOWED', 'only an admin may change automated-message settings');
  END IF;
  IF p_quiet_start IS NOT NULL AND p_quiet_start !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' THEN
    PERFORM hr_refuse('INVALID', 'quiet hours start must be HH:MM (24 h)');
  END IF;
  IF p_quiet_end IS NOT NULL AND p_quiet_end !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' THEN
    PERFORM hr_refuse('INVALID', 'quiet hours end must be HH:MM (24 h)');
  END IF;
  -- 331: PostgreSQL also knows names Node does not (Factory, posixrules,
  -- posix/..., right/...), and a row whose zone cannot be read stays queued.
  IF p_tz IS NOT NULL
     AND (p_tz !~ '^(UTC|[A-Z][A-Za-z_]+(/[A-Za-z0-9_+-]+)+)$'
          OR NOT EXISTS (SELECT 1 FROM pg_timezone_names z WHERE z.name = p_tz)) THEN
    PERFORM hr_refuse('INVALID', 'unknown time zone');
  END IF;
  IF p_daily_cap IS NOT NULL AND p_daily_cap NOT BETWEEN 1 AND 20 THEN
    PERFORM hr_refuse('LIMIT', 'the daily cap must be between 1 and 20');
  END IF;

  -- Lock the row before reading it, so two admins saving different
  -- fields at once each keep the other's change. Insert the defaults
  -- first when the account has no row yet, so there is always one to lock.
  INSERT INTO hr_automsg_settings (account_id) VALUES (v_account)
  ON CONFLICT (account_id) DO NOTHING;
  SELECT * INTO s FROM hr_automsg_settings x WHERE x.account_id = v_account FOR UPDATE;
  IF p_kill_switch IS NOT NULL AND p_kill_switch IS DISTINCT FROM s.kill_switch THEN
    s.kill_switch := p_kill_switch;
    v_changed := v_changed || jsonb_build_object('kill_switch', p_kill_switch);
  END IF;
  IF p_quiet_start IS NOT NULL AND p_quiet_start::time IS DISTINCT FROM s.quiet_start THEN
    s.quiet_start := p_quiet_start::time;
    v_changed := v_changed || jsonb_build_object('quiet_start', p_quiet_start);
  END IF;
  IF p_quiet_end IS NOT NULL AND p_quiet_end::time IS DISTINCT FROM s.quiet_end THEN
    s.quiet_end := p_quiet_end::time;
    v_changed := v_changed || jsonb_build_object('quiet_end', p_quiet_end);
  END IF;
  IF p_tz IS NOT NULL AND p_tz IS DISTINCT FROM s.tz THEN
    s.tz := p_tz;
    v_changed := v_changed || jsonb_build_object('tz', p_tz);
  END IF;
  IF p_requires_consent IS NOT NULL AND p_requires_consent IS DISTINCT FROM s.requires_consent THEN
    s.requires_consent := p_requires_consent;
    v_changed := v_changed || jsonb_build_object('requires_consent', p_requires_consent);
  END IF;
  IF p_daily_cap IS NOT NULL AND p_daily_cap IS DISTINCT FROM s.daily_cap THEN
    s.daily_cap := p_daily_cap;
    v_changed := v_changed || jsonb_build_object('daily_cap', p_daily_cap);
  END IF;

  INSERT INTO hr_automsg_settings (account_id, kill_switch, quiet_start, quiet_end, tz,
                                   requires_consent, daily_cap, updated_at, updated_by)
  VALUES (v_account, s.kill_switch, s.quiet_start, s.quiet_end, s.tz,
          s.requires_consent, s.daily_cap, now(), auth.uid())
  ON CONFLICT (account_id) DO UPDATE
    SET kill_switch = EXCLUDED.kill_switch, quiet_start = EXCLUDED.quiet_start,
        quiet_end = EXCLUDED.quiet_end, tz = EXCLUDED.tz,
        requires_consent = EXCLUDED.requires_consent, daily_cap = EXCLUDED.daily_cap,
        updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by;
  PERFORM hr_automsg_log(v_account, 'settings', jsonb_build_object('changed', v_changed));
  RETURN hr_automsg_config();
END;
$function$;

-- ---------- 3. Satisfaction questions, document reminders ----------
CREATE OR REPLACE FUNCTION public.case_csat_claim(p_now timestamp with time zone DEFAULT NULL::timestamp with time zone, p_limit integer DEFAULT 50)
 RETURNS TABLE(id uuid, account_id uuid, case_id uuid, trigger text, contact_id uuid, conversation_id uuid, contact_name text, bank_name text, product text, template_name text, language text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
  -- A claim with no result for 10 minutes: handed to the gateway, it may
  -- have been delivered and is never resent (281); never handed over,
  -- nobody was asked and it goes back to the queue.
  UPDATE public.case_csat_requests x
     SET status = CASE WHEN x.handed_to_gateway_at IS NULL THEN 'queued' ELSE 'unconfirmed' END,
         claimed_at = CASE WHEN x.handed_to_gateway_at IS NULL THEN NULL ELSE x.claimed_at END
   WHERE x.status = 'sending' AND x.claimed_at < v_now - interval '10 minutes';
  -- Not sent within 3 days: too late to ask.
  UPDATE public.case_csat_requests x SET status = 'cancelled', status_reason = 'expired'
   WHERE x.status IN ('queued', 'held') AND x.created_at < v_now - interval '3 days';

  IF v_hour < 8 OR v_hour >= 21 THEN
    RETURN;  -- quiet hours everywhere: nothing leaves, the rows wait
  END IF;

  -- 331: one row of each account per round, the account served longest ago
  -- first, so one workspace's rows (those that only wait, too) never hold
  -- back another's.
  FOR o IN SELECT x.* FROM public.case_csat_requests x
             JOIN (SELECT y.id, row_number() OVER (
                            PARTITION BY y.account_id
                            -- Fresh requests first: one held for a template retries every hour
                            -- and, five to a pass, would take every place from the new ones.
                            ORDER BY (y.status = 'held'), y.created_at) AS turn
                     FROM public.case_csat_requests y
                    WHERE y.status = 'queued'
                       OR (y.status = 'held' AND coalesce(y.next_attempt_at, y.created_at) <= v_now)) q ON q.id = x.id
             LEFT JOIN (SELECT z.account_id, max(z.claimed_at) AS at
                          FROM public.case_csat_requests z GROUP BY z.account_id) served
                    ON served.account_id = x.account_id
            WHERE x.status = 'queued' OR (x.status = 'held' AND coalesce(x.next_attempt_at, x.created_at) <= v_now)
            ORDER BY q.turn, served.at NULLS FIRST, (x.status = 'held'), x.created_at
            LIMIT 500
            FOR UPDATE OF x SKIP LOCKED LOOP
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
    -- The moment must still hold (281): a corrected approval, or a case
    -- back before submission or closed without one, is not asked about.
    IF NOT public.case_csat_still_due(o.account_id, o.case_id, o.trigger) THEN
      UPDATE public.case_csat_requests x SET status = 'cancelled', status_reason = 'case_changed' WHERE x.id = o.id;
      CONTINUE;
    END IF;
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
    SELECT b.name INTO v_bank FROM public.case_banks b WHERE b.account_id = o.account_id AND b.code = o.bank_code;
    SELECT k.product INTO v_prod FROM public.cases k WHERE k.id = o.case_id;
    UPDATE public.case_csat_requests x
       SET status = 'sending', attempts = x.attempts + 1, claimed_at = v_now, status_reason = NULL,
             handed_to_gateway_at = NULL
     WHERE x.id = o.id;
    v_n := v_n + 1;
    RETURN QUERY SELECT o.id, o.account_id, o.case_id, o.trigger, o.contact_id, o.conversation_id,
                        ct.name, coalesce(v_bank, o.bank_code), v_prod,
                        CASE o.trigger WHEN 'approved' THEN s.template_approved ELSE s.template_submitted END,
                        s.language;
  END LOOP;
END;
$function$;
REVOKE ALL ON FUNCTION public.case_csat_claim(timestamptz, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.case_csat_claim(timestamptz, integer) TO service_role;

CREATE OR REPLACE FUNCTION public.desk_digest_claim(p_now timestamp with time zone DEFAULT NULL::timestamp with time zone, p_limit integer DEFAULT 50)
 RETURNS TABLE(id uuid, account_id uuid, contact_id uuid, conversation_id uuid, app_number text, summary text, template_name text, language text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
#variable_conflict use_column
DECLARE
  v_now   timestamptz := coalesce(p_now, now());
  v_today date := public.desk_today(p_now);
  v_hour  integer := extract(hour FROM v_now AT TIME ZONE 'Asia/Dubai')::integer;
  o       public.desk_digest_outbox%ROWTYPE;
  s       public.desk_digest_settings%ROWTYPE;
  ct      public.contacts%ROWTYPE;
  v_sent  integer;
  v_n     integer := 0;
  v_max   integer := least(greatest(coalesce(p_limit, 50), 1), 200);
BEGIN
  -- A claim with no result for 10 minutes may have reached the gateway:
  -- never resent.
  UPDATE public.desk_digest_outbox x SET status = 'unconfirmed'
   WHERE x.status = 'sending' AND x.claimed_at < v_now - interval '10 minutes';

  IF v_hour < 8 OR v_hour >= 21 THEN
    RETURN;  -- quiet hours: nothing leaves, the rows wait
  END IF;

  -- 331: one row of each account per round, the account served longest ago
  -- first.
  FOR o IN SELECT x.* FROM public.desk_digest_outbox x
             JOIN (SELECT y.id, row_number() OVER (PARTITION BY y.account_id ORDER BY y.created_at) AS turn
                     FROM public.desk_digest_outbox y
                    WHERE y.status = 'queued' AND y.local_day <= v_today) q ON q.id = x.id
             LEFT JOIN (SELECT z.account_id, max(z.claimed_at) AS at
                          FROM public.desk_digest_outbox z GROUP BY z.account_id) served
                    ON served.account_id = x.account_id
            WHERE x.status = 'queued' AND x.local_day <= v_today
            -- The limit counts digests claimed, not rows only cancelled
            -- (yesterday's, opted out): those must not use up a pass.
            ORDER BY q.turn, served.at NULLS FIRST, x.created_at LIMIT 500
            FOR UPDATE OF x SKIP LOCKED LOOP
    EXIT WHEN v_n >= v_max;
    SELECT * INTO s FROM public.desk_digest_settings x WHERE x.account_id = o.account_id;
    IF NOT coalesce(s.enabled, false) OR s.template_name IS NULL
       OR NOT public.desk_digest_template_ok(o.account_id, s.template_name, s.language) THEN
      UPDATE public.desk_digest_outbox x SET status = 'cancelled', status_reason = 'switched_off' WHERE x.id = o.id;
      CONTINUE;
    END IF;
    IF o.local_day < v_today THEN
      UPDATE public.desk_digest_outbox x SET status = 'cancelled', status_reason = 'stale' WHERE x.id = o.id;
      CONTINUE;
    END IF;
    SELECT * INTO ct FROM public.contacts x WHERE x.id = o.contact_id;
    IF ct.opted_out_at IS NOT NULL OR ct.do_not_contact_at IS NOT NULL THEN
      UPDATE public.desk_digest_outbox x SET status = 'cancelled', status_reason = 'opted_out' WHERE x.id = o.id;
      CONTINUE;
    END IF;
    -- The daily cap: 3 automated messages per person per Dubai day,
    -- HR automated messages and these digests together.
    SELECT (SELECT count(*) FROM public.hr_automsg_outbox h
             WHERE h.contact_id = o.contact_id AND h.status = 'sent'
               AND (h.sent_at AT TIME ZONE 'Asia/Dubai')::date = v_today)
         + (SELECT count(*) FROM public.desk_digest_outbox d
             WHERE d.contact_id = o.contact_id AND d.local_day = v_today
               AND d.status IN ('sent', 'sending', 'unconfirmed'))
      INTO v_sent;
    IF v_sent >= 3 THEN
      UPDATE public.desk_digest_outbox x SET status = 'cancelled', status_reason = 'daily_cap' WHERE x.id = o.id;
      CONTINUE;
    END IF;
    UPDATE public.desk_digest_outbox x
       SET status = 'sending', attempts = x.attempts + 1, claimed_at = v_now
     WHERE x.id = o.id;
    v_n := v_n + 1;
    RETURN QUERY SELECT o.id, o.account_id, o.contact_id, o.conversation_id, o.app_number, o.summary,
                        s.template_name, s.language;
  END LOOP;
END;
$function$;
REVOKE ALL ON FUNCTION public.desk_digest_claim(timestamptz, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.desk_digest_claim(timestamptz, integer) TO service_role;

RESET lock_timeout;
