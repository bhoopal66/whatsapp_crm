-- 476: the company's phone numbers take turns in making the WhatsApp groups of
-- submissions.
--
-- A group was made by the one Whapi number its row was given when the case
-- came in. On 2026-12-23 forty-eight groups waited for one number's five a
-- day, while three connected phones made none. The product owner's rule of
-- that day: all numbers make groups, one after another, so that the load is
-- divided between them.
--
--   1. Any company phone may make a group, Whapi or OpenWA: the insert's check
--      in submission_groups_guard, its move under a create claim and
--      sg_move_create (441). Never a person's own number, nor the one for
--      automatic messages (443).
--   2. wa_number_load (466) also says when each number last made a group
--      (last_group_at). The app asks the one whose last is longest ago
--      (groupTurn in lib/whatsapp/spread.ts).
--   3. wa_group_create_slot (457) keeps a number's last create until the next
--      one: it was deleted after two days, and the number would have looked as
--      if it had never made a group.
--   4. wa_group_create_slot gives no slot in the workspace's quiet hours
--      (204), when nobody may start a chat either. One number made its few
--      groups by the evening; several in turn would add customers to groups at
--      night.
--
-- Needs 204, 407, 441, 457 and 466. Restates functions of 441, 457 and 466:
-- running one of those again takes its part away until this file is run
-- again. The previous build works with it. Safe to run twice. A superuser or
-- BYPASSRLS role applies it, as it did those three.
-- supabase/ci/verify-groups-in-turn.sql asserts it.

DO $needs$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '476 must be applied by a superuser or BYPASSRLS role (its functions read and write RLS-forced tables)';
  END IF;
  IF to_regnamespace('private') IS NULL
     OR to_regprocedure('public.team_activity_limits(uuid)') IS NULL
     OR to_regprocedure('public.sg_move_create(uuid, uuid, uuid)') IS NULL
     OR to_regprocedure('public.wa_group_create_slot(uuid, uuid, integer, integer, integer, timestamptz)') IS NULL
     OR to_regprocedure('public.wa_number_load(uuid)') IS NULL THEN
    RAISE EXCEPTION '476: apply 204, 407, 441, 457 and 466 first';
  END IF;
END
$needs$;

SET lock_timeout = '5s';

-- ---------- 1. Which number may make a group ----------

-- 441's body; the two checks of the number are marked 476.
CREATE OR REPLACE FUNCTION public.submission_groups_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.wa_mode = 'none' THEN
      IF NEW.channel_id IS NOT NULL THEN
        RAISE EXCEPTION 'public.submission_groups: a submission without a WhatsApp group has no hosting number'
          USING ERRCODE = 'check_violation';
      END IF;
    -- 476: a company phone, Whapi or OpenWA.
    ELSIF NOT EXISTS (SELECT 1 FROM public.whatsapp_config w
                       WHERE w.id = NEW.channel_id AND w.account_id = NEW.account_id
                         AND w.provider IN ('whapi', 'openwa')
                         AND NOT w.is_personal AND NOT w.automation_only) THEN
      RAISE EXCEPTION 'public.submission_groups: the hosting number must be a company phone number of the group''s workspace'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.contact_id IS NULL THEN
      RAISE EXCEPTION 'public.submission_groups: a group is inserted with its customer contact'
        USING ERRCODE = 'not_null_violation';
    END IF;
    IF NEW.status <> 'ACTIVE' OR NEW.wa_group_id IS NOT NULL OR NEW.wa_create_claim IS NOT NULL THEN
      RAISE EXCEPTION 'public.submission_groups: a group is inserted ACTIVE, unclaimed and without a WhatsApp group'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.channel_id IS DISTINCT FROM OLD.channel_id OR NEW.contact_id IS DISTINCT FROM OLD.contact_id)
       AND (NEW.channel_id IS NOT DISTINCT FROM OLD.channel_id
            OR (NEW.channel_id IS NULL
                AND NOT EXISTS (SELECT 1 FROM public.whatsapp_config w WHERE w.id = OLD.channel_id)))
       AND (NEW.contact_id IS NOT DISTINCT FROM OLD.contact_id
            OR (NEW.contact_id IS NULL
                AND NOT EXISTS (SELECT 1 FROM public.contacts c WHERE c.id = OLD.contact_id)))
       AND (to_jsonb(NEW) - 'channel_id' - 'contact_id') = (to_jsonb(OLD) - 'channel_id' - 'contact_id') THEN
      RETURN NEW;
    END IF;
    -- 441: a group still waiting for its WhatsApp group, under its create claim.
    IF NEW.channel_id IS DISTINCT FROM OLD.channel_id
       AND OLD.status = 'ACTIVE' AND OLD.wa_mode = 'group' AND OLD.wa_group_id IS NULL AND OLD.wa_create_claim IS NOT NULL
       AND (to_jsonb(NEW) - 'channel_id') = (to_jsonb(OLD) - 'channel_id')
       AND EXISTS (SELECT 1 FROM public.whatsapp_config w
                    WHERE w.id = NEW.channel_id AND w.account_id = OLD.account_id
                      AND w.provider IN ('whapi', 'openwa')  -- 476
                      AND NOT w.is_personal AND NOT w.automation_only) THEN
      RETURN NEW;
    END IF;
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.account_id IS DISTINCT FROM OLD.account_id
       OR NEW.submission_ref IS DISTINCT FROM OLD.submission_ref
       OR NEW.contact_id IS DISTINCT FROM OLD.contact_id
       OR NEW.channel_id IS DISTINCT FROM OLD.channel_id
       OR NEW.wa_mode IS DISTINCT FROM OLD.wa_mode  -- 136
       OR NEW.coordinator_phones IS DISTINCT FROM OLD.coordinator_phones THEN  -- 142
      RAISE EXCEPTION 'public.submission_groups: the group identity is fixed (id, account_id, submission_ref, contact_id, channel_id, wa_mode, coordinator_phones; UPDATE refused)'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF OLD.wa_mode = 'none' AND (NEW.wa_group_id IS NOT NULL OR NEW.wa_create_claim IS NOT NULL) THEN
      RAISE EXCEPTION 'public.submission_groups: a submission without a WhatsApp group never gets one (UPDATE refused)'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF OLD.wa_group_id IS NOT NULL AND NEW.wa_group_id IS DISTINCT FROM OLD.wa_group_id THEN
      RAISE EXCEPTION 'public.submission_groups: the WhatsApp group id is fixed once set (UPDATE refused)'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF OLD.wa_group_id IS NULL AND NEW.wa_group_id IS NOT NULL
       AND (OLD.status <> 'ACTIVE' OR OLD.wa_create_claim IS NULL) THEN
      RAISE EXCEPTION 'public.submission_groups: attaching a WhatsApp group requires a create claim (UPDATE refused)'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF OLD.status = 'ACTIVE' THEN
      RETURN NEW;
    END IF;
    -- 267: a later status of the submission is still recorded.
    IF NEW.submission_status IS NOT NULL
       AND (to_jsonb(NEW) - 'submission_status' - 'submission_status_at')
         = (to_jsonb(OLD) - 'submission_status' - 'submission_status_at') THEN
      RETURN NEW;
    END IF;
    IF OLD.wa_closed_at IS NULL
       AND (to_jsonb(NEW) - 'wa_closed_at' - 'wa_close_error') = (to_jsonb(OLD) - 'wa_closed_at' - 'wa_close_error') THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'public.submission_groups: % refused (groups are archived, never changed after ENDED or deleted)', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

-- Moves a waiting group to another number, only for the holder of its create
-- claim. False: nothing changed.
CREATE OR REPLACE FUNCTION public.sg_move_create(p_group uuid, p_token uuid, p_channel uuid)
RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH u AS (
    UPDATE public.submission_groups g
       SET channel_id = p_channel
     WHERE g.id = p_group AND g.wa_create_claim = p_token
       AND g.status = 'ACTIVE' AND g.wa_mode = 'group' AND g.wa_group_id IS NULL
       AND g.channel_id <> p_channel
       AND EXISTS (SELECT 1 FROM public.whatsapp_config w
                    WHERE w.id = p_channel AND w.account_id = g.account_id
                      AND w.provider IN ('whapi', 'openwa')
                      AND NOT w.is_personal AND NOT w.automation_only
                      AND w.status IS DISTINCT FROM 'disconnected')
    RETURNING 1)
  SELECT EXISTS (SELECT 1 FROM u)
$$;

COMMENT ON FUNCTION public.sg_move_create(uuid, uuid, uuid) IS
  'Moves a submission group that has no WhatsApp group yet to another connected company phone of its workspace, for the holder of its create claim (441, 476). False: not moved.';

REVOKE ALL ON FUNCTION public.sg_move_create(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.sg_move_create(uuid, uuid, uuid) TO service_role;

-- ---------- 2. No group at night ----------

-- When the workspace's quiet hours that p_at falls in are over; NULL when it
-- falls in none. The conditions are team_activity_start_check's (204): only
-- hours an admin saved, and only while they hold people back too.
CREATE OR REPLACE FUNCTION private.wa_group_quiet_until(p_account uuid, p_at timestamptz)
RETURNS timestamptz
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT (l.day + make_interval(hours => c.quiet_hours_end)
          -- 22 to 8, before midnight: the end is tomorrow's.
          + CASE WHEN l.hour >= c.quiet_hours_end THEN interval '1 day' ELSE interval '0' END)
         AT TIME ZONE c.tz
    FROM (SELECT t.*, coalesce(t.timezone, 'UTC') AS tz
            FROM public.team_activity_limits(p_account) t) c
   CROSS JOIN LATERAL (SELECT date_trunc('day', p_at AT TIME ZONE c.tz) AS day,
                              extract(hour FROM p_at AT TIME ZONE c.tz)::integer AS hour) l
   WHERE c.saved AND c.block_over_limit AND c.enforce_quiet_hours
     AND CASE WHEN c.quiet_hours_start < c.quiet_hours_end
              THEN l.hour >= c.quiet_hours_start AND l.hour < c.quiet_hours_end
              WHEN c.quiet_hours_start > c.quiet_hours_end
              THEN l.hour >= c.quiet_hours_start OR l.hour < c.quiet_hours_end
              ELSE false END
$$;

REVOKE ALL ON FUNCTION private.wa_group_quiet_until(uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;

-- 457's body: the prune moved behind the insert, and next_at leaves out the
-- quiet hours (476).
CREATE OR REPLACE FUNCTION public.wa_group_create_slot(
  p_account uuid,
  p_channel uuid,
  p_min_gap_seconds integer,
  p_per_hour integer,
  p_per_day integer,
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
  v_gap  interval;
  v_last timestamptz;
  v_hour timestamptz;
  v_day  timestamptz;
  v_next timestamptz;
  v_id   uuid;
BEGIN
  IF p_min_gap_seconds IS NULL OR p_per_hour IS NULL OR p_per_day IS NULL
     OR p_min_gap_seconds < 0 OR p_per_hour < 1 OR p_per_day < 1 THEN
    RAISE EXCEPTION 'wa_group_create_slot: bad limits (gap %, per hour %, per day %)',
      p_min_gap_seconds, p_per_hour, p_per_day
      USING ERRCODE = '22023';
  END IF;

  IF p_account IS NULL OR p_channel IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.whatsapp_config c
     WHERE c.id = p_channel AND c.account_id = p_account
  ) THEN
    RAISE EXCEPTION 'wa_group_create_slot: the number is not this workspace''s'
      USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('wa_group_create:' || p_channel::text, 0));

  v_gap := make_interval(secs => p_min_gap_seconds);

  -- No window ends at v_now: a create taken after it (a call that began
  -- later but got the number's lock first, its now() being later) counts
  -- too, else two creates at the same moment could both pass.
  -- The gap: the last create after now - gap.
  SELECT max(g.taken_at) INTO v_last
    FROM public.wa_group_creates g
   WHERE g.channel_id = p_channel
     AND g.taken_at > v_now - v_gap;

  -- The hour: when p_per_hour or more were taken after now - 1 hour,
  -- the p_per_hour-th newest has to age out first.
  SELECT g.taken_at INTO v_hour
    FROM public.wa_group_creates g
   WHERE g.channel_id = p_channel
     AND g.taken_at > v_now - interval '1 hour'
   ORDER BY g.taken_at DESC
  OFFSET p_per_hour - 1
   LIMIT 1;

  -- The day: likewise after now - 24 hours.
  SELECT g.taken_at INTO v_day
    FROM public.wa_group_creates g
   WHERE g.channel_id = p_channel
     AND g.taken_at > v_now - interval '24 hours'
   ORDER BY g.taken_at DESC
  OFFSET p_per_day - 1
   LIMIT 1;

  -- greatest() ignores NULLs: the rules that do not apply.
  v_next := greatest(v_last + v_gap,
                     v_hour + interval '1 hour',
                     v_day + interval '24 hours');
  -- 476: a time in the quiet hours, now or then, becomes their end.
  v_next := coalesce(private.wa_group_quiet_until(p_account, coalesce(v_next, v_now)), v_next);
  IF v_next IS NOT NULL THEN
    RETURN jsonb_build_object('ok', false, 'next_at', v_next);
  END IF;

  INSERT INTO public.wa_group_creates (account_id, channel_id, taken_at)
  VALUES (p_account, p_channel, v_now)
  RETURNING id INTO v_id;
  -- 476: only now, so that the number's last create is always there to read.
  DELETE FROM public.wa_group_creates g
   WHERE g.channel_id = p_channel
     AND g.taken_at < v_now - interval '2 days';
  RETURN jsonb_build_object('ok', true, 'slot', v_id);
END;
$fn$;

REVOKE ALL ON FUNCTION public.wa_group_create_slot(uuid, uuid, integer, integer, integer, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.wa_group_create_slot(uuid, uuid, integer, integer, integer, timestamptz)
  TO service_role;

-- ---------- 3. When each number last made a group ----------

-- 466's body with last_group_at, and groups counted from the last moment any
-- of the connected numbers came back, now that all of them make groups:
--   groups         WhatsApp groups of submissions given to it in a week,
--                  counted from the same kind of moment as recent.
--   last_group_at  when it last took a slot to make one (457); null: it never
--                  has since that was kept.
-- parseNumberLoads in lib/whatsapp/spread.ts reads it: change both.
CREATE OR REPLACE FUNCTION public.wa_number_load(p_account uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_on     boolean;
  v_cfg    record;
  v_tz     text;
  v_day    timestamptz;
  v_rows   jsonb;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT is_account_member(p_account) THEN
    RAISE EXCEPTION 'Not a member of this workspace' USING ERRCODE = '42501';
  END IF;

  SELECT a.share_new_chats INTO v_on FROM accounts a WHERE a.id = p_account;
  IF NOT coalesce(v_on, false) THEN
    RETURN jsonb_build_object('on', false, 'numbers', '[]'::jsonb);
  END IF;

  SELECT * INTO v_cfg FROM team_activity_limits(p_account);
  v_tz := coalesce(v_cfg.timezone, 'UTC');
  v_day := date_trunc('day', now() AT TIME ZONE v_tz) AT TIME ZONE v_tz;

  WITH part AS MATERIALIZED (
    SELECT w.id, w.status, w.created_at,
           team_activity_number_limit(w.created_at, v_cfg.daily_new_chats_per_number) AS day_limit,
           coalesce(CASE WHEN w.status = 'connected' THEN w.status_changed_at END,
                    w.connected_at) AS linked_at,
           w.status_changed_at
    FROM whatsapp_config w
    WHERE w.account_id = p_account
      AND w.provider IN ('whapi', 'openwa')
      AND NOT coalesce(w.is_personal, false)
      AND NOT w.automation_only
      AND NOT EXISTS (SELECT 1 FROM hr_lines l WHERE l.channel_id = w.id)
  ),
  -- greatest() skips a NULL: a number not saved since 464 has no time.
  since AS (
    SELECT greatest(v_day, max(p.status_changed_at)) AS chats,
           greatest(now() - interval '7 days', max(p.status_changed_at)) AS groups
    FROM part p
    WHERE p.status IS DISTINCT FROM 'disconnected'
  ),
  started AS (
    SELECT s.channel_id,
           count(*) AS today,
           count(*) FILTER (WHERE s.started_at >= (SELECT x.chats FROM since x)) AS recent,
           max(s.started_at) AS last_at
    FROM team_activity_starts(p_account, v_day, 'infinity') s
    GROUP BY s.channel_id
  ),
  opened AS (
    SELECT g.channel_id, count(*) AS groups
    FROM submission_groups g
    WHERE g.account_id = p_account
      AND g.wa_mode = 'group'
      AND g.created_at >= (SELECT x.groups FROM since x)
    GROUP BY g.channel_id
  ),
  made AS (
    SELECT c.channel_id, max(c.taken_at) AS last_at
    FROM wa_group_creates c
    WHERE c.channel_id IN (SELECT p.id FROM part p)
    GROUP BY c.channel_id
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'id', p.id,
           'today', coalesce(s.today, 0),
           'limit', p.day_limit,
           'campaign_limit', CASE
             WHEN v_cfg.block_over_limit AND v_cfg.enforce_auto_senders AND v_cfg.enforce_daily_number
             THEN ceil(p.day_limit / 2.0)::integer END,
           'recent', coalesce(s.recent, 0),
           'last_at', s.last_at,
           'groups', coalesce(o.groups, 0),
           'last_group_at', m.last_at,
           'linked_at', p.linked_at
         ) ORDER BY p.created_at, p.id), '[]'::jsonb)
    INTO v_rows
  FROM part p
  LEFT JOIN started s ON s.channel_id = p.id
  LEFT JOIN opened o ON o.channel_id = p.id
  LEFT JOIN made m ON m.channel_id = p.id;

  RETURN jsonb_build_object('on', true, 'numbers', v_rows);
END
$$;

COMMENT ON FUNCTION public.wa_number_load(uuid) IS
  'The phone numbers that share new work, what each of them started today and when it last made a WhatsApp group (466, 476). Members of the workspace and the server.';

REVOKE ALL ON FUNCTION public.wa_number_load(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.wa_number_load(uuid) TO authenticated, service_role;

RESET lock_timeout;

NOTIFY pgrst, 'reload schema';
