-- ============================================================
-- 449_people_visibility.sql: who may see whom
--
-- Every signed-in member of a workspace could read every colleague's
-- profile (name, e-mail, presence, extension, team, own WhatsApp number),
-- so every list that offers people offered all of them, the members of a
-- new private channel first. The product owner's rule (2026-12-17) is the
-- one direct messages already follow (143, 435): an agent sees their own
-- team leader, the admins, HR and the coordinators; a team leader sees
-- those and their own team, not the other leaders nor their people; HR,
-- the admins and the coordinators see everybody.
--
--  1. private.people_visible_to(ws, me): the people somebody sees, from
--     the workspace's saved rules (chat_dm_rules: the widest scope over
--     the classes of both, a missing pair is 'all'). Whatever those say:
--     the owner and the admins see and are seen by everybody, a team
--     leader and their team see each other, the leader of a leaver's last
--     team still sees them (446), a bank guest is seen by the staff, and
--     whoever reviews all calls (198) sees everybody. So a rule that only
--     closes direct messages with the admins hides nobody.
--     visible_people_ids() and visible_team_ids() answer for the caller
--     in the active workspace.
--  2. The SELECT policies of profiles, teams, team_members,
--     member_presence, pbx_extensions, pbx_presence, whatsapp_config (own
--     numbers) and assignment_chat_limits follow them, for signed-in
--     people only. A record still carries the id of whoever worked on it;
--     the name behind it is what they no longer read.
--     whatsapp_channel_members stays as it is, ids only: the send path
--     reads from it which numbers nobody holds, and with a row hidden a
--     colleague's number would pass for a shared one.
--  3. Team chat. chat_people says who is `listed`: the people the caller
--     sees. Beside them it still names whoever the caller shares a private
--     channel, a deal room or a direct message with, and whoever wrote in
--     a team channel they read: a message needs its writer's name. Those
--     are never offered in a picker. chat_create_channel,
--     chat_add_members and deal_room_add_staff refuse anybody the caller
--     does not see, and the cards of a shared chat or call name only
--     people the reader sees.
--     chat_create_channel takes who may post ('everyone' or 'admins': 157's
--     three rules at once); the old call without it means 'everyone'.
--  4. assignment_member_loads and conversation_note_mention_candidates
--     leave out whom the caller does not see. meeting_people names
--     everybody in a call for the others who sit in it. A recycling task
--     still goes to the customer's owner when the caller does not see them
--     (recycle_task_holder): as the caller, the owner's profile reads as
--     nobody's.
--  5. A workspace made with New workspace starts with the recommended
--     rules; the first time this file runs, so does each that had none.
--  6. The note of a missed-call task names nobody any more ("Spoke at
--     14:05"): meta.spoke_user_id says who, for whoever may see them.
--
-- Functions that run as their owner (reports, banners, reviews) are not
-- touched: those that list people already limit them to the caller's team.
-- The chat tag report is the exception: whoever the owner granted it reads
-- every agent's count, so it names only the agents they see.
--
-- Restates chat_people (312), chat_create_channel and chat_add_members
-- (157), deal_room_add_staff (088), chat_shared_cards (087),
-- chat_shared_call_cards (103),
-- assignment_member_loads (236), conversation_note_mention_candidates
-- (241), recycle_create_tasks (251), chat_tag_report (261) and
-- create_workspace (083), and the policies of 017, 024, 044,
-- 060, 089 and 236: apply in order, or apply 449 again after one of them.
-- chat_people returns one column more, so 312 cannot replace it.
--
-- Additive for the previous build, which shows a person it may not read as
-- unknown. Apply as the functions' owner, a superuser or BYPASSRLS role,
-- before the new build is started. Safe to run twice.
-- Asserted by supabase/ci/verify-people-visibility.sql.
-- ============================================================

SET lock_timeout = '5s';

-- ---------- 0. Every refusal, before anything is changed ----------

-- As 448: a plain `psql -f` goes on after an error, so a refusal also
-- makes the rest of the session read-only.
DO $$
DECLARE
  v_refusal text := '';
  v_missing text;
BEGIN
  SELECT string_agg(x.t || '.' || x.p, ', ') INTO v_missing
    FROM (VALUES ('profiles', 'profiles_select'), ('teams', 'teams_select'),
                 ('team_members', 'team_members_select'), ('member_presence', 'member_presence_select'),
                 ('pbx_extensions', 'pbx_extensions_select'), ('pbx_presence', 'pbx_presence_select'),
                 ('whatsapp_config', 'whatsapp_config_select'),
                 ('assignment_chat_limits', 'assignment_chat_limits_select')) x(t, p)
   WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policies l
                      WHERE l.schemaname = 'public' AND l.tablename = x.t AND l.policyname = x.p);
  IF NOT (SELECT r.rolsuper OR r.rolbypassrls FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) THEN
    v_refusal := '449 must be applied by a superuser or BYPASSRLS role: its functions read every profile';
  ELSIF v_missing IS NOT NULL THEN
    v_refusal := '449: these policies are missing, so nothing was changed: ' || v_missing;
  ELSIF to_regclass('public.member_last_teams') IS NULL
     OR to_regprocedure('public.pbx_call_reviewer(uuid,uuid)') IS NULL
     OR to_regprocedure('public.recycle_candidates(integer,integer,integer,text,uuid[])') IS NULL
     OR to_regprocedure('public.chat_tag_report(timestamptz,timestamptz,text)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
                     WHERE c.conname = 'chat_dm_rules_class_a_check' AND pg_get_constraintdef(c.oid) LIKE '%''hr''%') THEN
    v_refusal := '449 needs 198, 251, 261, 435 and 446 applied first; nothing was changed';
  END IF;
  PERFORM set_config('pv449.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('pv449.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '%', current_setting('pv449.refusal');
  END IF;
END $$;

-- ---------- 1. The rule ----------

-- RECOMMENDED_DM_RULES (src/lib/chat/dm-rules.ts) for one workspace.
CREATE OR REPLACE FUNCTION private.start_people_rules(p_account uuid)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  INSERT INTO public.chat_dm_rules (account_id, class_a, class_b, scope)
  SELECT p_account, r.a, r.b, r.scope
    FROM (VALUES ('agent', 'agent', 'none'), ('agent', 'team_leader', 'team'), ('agent', 'viewer', 'none'),
                 ('team_leader', 'team_leader', 'team'), ('team_leader', 'viewer', 'team'),
                 ('viewer', 'viewer', 'none')) r(a, b, scope)
  ON CONFLICT DO NOTHING
$$;

REVOKE ALL ON FUNCTION private.start_people_rules(uuid) FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION private.start_people_rules(uuid) IS
  'The recommended rules of who sees and messages whom, for a workspace that starts (449); mirrors RECOMMENDED_DM_RULES.';

-- Once: after this file has run, a workspace without rules is one whose
-- admin opened everything.
DO $$
BEGIN
  IF to_regprocedure('private.people_visible_to(uuid,uuid)') IS NULL THEN
    PERFORM private.start_people_rules(a.id)
       FROM public.accounts a
      WHERE NOT EXISTS (SELECT 1 FROM public.chat_dm_rules r WHERE r.account_id = a.id);
  END IF;
END $$;

-- Whom p_me sees in p_ws; nobody for someone with no live login there.
-- A workspace has some hundred people, so this reads them all: 0.4 ms.
CREATE OR REPLACE FUNCTION private.people_visible_to(p_ws uuid, p_me uuid)
RETURNS uuid[]
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_role  text;
  v_dept  text;
  v_calls boolean;
  v_mine  text[];
  v_open  text[];        -- the classes I see wherever they work
  v_team  text[];        -- the classes I see in my own team
  v_own   uuid[];        -- who leads me, whom I lead, and the leavers I led
  v_mates uuid[];        -- the others of my team
BEGIN
  SELECT p.account_role::text, p.department, p.may_review_all_calls
    INTO v_role, v_dept, v_calls
    FROM public.profiles p
   WHERE p.user_id = p_me AND p.account_id = p_ws AND p.deactivated_at IS NULL;
  IF v_role IS NULL THEN
    RETURN '{}';
  END IF;
  IF v_role = 'bank_guest' THEN
    RETURN ARRAY[p_me];
  END IF;
  IF v_role IN ('owner', 'admin') OR v_calls THEN
    RETURN ARRAY(SELECT p.user_id FROM public.profiles p WHERE p.account_id = p_ws);
  END IF;

  -- The classes of 435: the role, and beside it HR and coordinator.
  v_mine := ARRAY[v_role];
  IF v_dept = 'hr' THEN
    v_mine := v_mine || 'hr'::text;
  END IF;
  IF v_role IN ('agent', 'team_leader')
     AND EXISTS (SELECT 1 FROM public.coordinator_banks b WHERE b.account_id = p_ws AND b.user_id = p_me) THEN
    v_mine := v_mine || 'coordinator'::text;
  END IF;
  SELECT coalesce(array_agg(z.class) FILTER (WHERE z.scope = 2), '{}'),
         coalesce(array_agg(z.class) FILTER (WHERE z.scope = 1), '{}')
    INTO v_open, v_team
    FROM (SELECT y.c AS class,
                 max(CASE coalesce(r.scope, 'all') WHEN 'all' THEN 2 WHEN 'team' THEN 1 ELSE 0 END) AS scope
            FROM unnest(ARRAY['hr', 'team_leader', 'coordinator', 'agent', 'viewer']) y(c)
           CROSS JOIN unnest(v_mine) x(c)
            LEFT JOIN public.chat_dm_rules r
              ON r.account_id = p_ws AND r.class_a = least(x.c, y.c) AND r.class_b = greatest(x.c, y.c)
           GROUP BY y.c) z;

  v_own := ARRAY(
    SELECT t.leader_user_id
      FROM public.team_members m
      JOIN public.teams t ON t.id = m.team_id AND t.account_id = m.account_id
     WHERE m.account_id = p_ws AND m.user_id = p_me AND t.leader_user_id IS NOT NULL
    UNION ALL
    SELECT m.user_id
      FROM public.teams t
      JOIN public.team_members m ON m.team_id = t.id AND m.account_id = t.account_id
     WHERE t.account_id = p_ws AND t.leader_user_id = p_me
    UNION ALL
    SELECT l.user_id
      FROM public.member_last_teams l
      JOIN public.profiles p ON p.user_id = l.user_id AND p.account_id = l.account_id AND p.deactivated_at IS NOT NULL
      LEFT JOIN public.teams t ON t.id = l.team_id AND t.account_id = l.account_id
     WHERE l.account_id = p_ws AND v_role = 'team_leader' AND p_me IN (t.leader_user_id, l.leader_user_id));
  IF cardinality(v_team) > 0 THEN
    v_mates := ARRAY(
      SELECT b.user_id
        FROM public.team_members a
        JOIN public.team_members b ON b.team_id = a.team_id AND b.account_id = a.account_id
       WHERE a.account_id = p_ws AND a.user_id = p_me);
  END IF;

  RETURN ARRAY(
    SELECT p.user_id
      FROM public.profiles p
     CROSS JOIN LATERAL (
       SELECT ARRAY[p.account_role::text,
                    CASE WHEN p.department = 'hr' THEN 'hr' END,
                    CASE WHEN p.account_role IN ('agent', 'team_leader')
                          AND EXISTS (SELECT 1 FROM public.coordinator_banks b
                                       WHERE b.account_id = p_ws AND b.user_id = p.user_id)
                         THEN 'coordinator' END] AS classes) k
     WHERE p.account_id = p_ws
       AND (p.user_id = p_me
            OR p.account_role IN ('owner', 'admin', 'bank_guest')
            OR p.user_id = ANY (v_own)
            OR k.classes && v_open
            OR (k.classes && v_team AND p.user_id = ANY (v_mates))));
END $$;

REVOKE ALL ON FUNCTION private.people_visible_to(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON FUNCTION private.people_visible_to(uuid, uuid) IS
  'The people somebody sees in a workspace, themselves included: the one rule of who may see whom (449).';

CREATE OR REPLACE FUNCTION public.visible_people_ids()
RETURNS uuid[]
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT private.people_visible_to(public.current_account_id(), auth.uid())
$$;

REVOKE ALL ON FUNCTION public.visible_people_ids() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.visible_people_ids() TO authenticated;

COMMENT ON FUNCTION public.visible_people_ids() IS
  'The user ids the caller sees in the active workspace (449): for the row policies, and for a route that names people with the service role.';

-- The caller's own team, the teams of a leader they see, and, for
-- somebody who sees everyone, those nobody leads. A team is often named
-- after its leader.
CREATE OR REPLACE FUNCTION public.visible_team_ids()
RETURNS uuid[]
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_ws   uuid := public.current_account_id();
  v_seen uuid[];
BEGIN
  IF v_ws IS NULL THEN
    RETURN '{}';
  END IF;
  v_seen := private.people_visible_to(v_ws, auth.uid());
  RETURN ARRAY(
    SELECT t.id
      FROM public.teams t
     WHERE t.account_id = v_ws
       AND (t.leader_user_id = ANY (v_seen)
            OR EXISTS (SELECT 1 FROM public.team_members m
                        WHERE m.team_id = t.id AND m.account_id = v_ws AND m.user_id = auth.uid())
            OR (t.leader_user_id IS NULL
                AND NOT EXISTS (SELECT 1 FROM public.profiles p
                                 WHERE p.account_id = v_ws AND p.user_id <> ALL (v_seen)))));
END $$;

REVOKE ALL ON FUNCTION public.visible_team_ids() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.visible_team_ids() TO authenticated;

COMMENT ON FUNCTION public.visible_team_ids() IS
  'The teams whose name the caller sees in the active workspace (449): their own, and those of a leader they see.';

-- ---------- 2. The tables that list people ----------

-- The functions are read once per query, not per row. Signed-in people
-- only: nobody else had a row here, and anon may not call the functions.

ALTER POLICY profiles_select ON public.profiles TO authenticated
  USING (user_id = (SELECT auth.uid())
         OR (account_id = (SELECT public.current_account_id())
             AND user_id = ANY ((SELECT public.visible_people_ids())::uuid[])));

ALTER POLICY teams_select ON public.teams TO authenticated
  USING (account_id = (SELECT public.current_account_id())
         AND id = ANY ((SELECT public.visible_team_ids())::uuid[]));

ALTER POLICY team_members_select ON public.team_members TO authenticated
  USING (account_id = (SELECT public.current_account_id())
         AND user_id = ANY ((SELECT public.visible_people_ids())::uuid[]));

ALTER POLICY member_presence_select ON public.member_presence TO authenticated
  USING (account_id = (SELECT public.current_account_id())
         AND user_id = ANY ((SELECT public.visible_people_ids())::uuid[]));

-- An extension nobody holds names nobody.
ALTER POLICY pbx_extensions_select ON public.pbx_extensions TO authenticated
  USING (account_id = (SELECT public.current_account_id())
         AND (user_id IS NULL OR user_id = ANY ((SELECT public.visible_people_ids())::uuid[])));

ALTER POLICY pbx_presence_select ON public.pbx_presence TO authenticated
  USING (account_id = (SELECT public.current_account_id())
         AND (user_id IS NULL OR user_id = ANY ((SELECT public.visible_people_ids())::uuid[])));

-- A company number is everybody's to know, somebody's own number theirs
-- and their leader's, and whoever else sees them.
ALTER POLICY whatsapp_config_select ON public.whatsapp_config TO authenticated
  USING (account_id = (SELECT public.current_account_id())
         AND (NOT is_personal OR user_id = ANY ((SELECT public.visible_people_ids())::uuid[])));

ALTER POLICY assignment_chat_limits_select ON public.assignment_chat_limits TO authenticated
  USING (account_id = (SELECT public.current_account_id())
         AND user_id = ANY ((SELECT public.visible_people_ids())::uuid[]));

-- ---------- 3. Team chat ----------

-- Whether somebody wrote in a channel, without reading the channel.
CREATE INDEX IF NOT EXISTS internal_messages_channel_author_idx
  ON public.internal_messages (channel_id, author_id);

-- The return type changes, so the function is dropped and created in one
-- statement: no reader finds it missing.
DO $do$
BEGIN
  DROP FUNCTION IF EXISTS public.chat_people(uuid);
  EXECUTE $fn$
-- Whose names the chat shows. Staff: the people they see (`listed`, the
-- only ones a picker offers), and by name alone whoever is with them in a
-- private channel, a deal room or a direct message, or wrote in a team
-- channel they read. A guest: the people of the channels they belong to.
CREATE FUNCTION public.chat_people(p_ws uuid)
RETURNS TABLE (user_id uuid, full_name text, avatar_url text, role text, bank_code text,
               presence_status text, last_seen_at timestamptz, deactivated boolean, listed boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $body$
#variable_conflict use_column
DECLARE
  v_me    uuid := auth.uid();
  v_role  text := public.chat_ws_role(p_ws);
  v_seen  uuid[] := '{}';
  v_rooms uuid[] := '{}';  -- private channels, deal rooms and DMs I am in
  v_open  uuid[] := '{}';  -- team channels I read
BEGIN
  IF v_role IS NULL THEN
    RETURN;
  END IF;
  IF v_role = 'bank_guest' THEN
    -- 312: not through a deal room whose access has ended.
    v_rooms := ARRAY(
      SELECT c.id FROM public.chat_channel_members mine
        JOIN public.chat_channels c ON c.id = mine.channel_id AND c.account_id = p_ws
       WHERE mine.user_id = v_me
         AND (c.kind <> 'deal_room' OR public.deal_room_open_to_guest(c.id, v_me)));
  ELSE
    v_seen := private.people_visible_to(p_ws, v_me);
    IF EXISTS (SELECT 1 FROM public.profiles p WHERE p.account_id = p_ws AND p.user_id <> ALL (v_seen)) THEN
      v_rooms := ARRAY(
        SELECT c.id FROM public.chat_channel_members mine
          JOIN public.chat_channels c ON c.id = mine.channel_id AND c.account_id = p_ws AND c.kind <> 'team'
         WHERE mine.user_id = v_me AND public.chat_user_can_read_channel(c.id, v_me, true));
      v_open := ARRAY(
        SELECT c.id FROM public.chat_channels c
         WHERE c.account_id = p_ws AND c.kind = 'team' AND public.chat_user_can_read_channel(c.id, v_me, true));
    END IF;
  END IF;
  RETURN QUERY
  SELECT p.user_id, p.full_name, p.avatar_url, p.account_role::text, p.bank_code,
         CASE WHEN k.seen OR k.beside THEN mp.status END,
         CASE WHEN k.seen OR k.beside THEN mp.last_seen_at END,
         p.deactivated_at IS NOT NULL,
         k.seen OR v_role = 'bank_guest'
    FROM public.profiles p
   CROSS JOIN LATERAL (
     SELECT p.user_id = ANY (v_seen) AS seen,
            EXISTS (SELECT 1 FROM public.chat_channel_members m
                     WHERE m.user_id = p.user_id AND m.channel_id = ANY (v_rooms)) AS beside) k
    LEFT JOIN public.member_presence mp ON mp.user_id = p.user_id AND mp.account_id = p.account_id
   WHERE p.account_id = p_ws
     AND (k.seen OR k.beside
          OR EXISTS (SELECT 1 FROM public.internal_messages m
                      WHERE m.channel_id = ANY (v_open) AND m.author_id = p.user_id))
   ORDER BY p.full_name, p.user_id;
END $body$
  $fn$;
  -- 087's grants: the browser's signed-in user only.
  REVOKE ALL ON FUNCTION public.chat_people(uuid) FROM PUBLIC, anon, authenticated, service_role;
  GRANT EXECUTE ON FUNCTION public.chat_people(uuid) TO authenticated;
END $do$;

-- The pickers offer only people the caller sees; this is for a request
-- that names somebody else.
CREATE OR REPLACE FUNCTION private.chat_assert_sees(p_fn text, p_ws uuid, p_users uuid[])
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_seen uuid[] := private.people_visible_to(p_ws, auth.uid());
BEGIN
  IF EXISTS (SELECT 1 FROM unnest(coalesce(p_users, '{}')) u WHERE u <> ALL (v_seen)) THEN
    RAISE EXCEPTION '%: only people you can see can be added', p_fn USING ERRCODE = '42501', HINT = 'not_visible';
  END IF;
END $$;

REVOKE ALL ON FUNCTION private.chat_assert_sees(text, uuid, uuid[]) FROM PUBLIC, anon, authenticated, service_role;

-- p_posting: 'everyone', or 'admins' (the channel's admins and the
-- workspace's) for posts, thread replies and @channel alike.
CREATE OR REPLACE FUNCTION public.chat_create_channel(
  p_ws uuid, p_kind text, p_name text, p_topic text, p_member_ids uuid[], p_posting text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid  uuid := auth.uid();
  v_role text := public.chat_ws_role(p_ws);
  v_id   uuid;
  v_bad  uuid;
BEGIN
  IF v_uid IS NULL OR v_role IS NULL THEN
    RAISE EXCEPTION 'chat_create_channel: not a member of this workspace' USING ERRCODE = '42501';
  END IF;
  IF v_role = 'bank_guest' THEN
    RAISE EXCEPTION 'chat_create_channel: bank guests cannot create channels' USING ERRCODE = '42501';
  END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('team','private') THEN
    RAISE EXCEPTION 'chat_create_channel: kind must be team or private (deal rooms are opened from a deal)'
      USING ERRCODE = '22023';
  END IF;
  IF p_posting IS NULL OR p_posting NOT IN ('everyone','admins') THEN
    RAISE EXCEPTION 'chat_create_channel: posting is everyone or admins' USING ERRCODE = '22023';
  END IF;
  IF NOT (SELECT a.internal_chat_enabled FROM public.accounts a WHERE a.id = p_ws) THEN
    RAISE EXCEPTION 'chat_create_channel: internal chat is disabled for this workspace' USING ERRCODE = 'CH001';
  END IF;
  -- 157: the role matrix.
  PERFORM public.chat_assert_permission(p_ws,
    CASE p_kind WHEN 'team' THEN 'create_team_channel' ELSE 'create_private_channel' END);
  SELECT m INTO v_bad FROM unnest(coalesce(p_member_ids, '{}')) m
   WHERE public.chat_user_role(p_ws, m) IS NULL LIMIT 1;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'chat_create_channel: % is not an active member of this workspace', v_bad USING ERRCODE = '42501';
  END IF;
  -- bank guests: private channels only, added by owner/admin/supervisor only
  IF EXISTS (SELECT 1 FROM unnest(coalesce(p_member_ids, '{}')) m WHERE public.chat_user_role(p_ws, m) = 'bank_guest')
     AND (p_kind <> 'private' OR v_role NOT IN ('owner','admin','supervisor')) THEN
    RAISE EXCEPTION 'chat_create_channel: bank guests can only be added to private channels by owner/admin/supervisor'
      USING ERRCODE = '42501';
  END IF;

  PERFORM private.chat_assert_sees('chat_create_channel', p_ws, p_member_ids);  -- 449

  INSERT INTO public.chat_channels (account_id, kind, name, topic, created_by, posting, thread_replies, mention_everyone)
  VALUES (p_ws, p_kind, btrim(p_name), p_topic, v_uid, p_posting, p_posting, p_posting)
  RETURNING id INTO v_id;
  INSERT INTO public.chat_channel_members (channel_id, user_id, role) VALUES (v_id, v_uid, 'admin');
  INSERT INTO public.chat_channel_members (channel_id, user_id, role)
  SELECT DISTINCT v_id, m, CASE public.chat_user_role(p_ws, m) WHEN 'bank_guest' THEN 'guest' ELSE 'member' END
    FROM unnest(coalesce(p_member_ids, '{}')) m
   WHERE m <> v_uid
  ON CONFLICT DO NOTHING;
  RETURN v_id;
END
$$;

REVOKE ALL ON FUNCTION public.chat_create_channel(uuid, text, text, text, uuid[], text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.chat_create_channel(uuid, text, text, text, uuid[], text) TO authenticated;

-- A browser tab that still runs the build before 449.
CREATE OR REPLACE FUNCTION public.chat_create_channel(
  p_ws uuid, p_kind text, p_name text, p_topic text DEFAULT NULL, p_member_ids uuid[] DEFAULT '{}')
RETURNS uuid
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT public.chat_create_channel(p_ws, p_kind, p_name, p_topic, p_member_ids, 'everyone')
$$;

CREATE OR REPLACE FUNCTION public.chat_add_members(p_channel uuid, p_user_ids uuid[])
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid   uuid := auth.uid();
  v_ch    public.chat_channels;
  v_role  text;
  v_users uuid[];
  v_added uuid[];
  v_guest boolean;
  v_my_cm text;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'chat_add_members: no authenticated user' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_ch FROM public.chat_channels WHERE id = p_channel;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'chat_add_members: channel not found' USING ERRCODE = 'P0002';
  END IF;
  v_role := public.chat_ws_role(v_ch.account_id);
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'chat_add_members: not a member of this workspace' USING ERRCODE = '42501';
  END IF;
  IF v_ch.kind = 'dm' THEN
    RAISE EXCEPTION 'chat_add_members: members cannot be added to a DM (open a new DM instead)' USING ERRCODE = '22023';
  END IF;
  IF v_ch.kind = 'deal_room' THEN
    RAISE EXCEPTION 'chat_add_members: deal room members are managed from the deal' USING ERRCODE = '22023';
  END IF;
  IF NOT (SELECT a.internal_chat_enabled FROM public.accounts a WHERE a.id = v_ch.account_id) THEN
    RAISE EXCEPTION 'chat_add_members: internal chat is disabled for this workspace' USING ERRCODE = 'CH001';
  END IF;
  IF v_ch.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'chat_add_members: channel is archived' USING ERRCODE = '42501';
  END IF;
  IF v_role = 'bank_guest' THEN
    RAISE EXCEPTION 'chat_add_members: bank guests cannot add members' USING ERRCODE = '42501';
  END IF;
  PERFORM public.chat_assert_permission(v_ch.account_id, 'add_members');  -- 157

  SELECT array_agg(DISTINCT u ORDER BY u) INTO v_users FROM unnest(coalesce(p_user_ids, '{}')) u WHERE u IS NOT NULL;
  IF v_users IS NULL THEN
    RAISE EXCEPTION 'chat_add_members: no users given' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(v_users) u WHERE public.chat_user_role(v_ch.account_id, u) IS NULL) THEN
    RAISE EXCEPTION 'chat_add_members: every user must be an active member of this workspace' USING ERRCODE = '42501';
  END IF;
  -- 449: whom the caller sees; somebody already in the channel is no news.
  PERFORM private.chat_assert_sees('chat_add_members', v_ch.account_id, ARRAY(
    SELECT u FROM unnest(v_users) u
     WHERE NOT EXISTS (SELECT 1 FROM public.chat_channel_members cm
                        WHERE cm.channel_id = p_channel AND cm.user_id = u)));
  v_guest := EXISTS (SELECT 1 FROM unnest(v_users) u WHERE public.chat_user_role(v_ch.account_id, u) = 'bank_guest');

  IF v_ch.kind = 'team' THEN
    IF v_guest THEN
      RAISE EXCEPTION 'chat_add_members: bank guests cannot be added to team channels' USING ERRCODE = '42501';
    END IF;
  ELSE
    SELECT cm.role INTO v_my_cm FROM public.chat_channel_members cm WHERE cm.channel_id = p_channel AND cm.user_id = v_uid;
    IF v_my_cm IS NULL THEN
      RAISE EXCEPTION 'chat_add_members: only members of a private channel can add to it (owner/admin: use chat_admin_read_private to read it)'
        USING ERRCODE = '42501';
    END IF;
    IF v_my_cm <> 'admin' THEN
      RAISE EXCEPTION 'chat_add_members: only channel admins can add members to a private channel' USING ERRCODE = '42501';
    END IF;
    IF v_guest AND v_role NOT IN ('owner','admin','supervisor') THEN
      RAISE EXCEPTION 'chat_add_members: only owner/admin/supervisor can add bank guests' USING ERRCODE = '42501';
    END IF;
  END IF;

  WITH ins AS (
    INSERT INTO public.chat_channel_members (channel_id, user_id, role)
    SELECT p_channel, u, CASE public.chat_user_role(v_ch.account_id, u) WHEN 'bank_guest' THEN 'guest' ELSE 'member' END
      FROM unnest(v_users) u
    ON CONFLICT DO NOTHING
    RETURNING user_id)
  SELECT coalesce(array_agg(user_id ORDER BY user_id), '{}') INTO v_added FROM ins;

  INSERT INTO public.chat_audit_log (account_id, actor_id, action, channel_id, detail)
  VALUES (v_ch.account_id, v_uid, 'add_members', p_channel,
          jsonb_build_object('user_ids', to_jsonb(v_added), 'requested', cardinality(v_users)));
  RETURN cardinality(v_added);
END
$$;

CREATE OR REPLACE FUNCTION public.deal_room_add_staff(p_room uuid, p_user_ids uuid[])
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_r   public.deal_rooms;
  v_u   uuid;
  v_k   integer;
  v_n   integer := 0;
BEGIN
  SELECT * INTO v_r FROM public.deal_rooms WHERE id = p_room;
  IF v_uid IS NULL OR NOT FOUND OR NOT public.deal_room_can_manage(p_room) THEN
    RAISE EXCEPTION 'deal rooms: only a manager of this room can add people' USING ERRCODE = '42501';
  END IF;
  -- Closing or closed: nobody new reads it (supervisors still see every
  -- room). Suspended is WhatsApp's pause: Team notes still work then.
  IF v_r.status IN ('closing','closed') THEN
    RAISE EXCEPTION 'deal rooms: the room is closed' USING ERRCODE = '22023';
  END IF;
  FOREACH v_u IN ARRAY coalesce(p_user_ids, '{}'::uuid[]) LOOP
    IF v_u IS NULL OR NOT public.deal_room_is_staff(v_r.account_id, v_u) THEN
      RAISE EXCEPTION 'deal rooms: % is not staff of this workspace', v_u USING ERRCODE = '22023';
    END IF;
  END LOOP;
  PERFORM private.chat_assert_sees('deal rooms', v_r.account_id, ARRAY(  -- 449
    SELECT u FROM unnest(p_user_ids) u
     WHERE NOT EXISTS (SELECT 1 FROM public.chat_channel_members cm
                        WHERE cm.channel_id = v_r.channel_id AND cm.user_id = u)));
  FOREACH v_u IN ARRAY coalesce(p_user_ids, '{}'::uuid[]) LOOP
    INSERT INTO public.chat_channel_members (channel_id, user_id, role)
    VALUES (v_r.channel_id, v_u, 'member') ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS v_k = ROW_COUNT;
    v_n := v_n + v_k;
  END LOOP;
  IF v_n > 0 THEN
    INSERT INTO public.deal_room_audit (room_id, account_id, actor_id, action, detail)
    VALUES (v_r.id, v_r.account_id, v_uid, 'staff_added', jsonb_build_object('user_ids', to_jsonb(p_user_ids)));
  END IF;
  RETURN v_n;
END $$;

CREATE OR REPLACE FUNCTION public.chat_shared_cards(p_message_ids uuid[])
RETURNS TABLE(message_id uuid, conversation_id uuid, snapshot jsonb, can_open boolean, chat_tag jsonb, status text, last_message_at timestamp with time zone)
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT s.message_id,
         CASE WHEN v.ok THEN s.conversation_id END,
         -- 449: the copy holds the owner's name, not their id. Whoever sees
         -- everybody reads it as it is, also after the owner was renamed.
         CASE WHEN v.ok THEN s.snapshot || CASE
           WHEN s.snapshot->>'owner' IS NULL OR NOT EXISTS (
                  SELECT 1 FROM public.profiles h
                   WHERE h.account_id = m.account_id
                     AND h.user_id <> ALL ((SELECT public.visible_people_ids())::uuid[]))
             OR EXISTS (
                  SELECT 1 FROM public.profiles o
                   WHERE o.account_id = m.account_id AND o.full_name = s.snapshot->>'owner'
                     AND o.user_id = ANY ((SELECT public.visible_people_ids())::uuid[]))
             THEN '{}'::jsonb
           ELSE '{"owner": null}'::jsonb END END,
         v.ok,
         CASE WHEN v.ok AND t.id IS NOT NULL THEN jsonb_build_object('name', t.name, 'color', t.color) END,
         CASE WHEN v.ok THEN cv.status END,
         CASE WHEN v.ok THEN cv.last_message_at END
    FROM public.shared_conversations s
    JOIN public.internal_messages m ON m.id = s.message_id
    CROSS JOIN LATERAL (SELECT public.chat_can_view_conversation(s.conversation_id) AS ok) v
    LEFT JOIN public.conversations cv ON cv.id = s.conversation_id
    LEFT JOIN public.chat_tags t ON t.id = cv.chat_tag_id
   WHERE s.message_id = ANY (coalesce(p_message_ids, '{}'))
     AND public.chat_user_can_read_channel(m.channel_id, auth.uid(), true)
   ORDER BY m.created_at, s.message_id
$$;

CREATE OR REPLACE FUNCTION public.chat_shared_call_cards(p_message_ids uuid[])
RETURNS TABLE(message_id uuid, can_open boolean, erased boolean, call_id uuid, direction text, status text, started_at timestamp with time zone, talk_seconds integer, outcome text, notes text, agent_name text, contact_id uuid, contact_name text, phone text)
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT s.message_id,
         v.ok,
         v.ok AND c.erased_at IS NOT NULL,
         CASE WHEN v.ok THEN s.call_id END,
         CASE WHEN x.show THEN c.direction END,
         CASE WHEN x.show THEN c.status END,
         CASE WHEN x.show THEN c.started_at END,
         CASE WHEN x.show THEN c.talk_seconds END,
         CASE WHEN x.show THEN c.disposition END,
         CASE WHEN x.show THEN left(c.notes, 280) END,
         CASE WHEN x.show AND c.user_id = ANY ((SELECT public.visible_people_ids())::uuid[]) THEN p.full_name END,  -- 449
         CASE WHEN cv.see THEN ct.id END,
         CASE WHEN cv.see THEN ct.name END,
         CASE WHEN x.show THEN public.chat_mask_phone(c.remote_number) END
    FROM public.shared_calls s
    JOIN public.internal_messages m ON m.id = s.message_id
    JOIN public.calls c ON c.id = s.call_id
    CROSS JOIN LATERAL (SELECT public.pbx_can_view_call(c) AS ok) v
    CROSS JOIN LATERAL (SELECT v.ok AND c.erased_at IS NULL AS show) x
    LEFT JOIN public.contacts ct ON ct.id = c.contact_id AND ct.account_id = c.account_id
    LEFT JOIN public.profiles p ON p.user_id = c.user_id AND p.account_id = c.account_id
    CROSS JOIN LATERAL (SELECT x.show AND ct.id IS NOT NULL
                          AND public.can_view_contact(ct.account_id, ct.id, ct.user_id) AS see) cv
   WHERE s.message_id = ANY (coalesce(p_message_ids, '{}'))
     AND auth.uid() IS NOT NULL
     AND public.chat_user_can_read_channel(m.channel_id, auth.uid(), true)
   ORDER BY m.created_at, s.message_id
$$;

-- ---------- 4. The other lists of people ----------

CREATE OR REPLACE FUNCTION public.assignment_member_loads()
RETURNS TABLE(user_id uuid, open_count integer, chat_limit integer)
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  WITH acct AS (
    SELECT public.current_account_id() AS id
  ), cfg AS (
    SELECT coalesce(s.limits_enabled, false) AS limits_on,
           coalesce(s.default_chat_limit, 30) AS default_limit
      FROM acct
      LEFT JOIN public.assignment_settings s ON s.account_id = acct.id
  ), loads AS (
    SELECT c.assigned_agent_id AS uid, count(*)::integer AS n
      FROM public.conversations c, acct
     WHERE c.account_id = acct.id
       AND c.assigned_agent_id IS NOT NULL
       AND c.status <> 'closed'
       AND c.personal_owner_id IS NULL
     GROUP BY c.assigned_agent_id
  )
  SELECT p.user_id,
         coalesce(l.n, 0),
         CASE WHEN cfg.limits_on THEN coalesce(cl.max_open, cfg.default_limit) END
    FROM acct
    CROSS JOIN cfg
    JOIN public.profiles p
      ON p.account_id = acct.id
     AND p.deactivated_at IS NULL
     AND p.account_role::text <> 'bank_guest'
    LEFT JOIN loads l ON l.uid = p.user_id
    LEFT JOIN public.assignment_chat_limits cl
      ON cl.account_id = acct.id AND cl.user_id = p.user_id
   WHERE acct.id IS NOT NULL
     AND auth.uid() IS NOT NULL
     AND p.user_id = ANY ((SELECT public.visible_people_ids())::uuid[])  -- 449
   ORDER BY p.user_id;
$$;

CREATE OR REPLACE FUNCTION public.conversation_note_mention_candidates(p_conversation_id uuid)
RETURNS TABLE(user_id uuid, full_name text)
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT p.user_id, p.full_name
    FROM public.conversations c
    JOIN public.profiles p
      ON p.account_id = c.account_id
     AND p.deactivated_at IS NULL
     AND p.account_role <> 'bank_guest'
   WHERE c.id = p_conversation_id
     AND auth.uid() IS NOT NULL
     AND c.account_id = public.current_account_id()
     AND public.is_account_member(c.account_id, 'agent')
     AND (public.current_role_rank() >= 4
          OR public.conversation_note_user_can_see(auth.uid(), c.id)
          OR public.coordinator_share_grants(c.id))
     AND p.user_id <> auth.uid()
     AND p.user_id = ANY ((SELECT public.visible_people_ids())::uuid[])  -- 449
     AND public.conversation_note_user_can_see(p.user_id, c.id)
   ORDER BY lower(p.full_name), p.user_id
$$;

-- Inside a call everybody has a name: whoever took a seat in the meeting,
-- and its host, for somebody who sits in it now.
CREATE OR REPLACE FUNCTION public.meeting_people(p_meeting uuid)
RETURNS TABLE(user_id uuid, full_name text, avatar_url text)
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT p.user_id, p.full_name, p.avatar_url
    FROM public.meetings m
    JOIN public.profiles p ON p.account_id = m.account_id
   WHERE m.id = p_meeting
     AND public.meeting_can_view(m.id)
     AND EXISTS (SELECT 1 FROM public.meeting_participants me
                  WHERE me.meeting_id = m.id AND me.user_id = auth.uid() AND me.left_at IS NULL)
     AND (p.user_id = m.host_user_id
          OR EXISTS (SELECT 1 FROM public.meeting_participants s
                      WHERE s.meeting_id = m.id AND s.user_id = p.user_id))
$$;
REVOKE ALL ON FUNCTION public.meeting_people(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.meeting_people(uuid) TO authenticated;
COMMENT ON FUNCTION public.meeting_people(uuid) IS
  'The names and pictures of a call''s people (everybody who took a seat, and the host), for somebody sitting in it now, whoever the rules say they see. Migration 449; docs/agents/meetings.md.';

-- Who gets the follow-up of a customer somebody can see: the customer's
-- owner while they can hold one, whoever sees them, else the caller.
CREATE OR REPLACE FUNCTION public.recycle_task_holder(p_contact uuid)
RETURNS uuid
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT coalesce(
    (SELECT p.user_id
       FROM public.contacts c
       JOIN public.profiles p ON p.user_id = c.user_id AND p.account_id = c.account_id
      WHERE c.id = p_contact
        AND c.account_id = public.current_account_id()
        AND public.can_view_contact(c.account_id, c.id, c.user_id)
        AND p.deactivated_at IS NULL
        AND p.account_role IN ('owner', 'admin', 'team_leader', 'agent')),
    auth.uid())
$$;
REVOKE ALL ON FUNCTION public.recycle_task_holder(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.recycle_task_holder(uuid) TO authenticated;
COMMENT ON FUNCTION public.recycle_task_holder(uuid) IS
  'Who gets the recycling task of a customer the caller sees (449): its owner while they are live staff, else the caller.';

CREATE OR REPLACE FUNCTION public.recycle_create_tasks(
  p_contact_ids uuid[],
  p_due_at      timestamptz DEFAULT NULL,
  p_days        integer     DEFAULT NULL
) RETURNS TABLE (created integer, already_filed integer, not_eligible integer)
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_acct   uuid := public.current_account_id();
  v_uid    uuid := auth.uid();
  v_ids    uuid[] := coalesce(p_contact_ids, '{}');
  r        record;
  v_n      integer;
  v_made   integer := 0;
  v_dup    integer := 0;
  v_seen   integer := 0;
BEGIN
  IF v_acct IS NULL OR v_uid IS NULL OR coalesce(public.current_role_rank(), 0) < 3 THEN
    RAISE EXCEPTION 'Only a team leader or above can file recycling tasks' USING ERRCODE = '42501';
  END IF;
  IF cardinality(v_ids) > 1000 THEN
    RAISE EXCEPTION 'at most 1000 contacts at a time' USING ERRCODE = '22023';
  END IF;

  FOR r IN
    SELECT * FROM public.recycle_candidates(p_days, 1000, 0, NULL, v_ids)
  LOOP
    v_seen := v_seen + 1;
    INSERT INTO public.tasks (account_id, kind, title, contact_id, conversation_id, assigned_to,
                              due_at, source, source_ref, created_by, meta)
    VALUES (v_acct, 'follow_up',
            left('Follow up: ' || coalesce(nullif(btrim(r.name), ''), r.phone, 'customer')
                 || ' (declined ' || to_char(r.ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') || ')', 300),
            r.contact_id, r.conversation_id, public.recycle_task_holder(r.contact_id), p_due_at, 'chat',  -- 449
            'recycle:' || r.contact_id::text || ':' || to_char(r.ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD'),
            v_uid, jsonb_build_object('recycle', true))
    ON CONFLICT (account_id, source, source_ref) DO NOTHING;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    IF v_n > 0 THEN v_made := v_made + 1; ELSE v_dup := v_dup + 1; END IF;
  END LOOP;

  created := v_made;
  already_filed := v_dup;
  not_eligible := greatest(cardinality(v_ids) - v_seen, 0);
  RETURN NEXT;
END
$$;

-- The tag report counts every agent's chats and names those the reader
-- sees; the screen calls the others a colleague.
CREATE OR REPLACE FUNCTION public.chat_tag_report(
  p_from timestamptz,
  p_to   timestamptz,
  p_tz   text DEFAULT 'UTC'
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_account uuid := public.current_account_id();
  v_tz      text := coalesce(nullif(p_tz, ''), 'UTC');
  v_since   timestamptz := public.chat_tag_history_since();
  v_seen    uuid[] := public.visible_people_ids();  -- 449
BEGIN
  IF v_account IS NULL OR NOT public.report_can_open('chat_tags') THEN
    RAISE EXCEPTION 'You do not have access to the chat tag report'
      USING ERRCODE = '42501', HINT = 'NOT_ALLOWED';
  END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_to <= p_from
     OR p_to - p_from > interval '400 days' THEN
    RAISE EXCEPTION 'The period is not valid'
      USING ERRCODE = '22023', HINT = 'BAD_RANGE';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = v_tz) THEN
    v_tz := 'UTC';
  END IF;

  RETURN (
    WITH chats AS (
      SELECT c.id, c.chat_tag_id, c.chat_sub_tag_id, c.assigned_agent_id,
             c.channel_id, coalesce(ct.lead_source, 'none') AS lead_source
        FROM public.conversations c
        JOIN public.contacts ct ON ct.id = c.contact_id
       WHERE c.account_id = v_account
         AND c.personal_owner_id IS NULL
         AND c.chat_tag_id IS NOT NULL
    ),
    moves AS (
      SELECT h.id, h.conversation_id, h.from_tag_id, h.to_tag_id,
             h.to_sub_tag_id, h.changed_at
        FROM public.chat_tag_history h
        JOIN public.conversations c ON c.id = h.conversation_id
       WHERE h.account_id = v_account
         AND c.account_id = v_account
         AND c.personal_owner_id IS NULL
         AND h.changed_at >= p_from
         AND h.changed_at <  p_to
         AND h.to_tag_id IS NOT NULL
    ),
    -- An arrival is a change of MAIN tag (a sub-tag-only move within the
    -- same main tag is not one). Each chat counts once per main tag,
    -- under the sub-tag it held at its last change at that tag in the
    -- period, so the sub-tag rows of a tag add up to its arrivals.
    -- One sort over the moves, not a lookup per move: the log only grows,
    -- and a per-row lookup took 7.3 s at 10,000 moves.
    placed AS (
      SELECT m.conversation_id, m.from_tag_id, m.to_tag_id,
             first_value(m.to_sub_tag_id) OVER (
               PARTITION BY m.conversation_id, m.to_tag_id
               ORDER BY m.changed_at DESC, m.id DESC) AS last_sub_tag_id
        FROM moves m
    ),
    arrived AS (
      SELECT DISTINCT ON (p.conversation_id, p.to_tag_id)
             p.conversation_id, p.to_tag_id,
             p.last_sub_tag_id AS to_sub_tag_id
        FROM placed p
       WHERE p.from_tag_id IS DISTINCT FROM p.to_tag_id
       ORDER BY p.conversation_id, p.to_tag_id
    )
    SELECT jsonb_build_object(
      'history_since', v_since,
      'tags', coalesce((
        SELECT jsonb_agg(jsonb_build_object(
                 'id', t.id, 'parent_id', t.parent_id, 'name', t.name,
                 'color', t.color, 'sub_tag_title', t.sub_tag_title,
                 'position', t.position)
               ORDER BY t.parent_id NULLS FIRST, t.position, t.name)
          FROM public.chat_tags t WHERE t.account_id = v_account), '[]'::jsonb),
      'current', coalesce((
        SELECT jsonb_agg(jsonb_build_object('tag_id', s.chat_tag_id,
                 'sub_tag_id', s.chat_sub_tag_id, 'chats', s.n)
               ORDER BY s.n DESC)
          FROM (SELECT chat_tag_id, chat_sub_tag_id, count(*) n
                  FROM chats GROUP BY 1, 2) s), '[]'::jsonb),
      'by_agent', coalesce((
        SELECT jsonb_agg(jsonb_build_object('tag_id', s.chat_tag_id,
                 'key', s.agent, 'name', s.name, 'chats', s.n) ORDER BY s.n DESC)
          FROM (SELECT ch.chat_tag_id, ch.assigned_agent_id AS agent,
                       (SELECT pr.full_name FROM public.profiles pr
                         WHERE pr.user_id = ch.assigned_agent_id
                           AND pr.account_id = v_account
                           AND pr.user_id = ANY (v_seen)) AS name,  -- 449
                       count(*) n
                  FROM chats ch GROUP BY 1, 2) s), '[]'::jsonb),
      'by_number', coalesce((
        SELECT jsonb_agg(jsonb_build_object('tag_id', s.chat_tag_id,
                 'key', s.channel, 'name', s.name, 'chats', s.n) ORDER BY s.n DESC)
          FROM (SELECT ch.chat_tag_id, ch.channel_id AS channel,
                       (SELECT coalesce(nullif(btrim(w.label), ''),
                                       'Unnamed number' || coalesce(
                                         ' ending ' || nullif(right(regexp_replace(coalesce(w.waba_id, ''), '\D', '', 'g'), 2), ''),
                                         ''))
                          FROM public.whatsapp_config w
                         WHERE w.id = ch.channel_id AND w.account_id = v_account) AS name,
                       count(*) n
                  FROM chats ch GROUP BY 1, 2) s), '[]'::jsonb),
      'by_source', coalesce((
        SELECT jsonb_agg(jsonb_build_object('tag_id', s.chat_tag_id,
                 'key', s.lead_source, 'chats', s.n) ORDER BY s.n DESC)
          FROM (SELECT chat_tag_id, lead_source, count(*) n
                  FROM chats GROUP BY 1, 2) s), '[]'::jsonb),
      'arrivals', coalesce((
        -- Chats that arrived at each main tag in the period, once per
        -- chat however often it came back (see `arrived`).
        SELECT jsonb_agg(jsonb_build_object('tag_id', s.to_tag_id,
                 'sub_tag_id', s.to_sub_tag_id, 'chats', s.n) ORDER BY s.n DESC)
          FROM (SELECT to_tag_id, to_sub_tag_id, count(*) n
                  FROM arrived GROUP BY 1, 2) s), '[]'::jsonb),
      'arrivals_daily', coalesce((
        SELECT jsonb_agg(jsonb_build_object('day', s.day, 'tag_id', s.to_tag_id,
                 'chats', s.n) ORDER BY s.day)
          FROM (SELECT to_char((changed_at AT TIME ZONE v_tz)::date, 'YYYY-MM-DD') AS day,
                       to_tag_id, count(DISTINCT conversation_id) n
                  FROM moves
                 WHERE from_tag_id IS DISTINCT FROM to_tag_id
                 GROUP BY 1, 2) s), '[]'::jsonb)
    )
  );
END;
$$;

-- ---------- 5. A new workspace ----------

CREATE OR REPLACE FUNCTION public.create_workspace(p_name text, p_short_name text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_uid UUID := auth.uid();
  v_role account_role_enum;
  v_deactivated TIMESTAMPTZ;
  v_full TEXT;
  v_email TEXT;
  v_avatar TEXT;
  v_name TEXT := btrim(p_name);
  v_short TEXT := btrim(p_short_name);
  v_id UUID;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Unauthorized' USING ERRCODE = '42501';
  END IF;
  SELECT account_role, deactivated_at, full_name, email, avatar_url
    INTO v_role, v_deactivated, v_full, v_email, v_avatar
    FROM profiles WHERE user_id = v_uid AND is_active;
  IF NOT FOUND OR v_deactivated IS NOT NULL OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'Creating a workspace requires the admin role or higher'
      USING ERRCODE = '42501';
  END IF;
  IF v_name IS NULL OR char_length(v_name) NOT BETWEEN 1 AND 80 THEN
    RAISE EXCEPTION 'Workspace name must be 1 to 80 characters' USING ERRCODE = '22023';
  END IF;
  IF v_short IS NULL OR v_short !~ '^[A-Za-z0-9]{1,4}$' THEN
    RAISE EXCEPTION 'Short name must be 1 to 4 letters or digits' USING ERRCODE = '22023';
  END IF;

  INSERT INTO accounts (name, short_name, owner_user_id)
  VALUES (v_name, v_short, v_uid) RETURNING id INTO v_id;
  INSERT INTO profiles (user_id, full_name, email, avatar_url, account_id, account_role, is_active)
  VALUES (v_uid, v_full, v_email, v_avatar, v_id, 'owner', false);
  PERFORM private.start_people_rules(v_id);  -- 449
  RETURN v_id;
END;
$$;

-- ---------- 6. The notes of missed-call tasks ----------

-- Only the text changes, so updated_at must not: 085's guard stamps it.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.tasks t
              WHERE t.source = 'pbx' AND t.kind = 'missed_call' AND t.meta->>'spoke_user_id' IS NOT NULL
                AND t.note ~ '^Spoke at [0-9]{2}:[0-9]{2} [(]') THEN
    ALTER TABLE public.tasks DISABLE TRIGGER tasks_guard;
    UPDATE public.tasks t
       SET note = regexp_replace(t.note, '^(Spoke at [0-9]{2}:[0-9]{2}) [(][^\n]*[)]', '\1')
     WHERE t.source = 'pbx' AND t.kind = 'missed_call' AND t.meta->>'spoke_user_id' IS NOT NULL
       AND t.note ~ '^Spoke at [0-9]{2}:[0-9]{2} [(]';
    ALTER TABLE public.tasks ENABLE TRIGGER tasks_guard;
  END IF;
END $$;

RESET lock_timeout;
