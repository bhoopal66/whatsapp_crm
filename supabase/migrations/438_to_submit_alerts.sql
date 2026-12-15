-- ============================================================
-- 438_to_submit_alerts.sql: cases that stay in To submit
--
-- A case whose status (submission_groups.submission_status, as the
-- submission app last said it) is still To submit waits for us, not for
-- the bank. One row per workspace in staff_alert_to_submit, saved by an
-- owner or admin in Settings -> Staff alerts, says what happens then:
--
--   over coordinator_hours (24)  the coordinators of the case's bank get
--                                one WhatsApp summary a day, and see a
--                                banner in the CRM;
--   over people_days (3)         the chosen people get one summary a day;
--   over admin_days (10)         owners and admins see a banner.
--
-- A summary, never a message per case. Its sends are rows of
-- staff_alert_sends (415) that carry `automation` instead of a rule:
-- one row per person, step and workspace day, whatever runs at the same
-- time (a unique index). A row is claimed already 'sending', so 415's
-- queue never hands it out; 415's sweep still fails one left without an
-- outcome ('interrupted'), and its retention deletes it after 90 days.
-- A row is claimed again only when its last try certainly sent nothing.
--
-- Who: the coordinators are sg_bank_coordinators' (142), live agents and
-- team leaders who hold the bank. A coordinator is reached on the number
-- saved for coordinators (142), else on their personal one (414); the
-- chosen people on their personal one first.
--
-- No client reads or writes the table: staff_alert_to_submit_get and
-- _save are for owners and admins of the active workspace,
-- to_submit_banner answers a signed-in person about their own cases, and
-- staff_alert_to_submit_claim is the service role's alone.
--
-- Needs 133, 142, 151, 267, 407, 414 and 415. Apply as a superuser or a
-- BYPASSRLS role, before the new build is started. Safe to run twice.
-- Asserted by supabase/ci/verify-to-submit-alerts.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles r
     WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)
  ) THEN
    RAISE EXCEPTION '438 must be applied by a superuser or a BYPASSRLS role';
  END IF;
  IF to_regclass('public.staff_alert_sends') IS NULL
     OR to_regclass('public.member_whatsapp_numbers') IS NULL
     OR to_regprocedure('private.staff_alert_tz(uuid)') IS NULL
     OR to_regprocedure('public.sg_bank_coordinators(uuid,text)') IS NULL
     OR to_regprocedure('public.case_status_key(text)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'public' AND table_name = 'submission_groups'
                       AND column_name = 'submission_status_at') THEN
    RAISE EXCEPTION '438 needs 142, 151, 267, 414 and 415';
  END IF;
END $$;

-- ---------- 1. The settings, one row per workspace ----------

CREATE TABLE IF NOT EXISTS public.staff_alert_to_submit (
  account_id          uuid        PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  enabled             boolean     NOT NULL DEFAULT false,
  -- The summaries: workspace time, and ISO weekdays (1 Monday).
  send_time           time        NOT NULL DEFAULT '10:00',
  days                smallint[]  NOT NULL DEFAULT '{1,2,3,4,5,6}',
  coordinator_hours   smallint    NOT NULL DEFAULT 24,
  coordinator_message boolean     NOT NULL DEFAULT true,
  coordinator_banner  boolean     NOT NULL DEFAULT true,
  people_days         smallint    NOT NULL DEFAULT 3,
  people_ids          uuid[]      NOT NULL DEFAULT '{}',
  admin_days          smallint    NOT NULL DEFAULT 10,
  admin_banner        boolean     NOT NULL DEFAULT true,
  updated_by          uuid        NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  -- `arr <@ '{…}'` is NULL, and so passes, when arr holds a NULL.
  CONSTRAINT staff_alert_to_submit_days_check CHECK (
    cardinality(days) BETWEEN 1 AND 7
    AND array_position(days, NULL) IS NULL
    AND days <@ '{1,2,3,4,5,6,7}'::smallint[]),
  CONSTRAINT staff_alert_to_submit_after_check CHECK (
    coordinator_hours BETWEEN 1 AND 720
    AND people_days BETWEEN 1 AND 365
    AND admin_days BETWEEN 1 AND 365),
  CONSTRAINT staff_alert_to_submit_people_check CHECK (
    cardinality(people_ids) <= 50 AND array_position(people_ids, NULL) IS NULL)
);

ALTER TABLE public.staff_alert_to_submit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.staff_alert_to_submit FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.staff_alert_to_submit FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE public.staff_alert_to_submit IS
  'What a workspace does about cases that stay in To submit: summaries to the bank''s coordinators and to chosen people, banners for coordinators and admins. Read and written only through staff_alert_to_submit_get/_save, to_submit_banner and the service role''s claim. Migration 438.';

-- ---------- 2. Its sends are in 415's log ----------

ALTER TABLE public.staff_alert_sends ADD COLUMN IF NOT EXISTS automation text NULL;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'staff_alert_sends_automation_check'
       AND conrelid = 'public.staff_alert_sends'::regclass
  ) THEN
    ALTER TABLE public.staff_alert_sends
      ADD CONSTRAINT staff_alert_sends_automation_check CHECK (
        automation IS NULL
        OR (automation IN ('to_submit_coordinators', 'to_submit_people') AND rule_id IS NULL));
  END IF;
END $$;

COMMENT ON COLUMN public.staff_alert_sends.automation IS
  'The summary of cases in To submit a row belongs to (438); NULL for a rule''s warning and for a test.';

-- One summary per person, step and workspace day.
CREATE UNIQUE INDEX IF NOT EXISTS staff_alert_sends_automation_once_idx
  ON public.staff_alert_sends (account_id, automation, user_id, local_date)
  WHERE automation IS NOT NULL;

-- ---------- 3. The cases, and who hears of them ----------

-- A workspace's open cases whose status is To submit, and since when. A
-- status stored before 267 has no time of its own: the group's start.
CREATE OR REPLACE FUNCTION private.to_submit_cases(p_account uuid)
RETURNS TABLE (case_id uuid, company text, bank_code text, bank_name text, since timestamptz)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT c.id,
         coalesce(nullif(btrim(g.customer_name), ''), nullif(btrim(ct.name), ''),
                  c.ref_number, g.submission_ref),
         c.bank_code,
         coalesce(b.name, c.bank_code, ''),
         coalesce(g.submission_status_at, g.created_at)
    FROM public.submission_groups g
    JOIN public.cases c ON c.group_id = g.id
    LEFT JOIN public.contacts ct ON ct.id = g.contact_id
    LEFT JOIN public.case_banks b ON b.account_id = c.account_id AND b.code = c.bank_code
   WHERE g.account_id = p_account
     AND g.status = 'ACTIVE'
     AND c.closed_at IS NULL
     AND public.case_status_key(g.submission_status) = 'TO SUBMIT'
$$;

REVOKE ALL ON FUNCTION private.to_submit_cases(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Who gets a summary of which cases, as of p_at: one row per person and
-- step, only with something to say. phone is NULL for someone without a
-- number.
CREATE OR REPLACE FUNCTION private.to_submit_audience(p_s public.staff_alert_to_submit, p_at timestamptz)
RETURNS TABLE (automation text, user_id uuid, full_name text, phone text, cases jsonb)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  WITH c AS MATERIALIZED (
    SELECT * FROM private.to_submit_cases(p_s.account_id)
  ),
  due AS (
    SELECT 'to_submit_coordinators' AS automation, k.user_id, c.*
      FROM c
      CROSS JOIN LATERAL public.sg_bank_coordinators(p_s.account_id, c.bank_code) k
     WHERE p_s.coordinator_message
       AND c.since < p_at - make_interval(hours => p_s.coordinator_hours)
    UNION ALL
    SELECT 'to_submit_people', p.user_id, c.*
      FROM c
      CROSS JOIN unnest(p_s.people_ids) AS p(user_id)
     WHERE c.since < p_at - make_interval(hours => p_s.people_days * 24)
  )
  SELECT d.automation, d.user_id, m.full_name,
         CASE d.automation
           WHEN 'to_submit_people' THEN coalesce(mw.phone, cp.phone)
           ELSE coalesce(cp.phone, mw.phone)
         END,
         jsonb_agg(jsonb_build_object('company', d.company, 'bank', d.bank_name, 'since', d.since)
                   ORDER BY d.since, d.case_id)
    FROM due d
    JOIN public.profiles m
      ON m.account_id = p_s.account_id AND m.user_id = d.user_id
     AND m.deactivated_at IS NULL AND m.account_role::text <> 'bank_guest'
    LEFT JOIN public.coordinator_phones cp
      ON cp.account_id = p_s.account_id AND cp.user_id = d.user_id
    LEFT JOIN public.member_whatsapp_numbers mw
      ON mw.account_id = p_s.account_id AND mw.user_id = d.user_id
   GROUP BY d.automation, d.user_id, m.full_name, cp.phone, mw.phone
$$;

REVOKE ALL ON FUNCTION private.to_submit_audience(public.staff_alert_to_submit, timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;

-- ---------- 4. Claiming a summary ----------

-- The next summary to send, marked 'sending', or NULL when there is none.
-- p_account NULL is the cron: every workspace whose time has come, up to
-- three hours late on the same day, as of that time; a person without a
-- number is logged as skipped once a day. With p_account it is an admin's Send now. A run
-- passes one p_now to all its claims: a row it tried is not handed out
-- twice. Finished with staff_alert_finish (415).
CREATE OR REPLACE FUNCTION public.staff_alert_to_submit_claim(
  p_account uuid DEFAULT NULL, p_requested_by uuid DEFAULT NULL, p_now timestamptz DEFAULT now())
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  s       public.staff_alert_to_submit;
  a       record;
  v_tz    text;
  v_local timestamp;
  v_at    timestamptz;
  v_id    uuid;
BEGIN
  p_now := coalesce(p_now, now());
  FOR s IN
    SELECT * FROM public.staff_alert_to_submit x
     WHERE x.enabled AND (p_account IS NULL OR x.account_id = p_account)
     ORDER BY x.account_id
  LOOP
    v_tz := private.staff_alert_tz(s.account_id);
    v_local := p_now AT TIME ZONE v_tz;
    v_at := p_now;
    IF p_account IS NULL THEN
      v_at := (v_local::date + s.send_time) AT TIME ZONE v_tz;
      -- Switched on or changed after today's time: from the next day on.
      CONTINUE WHEN NOT extract(isodow FROM v_local)::smallint = ANY (s.days)
                 OR p_now < v_at
                 OR p_now >= v_at + interval '3 hours'
                 OR s.updated_at > v_at;
    END IF;

    FOR a IN SELECT * FROM private.to_submit_audience(s, v_at) LOOP
      v_id := NULL;
      INSERT INTO public.staff_alert_sends AS x
        (account_id, automation, rule_name, user_id, requested_by, local_date, observed_count,
         status, attempts, claimed_at, error)
      VALUES
        (s.account_id, a.automation,
         'To submit: over ' || CASE a.automation WHEN 'to_submit_people' THEN s.people_days || ' days'
                                                 ELSE s.coordinator_hours || ' hours' END,
         a.user_id, p_requested_by, v_local::date, jsonb_array_length(a.cases),
         CASE WHEN a.phone IS NULL THEN 'skipped' ELSE 'sending' END,
         CASE WHEN a.phone IS NULL THEN 0 ELSE 1 END,
         CASE WHEN a.phone IS NULL THEN NULL ELSE p_now END,
         CASE WHEN a.phone IS NULL THEN 'no_number' END)
      ON CONFLICT (account_id, automation, user_id, local_date) WHERE automation IS NOT NULL
      DO UPDATE
        SET status = 'sending', attempts = x.attempts + 1, claimed_at = excluded.claimed_at, error = NULL,
            rule_name = excluded.rule_name, observed_count = excluded.observed_count,
            requested_by = coalesce(excluded.requested_by, x.requested_by)
        WHERE excluded.status = 'sending'
          AND x.status IN ('failed', 'skipped')
          -- No number, or a code of NOTHING_SENT (to-submit-run.ts).
          AND split_part(x.error, ':', 1) = ANY
              ('{no_number,number_disconnected,number_daily_limit,gateway_refused}')
          AND coalesce(x.claimed_at, '-infinity') < p_now
          AND (p_account IS NOT NULL
               OR (x.attempts < 3 AND coalesce(x.claimed_at, '-infinity') <= p_now - interval '1 hour'))
      RETURNING x.id INTO v_id;

      IF v_id IS NOT NULL AND a.phone IS NOT NULL THEN
        RETURN jsonb_build_object(
          'send_id', v_id, 'account_id', s.account_id, 'automation', a.automation,
          'over', CASE a.automation WHEN 'to_submit_people' THEN s.people_days ELSE s.coordinator_hours END,
          'full_name', a.full_name, 'phone', a.phone, 'cases', a.cases);
      END IF;
    END LOOP;
  END LOOP;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.staff_alert_to_submit_claim(uuid, uuid, timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.staff_alert_to_submit_claim(uuid, uuid, timestamptz) TO service_role;

COMMENT ON FUNCTION public.staff_alert_to_submit_claim(uuid, uuid, timestamptz) IS
  'The next summary of cases in To submit to send, marked sending, or NULL. No account: the cron, every workspace whose time has come; an account: an admin''s Send now. Service role only. Migration 438.';

-- ---------- 5. The settings page ----------

-- The saved settings (NULL before the first save), how many cases are
-- over each limit now, and who would get a summary of how many.
CREATE OR REPLACE FUNCTION public.staff_alert_to_submit_get()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_acct uuid := public.current_account_id();
  s      public.staff_alert_to_submit;
BEGIN
  IF v_acct IS NULL OR public.current_role_rank() < 4 THEN
    RAISE EXCEPTION 'Only a Superadmin or admin can see the To submit reminders' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO s FROM public.staff_alert_to_submit x WHERE x.account_id = v_acct;
  IF s.account_id IS NULL THEN
    RETURN jsonb_build_object('settings', NULL, 'over', NULL, 'people', '[]'::jsonb);
  END IF;
  RETURN jsonb_build_object(
    'settings', to_jsonb(s) - '{account_id,updated_by,updated_at}'::text[],
    'over', (
      SELECT jsonb_build_object(
               'coordinators', count(*) FILTER (WHERE c.since < now() - make_interval(hours => s.coordinator_hours)),
               'people', count(*) FILTER (WHERE c.since < now() - make_interval(hours => s.people_days * 24)),
               'admins', count(*) FILTER (WHERE c.since < now() - make_interval(hours => s.admin_days * 24)))
        FROM private.to_submit_cases(v_acct) c),
    'people', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'automation', a.automation, 'user_id', a.user_id, 'full_name', a.full_name,
               'has_number', a.phone IS NOT NULL, 'cases', jsonb_array_length(a.cases))
               ORDER BY a.automation, a.full_name, a.user_id), '[]'::jsonb)
        FROM private.to_submit_audience(s, now()) a));
END;
$$;

REVOKE ALL ON FUNCTION public.staff_alert_to_submit_get() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.staff_alert_to_submit_get() TO authenticated;

CREATE OR REPLACE FUNCTION public.staff_alert_to_submit_save(
  p_enabled boolean, p_send_time time, p_days smallint[],
  p_coordinator_hours smallint, p_coordinator_message boolean, p_coordinator_banner boolean,
  p_people_days smallint, p_people_ids uuid[],
  p_admin_days smallint, p_admin_banner boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_acct uuid := public.current_account_id();
BEGIN
  IF v_acct IS NULL OR public.current_role_rank() < 4 THEN
    RAISE EXCEPTION 'Only a Superadmin or admin can change the To submit reminders' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.staff_alert_to_submit AS x
    (account_id, enabled, send_time, days, coordinator_hours, coordinator_message, coordinator_banner,
     people_days, people_ids, admin_days, admin_banner, updated_by, updated_at)
  VALUES
    (v_acct, p_enabled, p_send_time,
     (SELECT array_agg(DISTINCT d ORDER BY d) FROM unnest(p_days) d),
     p_coordinator_hours, p_coordinator_message, p_coordinator_banner, p_people_days,
     -- Each person once, and only those who work here now.
     (SELECT coalesce(array_agg(p.user_id ORDER BY p.user_id), '{}')
        FROM public.profiles p
       WHERE p.account_id = v_acct AND p.user_id = ANY (p_people_ids)
         AND p.deactivated_at IS NULL AND p.account_role::text <> 'bank_guest'),
     p_admin_days, p_admin_banner, auth.uid(), now())
  ON CONFLICT (account_id) DO UPDATE
    SET enabled = excluded.enabled, send_time = excluded.send_time, days = excluded.days,
        coordinator_hours = excluded.coordinator_hours, coordinator_message = excluded.coordinator_message,
        coordinator_banner = excluded.coordinator_banner, people_days = excluded.people_days,
        people_ids = excluded.people_ids, admin_days = excluded.admin_days, admin_banner = excluded.admin_banner,
        updated_by = excluded.updated_by, updated_at = excluded.updated_at;
END;
$$;

REVOKE ALL ON FUNCTION public.staff_alert_to_submit_save(
    boolean, time, smallint[], smallint, boolean, boolean, smallint, uuid[], smallint, boolean)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.staff_alert_to_submit_save(
    boolean, time, smallint[], smallint, boolean, boolean, smallint, uuid[], smallint, boolean)
  TO authenticated;

-- ---------- 6. The banner ----------

-- What the banner says to the caller, or NULL: an owner or admin gets
-- the workspace's cases over admin_days, a coordinator (a live agent or
-- team leader who holds the bank) their banks' cases over
-- coordinator_hours, anyone else nothing. Longest waiting first.
CREATE OR REPLACE FUNCTION public.to_submit_banner()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_acct  uuid := public.current_account_id();
  v_admin boolean := public.current_role_rank() >= 4;
  s       public.staff_alert_to_submit;
  v_cases jsonb;
BEGIN
  SELECT * INTO s FROM public.staff_alert_to_submit x WHERE x.account_id = v_acct AND x.enabled;
  IF s.account_id IS NULL
     OR (v_admin AND NOT s.admin_banner)
     OR (NOT v_admin AND NOT s.coordinator_banner) THEN
    RETURN NULL;
  END IF;
  SELECT jsonb_agg(jsonb_build_object('id', c.case_id, 'company', c.company, 'bank', c.bank_name, 'since', c.since)
                   ORDER BY c.since, c.case_id)
    INTO v_cases
    FROM private.to_submit_cases(v_acct) c
   WHERE CASE WHEN v_admin
              THEN c.since < now() - make_interval(hours => s.admin_days * 24)
              ELSE c.since < now() - make_interval(hours => s.coordinator_hours)
                   AND auth.uid() IN (SELECT k.user_id FROM public.sg_bank_coordinators(v_acct, c.bank_code) k)
         END;
  IF v_cases IS NULL THEN
    RETURN NULL;
  END IF;
  RETURN jsonb_build_object(
    'admin', v_admin,
    'over', CASE WHEN v_admin THEN s.admin_days ELSE s.coordinator_hours END,
    'cases', v_cases);
END;
$$;

REVOKE ALL ON FUNCTION public.to_submit_banner() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.to_submit_banner() TO authenticated;

COMMENT ON FUNCTION public.to_submit_banner() IS
  'The cases in To submit the caller''s banner names: an owner or admin, all over admin_days; a coordinator, their banks'' over coordinator_hours; NULL for anyone else. Migration 438.';

RESET lock_timeout;
