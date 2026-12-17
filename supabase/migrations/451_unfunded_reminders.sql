-- ============================================================
-- 451_unfunded_reminders.sql: reminders for approved cases that are not
-- funded
--
-- A case the bank approved (open, at Approved) earns nothing until the
-- customer funds the account. One row per workspace in
-- staff_alert_unfunded, saved by an owner or admin in Settings -> Staff
-- alerts, says what happens while it waits. Both switches are off until
-- somebody turns them on:
--
--   staff_on     the person responsible for the case (446: its agent, or
--                the team leader of somebody without a live login) gets one
--                reminder every staff_every_days (2) with all their cases:
--                a bell always, a WhatsApp message when they have a number.
--                A row of staff_alert_sends (415), as 438's summaries.
--   customer_on  the customer gets one WhatsApp message every
--                customer_every_days (7), at most customer_max (8) after
--                one approval: in the case's group when they joined it,
--                else in their company chat. Never from a personal number
--                (191) or the number for automatic messages (443).
--                A row of case_funding_messages per case and day.
--
-- Compass never says Funded and locks the stage, so a person can stop the
-- reminders of one case (case_funding_stops). A stop counts for the
-- approval it was made after, not for a later one.
--
-- Before a customer message: its row is claimed 'sending' under the
-- shared daily cap of 3 (346) and HR's per-person lock; the hand-off
-- checks the case again right before the gateway; a row handed over
-- without a result is 'unconfirmed' and never sent again.
--
-- RESTATES 362's automated_sends_today (first 346's), which now counts
-- these messages too: re-applying 346 or 362 needs 451 again.
-- push_bell_url and the checks of the bell types and automations are
-- extended in place: re-running 308, 391 or 427 puts an older
-- push_bell_url back, re-run 451 after them.
--
-- No client reads or writes the three tables, the service role neither:
-- everything goes through the functions below.
--
-- Needs 346, 362, 415, 422, 427, 438, 442, 443 and 446. Apply as a superuser or
-- a BYPASSRLS role, before the new build is started. Safe to run twice.
-- Asserted by supabase/ci/verify-unfunded-reminders.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles r
     WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)
  ) THEN
    RAISE EXCEPTION '451 must be applied by a superuser or a BYPASSRLS role';
  END IF;
  IF to_regclass('public.staff_alert_to_submit') IS NULL
     OR to_regprocedure('public.automated_sends_today(uuid,uuid,timestamptz,text)') IS NULL
     OR to_regclass('public.pbx_service_details_log') IS NULL
     OR to_regprocedure('private.staff_alert_tz(uuid)') IS NULL
     OR to_regprocedure('private.to_submit_case_links(jsonb,uuid)') IS NULL
     OR to_regprocedure('private.case_banner_viewer(uuid,uuid)') IS NULL
     OR to_regprocedure('public.case_rls_can_read(uuid)') IS NULL
     OR to_regprocedure('public.case_can_write(uuid,uuid)') IS NULL
     OR to_regprocedure('public.push_bell_url(public.notifications)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.notifications'::regclass
                     AND conname = 'notifications_type_check')
     OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.staff_alert_sends'::regclass
                     AND conname = 'staff_alert_sends_automation_check')
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'public' AND table_name = 'submission_groups'
                       AND column_name = 'approved_at')
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'public' AND table_name = 'whatsapp_config'
                       AND column_name = 'automation_only') THEN
    RAISE EXCEPTION '451 needs 346, 362, 415, 422, 427, 438, 442, 443 and 446';
  END IF;
  -- The line section 5 extends, unless an earlier run already did.
  IF pg_get_functiondef('public.push_bell_url(public.notifications)'::regprocedure) NOT LIKE '%case_not_funded%'
     AND position('WHEN n.type = ''change_check_failed'' THEN' IN
           pg_get_functiondef('public.push_bell_url(public.notifications)'::regprocedure)) = 0 THEN
    RAISE EXCEPTION '451: push_bell_url is not as 427 left it';
  END IF;
END $$;

-- ---------- 1. The settings, one row per workspace ----------

CREATE TABLE IF NOT EXISTS public.staff_alert_unfunded (
  account_id          uuid        PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  staff_on            boolean     NOT NULL DEFAULT false,
  customer_on         boolean     NOT NULL DEFAULT false,
  -- Workspace time, and ISO weekdays (1 Monday).
  send_time           time        NOT NULL DEFAULT '10:00',
  days                smallint[]  NOT NULL DEFAULT '{1,2,3,4,5,6}',
  staff_every_days    smallint    NOT NULL DEFAULT 2,
  customer_every_days smallint    NOT NULL DEFAULT 7,
  customer_max        smallint    NOT NULL DEFAULT 8,
  -- NULL: the built-in words.
  staff_text          text        NULL,
  customer_text       text        NULL,
  -- The approved Meta template for outside the 24-hour window.
  template_name       text        NULL,
  template_language   text        NULL,
  updated_by          uuid        NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  -- `arr <@ '{…}'` is NULL, and so passes, when arr holds a NULL.
  CONSTRAINT staff_alert_unfunded_days_check CHECK (
    cardinality(days) BETWEEN 1 AND 7
    AND array_position(days, NULL) IS NULL
    AND days <@ '{1,2,3,4,5,6,7}'::smallint[]),
  CONSTRAINT staff_alert_unfunded_every_check CHECK (
    staff_every_days BETWEEN 1 AND 30
    AND customer_every_days BETWEEN 3 AND 60
    AND customer_max BETWEEN 1 AND 52),
  CONSTRAINT staff_alert_unfunded_staff_text_check CHECK (
    staff_text IS NULL
    OR (char_length(staff_text) <= 2000 AND strpos(staff_text, '{cases}') > 0)),
  CONSTRAINT staff_alert_unfunded_customer_text_check CHECK (
    customer_text IS NULL
    OR (char_length(customer_text) <= 1000 AND customer_text ~ '[^[:space:]]')),
  CONSTRAINT staff_alert_unfunded_template_check CHECK (
    (template_name IS NULL) = (template_language IS NULL))
);

ALTER TABLE public.staff_alert_unfunded ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.staff_alert_unfunded FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.staff_alert_unfunded FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE public.staff_alert_unfunded IS
  'What a workspace does about approved cases that are not funded: a reminder to the person responsible and a weekly WhatsApp message to the customer, both off by default. Read and written only through staff_alert_unfunded_get/_save/_text_save and the service role''s claims. Migration 451.';

-- ---------- 2. The customer messages, and the stops ----------

CREATE TABLE IF NOT EXISTS public.case_funding_messages (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid        NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  case_id     uuid        NOT NULL,
  contact_id  uuid        NULL REFERENCES public.contacts(id) ON DELETE SET NULL,
  route       text        NOT NULL,
  local_date  date        NOT NULL,
  status      text        NOT NULL,
  reason      text        NULL,
  attempts    smallint    NOT NULL DEFAULT 1,
  claimed_at  timestamptz NOT NULL,
  handed_at   timestamptz NULL,
  sent_via    text        NULL,
  finished_at timestamptz NULL,
  CONSTRAINT case_funding_messages_case_fkey FOREIGN KEY (case_id, account_id)
    REFERENCES public.cases(id, account_id) ON DELETE CASCADE,
  CONSTRAINT case_funding_messages_once UNIQUE (case_id, local_date),
  CONSTRAINT case_funding_messages_route_check CHECK (route IN ('group', 'chat')),
  CONSTRAINT case_funding_messages_status_check CHECK (
    status IN ('sending', 'sent', 'unconfirmed', 'held', 'failed')),
  CONSTRAINT case_funding_messages_reason_check CHECK (char_length(reason) <= 200),
  CONSTRAINT case_funding_messages_via_check CHECK (sent_via IN ('group', 'text', 'template'))
);

CREATE INDEX IF NOT EXISTS case_funding_messages_contact_idx
  ON public.case_funding_messages (contact_id, claimed_at);
CREATE INDEX IF NOT EXISTS case_funding_messages_account_idx
  ON public.case_funding_messages (account_id);
CREATE INDEX IF NOT EXISTS case_funding_messages_sending_idx
  ON public.case_funding_messages (claimed_at) WHERE status = 'sending';

ALTER TABLE public.case_funding_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.case_funding_messages FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.case_funding_messages FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE public.case_funding_messages IS
  'One row per approved case and workspace day a reminder to fund the account was tried: where, the outcome and the times. No message text and no name. Written only by case_funding_claim/_handoff/_finish. Migration 451.';

CREATE TABLE IF NOT EXISTS public.case_funding_stops (
  case_id    uuid        PRIMARY KEY,
  account_id uuid        NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  stopped_by uuid        NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  stopped_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT case_funding_stops_case_fkey FOREIGN KEY (case_id, account_id)
    REFERENCES public.cases(id, account_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS case_funding_stops_account_idx
  ON public.case_funding_stops (account_id);

ALTER TABLE public.case_funding_stops ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.case_funding_stops FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.case_funding_stops FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE public.case_funding_stops IS
  'The cases whose not-funded reminders a person stopped, for staff and customer alike. Counts only while stopped_at is not before the newest approval. Written only by funding_reminders_stop. Migration 451.';

-- ---------- 3. The cases ----------

-- A workspace's open cases at Approved, since when, who hears of them, and
-- how the customer can be reached. blocked says why no message goes to the
-- customer; NULL when one can. Without a contact there is no opt-out and
-- no daily cap to check, so there is no route either.
CREATE OR REPLACE FUNCTION private.unfunded_cases(p_account uuid)
RETURNS TABLE (case_id uuid, ref text, company text, bank_code text, bank_name text, product text,
               since timestamptz, person_id uuid, contact_id uuid, contact_name text,
               route text, group_id uuid, conversation_id uuid, blocked text)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT c.id, c.ref_number,
         coalesce(nullif(btrim(g.customer_name), ''), nullif(btrim(ct.name), ''),
                  c.ref_number, g.submission_ref),
         c.bank_code,
         coalesce(b.name, c.bank_code, ''),
         c.product,
         a.since,
         private.case_banner_viewer(c.account_id, c.agent_id),
         ct.id, ct.name,
         r.route, g.id, v.id,
         CASE WHEN s.stopped_at >= a.since THEN 'stopped'
              -- The bank pays a loan out: nothing to deposit.
              WHEN c.product ~* '\mloan' THEN 'loan'
              WHEN ct.opted_out_at IS NOT NULL THEN 'opted_out'
              WHEN ct.do_not_contact_at IS NOT NULL THEN 'do_not_contact'
              WHEN r.route IS NULL THEN 'no_chat' END
    FROM public.cases c
    LEFT JOIN public.submission_groups g ON g.id = c.group_id
    LEFT JOIN public.contacts ct ON ct.id = coalesce(c.contact_id, g.contact_id)
    LEFT JOIN public.case_banks b ON b.account_id = c.account_id AND b.code = c.bank_code
    LEFT JOIN public.case_funding_stops s ON s.case_id = c.id
    CROSS JOIN LATERAL (
      SELECT coalesce((SELECT max(h.changed_at) FROM public.case_stage_history h
                        WHERE h.case_id = c.id AND h.to_stage = 'Approved'),
                      g.approved_at, c.opened_at) AS since) a
    -- Their one company chat (191), unless its number may not write to them.
    LEFT JOIN public.conversations v
      ON v.account_id = c.account_id AND v.contact_id = ct.id AND v.personal_owner_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM public.whatsapp_config w
                      WHERE w.id = coalesce(v.send_channel_id, v.channel_id)
                        AND (w.is_personal OR w.automation_only))
    CROSS JOIN LATERAL (
      SELECT CASE WHEN ct.id IS NULL THEN NULL
                  WHEN g.status = 'ACTIVE' AND g.wa_mode = 'group' AND g.wa_group_id IS NOT NULL
                       AND g.channel_id IS NOT NULL AND g.customer_membership = 'joined' THEN 'group'
                  WHEN v.id IS NOT NULL THEN 'chat' END AS route) r
   WHERE c.account_id = p_account
     AND c.closed_at IS NULL
     AND c.stage = 'Approved'
$$;

REVOKE ALL ON FUNCTION private.unfunded_cases(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Who hears of which cases: one row per person, longest waiting case
-- first. Only cases approved on or before p_until (a workspace day); NULL
-- is every case, for the settings page. phone is NULL without a number.
CREATE OR REPLACE FUNCTION private.unfunded_people(p_account uuid, p_until date, p_tz text)
RETURNS TABLE (user_id uuid, full_name text, phone text, cases jsonb)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT m.user_id, m.full_name, coalesce(mw.phone, cp.phone),
         jsonb_agg(jsonb_build_object('id', u.case_id, 'company', u.company, 'bank', u.bank_name, 'since', u.since)
                   ORDER BY u.since, u.case_id)
    FROM private.unfunded_cases(p_account) u
    JOIN public.profiles m ON m.account_id = p_account AND m.user_id = u.person_id
    LEFT JOIN public.member_whatsapp_numbers mw ON mw.account_id = p_account AND mw.user_id = m.user_id
    LEFT JOIN public.coordinator_phones cp ON cp.account_id = p_account AND cp.user_id = m.user_id
   WHERE u.blocked IS DISTINCT FROM 'stopped'
     AND (p_until IS NULL OR (u.since AT TIME ZONE p_tz)::date <= p_until)
   GROUP BY m.user_id, m.full_name, mw.phone, cp.phone
   ORDER BY m.full_name, m.user_id
$$;

REVOKE ALL ON FUNCTION private.unfunded_people(uuid, date, text) FROM PUBLIC, anon, authenticated, service_role;

-- The workspace day whose messages may go out at p_now, or NULL: a send
-- day, from the send time until three hours later, and not when the
-- settings changed after today's send time (then from the next day on).
CREATE OR REPLACE FUNCTION private.unfunded_send_day(p_s public.staff_alert_unfunded, p_now timestamptz, p_tz text)
RETURNS date
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT d.day
    FROM (SELECT (p_now AT TIME ZONE p_tz)::date AS day) d
    CROSS JOIN LATERAL (SELECT (d.day + p_s.send_time) AT TIME ZONE p_tz AS at) t
   WHERE extract(isodow FROM d.day)::smallint = ANY (p_s.days)
     AND p_now >= t.at AND p_now < t.at + interval '3 hours'
     AND p_s.updated_at <= t.at
$$;

REVOKE ALL ON FUNCTION private.unfunded_send_day(public.staff_alert_unfunded, timestamptz, text)
  FROM PUBLIC, anon, authenticated, service_role;

-- ---------- 4. The staff reminders are in 415's log ----------

DO $$
DECLARE
  v_def  text := (SELECT pg_get_constraintdef(oid) FROM pg_constraint
                   WHERE conrelid = 'public.staff_alert_sends'::regclass
                     AND conname = 'staff_alert_sends_automation_check');
  v_list text;
BEGIN
  IF position('''unfunded_people''' IN v_def) = 0 THEN
    SELECT string_agg(quote_literal(x), ', ') INTO v_list
      FROM (SELECT DISTINCT q.m[1] AS x FROM regexp_matches(v_def, '''([^'']+)''', 'g') AS q(m)
            UNION SELECT 'unfunded_people') vals;
    ALTER TABLE public.staff_alert_sends DROP CONSTRAINT staff_alert_sends_automation_check;
    EXECUTE format('ALTER TABLE public.staff_alert_sends ADD CONSTRAINT staff_alert_sends_automation_check '
                   'CHECK (automation IS NULL OR (automation IN (%s) AND rule_id IS NULL))', v_list);
  END IF;
END $$;

COMMENT ON COLUMN public.staff_alert_sends.automation IS
  'The automation a row belongs to: a summary of cases in To submit (438) or a reminder of approved cases that are not funded (unfunded_people, 451); NULL for a rule''s warning and for a test.';

-- ---------- 5. The bell type and where it leads ----------

DO $$
DECLARE
  v_def  text := (SELECT pg_get_constraintdef(oid) FROM pg_constraint
                   WHERE conrelid = 'public.notifications'::regclass AND conname = 'notifications_type_check');
  v_fn   text := pg_get_functiondef('public.push_bell_url(public.notifications)'::regprocedure);
  v_list text;
BEGIN
  -- Every type the constraint has now, plus ours (as 427, 432).
  IF position('''case_not_funded''' IN v_def) = 0 THEN
    SELECT string_agg(quote_literal(x), ', ') INTO v_list
      FROM (SELECT DISTINCT q.m[1] AS x FROM regexp_matches(v_def, '''([^'']+)''', 'g') AS q(m)
            UNION SELECT 'case_not_funded') vals;
    ALTER TABLE public.notifications DROP CONSTRAINT notifications_type_check;
    EXECUTE format('ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check CHECK (type IN (%s)) NOT VALID', v_list);
    ALTER TABLE public.notifications VALIDATE CONSTRAINT notifications_type_check;
  END IF;
  -- The case (meta.case_id), or the list when the bell is about several.
  -- Pairs with hrefFor in src/lib/notifications/target.ts.
  IF position('case_not_funded' IN v_fn) = 0 THEN
    EXECUTE replace(v_fn, 'WHEN n.type = ''change_check_failed'' THEN',
      'WHEN n.type = ''case_not_funded'' THEN
      RETURN CASE WHEN public.push_is_uuid(n.meta ->> ''case_id'')
                  THEN ''/cases/'' || (n.meta ->> ''case_id'') ELSE ''/cases?stage=Approved'' END;
    WHEN n.type = ''change_check_failed'' THEN');
  END IF;
END $$;

-- ---------- 6. Claiming a staff reminder ----------

-- The next person to remind, their row marked 'sending', or NULL. The bell
-- rings here, with the new row: once per reminder, whatever happens to
-- WhatsApp. Somebody without a number gets the bell alone and the loop
-- goes on. A run passes one p_now to all its claims: a row it tried is not
-- handed out twice. Finished with staff_alert_finish (415).
CREATE OR REPLACE FUNCTION public.staff_alert_unfunded_claim(p_now timestamptz DEFAULT now())
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  s       public.staff_alert_unfunded;
  a       record;
  v_tz    text;
  v_day   date;
  v_id    uuid;
  v_tries smallint;
  v_n     integer;
  v_wait  integer;
  v_banks text;
BEGIN
  p_now := coalesce(p_now, now());
  FOR s IN SELECT * FROM public.staff_alert_unfunded x WHERE x.staff_on ORDER BY x.account_id LOOP
    v_tz := private.staff_alert_tz(s.account_id);
    v_day := private.unfunded_send_day(s, p_now, v_tz);
    CONTINUE WHEN v_day IS NULL;

    FOR a IN SELECT * FROM private.unfunded_people(s.account_id, v_day - s.staff_every_days, v_tz) LOOP
      -- Reminded less than staff_every_days ago; today's row is a retry.
      CONTINUE WHEN EXISTS (
        SELECT 1 FROM public.staff_alert_sends x
         WHERE x.account_id = s.account_id AND x.automation = 'unfunded_people' AND x.user_id = a.user_id
           AND x.local_date > v_day - s.staff_every_days AND x.local_date <> v_day);
      v_id := NULL;
      v_n := jsonb_array_length(a.cases);
      INSERT INTO public.staff_alert_sends AS x
        (account_id, automation, rule_name, user_id, local_date, observed_count,
         status, attempts, claimed_at, error)
      VALUES
        (s.account_id, 'unfunded_people', 'Approved, not funded', a.user_id, v_day, v_n,
         CASE WHEN a.phone IS NULL THEN 'skipped' ELSE 'sending' END,
         CASE WHEN a.phone IS NULL THEN 0 ELSE 1 END,
         CASE WHEN a.phone IS NULL THEN NULL ELSE p_now END,
         CASE WHEN a.phone IS NULL THEN 'bell_only' END)
      ON CONFLICT (account_id, automation, user_id, local_date) WHERE automation IS NOT NULL
      DO UPDATE
        SET status = 'sending', attempts = x.attempts + 1, claimed_at = excluded.claimed_at, error = NULL,
            observed_count = excluded.observed_count
        WHERE excluded.status = 'sending'
          AND x.status IN ('failed', 'skipped')
          -- A code of NOTHING_SENT (to-submit-run.ts); 'bell_only' is done.
          AND split_part(x.error, ':', 1) = ANY ('{number_disconnected,number_daily_limit,gateway_refused}')
          AND x.attempts < 3
          AND x.claimed_at <= p_now - interval '1 hour'
      RETURNING x.id, x.attempts INTO v_id, v_tries;
      CONTINUE WHEN v_id IS NULL;

      -- A new row, not a retry (whose attempts are 2 or 3). No customer's
      -- name: a bell is pushed to a phone's lock screen.
      IF v_tries < 2 THEN
        SELECT string_agg(q.bank || ' ' || q.n, ', ' ORDER BY q.n DESC, q.bank) INTO v_banks
          FROM (SELECT coalesce(nullif(e.x ->> 'bank', ''), 'No bank') AS bank, count(*) AS n
                  FROM jsonb_array_elements(a.cases) AS e(x) GROUP BY 1) q;
        v_wait := v_day - ((a.cases -> 0 ->> 'since')::timestamptz AT TIME ZONE v_tz)::date;
        INSERT INTO public.notifications (account_id, user_id, type, title, body, meta)
        VALUES (s.account_id, a.user_id, 'case_not_funded',
          CASE WHEN v_n = 1 THEN 'Approved, not funded yet'
               ELSE v_n || ' approved cases are not funded yet' END,
          CASE WHEN v_n = 1 THEN coalesce(nullif(a.cases -> 0 ->> 'bank', ''), 'No bank') || ', ' || v_wait
                                 || CASE v_wait WHEN 1 THEN ' day' ELSE ' days' END
                                 || ' since the approval. Follow up with the customer.'
               ELSE v_banks || '. Follow up with the customers.' END,
          CASE WHEN v_n = 1 THEN jsonb_build_object('case_id', a.cases -> 0 -> 'id', 'cases', 1)
               ELSE jsonb_build_object('cases', v_n) END);
      END IF;

      IF a.phone IS NOT NULL THEN
        RETURN jsonb_build_object(
          'send_id', v_id, 'account_id', s.account_id, 'automation', 'unfunded_people',
          'every', s.staff_every_days, 'full_name', a.full_name, 'phone', a.phone,
          'cases', private.to_submit_case_links(a.cases, a.user_id), 'text', s.staff_text);
      END IF;
    END LOOP;
  END LOOP;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.staff_alert_unfunded_claim(timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.staff_alert_unfunded_claim(timestamptz) TO service_role;

COMMENT ON FUNCTION public.staff_alert_unfunded_claim(timestamptz) IS
  'The next person to remind of their approved cases that are not funded, marked sending, or NULL; rings the bell of every new reminder itself, also for people without a WhatsApp number. Service role only. Migration 451.';

-- ---------- 7. The shared daily cap counts the messages (RESTATES 362) ----------

-- 362's body unchanged, plus this table's rows.
CREATE OR REPLACE FUNCTION public.automated_sends_today(
  p_account uuid, p_contact uuid, p_now timestamptz, p_tz text)
RETURNS integer
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT (
    (SELECT count(*) FROM public.hr_automsg_outbox o
      WHERE o.account_id = p_account AND o.contact_id = p_contact
        AND (o.status = 'sent' OR o.claim_state IN ('sending', 'needs_review'))
        AND (coalesce(o.sent_at, o.claimed_at) AT TIME ZONE p_tz)::date = (p_now AT TIME ZONE p_tz)::date)
  + (SELECT count(*) FROM public.desk_digest_outbox d
      WHERE d.account_id = p_account AND d.contact_id = p_contact
        AND d.status IN ('sending', 'sent', 'unconfirmed')
        AND coalesce((coalesce(d.sent_at, d.claimed_at) AT TIME ZONE p_tz)::date, d.local_day)
            = (p_now AT TIME ZONE p_tz)::date)
  + (SELECT count(*) FROM public.case_csat_requests c
      WHERE c.account_id = p_account AND c.contact_id = p_contact
        AND c.status IN ('sending', 'sent', 'unconfirmed')
        AND (coalesce(c.sent_at, c.claimed_at) AT TIME ZONE p_tz)::date = (p_now AT TIME ZONE p_tz)::date)
  + (SELECT count(*) FROM public.pbx_service_details_log s
      WHERE s.account_id = p_account AND s.contact_id = p_contact
        AND s.outcome IN ('sending', 'sent')
        AND (coalesce(s.sent_at, s.claimed_at) AT TIME ZONE p_tz)::date = (p_now AT TIME ZONE p_tz)::date)
  + (SELECT count(*) FROM public.case_funding_messages f
      WHERE f.account_id = p_account AND f.contact_id = p_contact
        AND f.status IN ('sending', 'sent', 'unconfirmed')
        AND (f.claimed_at AT TIME ZONE p_tz)::date = (p_now AT TIME ZONE p_tz)::date)
  )::integer
$$;

REVOKE ALL ON FUNCTION public.automated_sends_today(uuid, uuid, timestamptz, text)
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION public.automated_sends_today(uuid, uuid, timestamptz, text) IS
  'Automated messages (HR, desk digests, CSAT requests, call service details, reminders to fund an account) sent or in flight to a contact on p_now''s day in p_tz: the shared daily cap. Migrations 346, 362, 451.';

-- ---------- 8. The customer message ----------

-- The next message to send, its row marked 'sending', or NULL.
CREATE OR REPLACE FUNCTION public.case_funding_claim(p_now timestamptz DEFAULT now())
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  s     public.staff_alert_unfunded;
  u     record;
  v_tz  text;
  v_day date;
  v_id  uuid;
  v_try smallint;
BEGIN
  p_now := coalesce(p_now, now());
  -- No result for 10 minutes: handed to the gateway it may have arrived
  -- and is never sent again; not handed over, nothing went out.
  UPDATE public.case_funding_messages x
     SET status = CASE WHEN x.handed_at IS NULL THEN 'held' ELSE 'unconfirmed' END,
         reason = 'interrupted', finished_at = p_now
   WHERE x.status = 'sending' AND x.claimed_at < p_now - interval '10 minutes';

  FOR s IN SELECT * FROM public.staff_alert_unfunded x WHERE x.customer_on ORDER BY x.account_id LOOP
    v_tz := private.staff_alert_tz(s.account_id);
    v_day := private.unfunded_send_day(s, p_now, v_tz);
    CONTINUE WHEN v_day IS NULL;

    FOR u IN
      SELECT c.* FROM private.unfunded_cases(s.account_id) c
       WHERE c.blocked IS NULL
         AND (c.since AT TIME ZONE v_tz)::date <= v_day - s.customer_every_days
         AND NOT EXISTS (SELECT 1 FROM public.case_funding_messages x
                          WHERE x.case_id = c.case_id
                            AND x.status IN ('sending', 'sent', 'unconfirmed', 'failed')
                            AND x.local_date > v_day - s.customer_every_days)
         AND (SELECT count(*) FROM public.case_funding_messages x
               WHERE x.case_id = c.case_id AND x.status IN ('sending', 'sent', 'unconfirmed')
                 AND x.claimed_at >= c.since) < s.customer_max
       ORDER BY c.since, c.case_id
    LOOP
      -- HR's per-person lock before counting (346); taken: the next pass.
      CONTINUE WHEN NOT pg_try_advisory_xact_lock(
        hashtextextended(s.account_id::text || ':' || u.contact_id::text, 0));
      -- One such message per customer and day, however many cases.
      CONTINUE WHEN EXISTS (SELECT 1 FROM public.case_funding_messages x
                             WHERE x.contact_id = u.contact_id AND x.case_id <> u.case_id
                               AND x.local_date = v_day AND x.status IN ('sending', 'sent', 'unconfirmed'));
      CONTINUE WHEN public.automated_sends_today(s.account_id, u.contact_id, p_now, 'Asia/Dubai') >= 3;
      v_id := NULL;
      INSERT INTO public.case_funding_messages AS x
        (account_id, case_id, contact_id, route, local_date, status, claimed_at)
      VALUES (s.account_id, u.case_id, u.contact_id, u.route, v_day, 'sending', p_now)
      ON CONFLICT (case_id, local_date) DO UPDATE
        SET status = 'sending', attempts = x.attempts + 1, claimed_at = excluded.claimed_at,
            contact_id = excluded.contact_id, route = excluded.route,
            reason = NULL, handed_at = NULL, sent_via = NULL, finished_at = NULL
        WHERE x.status = 'held' AND x.attempts < 3 AND x.claimed_at <= p_now - interval '1 hour'
      RETURNING x.id, x.attempts INTO v_id, v_try;
      CONTINUE WHEN v_id IS NULL;
      RETURN jsonb_build_object(
        'id', v_id, 'attempt', v_try, 'claimed_at', p_now, 'account_id', s.account_id,
        'case_id', u.case_id, 'ref', u.ref, 'route', u.route, 'group_id', u.group_id,
        'conversation_id', u.conversation_id, 'contact_id', u.contact_id, 'contact_name', u.contact_name,
        'company', u.company, 'bank', u.bank_name, 'product', u.product, 'text', s.customer_text,
        'template_name', s.template_name, 'template_language', s.template_language);
    END LOOP;
  END LOOP;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.case_funding_claim(timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.case_funding_claim(timestamptz) TO service_role;

COMMENT ON FUNCTION public.case_funding_claim(timestamptz) IS
  'The next WhatsApp message to the customer of an approved case that is not funded, its row marked sending, or NULL. First settles rows left without a result for 10 minutes. Service role only. Migration 451.';

-- Right before the gateway: true only while the claim holds, the switch is
-- on and this customer may still be written to the same way.
CREATE OR REPLACE FUNCTION public.case_funding_handoff(p_id uuid, p_claimed_at timestamptz)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  m public.case_funding_messages;
BEGIN
  SELECT * INTO m FROM public.case_funding_messages x
   WHERE x.id = p_id AND x.status = 'sending' AND x.claimed_at = p_claimed_at
     FOR UPDATE;
  IF m.id IS NULL THEN
    RETURN false;
  END IF;
  IF EXISTS (SELECT 1 FROM private.unfunded_cases(m.account_id) u
               JOIN public.staff_alert_unfunded s ON s.account_id = m.account_id AND s.customer_on
              WHERE u.case_id = m.case_id AND u.blocked IS NULL
                AND u.route = m.route AND u.contact_id = m.contact_id) THEN
    UPDATE public.case_funding_messages x SET handed_at = now() WHERE x.id = m.id;
    RETURN true;
  END IF;
  UPDATE public.case_funding_messages x
     SET status = 'held', reason = 'case_changed', finished_at = now()
   WHERE x.id = m.id;
  RETURN false;
END;
$$;

REVOKE ALL ON FUNCTION public.case_funding_handoff(uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.case_funding_handoff(uuid, timestamptz) TO service_role;

COMMENT ON FUNCTION public.case_funding_handoff(uuid, timestamptz) IS
  'The last check before a reminder to fund an account goes to the gateway; false (and the row held) when the switch went off, the case moved or was stopped, or its customer opted out, changed or is reached another way. Service role only. Migration 451.';

-- The outcome, from the run that holds the claim alone. A late 'sent' may
-- correct a row the sweep called unconfirmed.
CREATE OR REPLACE FUNCTION public.case_funding_finish(
  p_id uuid, p_claimed_at timestamptz, p_outcome text, p_reason text, p_via text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('sent', 'unconfirmed', 'held', 'failed') THEN
    RAISE EXCEPTION 'Unknown outcome %', p_outcome USING ERRCODE = '22023';
  END IF;
  UPDATE public.case_funding_messages x
     SET status = p_outcome, reason = left(p_reason, 200), sent_via = p_via, finished_at = now()
   WHERE x.id = p_id AND x.claimed_at = p_claimed_at
     AND (x.status = 'sending' OR (x.status = 'unconfirmed' AND p_outcome = 'sent'));
END;
$$;

REVOKE ALL ON FUNCTION public.case_funding_finish(uuid, timestamptz, text, text, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.case_funding_finish(uuid, timestamptz, text, text, text) TO service_role;

COMMENT ON FUNCTION public.case_funding_finish(uuid, timestamptz, text, text, text) IS
  'Stores the outcome of a reminder to fund an account: sent, unconfirmed, held (nothing went out, tried again) or failed. Ignores a row the caller no longer holds. Service role only. Migration 451.';

-- ---------- 9. The settings page ----------

-- The saved settings (NULL before the first save), who would be reminded
-- of how many cases now, how many have nobody (unseen), and every such
-- case with how its customer is reached.
CREATE OR REPLACE FUNCTION public.staff_alert_unfunded_get()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_acct uuid := public.current_account_id();
  s      public.staff_alert_unfunded;
BEGIN
  IF v_acct IS NULL OR public.current_role_rank() < 4 THEN
    RAISE EXCEPTION 'Only a Superadmin or admin can see the not funded reminders' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO s FROM public.staff_alert_unfunded x WHERE x.account_id = v_acct;
  RETURN jsonb_build_object(
    'settings', CASE WHEN s.account_id IS NOT NULL
                     THEN to_jsonb(s) - '{account_id,updated_by,updated_at}'::text[] END,
    'people', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'user_id', p.user_id, 'full_name', p.full_name,
               'has_number', p.phone IS NOT NULL, 'cases', jsonb_array_length(p.cases))
               ORDER BY jsonb_array_length(p.cases) DESC, p.full_name, p.user_id), '[]'::jsonb)
        FROM private.unfunded_people(v_acct, NULL, NULL) p),
    'unseen', (
      SELECT count(*) FROM private.unfunded_cases(v_acct) u
       WHERE u.person_id IS NULL AND u.blocked IS DISTINCT FROM 'stopped'),
    'customers', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'case_id', u.case_id, 'ref', u.ref, 'company', u.company, 'bank', u.bank_name,
               'since', u.since, 'route', u.route, 'sent', n.sent,
               'blocked', coalesce(u.blocked, CASE WHEN n.sent >= coalesce(s.customer_max, 8) THEN 'max_reached' END),
               'last', (SELECT jsonb_build_object('date', x.local_date, 'status', x.status, 'reason', x.reason)
                          FROM public.case_funding_messages x WHERE x.case_id = u.case_id
                         ORDER BY x.local_date DESC LIMIT 1))
               ORDER BY u.since, u.case_id), '[]'::jsonb)
        FROM private.unfunded_cases(v_acct) u
        CROSS JOIN LATERAL (
          SELECT count(*) AS sent FROM public.case_funding_messages x
           WHERE x.case_id = u.case_id AND x.status IN ('sent', 'unconfirmed') AND x.claimed_at >= u.since) n));
END;
$$;

REVOKE ALL ON FUNCTION public.staff_alert_unfunded_get() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.staff_alert_unfunded_get() TO authenticated;

-- Changes only what it is given: a page read a while ago never turns back
-- on what somebody turned off since. A blank template is none.
CREATE OR REPLACE FUNCTION public.staff_alert_unfunded_save(
  p_staff_on boolean DEFAULT NULL, p_customer_on boolean DEFAULT NULL,
  p_send_time time DEFAULT NULL, p_days smallint[] DEFAULT NULL,
  p_staff_every_days smallint DEFAULT NULL, p_customer_every_days smallint DEFAULT NULL,
  p_customer_max smallint DEFAULT NULL,
  p_template_name text DEFAULT NULL, p_template_language text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_acct uuid := public.current_account_id();
  v_name text := nullif(btrim(p_template_name), '');
BEGIN
  IF v_acct IS NULL OR public.current_role_rank() < 4 THEN
    RAISE EXCEPTION 'Only a Superadmin or admin can change the not funded reminders' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.staff_alert_unfunded (account_id) VALUES (v_acct)
  ON CONFLICT (account_id) DO NOTHING;
  UPDATE public.staff_alert_unfunded x
     SET staff_on = coalesce(p_staff_on, x.staff_on),
         customer_on = coalesce(p_customer_on, x.customer_on),
         send_time = coalesce(p_send_time, x.send_time),
         days = coalesce(p_days, x.days),
         staff_every_days = coalesce(p_staff_every_days, x.staff_every_days),
         customer_every_days = coalesce(p_customer_every_days, x.customer_every_days),
         customer_max = coalesce(p_customer_max, x.customer_max),
         template_name = CASE WHEN p_template_name IS NULL THEN x.template_name ELSE v_name END,
         template_language = CASE WHEN p_template_name IS NULL THEN x.template_language
                                  WHEN v_name IS NOT NULL THEN nullif(btrim(p_template_language), '') END,
         updated_by = auth.uid(), updated_at = now()
   WHERE x.account_id = v_acct;
END;
$$;

REVOKE ALL ON FUNCTION public.staff_alert_unfunded_save(boolean, boolean, time, smallint[], smallint, smallint, smallint, text, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.staff_alert_unfunded_save(boolean, boolean, time, smallint[], smallint, smallint, smallint, text, text)
  TO authenticated;

-- One text; NULL or blank is the built-in wording again. updated_at stays:
-- a day whose settings changed after the send time is skipped, and new
-- words are no such change (442). HINT bad_which or bad_text says what was
-- refused.
CREATE OR REPLACE FUNCTION public.staff_alert_unfunded_text_save(p_which text, p_text text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_acct uuid := public.current_account_id();
  v_text text;
BEGIN
  IF v_acct IS NULL OR public.current_role_rank() < 4 THEN
    RAISE EXCEPTION 'Only a Superadmin or admin can change the not funded reminders' USING ERRCODE = '42501';
  END IF;
  IF p_which IS NULL OR p_which NOT IN ('staff', 'customer') THEN
    RAISE EXCEPTION 'Unknown text %', p_which USING ERRCODE = '22023', HINT = 'bad_which';
  END IF;
  IF p_text ~ '[^[:space:]]' THEN
    v_text := regexp_replace(regexp_replace(p_text, '^[[:space:]]*\n', ''), '[[:space:]]+$', '');
    IF (p_which = 'staff' AND (char_length(v_text) > 2000 OR strpos(v_text, '{cases}') = 0))
       OR (p_which = 'customer' AND char_length(v_text) > 1000) THEN
      RAISE EXCEPTION 'The staff text must contain {cases} and have at most 2000 characters, the customer text at most 1000'
        USING ERRCODE = '22023', HINT = 'bad_text';
    END IF;
  END IF;
  INSERT INTO public.staff_alert_unfunded (account_id, updated_by)
  VALUES (v_acct, auth.uid())
  ON CONFLICT (account_id) DO NOTHING;
  UPDATE public.staff_alert_unfunded x
     SET staff_text = CASE p_which WHEN 'staff' THEN v_text ELSE x.staff_text END,
         customer_text = CASE p_which WHEN 'customer' THEN v_text ELSE x.customer_text END
   WHERE x.account_id = v_acct;
END;
$$;

REVOKE ALL ON FUNCTION public.staff_alert_unfunded_text_save(text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.staff_alert_unfunded_text_save(text, text) TO authenticated;

-- ---------- 10. The case page ----------

-- The reminders of one case, or NULL when there are none to speak of.
CREATE OR REPLACE FUNCTION public.funding_reminders(p_case uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
           'stopped_at', CASE WHEN u.blocked = 'stopped' THEN
                           (SELECT x.stopped_at FROM public.case_funding_stops x WHERE x.case_id = p_case) END,
           'can_change', public.case_can_write(p_case, auth.uid()),
           'staff_on', s.staff_on, 'has_person', u.person_id IS NOT NULL, 'customer_on', s.customer_on,
           'blocked', coalesce(u.blocked, CASE WHEN n.sent >= s.customer_max THEN 'max_reached' END),
           'sent', n.sent, 'last', n.last)
    FROM public.staff_alert_unfunded s
    CROSS JOIN LATERAL private.unfunded_cases(s.account_id) u
    CROSS JOIN LATERAL (
      SELECT count(*) AS sent, max(x.local_date) AS last FROM public.case_funding_messages x
       WHERE x.case_id = p_case AND x.status IN ('sent', 'unconfirmed') AND x.claimed_at >= u.since) n
   WHERE s.account_id = public.current_account_id()
     AND (s.staff_on OR s.customer_on)
     AND u.case_id = p_case
     AND public.case_rls_can_read(p_case)
$$;

REVOKE ALL ON FUNCTION public.funding_reminders(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.funding_reminders(uuid) TO authenticated;

COMMENT ON FUNCTION public.funding_reminders(uuid) IS
  'For the case page: whether the not-funded reminders of this case run or were stopped, and the customer messages since the approval; NULL when both are switched off, the case is not open at Approved or the caller cannot read it. Migration 451.';

-- Not a change of the case: the Compass lock does not apply.
CREATE OR REPLACE FUNCTION public.funding_reminders_stop(p_case uuid, p_stop boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_acct uuid := public.current_account_id();
BEGIN
  IF v_acct IS NULL OR p_stop IS NULL
     OR NOT coalesce(public.case_can_write(p_case, auth.uid()), false)
     OR NOT EXISTS (SELECT 1 FROM public.cases c
                     WHERE c.id = p_case AND c.account_id = v_acct
                       AND c.closed_at IS NULL AND c.stage = 'Approved') THEN
    RAISE EXCEPTION 'You cannot change the reminders of this case' USING ERRCODE = '42501';
  END IF;
  IF p_stop THEN
    INSERT INTO public.case_funding_stops AS x (case_id, account_id, stopped_by)
    VALUES (p_case, v_acct, auth.uid())
    ON CONFLICT (case_id) DO UPDATE SET stopped_by = excluded.stopped_by, stopped_at = now();
  ELSE
    DELETE FROM public.case_funding_stops x WHERE x.case_id = p_case;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.funding_reminders_stop(uuid, boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.funding_reminders_stop(uuid, boolean) TO authenticated;

COMMENT ON FUNCTION public.funding_reminders_stop(uuid, boolean) IS
  'Stops (or resumes) the not-funded reminders of one open case at Approved, to staff and customer alike. Whoever may change the case. Migration 451.';

RESET lock_timeout;
