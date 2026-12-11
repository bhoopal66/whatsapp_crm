-- ============================================================
-- 415: staff alerts
--
-- Owners and admins define rules such as "every working day at 10:30
-- workspace time, for each active member with a personal WhatsApp
-- number (414) who has made fewer than 1 call today, send a warning to
-- that number". Kinds: calls, messages (WhatsApp messages sent to
-- customers), crm (opened the CRM). The contract (columns, lists,
-- limits, defaults, error codes) is src/lib/staff-alerts/types.ts: a
-- change to a list there changes a CHECK here, and the other way round.
--
-- A cron (service role) calls, every minute:
--   staff_alert_claim_due    queues the day's sends, once per rule per day
--   staff_alert_claim_sends  hands out queued sends (at most once each)
--   staff_alert_finish       records a send's outcome
-- Admins preview a rule with staff_alert_preview; a test from the editor
-- is recorded with staff_alert_record_test.
--
-- Who: rules are read and written by the workspace's owners and admins
-- (RLS); runs and sends are read by them and written only by the
-- service-role functions. Nothing here is in the realtime publication.
--
-- Apply as a superuser or a BYPASSRLS role: the tables are RLS-forced
-- and the SECURITY DEFINER functions read and write them as their owner.
-- Re-runnable: IF NOT EXISTS, guarded constraints, DROP POLICY /
-- TRIGGER IF EXISTS, CREATE OR REPLACE. Asserted by
-- supabase/ci/verify-staff-alerts.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles r
     WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)
  ) THEN
    RAISE EXCEPTION '415 must be applied by a superuser or a BYPASSRLS role';
  END IF;
END $$;

-- ---------- 1. Rules ----------

CREATE TABLE IF NOT EXISTS public.staff_alert_rules (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id           uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  name                 text NOT NULL,
  enabled              boolean NOT NULL DEFAULT false,
  kind                 text NOT NULL DEFAULT 'calls',
  check_time           time NOT NULL DEFAULT '10:30',
  count_from           time NOT NULL DEFAULT '00:00',
  days                 smallint[] NOT NULL DEFAULT '{1,2,3,4,5,6}',
  min_count            integer NOT NULL DEFAULT 1,
  count_outgoing       boolean NOT NULL DEFAULT true,
  count_internal       boolean NOT NULL DEFAULT true,
  count_incoming       boolean NOT NULL DEFAULT true,
  count_unanswered     boolean NOT NULL DEFAULT true,
  company_numbers_only boolean NOT NULL DEFAULT false,
  roles                text[] NOT NULL DEFAULT '{viewer,agent,team_leader,admin,owner}',
  team_ids             uuid[] NOT NULL DEFAULT '{}',
  departments          text[] NOT NULL DEFAULT '{}',
  user_ids             uuid[] NOT NULL DEFAULT '{}',
  exclude_user_ids     uuid[] NOT NULL DEFAULT '{}',
  require_extension    boolean NOT NULL DEFAULT true,
  only_if_seen_today   boolean NOT NULL DEFAULT false,
  channel_id           uuid NULL REFERENCES public.whatsapp_config(id) ON DELETE SET NULL,
  message_text         text NOT NULL DEFAULT '',
  template_id          uuid NULL REFERENCES public.message_templates(id) ON DELETE SET NULL,
  template_params      text[] NOT NULL DEFAULT '{}',
  created_by           uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_by           uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS staff_alert_rules_account_idx ON public.staff_alert_rules (account_id);

-- `arr <@ '{…}'` is NULL, and so passes a CHECK, when arr holds a NULL
-- element: every list rules NULL elements out on its own
-- (array_position(arr, NULL) IS NULL). Duplicate days are refused with
-- array_positions per weekday rather than a helper function: a CHECK
-- runs its functions with the writer's EXECUTE privilege, and no client
-- may execute a function in `private`.
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT * FROM (VALUES
      ('name', $c$name = btrim(name) AND name <> '' AND char_length(name) <= 80$c$),
      ('kind', $c$kind IN ('calls', 'messages', 'crm')$c$),
      ('window', $c$count_from < check_time$c$),
      ('days', $c$cardinality(days) >= 1
         AND array_position(days, NULL) IS NULL
         AND days <@ '{1,2,3,4,5,6,7}'::smallint[]
         AND cardinality(array_positions(days, 1::smallint)) <= 1
         AND cardinality(array_positions(days, 2::smallint)) <= 1
         AND cardinality(array_positions(days, 3::smallint)) <= 1
         AND cardinality(array_positions(days, 4::smallint)) <= 1
         AND cardinality(array_positions(days, 5::smallint)) <= 1
         AND cardinality(array_positions(days, 6::smallint)) <= 1
         AND cardinality(array_positions(days, 7::smallint)) <= 1$c$),
      ('min_count', $c$min_count BETWEEN 1 AND 500 AND (kind <> 'crm' OR min_count = 1)$c$),
      ('directions', $c$kind <> 'calls' OR count_outgoing OR count_internal OR count_incoming$c$),
      ('roles', $c$cardinality(roles) >= 1
         AND array_position(roles, NULL) IS NULL
         AND roles <@ '{owner,admin,team_leader,agent,viewer}'::text[]$c$),
      ('departments', $c$array_position(departments, NULL) IS NULL
         AND departments <@ '{sales,hr,it,accounts}'::text[]$c$),
      ('team_ids', $c$cardinality(team_ids) <= 200 AND array_position(team_ids, NULL) IS NULL$c$),
      ('user_ids', $c$cardinality(user_ids) <= 200 AND array_position(user_ids, NULL) IS NULL$c$),
      ('exclude_user_ids', $c$cardinality(exclude_user_ids) <= 200 AND array_position(exclude_user_ids, NULL) IS NULL$c$),
      ('template_params', $c$cardinality(template_params) <= 10
         AND array_position(template_params, NULL) IS NULL
         AND template_params <@ '{name,first_name,count,minimum,time,since,date,rule}'::text[]$c$),
      ('message_text', $c$char_length(message_text) <= 1000$c$)
    ) AS t(what, expr)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
       WHERE conname = 'staff_alert_rules_' || c.what || '_check'
         AND conrelid = 'public.staff_alert_rules'::regclass
    ) THEN
      EXECUTE format('ALTER TABLE public.staff_alert_rules ADD CONSTRAINT %I CHECK (%s)',
        'staff_alert_rules_' || c.what || '_check', c.expr);
    END IF;
  END LOOP;
END $$;

-- Who saved it and when, set here so no client can forge them; the
-- sending number and template must be the row's own workspace's; at
-- most 50 rules a workspace. A template's approval and category are
-- checked by the app at save and at send time, not here.
CREATE OR REPLACE FUNCTION private.staff_alert_rules_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- Fired by a cascade (a deleted channel, template or login: ON DELETE
  -- SET NULL is an UPDATE run by the foreign key's own trigger): nobody
  -- saved the rule, so its stamps stay, and a by-column may only become
  -- NULL (putting back a deleted login would break the foreign key).
  -- The channel/template checks cannot apply to a NULL, nor the 50-rule
  -- count to an update.
  IF TG_OP = 'UPDATE' AND pg_trigger_depth() > 1 THEN
    NEW.id := OLD.id;
    NEW.account_id := OLD.account_id;
    NEW.created_at := OLD.created_at;
    NEW.updated_at := OLD.updated_at;
    NEW.created_by := CASE WHEN NEW.created_by IS NULL THEN NULL ELSE OLD.created_by END;
    NEW.updated_by := CASE WHEN NEW.updated_by IS NULL THEN NULL ELSE OLD.updated_by END;
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.created_by := auth.uid();
    NEW.created_at := now();
  ELSE
    NEW.id := OLD.id;
    NEW.account_id := OLD.account_id;
    NEW.created_by := OLD.created_by;
    NEW.created_at := OLD.created_at;
  END IF;
  NEW.updated_by := auth.uid();
  NEW.updated_at := now();

  IF NEW.channel_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.channel_id IS DISTINCT FROM OLD.channel_id)
     AND NOT EXISTS (
       SELECT 1 FROM public.whatsapp_config w
        WHERE w.id = NEW.channel_id
          AND w.account_id = NEW.account_id
          AND w.is_personal IS NOT TRUE
     ) THEN
    RAISE EXCEPTION 'The sending number must be a company number of this workspace'
      USING ERRCODE = '22023', HINT = 'channel_unusable';
  END IF;

  IF NEW.template_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.template_id IS DISTINCT FROM OLD.template_id)
     AND NOT EXISTS (
       SELECT 1 FROM public.message_templates t
        WHERE t.id = NEW.template_id AND t.account_id = NEW.account_id
     ) THEN
    RAISE EXCEPTION 'The template must be one of this workspace'
      USING ERRCODE = '22023', HINT = 'template_unusable';
  END IF;

  IF TG_OP = 'INSERT' THEN
    -- One count at a time per workspace, so two saves cannot both be
    -- the 50th.
    PERFORM pg_advisory_xact_lock(hashtextextended('staff_alert_rules:' || NEW.account_id::text, 415));
    IF (SELECT count(*) FROM public.staff_alert_rules r WHERE r.account_id = NEW.account_id) >= 50 THEN
      RAISE EXCEPTION 'A workspace has at most 50 staff alert rules'
        USING ERRCODE = '22023', HINT = 'too_many_rules';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.staff_alert_rules_guard() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS staff_alert_rules_guard ON public.staff_alert_rules;
CREATE TRIGGER staff_alert_rules_guard
  BEFORE INSERT OR UPDATE ON public.staff_alert_rules
  FOR EACH ROW EXECUTE FUNCTION private.staff_alert_rules_guard();

-- ---------- 2. Runs: one check of one rule on one local day ----------

CREATE TABLE IF NOT EXISTS public.staff_alert_runs (
  rule_id    uuid NOT NULL REFERENCES public.staff_alert_rules(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  local_date date NOT NULL,
  ran_at     timestamptz NOT NULL DEFAULT now(),
  matched    integer NOT NULL DEFAULT 0,
  CONSTRAINT staff_alert_runs_pkey PRIMARY KEY (rule_id, local_date)
);

CREATE INDEX IF NOT EXISTS staff_alert_runs_account_idx ON public.staff_alert_runs (account_id);
CREATE INDEX IF NOT EXISTS staff_alert_runs_ran_idx ON public.staff_alert_runs (ran_at);

-- ---------- 3. Sends: one message (or test) and its outcome ----------

CREATE TABLE IF NOT EXISTS public.staff_alert_sends (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id          uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  rule_id             uuid NULL REFERENCES public.staff_alert_rules(id) ON DELETE SET NULL,
  rule_name           text NOT NULL,
  user_id             uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  requested_by        uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  local_date          date NOT NULL,
  observed_count      integer NOT NULL DEFAULT 0,
  status              text NOT NULL DEFAULT 'queued',
  is_test             boolean NOT NULL DEFAULT false,
  attempts            smallint NOT NULL DEFAULT 0,
  message_text        text NULL,
  error               text NULL,
  provider_message_id text NULL,
  -- The number the send first went out through, pinned at its first
  -- claim: a retry after an unknown outcome (a 503) must not go out
  -- through another number the rule was switched to meanwhile.
  channel_id          uuid NULL REFERENCES public.whatsapp_config(id) ON DELETE SET NULL,
  next_attempt_at     timestamptz NOT NULL DEFAULT now(),
  claimed_at          timestamptz NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  sent_at             timestamptz NULL
);

DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT * FROM (VALUES
      ('status', $c$status IN ('queued', 'sending', 'sent', 'failed', 'skipped')$c$),
      ('message_text', $c$char_length(message_text) <= 4096$c$),
      ('error', $c$char_length(error) <= 500$c$)
    ) AS t(what, expr)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
       WHERE conname = 'staff_alert_sends_' || c.what || '_check'
         AND conrelid = 'public.staff_alert_sends'::regclass
    ) THEN
      EXECUTE format('ALTER TABLE public.staff_alert_sends ADD CONSTRAINT %I CHECK (%s)',
        'staff_alert_sends_' || c.what || '_check', c.expr);
    END IF;
  END LOOP;
END $$;

-- A database with the first draft of 415 (a stage, a rehearsal copy) has
-- the table without the pinned number: CREATE TABLE IF NOT EXISTS skipped
-- it, and staff_alert_claim_sends would fail on every call.
ALTER TABLE public.staff_alert_sends
  ADD COLUMN IF NOT EXISTS channel_id uuid NULL
  REFERENCES public.whatsapp_config(id) ON DELETE SET NULL;

-- One warning per rule, person and day, however often the check runs.
CREATE UNIQUE INDEX IF NOT EXISTS staff_alert_sends_once_idx
  ON public.staff_alert_sends (rule_id, user_id, local_date)
  WHERE NOT is_test AND rule_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS staff_alert_sends_queue_idx
  ON public.staff_alert_sends (status, next_attempt_at)
  WHERE status IN ('queued', 'sending');
CREATE INDEX IF NOT EXISTS staff_alert_sends_account_idx
  ON public.staff_alert_sends (account_id, created_at DESC);
-- claim_due's every-minute 90-day retention reads these, not the table.
CREATE INDEX IF NOT EXISTS staff_alert_sends_created_idx
  ON public.staff_alert_sends (created_at);

-- ---------- 4. Row-level security ----------

ALTER TABLE public.staff_alert_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.staff_alert_rules FORCE ROW LEVEL SECURITY;
ALTER TABLE public.staff_alert_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.staff_alert_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE public.staff_alert_sends ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.staff_alert_sends FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.staff_alert_rules FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON public.staff_alert_runs FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON public.staff_alert_sends FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.staff_alert_rules TO authenticated;
GRANT SELECT ON public.staff_alert_rules TO service_role;
GRANT SELECT ON public.staff_alert_runs TO authenticated, service_role;
GRANT SELECT ON public.staff_alert_sends TO authenticated, service_role;

-- Owners and admins of the active workspace. A bank guest or a
-- deactivated login has no active workspace, so reads nothing.
DROP POLICY IF EXISTS staff_alert_rules_select ON public.staff_alert_rules;
CREATE POLICY staff_alert_rules_select ON public.staff_alert_rules
  FOR SELECT
  USING (account_id = (SELECT public.current_account_id())
         AND (SELECT public.current_role_rank()) >= 4);

DROP POLICY IF EXISTS staff_alert_rules_insert ON public.staff_alert_rules;
CREATE POLICY staff_alert_rules_insert ON public.staff_alert_rules
  FOR INSERT
  WITH CHECK (account_id = (SELECT public.current_account_id())
              AND (SELECT public.current_role_rank()) >= 4);

DROP POLICY IF EXISTS staff_alert_rules_update ON public.staff_alert_rules;
CREATE POLICY staff_alert_rules_update ON public.staff_alert_rules
  FOR UPDATE
  USING (account_id = (SELECT public.current_account_id())
         AND (SELECT public.current_role_rank()) >= 4)
  WITH CHECK (account_id = (SELECT public.current_account_id())
              AND (SELECT public.current_role_rank()) >= 4);

DROP POLICY IF EXISTS staff_alert_rules_delete ON public.staff_alert_rules;
CREATE POLICY staff_alert_rules_delete ON public.staff_alert_rules
  FOR DELETE
  USING (account_id = (SELECT public.current_account_id())
         AND (SELECT public.current_role_rank()) >= 4);

DROP POLICY IF EXISTS staff_alert_runs_select ON public.staff_alert_runs;
CREATE POLICY staff_alert_runs_select ON public.staff_alert_runs
  FOR SELECT
  USING (account_id = (SELECT public.current_account_id())
         AND (SELECT public.current_role_rank()) >= 4);

DROP POLICY IF EXISTS staff_alert_sends_select ON public.staff_alert_sends;
CREATE POLICY staff_alert_sends_select ON public.staff_alert_sends
  FOR SELECT
  USING (account_id = (SELECT public.current_account_id())
         AND (SELECT public.current_role_rank()) >= 4);

COMMENT ON TABLE public.staff_alert_rules IS
  'Staff alert rules: when to check whom for what (calls, messages, crm) and the WhatsApp warning to send to their personal number (414). Owners/admins of the workspace read and write them; created_by/updated_by/updated_at are set by a trigger. Migration 415.';
COMMENT ON TABLE public.staff_alert_runs IS
  'One check of one staff alert rule on one workspace-local day (the claim that makes a check queue once). Owners/admins read; written only by staff_alert_claim_due. Kept 90 days. Migration 415.';
COMMENT ON TABLE public.staff_alert_sends IS
  'Staff alert warnings and editor tests, with their outcome. Owners/admins read; written only by the service-role staff_alert_* functions. Kept 90 days. Migration 415.';

-- ---------- 4b. Presence: when someone last used the CRM ----------

-- "Opened the CRM today" (kind crm, only_if_seen_today) means active
-- use. last_seen_at is no measure of it: a tab left open in the
-- background heartbeats 'away' every 30 s and keeps it fresh all night.
-- The client reports 'online' only while a tab is on screen and was used
-- recently (presence-heartbeat.tsx), so last_online_at is stamped on
-- each 'online' write and kept on an 'away' one. A trigger rather than
-- a change to touch_presence: it survives a re-run of 024/083, which a
-- replaced function would not.
ALTER TABLE public.member_presence ADD COLUMN IF NOT EXISTS last_online_at timestamptz NULL;

CREATE OR REPLACE FUNCTION private.member_presence_last_online()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.status = 'online' THEN
    NEW.last_online_at := now();
  ELSIF TG_OP = 'UPDATE' THEN
    NEW.last_online_at := OLD.last_online_at;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.member_presence_last_online() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS member_presence_last_online ON public.member_presence;
CREATE TRIGGER member_presence_last_online
  BEFORE INSERT OR UPDATE ON public.member_presence
  FOR EACH ROW EXECUTE FUNCTION private.member_presence_last_online();

-- ---------- 5. Helpers (no client executes them) ----------

-- The workspace clock: Team activity's zone when it is a real one, else
-- Asia/Dubai. Asking Postgres to convert is the check, as 119 and 397
-- do: a pg_timezone_names lookup reads every zone file (~55 ms). 068's
-- trigger stores only names from pg_timezone_names, and the leading
-- letter keeps out POSIX strings such as '+04' (read with the opposite
-- sign), so the answer is the same as that lookup's.
CREATE OR REPLACE FUNCTION private.staff_alert_tz(p_account uuid)
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v text;
BEGIN
  SELECT s.timezone INTO v FROM public.team_activity_settings s WHERE s.account_id = p_account;
  IF v IS NULL OR v !~ '^[A-Za-z]' OR char_length(v) > 64 THEN
    RETURN 'Asia/Dubai';
  END IF;
  BEGIN
    PERFORM now() AT TIME ZONE v;
  EXCEPTION WHEN invalid_parameter_value THEN
    RETURN 'Asia/Dubai';
  END;
  RETURN v;
END;
$$;

REVOKE ALL ON FUNCTION private.staff_alert_tz(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- The first draft took no zone argument: a re-run must not leave it.
DROP FUNCTION IF EXISTS private.staff_alert_people(public.staff_alert_rules, timestamptz);

-- Everyone a rule's "who" covers, with their count from count_from
-- today until p_now. Set-based: one pass over the account's calls (or
-- the people's messages) in the window, grouped by person. Each count
-- step is AS MATERIALIZED: it is read once, inside the per-person SELECT
-- at the end, where Postgres would otherwise inline it and run it again
-- for every person (a calls rule took 870 ms against 20 ms for 66 people
-- on the production copy, 2026-12-11). p_tz is
-- private.staff_alert_tz(p_rule.account_id), worked out by the caller
-- (claim_due once per workspace per run).
CREATE OR REPLACE FUNCTION private.staff_alert_people(p_rule public.staff_alert_rules, p_now timestamptz, p_tz text)
RETURNS TABLE (user_id uuid, full_name text, has_number boolean, observed integer)
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tz       text := p_tz;
  v_date     date := (p_now AT TIME ZONE v_tz)::date;
  v_midnight timestamptz := v_date::timestamp AT TIME ZONE v_tz;
  v_from     timestamptz := (v_date + p_rule.count_from) AT TIME ZONE v_tz;
BEGIN
  RETURN QUERY
  WITH who AS (
    SELECT p.user_id AS uid, p.full_name AS name
      FROM public.profiles p
     WHERE p.account_id = p_rule.account_id
       AND p.deactivated_at IS NULL
       AND p.account_role::text = ANY (p_rule.roles)
       AND p.account_role::text <> 'bank_guest'
       AND (cardinality(p_rule.team_ids) = 0
            OR EXISTS (SELECT 1 FROM public.team_members tm
                        WHERE tm.account_id = p_rule.account_id
                          AND tm.user_id = p.user_id
                          AND tm.team_id = ANY (p_rule.team_ids)))
       AND (cardinality(p_rule.departments) = 0 OR p.department = ANY (p_rule.departments))
       AND (cardinality(p_rule.user_ids) = 0 OR p.user_id = ANY (p_rule.user_ids))
       AND NOT (p.user_id = ANY (p_rule.exclude_user_ids))
       AND (p_rule.kind <> 'calls' OR NOT p_rule.require_extension
            OR EXISTS (SELECT 1 FROM public.pbx_extensions x
                        WHERE x.account_id = p_rule.account_id AND x.user_id = p.user_id))
       AND (p_rule.kind NOT IN ('calls', 'messages') OR NOT p_rule.only_if_seen_today
            OR EXISTS (SELECT 1 FROM public.member_presence mp
                        WHERE mp.account_id = p_rule.account_id AND mp.user_id = p.user_id
                          AND mp.last_online_at >= v_midnight))
  ),
  -- Who took part in a call: 397's pbx_call_work_times rule.
  call_counts AS MATERIALIZED (
    SELECT w.u, count(DISTINCT k.id)::integer AS n
      FROM public.calls k
     CROSS JOIN LATERAL (
       SELECT k.user_id AS u
        WHERE k.direction IN ('outbound', 'internal')
           OR k.status = 'answered'
           OR (k.status = 'in_progress' AND k.answered_at IS NOT NULL)
       UNION
       SELECT k.peer_user_id
        WHERE k.direction = 'internal'
          AND (k.status = 'answered'
               OR (k.status = 'in_progress' AND k.answered_at IS NOT NULL))
       UNION
       SELECT a.id::uuid
         FROM jsonb_array_elements_text(
                CASE WHEN jsonb_typeof(k.meta -> 'answered_user_ids') = 'array'
                     THEN k.meta -> 'answered_user_ids'
                     ELSE '[]'::jsonb END) a(id)
        WHERE a.id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     ) w
     WHERE p_rule.kind = 'calls'
       AND k.account_id = p_rule.account_id
       AND k.started_at >= v_from
       AND k.started_at < p_now
       AND ((k.direction = 'outbound' AND p_rule.count_outgoing)
            OR (k.direction = 'internal' AND p_rule.count_internal)
            OR (k.direction = 'inbound' AND p_rule.count_incoming))
       AND (p_rule.count_unanswered
            OR k.status = 'answered'
            OR (k.status = 'in_progress' AND k.answered_at IS NOT NULL))
       AND w.u IS NOT NULL
     GROUP BY w.u
  ),
  message_counts AS MATERIALIZED (
    SELECT m.sender_id AS u, count(*)::integer AS n
      FROM public.messages m
      JOIN public.conversations c ON c.id = m.conversation_id
     WHERE p_rule.kind = 'messages'
       AND m.sender_id IN (SELECT who.uid FROM who)
       AND m.created_at >= v_from
       AND m.created_at < p_now
       AND m.sender_type = 'agent'
       AND m.status IS DISTINCT FROM 'failed'
       AND c.account_id = p_rule.account_id
       AND (NOT p_rule.company_numbers_only OR c.personal_owner_id IS NULL)
     GROUP BY m.sender_id
  )
  SELECT who.uid,
         who.name,
         EXISTS (SELECT 1 FROM public.member_whatsapp_numbers n
                  WHERE n.account_id = p_rule.account_id AND n.user_id = who.uid),
         CASE p_rule.kind
           WHEN 'calls' THEN coalesce((SELECT cc.n FROM call_counts cc WHERE cc.u = who.uid), 0)
           WHEN 'messages' THEN coalesce((SELECT mc.n FROM message_counts mc WHERE mc.u = who.uid), 0)
           ELSE CASE WHEN EXISTS (SELECT 1 FROM public.member_presence mp
                                   WHERE mp.account_id = p_rule.account_id AND mp.user_id = who.uid
                                     AND mp.last_online_at >= v_from)
                     THEN 1 ELSE 0 END
         END
    FROM who;
END;
$$;

REVOKE ALL ON FUNCTION private.staff_alert_people(public.staff_alert_rules, timestamptz, text)
  FROM PUBLIC, anon, authenticated, service_role;

-- ---------- 6. Preview (owners and admins) ----------

CREATE OR REPLACE FUNCTION public.staff_alert_preview(p_rule jsonb)
RETURNS TABLE (user_id uuid, full_name text, has_number boolean, observed integer, matched boolean)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_acct uuid := public.current_account_id();
  r      public.staff_alert_rules;
BEGIN
  IF auth.uid() IS NULL OR v_acct IS NULL OR public.current_role_rank() < 4 THEN
    RAISE EXCEPTION 'Only a superadmin or admin can preview a staff alert'
      USING ERRCODE = '42501';
  END IF;

  r := jsonb_populate_record(NULL::public.staff_alert_rules, coalesce(p_rule, '{}'::jsonb));
  r.account_id := v_acct;

  -- What the count needs, in the ranges the table's CHECKs enforce.
  IF r.kind IS NULL OR r.kind NOT IN ('calls', 'messages', 'crm')
     OR r.check_time IS NULL OR r.count_from IS NULL OR r.count_from >= r.check_time
     OR r.min_count IS NULL OR r.min_count NOT BETWEEN 1 AND 500
     OR (r.kind = 'crm' AND r.min_count <> 1)
     OR r.count_outgoing IS NULL OR r.count_internal IS NULL
     OR r.count_incoming IS NULL OR r.count_unanswered IS NULL
     OR (r.kind = 'calls' AND NOT (r.count_outgoing OR r.count_internal OR r.count_incoming))
     OR r.company_numbers_only IS NULL OR r.require_extension IS NULL OR r.only_if_seen_today IS NULL
     OR r.roles IS NULL OR cardinality(r.roles) = 0 OR array_position(r.roles, NULL) IS NOT NULL
     OR NOT r.roles <@ '{owner,admin,team_leader,agent,viewer}'::text[]
     OR r.departments IS NULL OR array_position(r.departments, NULL) IS NOT NULL
     OR NOT r.departments <@ '{sales,hr,it,accounts}'::text[]
     OR r.team_ids IS NULL OR cardinality(r.team_ids) > 200 OR array_position(r.team_ids, NULL) IS NOT NULL
     OR r.user_ids IS NULL OR cardinality(r.user_ids) > 200 OR array_position(r.user_ids, NULL) IS NOT NULL
     OR r.exclude_user_ids IS NULL OR cardinality(r.exclude_user_ids) > 200
     OR array_position(r.exclude_user_ids, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'The rule is incomplete or out of range'
      USING ERRCODE = '22023', HINT = 'invalid_rule';
  END IF;

  RETURN QUERY
  SELECT p.user_id, p.full_name, p.has_number, p.observed, p.observed < r.min_count
    FROM private.staff_alert_people(r, now(), private.staff_alert_tz(v_acct)) p
   ORDER BY (p.observed < r.min_count) DESC, p.full_name, p.user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.staff_alert_preview(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.staff_alert_preview(jsonb) TO authenticated;

-- ---------- 7. The cron's functions (service role) ----------

-- Queues the day's warnings of every rule whose check is due: today is
-- one of its days, p_now is in [check moment, +60 minutes), and the
-- rule was last saved before that moment (a rule saved after today's
-- check starts the next day). The runs row is the claim: only the call
-- that inserts it queues. The grace ends at local midnight (a 23:30
-- check missed until 00:10 is not run). Returns the sends queued.
CREATE OR REPLACE FUNCTION public.staff_alert_claim_due(p_now timestamptz DEFAULT now())
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  r       public.staff_alert_rules;
  v_acct  uuid;
  v_tz    text;
  v_date  date;
  v_at    timestamptz;
  v_n     integer;
  v_total integer := 0;
BEGIN
  p_now := coalesce(p_now, now());

  DELETE FROM public.staff_alert_sends s WHERE s.created_at < p_now - interval '90 days';
  DELETE FROM public.staff_alert_runs u WHERE u.ran_at < p_now - interval '90 days';

  -- By workspace, so its zone is worked out once a run. Each rule in a
  -- block of its own: one rule's error is logged (its id and SQLSTATE,
  -- never the row) and undone, and the others still run; the rule is
  -- tried again next minute, within its grace.
  FOR r IN SELECT * FROM public.staff_alert_rules x WHERE x.enabled ORDER BY x.account_id, x.id LOOP
    BEGIN
      IF v_acct IS DISTINCT FROM r.account_id THEN
        -- The zone first: if its lookup fails, this workspace's next rule
        -- looks again instead of running on another workspace's zone (a
        -- variable is not rolled back with the block).
        v_tz := private.staff_alert_tz(r.account_id);
        v_acct := r.account_id;
      END IF;
      v_date := (p_now AT TIME ZONE v_tz)::date;
      v_at := (v_date + r.check_time) AT TIME ZONE v_tz;
      CONTINUE WHEN NOT (extract(isodow FROM v_date)::smallint = ANY (r.days))
                 OR p_now < v_at
                 OR p_now >= v_at + interval '60 minutes'
                 OR v_at < r.updated_at;

      INSERT INTO public.staff_alert_runs (rule_id, account_id, local_date, ran_at)
      VALUES (r.id, r.account_id, v_date, p_now)
      ON CONFLICT DO NOTHING;
      GET DIAGNOSTICS v_n = ROW_COUNT;
      CONTINUE WHEN v_n = 0;

      INSERT INTO public.staff_alert_sends
        (account_id, rule_id, rule_name, user_id, local_date, observed_count, next_attempt_at, created_at)
      SELECT r.account_id, r.id, r.name, p.user_id, v_date, p.observed, p_now, p_now
        FROM private.staff_alert_people(r, p_now, v_tz) p
       WHERE p.has_number AND p.observed < r.min_count
      ON CONFLICT DO NOTHING;
      GET DIAGNOSTICS v_n = ROW_COUNT;

      UPDATE public.staff_alert_runs u SET matched = v_n
       WHERE u.rule_id = r.id AND u.local_date = v_date;
      v_total := v_total + v_n;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'staff_alert_claim_due: rule % failed (SQLSTATE %)', r.id, SQLSTATE;
    END;
  END LOOP;

  RETURN v_total;
END;
$$;

-- Hands out queued sends, each at most once: a send claimed and never
-- finished is failed ('interrupted'), never resent.
CREATE OR REPLACE FUNCTION public.staff_alert_claim_sends(p_limit integer DEFAULT 20, p_now timestamptz DEFAULT now())
RETURNS TABLE (
  send_id uuid, account_id uuid, user_id uuid, full_name text, phone text,
  observed_count integer, local_date date, attempts smallint,
  rule_id uuid, rule_name text, kind text, check_time time, count_from time,
  min_count integer, channel_id uuid, message_text text, template_id uuid,
  template_params text[]
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  s     public.staff_alert_sends;
  r     public.staff_alert_rules;
  v_name  text;
  v_phone text;
BEGIN
  p_now := coalesce(p_now, now());

  UPDATE public.staff_alert_sends x
     SET status = 'failed', error = 'interrupted'
   WHERE x.status = 'sending' AND x.claimed_at < p_now - interval '10 minutes';

  UPDATE public.staff_alert_sends x
     SET status = 'skipped', error = 'expired'
   WHERE x.status = 'queued' AND x.created_at < p_now - interval '180 minutes';

  FOR s IN
    SELECT * FROM public.staff_alert_sends x
     WHERE x.status = 'queued' AND x.next_attempt_at <= p_now
     ORDER BY x.created_at, x.id
     LIMIT least(greatest(coalesce(p_limit, 20), 1), 100)
     FOR UPDATE SKIP LOCKED
  LOOP
    r := NULL;
    SELECT * INTO r FROM public.staff_alert_rules x WHERE x.id = s.rule_id;
    IF r.id IS NULL OR NOT r.enabled THEN
      UPDATE public.staff_alert_sends x SET status = 'skipped', error = 'rule_off' WHERE x.id = s.id;
      CONTINUE;
    END IF;

    v_name := NULL;
    SELECT p.full_name INTO v_name FROM public.profiles p
     WHERE p.user_id = s.user_id AND p.account_id = s.account_id AND p.deactivated_at IS NULL;
    IF NOT FOUND THEN
      UPDATE public.staff_alert_sends x SET status = 'skipped', error = 'not_member' WHERE x.id = s.id;
      CONTINUE;
    END IF;

    v_phone := NULL;
    SELECT n.phone INTO v_phone FROM public.member_whatsapp_numbers n
     WHERE n.account_id = s.account_id AND n.user_id = s.user_id;
    IF v_phone IS NULL THEN
      UPDATE public.staff_alert_sends x SET status = 'skipped', error = 'no_number' WHERE x.id = s.id;
      CONTINUE;
    END IF;

    -- The first claim pins the rule's number; a retry keeps it (NULL
    -- once that number is deleted: the app fails it no_channel).
    IF s.attempts = 0 THEN
      s.channel_id := r.channel_id;
    END IF;
    UPDATE public.staff_alert_sends x
       SET status = 'sending', claimed_at = p_now, attempts = x.attempts + 1,
           channel_id = s.channel_id
     WHERE x.id = s.id;

    send_id := s.id; account_id := s.account_id; user_id := s.user_id;
    full_name := v_name; phone := v_phone; observed_count := s.observed_count;
    local_date := s.local_date; attempts := s.attempts + 1;
    rule_id := r.id; rule_name := r.name; kind := r.kind;
    check_time := r.check_time; count_from := r.count_from; min_count := r.min_count;
    channel_id := s.channel_id; message_text := r.message_text;
    template_id := r.template_id; template_params := r.template_params;
    RETURN NEXT;
  END LOOP;
END;
$$;

-- Records a claimed send's outcome. Only a row in 'sending' changes;
-- otherwise a no-op returning its current status (NULL: no such send).
-- Text and error are cut to the table's limits so an outcome is never
-- lost to a long gateway message.
CREATE OR REPLACE FUNCTION public.staff_alert_finish(
  p_send_id uuid, p_outcome text, p_message_text text,
  p_provider_message_id text, p_error text, p_retry_at timestamptz DEFAULT NULL)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  s public.staff_alert_sends;
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('sent', 'failed', 'skipped', 'retry') THEN
    RAISE EXCEPTION 'Unknown outcome %', p_outcome USING ERRCODE = '22023';
  END IF;

  SELECT * INTO s FROM public.staff_alert_sends x WHERE x.id = p_send_id FOR UPDATE;
  IF s.id IS NULL OR s.status <> 'sending' THEN
    RETURN s.status;
  END IF;

  IF p_outcome = 'sent' THEN
    UPDATE public.staff_alert_sends x
       SET status = 'sent', sent_at = now(), message_text = left(p_message_text, 4096),
           provider_message_id = p_provider_message_id, error = NULL
     WHERE x.id = s.id;
    RETURN 'sent';
  ELSIF p_outcome IN ('failed', 'skipped') THEN
    UPDATE public.staff_alert_sends x
       SET status = p_outcome, message_text = left(p_message_text, 4096),
           provider_message_id = coalesce(p_provider_message_id, x.provider_message_id),
           error = left(p_error, 500)
     WHERE x.id = s.id;
    RETURN p_outcome;
  ELSIF s.attempts < 3 THEN
    UPDATE public.staff_alert_sends x
       SET status = 'queued', next_attempt_at = coalesce(p_retry_at, now() + interval '2 minutes'),
           claimed_at = NULL, error = coalesce(left(p_error, 500), x.error)
     WHERE x.id = s.id;
    RETURN 'queued';
  ELSE
    UPDATE public.staff_alert_sends x
       SET status = 'failed', message_text = coalesce(left(p_message_text, 4096), x.message_text),
           error = left(p_error, 500)
     WHERE x.id = s.id;
    RETURN 'failed';
  END IF;
END;
$$;

-- A "Send me a test" from the editor, already sent or failed.
-- p_rule_id is NULL for an unsaved rule.
CREATE OR REPLACE FUNCTION public.staff_alert_record_test(
  p_account uuid, p_requested_by uuid, p_rule_id uuid, p_rule_name text,
  p_status text, p_message_text text, p_provider_message_id text, p_error text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_account IS NULL OR p_requested_by IS NULL OR p_status IS NULL
     OR p_status NOT IN ('sent', 'failed') THEN
    RAISE EXCEPTION 'A test needs a workspace, a person and a status of sent or failed'
      USING ERRCODE = '22023';
  END IF;
  IF p_rule_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.staff_alert_rules x WHERE x.id = p_rule_id AND x.account_id = p_account
  ) THEN
    RAISE EXCEPTION 'The rule is not one of this workspace' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.staff_alert_sends
    (account_id, rule_id, rule_name, user_id, requested_by, local_date, status, is_test,
     attempts, message_text, provider_message_id, error, sent_at)
  VALUES
    (p_account, p_rule_id, coalesce(p_rule_name, ''), p_requested_by, p_requested_by,
     (now() AT TIME ZONE private.staff_alert_tz(p_account))::date, p_status, true,
     1, left(p_message_text, 4096), p_provider_message_id, left(p_error, 500),
     CASE WHEN p_status = 'sent' THEN now() END)
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.staff_alert_claim_due(timestamptz) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.staff_alert_claim_sends(integer, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.staff_alert_finish(uuid, text, text, text, text, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.staff_alert_record_test(uuid, uuid, uuid, text, text, text, text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.staff_alert_claim_due(timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.staff_alert_claim_sends(integer, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.staff_alert_finish(uuid, text, text, text, text, timestamptz) TO service_role;
GRANT EXECUTE ON FUNCTION public.staff_alert_record_test(uuid, uuid, uuid, text, text, text, text, text) TO service_role;
