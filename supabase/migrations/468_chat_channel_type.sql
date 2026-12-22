-- ============================================================
-- 468_chat_channel_type.sql — an owner or admin changes a channel's type:
-- an announcement channel (kind `team`) becomes private, or the other way.
--
-- The type was fixed when the channel was made (087), so one made as the
-- wrong type could only be deleted, messages included, and made again.
--
-- chat_set_channel_kind(p_channel, p_kind, p_member_ids, p_posting, p_leaving_ids):
--
--   * Who: a live workspace owner or admin who may manage the channel
--     (091's chat_assert_can_manage_channel). So not a private channel they
--     are not in: opening it to all staff would get round the reason that
--     chat_admin_read_private asks for and logs. 157's matrix holds as it
--     does for a new channel of that type.
--   * To private: the people in p_member_ids stay or join and the caller
--     stays, as its admin. Everyone else loses it: their membership row and
--     their bells go, as when 091 takes a person out of a private channel.
--     The members among them are named in p_leaving_ids. One who is in
--     neither list joined after the caller read the members, and stops the
--     change: nobody loses a channel unasked.
--     159's audience goes too, which only an announcement channel has. No
--     bank guest: what was written for staff is not theirs to read. One is
--     added afterwards, on purpose.
--   * To an announcement channel: every member of staff can read all of it,
--     old messages and files included. Refused while a bank guest is in the
--     channel, who could not stay.
--   * p_posting sets 157's three posting rules together, as
--     chat_create_channel does: "only admins can message" suits an
--     announcement channel and would silence a private one.
--   * One audit row, set_channel_kind: the name, both types, who joined, who
--     was taken out, and the audience it had. Never a message.
--
-- Writing in an announcement channel joins it, and so does being added. Both
-- read the type first and insert the member after, so one of them at the
-- moment of the change would leave a member in the private channel whom
-- nobody chose: chat_assert_can_write (330) and chat_add_members (449) now
-- hold the channel row from the start. Bodies otherwise as they were.
--
-- Must be applied by a superuser or BYPASSRLS role, like 087 and 157-160.
-- Needs 449; run it again after 330 or 449. Re-runnable; no BEGIN/COMMIT. Nothing is granted to
-- service_role (verify-internal-chat-admin.sql pins that list).
-- ============================================================

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '468 must be applied by a superuser or BYPASSRLS role (the chat functions own RLS-forced tables)';
  END IF;
  IF to_regprocedure('private.chat_assert_sees(text,uuid,uuid[])') IS NULL THEN
    RAISE EXCEPTION '468 needs 449_people_visibility.sql: apply it first (nothing was changed)';
  END IF;
END $$;

-- ---------- Audit actions (172's list plus set_channel_kind) ----------

-- Replaced only where the new action is missing: a later migration's longer
-- list stays when this file is run again. 157-160 and 172 skip their own
-- recreation on this superset.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
     WHERE c.conrelid = 'public.chat_audit_log'::regclass
       AND c.conname = 'chat_audit_log_action_check'
       AND pg_get_constraintdef(c.oid) LIKE '%''set_channel_kind''%') THEN
    ALTER TABLE public.chat_audit_log DROP CONSTRAINT IF EXISTS chat_audit_log_action_check;
    ALTER TABLE public.chat_audit_log ADD CONSTRAINT chat_audit_log_action_check CHECK (action IN (
      'admin_read_private','erase_person','add_members','set_member_role',
      'update_channel','archive_channel','unarchive_channel','remove_member',
      'set_permissions','update_settings','update_policy','update_sensitive_guard',
      'set_audience','moderate_delete','restrict_member','export_channel',
      'delete_channel','set_channel_kind'));
  END IF;
END $$;

-- ---------- Writing and adding wait for it ----------

CREATE OR REPLACE FUNCTION public.chat_assert_can_write(p_channel uuid, p_autojoin boolean)
 RETURNS chat_channels
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_uid   uuid := auth.uid();
  v_ch    public.chat_channels;
  v_role  text;
  v_until timestamptz;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'chat: no authenticated user' USING ERRCODE = '42501';
  END IF;
  -- 468: waits for a change of type in progress, then sees its result.
  SELECT * INTO v_ch FROM public.chat_channels WHERE id = p_channel FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'chat: channel not found' USING ERRCODE = 'P0002';
  END IF;
  v_role := public.chat_ws_role(v_ch.account_id);
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'chat: not a member of this workspace' USING ERRCODE = '42501';
  END IF;
  IF NOT (SELECT a.internal_chat_enabled FROM public.accounts a WHERE a.id = v_ch.account_id) THEN
    RAISE EXCEPTION 'chat: internal chat is disabled for this workspace' USING ERRCODE = 'CH001';
  END IF;
  IF v_ch.archived_at IS NOT NULL THEN
    RAISE EXCEPTION 'chat: channel is archived' USING ERRCODE = '42501';
  END IF;
  IF v_role = 'bank_guest' AND v_ch.kind <> 'private' THEN
    -- guests post in private channels only (never a deal room's Team notes)
    RAISE EXCEPTION 'chat: not a member of this channel' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.chat_channel_members m
                  WHERE m.channel_id = p_channel AND m.user_id = v_uid
                    -- 330: let in as a guest, not left from a staff time
                    AND (v_role <> 'bank_guest' OR m.role = 'guest')) THEN
    IF v_ch.kind = 'team' AND v_role <> 'bank_guest' THEN
      IF p_autojoin THEN
        INSERT INTO public.chat_channel_members (channel_id, user_id, role) VALUES (p_channel, v_uid, 'member')
        ON CONFLICT DO NOTHING;
      END IF;
    ELSE
      RAISE EXCEPTION 'chat: not a member of this channel' USING ERRCODE = '42501';
    END IF;
  END IF;
  -- 143: the src/lib/chat error mapper keys on this phrase
  IF v_ch.kind = 'dm' AND NOT public.chat_dm_user_allowed(p_channel, v_uid) THEN
    RAISE EXCEPTION 'chat: direct messages between these people are turned off' USING ERRCODE = '42501';
  END IF;
  -- 160: a posting timeout (chat_restrict_member), kept apart from the
  -- membership row so leaving and re-joining does not shed it; a person
  -- since made a workspace owner / admin is not held by it. The client
  -- keys on 'restricted from posting'.
  SELECT r.until INTO v_until FROM public.chat_channel_restrictions r
   WHERE r.channel_id = p_channel AND r.user_id = v_uid;
  IF v_until IS NOT NULL AND v_until > now() AND v_role NOT IN ('owner','admin') THEN
    RAISE EXCEPTION 'chat: you are restricted from posting in this channel until %', v_until USING ERRCODE = '42501';
  END IF;
  RETURN v_ch;
END $function$;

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
  -- 468: as in chat_assert_can_write.
  SELECT * INTO v_ch FROM public.chat_channels WHERE id = p_channel FOR KEY SHARE;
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

-- ---------- The change ----------

CREATE OR REPLACE FUNCTION public.chat_set_channel_kind(
  p_channel uuid, p_kind text, p_member_ids uuid[], p_posting text, p_leaving_ids uuid[])
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_uid     uuid := auth.uid();
  v_ch      public.chat_channels;
  v_keep    uuid[];
  v_teams   uuid[] := '{}';
  v_added   uuid[] := '{}';
  v_removed uuid[] := '{}';
BEGIN
  -- Locks the channel row. An archived channel, a DM, a deal room and a
  -- private channel the caller is not in are refused here.
  v_ch := public.chat_assert_can_manage_channel('chat_set_channel_kind', p_channel, false);
  IF coalesce(public.chat_ws_role(v_ch.account_id), '') NOT IN ('owner','admin') THEN
    RAISE EXCEPTION 'chat_set_channel_kind: owner or admin role required' USING ERRCODE = '42501';
  END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('team','private') THEN
    RAISE EXCEPTION 'chat_set_channel_kind: the type is team or private' USING ERRCODE = '22023';
  END IF;
  IF p_posting IS NULL OR p_posting NOT IN ('everyone','admins') THEN
    RAISE EXCEPTION 'chat_set_channel_kind: posting is everyone or admins' USING ERRCODE = '22023';
  END IF;
  -- Not a quiet success: another admin was faster, with a list of people of
  -- their own, and this call's list would only look applied.
  IF p_kind = v_ch.kind THEN
    RAISE EXCEPTION 'chat_set_channel_kind: the channel already has this type' USING ERRCODE = '23505';
  END IF;
  PERFORM public.chat_assert_permission(v_ch.account_id,
    CASE p_kind WHEN 'team' THEN 'create_team_channel' ELSE 'create_private_channel' END);

  IF p_kind = 'private' THEN
    SELECT array_agg(DISTINCT u ORDER BY u) INTO v_keep
      FROM unnest(array_append(coalesce(p_member_ids, '{}'), v_uid)) u WHERE u IS NOT NULL;
    IF EXISTS (SELECT 1 FROM unnest(v_keep) u WHERE public.chat_user_role(v_ch.account_id, u) IS NULL) THEN
      RAISE EXCEPTION 'chat_set_channel_kind: every user must be an active member of this workspace' USING ERRCODE = '42501';
    END IF;
    IF EXISTS (SELECT 1 FROM unnest(v_keep) u WHERE public.chat_user_role(v_ch.account_id, u) = 'bank_guest') THEN
      RAISE EXCEPTION 'chat_set_channel_kind: bank guests are not taken over: add them to the private channel afterwards'
        USING ERRCODE = '42501';
    END IF;
    IF EXISTS (SELECT 1 FROM public.chat_channel_members cm
                WHERE cm.channel_id = p_channel AND cm.user_id <> ALL (v_keep)
                  AND cm.user_id <> ALL (coalesce(p_leaving_ids, '{}'))
                  -- Somebody who left the workspace is on nobody's list.
                  AND public.chat_user_role(v_ch.account_id, cm.user_id) IS NOT NULL) THEN
      RAISE EXCEPTION 'chat_set_channel_kind: somebody joined the channel meanwhile' USING ERRCODE = '23505';
    END IF;
    PERFORM private.chat_assert_sees('chat_set_channel_kind', v_ch.account_id, ARRAY(
      SELECT u FROM unnest(v_keep) u
       WHERE u <> v_uid
         AND NOT EXISTS (SELECT 1 FROM public.chat_channel_members cm
                          WHERE cm.channel_id = p_channel AND cm.user_id = u)));

    WITH gone AS (DELETE FROM public.chat_channel_teams WHERE channel_id = p_channel RETURNING team_id)
    SELECT coalesce(array_agg(team_id ORDER BY team_id), '{}') INTO v_teams FROM gone;
    -- Before the members: 159's guard on their table reads this row.
    UPDATE public.chat_channels
       SET kind = 'private', audience_min_role = NULL, audience_team_restricted = false,
           posting = p_posting, thread_replies = p_posting, mention_everyone = p_posting
     WHERE id = p_channel;

    WITH gone AS (
      DELETE FROM public.chat_channel_members
       WHERE channel_id = p_channel AND user_id <> ALL (v_keep) RETURNING user_id)
    SELECT coalesce(array_agg(user_id ORDER BY user_id), '{}') INTO v_removed FROM gone;
    WITH came AS (
      INSERT INTO public.chat_channel_members (channel_id, user_id, role)
      SELECT p_channel, u, 'member' FROM unnest(v_keep) u
      ON CONFLICT DO NOTHING RETURNING user_id)
    SELECT coalesce(array_agg(user_id ORDER BY user_id), '{}') INTO v_added FROM came;
    UPDATE public.chat_channel_members SET role = 'admin'
     WHERE channel_id = p_channel AND user_id = v_uid AND role <> 'admin';

    -- Their bells quote messages they may no longer read, and most readers
    -- of an announcement channel never had a membership row.
    DELETE FROM public.chat_notifications n USING public.internal_messages m
     WHERE n.message_id = m.id AND m.channel_id = p_channel AND n.user_id <> ALL (v_keep);
    DELETE FROM public.notifications
     WHERE account_id = v_ch.account_id AND user_id <> ALL (v_keep)
       AND type IN ('chat_mention','chat_dm','chat_thread_reply','chat_broadcast')
       AND meta->>'channel_id' = p_channel::text;
  ELSE
    IF EXISTS (SELECT 1 FROM public.chat_channel_members cm
                WHERE cm.channel_id = p_channel
                  AND public.chat_user_role(v_ch.account_id, cm.user_id) = 'bank_guest') THEN
      -- src/lib/chat/errors.ts keys on 'bank guests are in this channel'.
      RAISE EXCEPTION 'chat_set_channel_kind: bank guests are in this channel: remove them before it becomes an announcement channel'
        USING ERRCODE = '42501';
    END IF;
    UPDATE public.chat_channels
       SET kind = 'team', posting = p_posting, thread_replies = p_posting, mention_everyone = p_posting
     WHERE id = p_channel;
  END IF;

  INSERT INTO public.chat_audit_log (account_id, actor_id, action, channel_id, detail)
  VALUES (v_ch.account_id, v_uid, 'set_channel_kind', p_channel, jsonb_build_object(
    'name', v_ch.name, 'from', v_ch.kind, 'to', p_kind, 'posting', p_posting,
    'added', to_jsonb(v_added), 'removed', to_jsonb(v_removed),
    'audience', jsonb_build_object('min_role', v_ch.audience_min_role, 'team_ids', to_jsonb(v_teams))));
END $$;

REVOKE ALL ON FUNCTION public.chat_set_channel_kind(uuid, text, uuid[], text, uuid[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.chat_set_channel_kind(uuid, text, uuid[], text, uuid[]) TO authenticated;
COMMENT ON FUNCTION public.chat_set_channel_kind(uuid, text, uuid[], text, uuid[]) IS
  '468: a workspace owner or admin turns an announcement channel into a private one (p_member_ids stay) or the other way (every member of staff can read all of it).';
