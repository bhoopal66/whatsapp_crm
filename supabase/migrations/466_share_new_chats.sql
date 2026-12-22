-- 466: new work is shared evenly between the company's phone numbers.
--
-- Every new chat, campaign and automatic message without a rule of its own
-- went out from the default number (046), and another phone took over only
-- while that one was down. WhatsApp blocks the phone that starts the most
-- chats: by the morning of 2026-12-22 it had blocked the default number and a
-- second one. The product owner's rule of that day: whichever numbers are
-- connected share the new work evenly.
--
--   1. accounts.share_new_chats, on for every workspace. Settings -> WhatsApp
--      -> Sending rules turns it off: one default number, as before.
--   2. wa_number_load(account): the numbers that take part and what each of
--      them started today. The choice is the app's (lib/whatsapp/spread.ts),
--      which knows who may use which number.
--
-- Not in the list, so never given shared work: an official number (Meta), a
-- person's own number, the number for automatic messages (443) and an HR line
-- (213), where a customer's answer would open a Recruitment chat. A number
-- limited to certain people (314) is in it: the app gives it only the new
-- chats of those people.
--
-- An ongoing chat stays on its number: nothing here moves one.
--
-- The first run also removes the sending rules (whatsapp_routes) that name
-- the default number. They said what no rule at all said, and would now hold
-- that work on one phone. A rule that names another number stays, and so does
-- the one for AI replies, which says where the AI answers at all.
--
-- Safe to run twice. Needs 115, 136, 204, 213, 268, 443 and 464, and a
-- superuser or BYPASSRLS role (hr_lines is closed to every other).
-- supabase/ci/verify-number-load.sql asserts it, verify-first-run-466-467.sql
-- what only the first run does.

-- Read by any other role, hr_lines is empty: an HR line would take part.
DO $owner$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname = current_user AND (rolsuper OR rolbypassrls)
  ) THEN
    RAISE EXCEPTION '466 must be applied by a superuser or BYPASSRLS role (wa_number_load reads hr_lines)';
  END IF;
END
$owner$;

SET lock_timeout = '5s';

-- ---------- 1. The switch ----------

DO $first$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute
    WHERE attrelid = 'public.accounts'::regclass
      AND attname = 'share_new_chats'
      AND NOT attisdropped
  ) THEN
    RETURN;
  END IF;

  ALTER TABLE public.accounts
    ADD COLUMN share_new_chats boolean NOT NULL DEFAULT true;

  DELETE FROM public.whatsapp_routes r
  USING public.whatsapp_config w
  WHERE w.id = r.config_id
    AND w.is_primary
    AND w.provider IN ('whapi', 'openwa')
    AND r.surface <> 'ai_reply';
END
$first$;

COMMENT ON COLUMN public.accounts.share_new_chats IS
  'True: new chats, campaigns and automatic messages without a sending rule of their own are shared evenly between the connected phone numbers (wa_number_load). False: they go out from the default number (466).';

-- 057 grants UPDATE on accounts column by column; accounts_update keeps the
-- write to the account's admins.
GRANT UPDATE (share_new_chats) ON public.accounts TO authenticated;

-- ---------- 2. What each number did today ----------

-- {"on": bool, "numbers": [{id, today, limit, campaign_limit, recent,
-- last_at, groups, linked_at}]}, oldest number first; no numbers while the
-- switch is off.
--   today, limit  new chats started since midnight, and how many it may start
--                 a day: the figures team_activity_auto_check (204) goes by.
--   campaign_limit  where a campaign stops: half of the limit, or one large
--                 campaign would use up every number and leave staff none for
--                 the day. Null while campaigns are not held to the limit.
--   recent        those since every number that is connected now has been
--                 connected. A phone that was down all morning gets its share
--                 from then on, not the whole day's chats at once.
--   groups        WhatsApp groups of submissions given to it in a week,
--                 counted from the same kind of moment.
--   linked_at     since when its phone is linked; null: not known.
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
  v_since  timestamptz;
  v_gsince timestamptz;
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
    SELECT w.id, w.provider, w.status, w.created_at,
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
           greatest(now() - interval '7 days',
                    max(p.status_changed_at) FILTER (WHERE p.provider = 'whapi')) AS groups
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
           'linked_at', p.linked_at
         ) ORDER BY p.created_at, p.id), '[]'::jsonb)
    INTO v_rows
  FROM part p
  LEFT JOIN started s ON s.channel_id = p.id
  LEFT JOIN opened o ON o.channel_id = p.id;

  RETURN jsonb_build_object('on', true, 'numbers', v_rows);
END
$$;

COMMENT ON FUNCTION public.wa_number_load(uuid) IS
  'The phone numbers that share new work, and what each of them started today (466). Members of the workspace and the server.';

REVOKE ALL ON FUNCTION public.wa_number_load(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.wa_number_load(uuid) TO authenticated, service_role;

RESET lock_timeout;

-- The app calls it through PostgREST, which has to know it first.
NOTIFY pgrst, 'reload schema';
