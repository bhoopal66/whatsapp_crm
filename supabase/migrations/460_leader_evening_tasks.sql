-- ============================================================
-- 460_leader_evening_tasks.sql: the team leader's evening task list
--
-- Every evening (17:00 workspace time by default) each team leader gets
-- one WhatsApp listing the reminders (tasks) of their team that are still
-- open and were due by the end of that day, grouped by team member
-- (bhoopal, 2026-12-19). It rides on the morning brief (453): it goes only
-- while the brief is on, from the same number, as a row of 415's
-- staff_alert_sends, and the same cron tick sends it.
--
--  1. morning_brief_settings gains evening_tasks (default on) and
--     evening_time (default 17:00, 12:00 to 22:00), read and saved by
--     owners and admins through morning_brief_evening_get / _save. 453's
--     morning_brief_settings_get / _save are left as they are, so
--     re-applying 453 does not undo this file.
--  2. staff_alert_sends.automation gains 'morning_brief_evening'.
--  3. morning_brief_evening_claim(now): the next team leader due, with
--     their team's open tasks, their send row marked 'sending' (or
--     'skipped' without a number). Service role only.
--
-- Only tasks assigned to a live member of a team the leader leads (never
-- the leader's own); tasks_select already shows a leader those. A
-- customer's name only where the leader may see the customer (as 453's
-- noon alert). A task with no due date is not listed: it has no day on
-- which it is late.
--
-- A team's leader here is a team leader, admin or Superadmin: a person
-- set back to agent can still be named as a team's leader
-- (set_member_role leaves teams alone), and tasks_select shows them the
-- team's tasks no more. 453's noon alert gets the same rule (section 4);
-- re-applying 453 undoes only that: apply this file again.
--
-- Needs 453. Apply as a superuser or a BYPASSRLS role. Safe to run twice.
-- Asserted by supabase/ci/verify-leader-evening-tasks.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles r
     WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)
  ) THEN
    RAISE EXCEPTION '460 must be applied by a superuser or a BYPASSRLS role';
  END IF;
  IF to_regclass('public.morning_brief_settings') IS NULL
     OR to_regprocedure('public.morning_brief_leader_claim(timestamptz)') IS NULL
     OR to_regprocedure('public.sg_user_sees_contact(uuid, uuid, uuid)') IS NULL THEN
    RAISE EXCEPTION '460 needs 453 (the morning brief)';
  END IF;
  -- Section 4 changes one condition of 453's function: refuse here, before
  -- the first change, when that body is another one.
  IF pg_get_functiondef('public.morning_brief_leader_claim(timestamptz)'::regprocedure)
     !~ 'p\.account_role::text (<> ''bank_guest''|IN \(''team_leader'', ''admin'', ''owner''\))' THEN
    RAISE EXCEPTION '460: morning_brief_leader_claim is not the body of 453';
  END IF;
END $$;

-- ---------- 1. The settings ----------

ALTER TABLE public.morning_brief_settings
  ADD COLUMN IF NOT EXISTS evening_tasks boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS evening_time  time    NOT NULL DEFAULT '17:00';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.morning_brief_settings'::regclass
                    AND conname = 'morning_brief_settings_evening_time_check') THEN
    ALTER TABLE public.morning_brief_settings
      ADD CONSTRAINT morning_brief_settings_evening_time_check CHECK (
        evening_time >= '12:00' AND evening_time <= '22:00'
        AND extract(second FROM evening_time) = 0);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.morning_brief_evening_get()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_acc uuid := public.current_account_id();
  s     public.morning_brief_settings;
BEGIN
  IF v_acc IS NULL OR NOT public.is_account_member(v_acc, 'admin') THEN
    RAISE EXCEPTION 'Only a Superadmin or admin can see the morning brief settings' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO s FROM public.morning_brief_settings x WHERE x.account_id = v_acc;
  RETURN jsonb_build_object(
    'evening_tasks', coalesce(s.evening_tasks, true),
    'evening_time', to_char(coalesce(s.evening_time, '17:00'::time), 'HH24:MI'));
END;
$$;

-- Saves only the evening list's two settings; a workspace with no row
-- yet gets one with the brief still off.
CREATE OR REPLACE FUNCTION public.morning_brief_evening_save(p_evening_tasks boolean, p_evening_time time)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_acc uuid := public.current_account_id();
BEGIN
  IF v_acc IS NULL OR NOT public.is_account_member(v_acc, 'admin') THEN
    RAISE EXCEPTION 'Only a Superadmin or admin can change the morning brief settings' USING ERRCODE = '42501';
  END IF;
  IF p_evening_tasks IS NULL OR p_evening_time IS NULL THEN
    RAISE EXCEPTION 'evening_tasks and evening_time are required' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.morning_brief_settings AS x
    (account_id, evening_tasks, evening_time, updated_by, updated_at)
  VALUES (v_acc, p_evening_tasks, p_evening_time, auth.uid(), now())
  ON CONFLICT (account_id) DO UPDATE
    SET evening_tasks = excluded.evening_tasks, evening_time = excluded.evening_time,
        updated_by = excluded.updated_by, updated_at = excluded.updated_at;
  RETURN public.morning_brief_evening_get();
END;
$$;

REVOKE ALL ON FUNCTION public.morning_brief_evening_get(), public.morning_brief_evening_save(boolean, time)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.morning_brief_evening_get(), public.morning_brief_evening_save(boolean, time)
  TO authenticated;

-- ---------- 2. The evening list is a row of 415's log ----------

DO $$
DECLARE
  v_def  text := (SELECT pg_get_constraintdef(oid) FROM pg_constraint
                   WHERE conrelid = 'public.staff_alert_sends'::regclass
                     AND conname = 'staff_alert_sends_automation_check');
  v_list text;
BEGIN
  IF position('''morning_brief_evening''' IN v_def) = 0 THEN
    SELECT string_agg(quote_literal(x), ', ') INTO v_list
      FROM (SELECT DISTINCT q.m[1] AS x FROM regexp_matches(v_def, '''([^'']+)''', 'g') AS q(m)
            UNION SELECT 'morning_brief_evening') vals;
    ALTER TABLE public.staff_alert_sends DROP CONSTRAINT staff_alert_sends_automation_check;
    EXECUTE format('ALTER TABLE public.staff_alert_sends ADD CONSTRAINT staff_alert_sends_automation_check '
                   'CHECK (automation IS NULL OR (automation IN (%s) AND rule_id IS NULL))', v_list);
  END IF;
END $$;

-- ---------- 3. Claiming the next leader's evening list ----------

-- The next team leader whose team has open tasks due by the end of the
-- workspace day, at evening_time (and up to three hours after), or NULL.
-- One staff_alert_sends row per leader and day (automation
-- morning_brief_evening), 'sending' with a number, else 'skipped';
-- retried as morning_brief_claim does. Hands out the tasks so the run
-- writes the message; their titles and names never reach the log.
CREATE OR REPLACE FUNCTION public.morning_brief_evening_claim(p_now timestamptz DEFAULT now())
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  s       public.morning_brief_settings;
  l       record;
  v_tz    text;
  v_day   date;
  v_at    timestamptz;
  v_end   timestamptz;
  v_id    uuid;
  v_tasks jsonb;
  v_done  jsonb;
BEGIN
  p_now := coalesce(p_now, now());
  FOR s IN SELECT * FROM public.morning_brief_settings x
            WHERE x.enabled AND x.evening_tasks ORDER BY x.account_id LOOP
    v_tz := private.staff_alert_tz(s.account_id);
    v_day := (p_now AT TIME ZONE v_tz)::date;
    v_at := (v_day + s.evening_time) AT TIME ZONE v_tz;
    v_end := (v_day + 1)::timestamp AT TIME ZONE v_tz;
    CONTINUE WHEN p_now < v_at OR p_now >= v_at + interval '3 hours' OR s.updated_at > v_at;

    FOR l IN
      SELECT DISTINCT p.user_id, p.full_name, mw.phone
        FROM public.teams t
        JOIN public.profiles p ON p.account_id = t.account_id AND p.user_id = t.leader_user_id
        LEFT JOIN public.member_whatsapp_numbers mw ON mw.account_id = p.account_id AND mw.user_id = p.user_id
       WHERE t.account_id = s.account_id
         AND p.deactivated_at IS NULL
         AND p.account_role::text IN ('team_leader', 'admin', 'owner')
       ORDER BY p.user_id
    LOOP
      -- Today's row is there and not up for another try (the rule of the
      -- upsert below): leave before the team's tasks are read. The run
      -- asks every minute for three hours.
      CONTINUE WHEN EXISTS (
        SELECT 1 FROM public.staff_alert_sends x
         WHERE x.account_id = s.account_id
           AND x.automation = 'morning_brief_evening'
           AND x.user_id = l.user_id
           AND x.local_date = v_day
           AND NOT (l.phone IS NOT NULL
                    AND x.status IN ('failed', 'skipped')
                    AND split_part(coalesce(x.error, ''), ':', 1) = ANY ('{number_disconnected,number_daily_limit,gateway_refused}')
                    AND x.attempts < 3
                    AND x.claimed_at <= p_now - interval '1 hour'));

      -- The team's open tasks due by the end of today, a member's together.
      SELECT jsonb_agg(jsonb_build_object(
               'task_id', q.id,
               'agent_id', q.assigned_to,
               'agent_name', q.agent_name,
               'title', left(q.title, 120),
               'contact_name', q.contact_name,
               'due_at', q.due_at,
               'days_late', v_day - (q.due_at AT TIME ZONE v_tz)::date)
             ORDER BY q.agent_name, q.assigned_to, q.due_at, q.id)
        INTO v_tasks
        FROM (
          SELECT DISTINCT k.id, k.assigned_to, k.title, k.due_at,
                 coalesce(nullif(btrim(ap.full_name), ''), 'Colleague') AS agent_name,
                 -- The name only of a customer the leader may see (as 453).
                 CASE WHEN public.sg_user_sees_contact(s.account_id, l.user_id, ct.id)
                      THEN nullif(btrim(ct.name), '') END AS contact_name
            FROM public.teams t
            JOIN public.team_members tm ON tm.team_id = t.id AND tm.account_id = t.account_id
            JOIN public.profiles ap ON ap.account_id = t.account_id AND ap.user_id = tm.user_id
            JOIN public.tasks k ON k.account_id = t.account_id AND k.assigned_to = tm.user_id
            LEFT JOIN public.contacts ct ON ct.id = k.contact_id
           WHERE t.account_id = s.account_id
             AND t.leader_user_id = l.user_id
             AND tm.user_id <> l.user_id
             AND ap.deactivated_at IS NULL
             AND ap.account_role::text <> 'bank_guest'
             AND k.status = 'open'
             AND k.due_at IS NOT NULL
             AND k.due_at < v_end
        ) q;
      CONTINUE WHEN v_tasks IS NULL;

      -- The rest of the team, named as having nothing left for today.
      SELECT jsonb_agg(m.agent_name ORDER BY m.agent_name)
        INTO v_done
        FROM (
          SELECT DISTINCT tm.user_id,
                 coalesce(nullif(btrim(ap.full_name), ''), 'Colleague') AS agent_name
            FROM public.teams t
            JOIN public.team_members tm ON tm.team_id = t.id AND tm.account_id = t.account_id
            JOIN public.profiles ap ON ap.account_id = t.account_id AND ap.user_id = tm.user_id
           WHERE t.account_id = s.account_id
             AND t.leader_user_id = l.user_id
             AND tm.user_id <> l.user_id
             AND ap.deactivated_at IS NULL
             AND ap.account_role::text <> 'bank_guest'
             AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_tasks) e
                              WHERE e->>'agent_id' = tm.user_id::text)
        ) m;

      v_id := NULL;
      INSERT INTO public.staff_alert_sends AS x
        (account_id, automation, rule_name, user_id, local_date, observed_count,
         status, attempts, claimed_at, error)
      VALUES
        (s.account_id, 'morning_brief_evening', 'Team tasks not done', l.user_id, v_day,
         jsonb_array_length(v_tasks),
         CASE WHEN l.phone IS NULL THEN 'skipped' ELSE 'sending' END,
         CASE WHEN l.phone IS NULL THEN 0 ELSE 1 END,
         p_now,
         CASE WHEN l.phone IS NULL THEN 'no_number' END)
      ON CONFLICT (account_id, automation, user_id, local_date) WHERE automation IS NOT NULL
      DO UPDATE
        SET status = 'sending', attempts = x.attempts + 1, claimed_at = excluded.claimed_at, error = NULL
        WHERE excluded.status = 'sending'
          AND x.status IN ('failed', 'skipped')
          AND split_part(x.error, ':', 1) = ANY ('{number_disconnected,number_daily_limit,gateway_refused}')
          AND x.attempts < 3
          AND x.claimed_at <= p_now - interval '1 hour'
      RETURNING x.id INTO v_id;
      CONTINUE WHEN v_id IS NULL;

      RETURN jsonb_build_object(
        'send_id', v_id, 'account_id', s.account_id, 'user_id', l.user_id,
        'full_name', l.full_name, 'phone', l.phone,
        'local_date', v_day, 'time_zone', v_tz,
        'tasks', v_tasks, 'all_done', coalesce(v_done, '[]'::jsonb));
    END LOOP;
  END LOOP;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.morning_brief_evening_claim(timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.morning_brief_evening_claim(timestamptz) TO service_role;

COMMENT ON FUNCTION public.morning_brief_evening_claim(timestamptz) IS
  'The next team leader whose team has open tasks due by the end of the day, at evening_time, with those tasks, their staff_alert_sends row (morning_brief_evening) marked sending (skipped without a number), or NULL. Service role only. Migration 460.';

-- ---------- 4. The noon alert's leaders ----------

-- 453's body with the one condition changed: a person who no longer has
-- the team leader role gets no list of the team's reminders.
DO $$
DECLARE
  v_def text := pg_get_functiondef('public.morning_brief_leader_claim(timestamptz)'::regprocedure);
  v_old text := 'AND p.account_role::text <> ''bank_guest''';
  v_new text := 'AND p.account_role::text IN (''team_leader'', ''admin'', ''owner'')';
BEGIN
  IF position(v_new IN v_def) = 0 THEN
    IF position(v_old IN v_def) = 0 THEN
      RAISE EXCEPTION '460: morning_brief_leader_claim is not the body of 453';
    END IF;
    EXECUTE replace(v_def, v_old, v_new);
  END IF;
END $$;

RESET lock_timeout;

NOTIFY pgrst, 'reload schema';
