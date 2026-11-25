-- 330: access ends when a person leaves, and stays with the case.
--
-- 1. A member removed from a workspace kept the team-chat memberships (and the
--    HR inbox, bank, group-manager and saved-number rows). Added again, also as
--    a partner bank's guest, the person read the old private channels, what was
--    written meanwhile included. The rows go with the profile, and a bank guest
--    reads a private channel only as a guest of it.
-- 2. A writer of one case could register, and so download, another case's
--    built file or a colleague's upload for the same customer, a document of
--    somebody's own chat, or one of a submission group he is not on. And the
--    documents list showed those rows to anyone who sees the contact.
-- 3. A person taken off a submission group got it back by joining the WhatsApp
--    group again from his saved number.
-- 4. A writer of one case could make any contact the one that receives a
--    company's reminders about all its cases, or remove the one who does.
--
-- RESTATES case_document_file_register (181), desk_customer_contact_set (229),
-- desk_customer_contact_remove (316),
-- sg_staff_number_joined (219), chat_user_can_read_channel (312),
-- chat_assert_can_write (160): re-run 330 after any of them. Safe to run twice.
-- supabase/ci/verify-leaving-access.sql asserts it.

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '330 must be applied by a superuser or BYPASSRLS role';
  END IF;
  IF to_regprocedure('public.deal_room_open_to_guest(uuid,uuid)') IS NULL
     OR to_regprocedure('public.desk_customer_contact_set(uuid,uuid,uuid,uuid,text,boolean,timestamptz)') IS NULL THEN
    RAISE EXCEPTION '330: apply 229 and 312 first';
  END IF;
END $$;

-- ---------- 1. Leaving ----------
CREATE OR REPLACE FUNCTION public.profiles_left_workspace()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE v_left uuid[];
BEGIN
  IF OLD.account_id IS NULL OR (TG_OP = 'UPDATE' AND NEW.account_id IS NOT DISTINCT FROM OLD.account_id) THEN
    RETURN NULL;
  END IF;
  WITH gone AS (
    DELETE FROM public.chat_channel_members m
     USING public.chat_channels c
     WHERE c.id = m.channel_id AND c.account_id = OLD.account_id AND c.kind <> 'dm'
       AND m.user_id = OLD.user_id
    RETURNING m.channel_id, m.role)
  SELECT array_agg(g.channel_id) INTO v_left FROM gone g WHERE g.role = 'admin';
  -- A private channel whose last admin left is its longest member's.
  UPDATE public.chat_channel_members m SET role = 'admin'
   WHERE m.channel_id = ANY (coalesce(v_left, '{}'))
     AND m.user_id = (
       SELECT x.user_id FROM public.chat_channel_members x
        WHERE x.channel_id = m.channel_id AND x.role = 'member'
        ORDER BY x.joined_at, x.user_id LIMIT 1)
     AND NOT EXISTS (SELECT 1 FROM public.chat_channel_members a
                      WHERE a.channel_id = m.channel_id AND a.role = 'admin');
  DELETE FROM public.hr_team_members WHERE account_id = OLD.account_id AND user_id = OLD.user_id;
  DELETE FROM public.coordinator_banks WHERE account_id = OLD.account_id AND user_id = OLD.user_id;
  DELETE FROM public.coordinator_phones WHERE account_id = OLD.account_id AND user_id = OLD.user_id;
  DELETE FROM public.whatsapp_group_managers WHERE account_id = OLD.account_id AND user_id = OLD.user_id;
  UPDATE public.submission_group_access a SET removed_at = pg_catalog.clock_timestamp()
    FROM public.submission_groups g
   WHERE g.id = a.group_id AND g.status = 'ACTIVE'
     AND a.account_id = OLD.account_id AND a.user_id = OLD.user_id AND a.removed_at IS NULL;
  RETURN NULL;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.profiles_left_workspace() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS profiles_left_workspace ON public.profiles;
CREATE TRIGGER profiles_left_workspace AFTER DELETE OR UPDATE OF account_id ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.profiles_left_workspace();

-- Those who left before: no profile in the channel's workspace.
DELETE FROM public.chat_channel_members m
 USING public.chat_channels c
 WHERE c.id = m.channel_id AND c.kind <> 'dm'
   AND NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.user_id = m.user_id AND p.account_id = c.account_id);

CREATE OR REPLACE FUNCTION public.chat_user_can_read_channel(p_channel uuid, p_user uuid, p_messages boolean DEFAULT true)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT EXISTS (
    SELECT 1
      FROM public.chat_channels c
      JOIN public.accounts a ON a.id = c.account_id
      JOIN LATERAL (SELECT public.chat_user_role(c.account_id, p_user) AS role OFFSET 0) r ON r.role IS NOT NULL   -- 312: OFFSET 0
     WHERE c.id = p_channel
       AND (a.internal_chat_enabled OR r.role IN ('owner','admin'))   -- disabled: history for admins only
       AND NOT (p_messages AND c.kind = 'deal_room' AND r.role = 'bank_guest')   -- Team notes are staff-only
       -- a current role of bank_guest is a guest everywhere: private
       -- channels and deal rooms they are a member of only
       AND ((c.kind = 'team' AND r.role <> 'bank_guest')
            OR ((c.kind IN ('private','deal_room') OR r.role <> 'bank_guest')
                AND EXISTS (SELECT 1 FROM public.chat_channel_members cm
                             WHERE cm.channel_id = c.id AND cm.user_id = p_user
                               -- 330: let in as a guest, not left from a staff time
                               AND (r.role <> 'bank_guest' OR cm.role = 'guest'))
                -- 312: a deal room's channel ends for a guest with the room
                AND (c.kind <> 'deal_room' OR r.role <> 'bank_guest'
                     OR public.deal_room_open_to_guest(c.id, p_user))))
       -- 143: a DM this member may no longer have is hidden, not deleted
       AND (c.kind <> 'dm' OR public.chat_dm_user_allowed(c.id, p_user))
       -- 159: a restricted team channel is hidden from everyone outside
       -- its audience, members included (the row stays)
       AND (c.kind <> 'team' OR public.chat_user_in_channel_audience(c.id, p_user)))
$function$;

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
  SELECT * INTO v_ch FROM public.chat_channels WHERE id = p_channel;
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

-- ---------- 2. Documents of a case ----------
CREATE OR REPLACE FUNCTION public.case_document_file_register(p_actor uuid, p_case uuid, p_customer_document_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  c    public.cases%ROWTYPE;
  d    public.customer_documents%ROWTYPE;
  v_id uuid;
BEGIN
  PERFORM public.case_document_file_can_register(p_actor, p_case);
  SELECT x.id INTO v_id FROM public.case_document_files x
   WHERE x.case_id = p_case AND x.customer_document_id = p_customer_document_id;
  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;
  SELECT * INTO c FROM public.cases x WHERE x.id = p_case;
  SELECT * INTO d FROM public.customer_documents x WHERE x.id = p_customer_document_id;
  IF NOT FOUND OR d.account_id <> c.account_id THEN
    RAISE EXCEPTION 'document % not found', p_customer_document_id
      USING ERRCODE = 'no_data_found', HINT = 'FILE_NOT_FOUND';
  END IF;
  IF d.contact_id IS DISTINCT FROM c.contact_id THEN
    RAISE EXCEPTION 'document % is not the case customer''s', p_customer_document_id
      USING ERRCODE = 'check_violation', HINT = 'FILE_INVALID';
  END IF;
  IF p_actor IS NULL AND d.source NOT IN ('chat', 'submission_group') THEN
    RAISE EXCEPTION 'the intake registers only documents the customer sent'
      USING ERRCODE = 'check_violation', HINT = 'FILE_INVALID';
  END IF;
  -- A 1:1 chat document is the contact's, not the case's: a staff actor
  -- registers it only if they could see the contact (129's explicit-user
  -- form of can_view_contact), or registering then downloading it through
  -- the case would hand it to anyone who may write the case. The other
  -- sources are case-side (a submission group, a staff upload, a build).
  IF p_actor IS NOT NULL AND d.source = 'chat'
     AND NOT coalesce(public.memory_can_read(p_actor, c.account_id, 'contact', d.contact_id), false) THEN
    RAISE EXCEPTION 'document % not found', p_customer_document_id
      USING ERRCODE = 'no_data_found', HINT = 'FILE_NOT_FOUND';
  END IF;
  -- 330: a built file is an output, never an input; a colleague's upload to
  -- another case of this customer, only by somebody who may read that case;
  -- a person's own chat, only by that person; a submission group's document,
  -- by somebody on the group or through the group's own case.
  IF p_actor IS NOT NULL AND (
       d.source = 'case_build'
       OR (d.case_id IS NOT NULL AND d.case_id <> p_case AND NOT public.case_can_read(d.case_id, p_actor))
       OR (d.conversation_id IS NOT NULL AND EXISTS (
             SELECT 1 FROM public.conversations v
              WHERE v.id = d.conversation_id AND v.personal_owner_id IS NOT NULL AND v.personal_owner_id <> p_actor))
       OR (d.source = 'submission_group' AND NOT EXISTS (
             SELECT 1 FROM public.submission_group_messages m
              WHERE m.id = d.group_message_id
                AND (m.group_id = c.group_id OR public.sg_can_read(m.group_id, p_actor))))
     ) THEN
    RAISE EXCEPTION 'document % not found', p_customer_document_id
      USING ERRCODE = 'no_data_found', HINT = 'FILE_NOT_FOUND';
  END IF;
  INSERT INTO public.case_document_files (account_id, case_id, customer_document_id, registered_by)
  VALUES (c.account_id, p_case, p_customer_document_id, p_actor)
  ON CONFLICT ON CONSTRAINT case_document_files_one_per_document DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NULL THEN
    SELECT x.id INTO v_id FROM public.case_document_files x
     WHERE x.case_id = p_case AND x.customer_document_id = p_customer_document_id;
  END IF;
  RETURN v_id;
END;
$function$;

-- A document made for one case: an admin, or whoever may read that case.
DROP POLICY IF EXISTS customer_documents_case_only ON public.customer_documents;
CREATE POLICY customer_documents_case_only ON public.customer_documents AS RESTRICTIVE
  FOR SELECT TO authenticated USING (
    case_id IS NULL OR source NOT IN ('case_build', 'staff_upload')
    OR (SELECT public.current_role_rank()) >= 4
    OR public.case_rls_can_read(case_id)
  );

-- ---------- 3. Submission groups ----------
CREATE OR REPLACE FUNCTION public.sg_staff_number_joined(p_group uuid, p_phone text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_account uuid;
  v_user    uuid;
BEGIN
  -- FOR SHARE, as the access guard takes it: the group cannot end
  -- between this check and the insert.
  SELECT g.account_id INTO v_account FROM submission_groups g
   WHERE g.id = p_group AND g.status = 'ACTIVE' FOR SHARE;
  IF v_account IS NULL THEN
    RETURN NULL;
  END IF;
  v_user := staff_by_saved_phone(v_account, p_phone);
  IF v_user IS NULL THEN
    RETURN NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM submission_group_access a
              WHERE a.group_id = p_group AND a.user_id = v_user AND a.removed_at IS NULL) THEN
    RETURN v_user;
  END IF;
  -- 330: somebody taken off this group (an admin's removal, or a reassigned
  -- case) comes back by an admin only, not by the group's invite link or a
  -- colleague's "Add number".
  IF EXISTS (SELECT 1 FROM submission_group_access a
              WHERE a.group_id = p_group AND a.user_id = v_user AND a.removed_at IS NOT NULL) THEN
    RETURN NULL;
  END IF;
  BEGIN
    INSERT INTO submission_group_access (group_id, account_id, user_id, label, added_by, added_at)
    VALUES (p_group, v_account, v_user, 'coordinator', NULL, clock_timestamp());
  EXCEPTION WHEN unique_violation THEN
    NULL; -- a concurrent call added them first
  END;
  RETURN v_user;
END;
$function$;

-- ---------- 4. Who receives a company's reminders ----------
CREATE OR REPLACE FUNCTION public.desk_customer_contact_set(p_actor uuid, p_account uuid, p_customer uuid, p_contact uuid, p_role text, p_authorised boolean, p_now timestamp with time zone DEFAULT NULL::timestamp with time zone)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_now     timestamptz := coalesce(p_now, now());
  v_created boolean;
BEGIN
  IF NOT public.desk_customer_can_read(p_actor, p_account, p_customer) THEN
    PERFORM public.desk_refuse('desk_customer_contact_set', 'CUSTOMER_NOT_FOUND', 'company not found');
  END IF;
  IF NOT public.desk_customer_can_manage(p_actor, p_account, p_customer) THEN
    PERFORM public.desk_refuse('desk_customer_contact_set', 'NOT_ALLOWED', 'you cannot change this company');
  END IF;
  IF p_role IS NULL OR p_role NOT IN ('owner', 'pro', 'accountant', 'other') OR p_authorised IS NULL THEN
    PERFORM public.desk_refuse('desk_customer_contact_set', 'INVALID', 'role and authorised are required');
  END IF;
  -- A contact of this workspace the actor can see; anything else reads the
  -- same, so the refusal says nothing about another workspace.
  IF p_contact IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.contacts c WHERE c.id = p_contact AND c.account_id = p_account)
     OR NOT public.memory_can_read(p_actor, p_account, 'contact', p_contact) THEN
    PERFORM public.desk_refuse('desk_customer_contact_set', 'CONTACT_INVALID', 'not a contact you can see');
  END IF;

  -- 330: who receives the company's reminders (every bank's open cases) is a
  -- team leader's decision: a writer of one case could name his own number.
  IF coalesce(public.case_account_role(p_account, p_actor), '') NOT IN ('super_admin', 'admin', 'team_lead')
     AND p_authorised IS DISTINCT FROM coalesce(
           (SELECT l.authorised FROM public.desk_customer_contacts l
             WHERE l.customer_id = p_customer AND l.contact_id = p_contact), false) THEN
    PERFORM public.desk_refuse('desk_customer_contact_set', 'NOT_ALLOWED', 'a team leader chooses who receives reminders');
  END IF;

  INSERT INTO public.desk_customer_contacts AS l
    (account_id, customer_id, contact_id, role, authorised, added_by, created_at, updated_by, updated_at)
  VALUES (p_account, p_customer, p_contact, p_role, p_authorised, p_actor, v_now, p_actor, v_now)
  ON CONFLICT (customer_id, contact_id) DO UPDATE
     SET role = excluded.role, authorised = excluded.authorised,
         updated_by = excluded.updated_by, updated_at = excluded.updated_at
  RETURNING (xmax = 0) INTO v_created;
  RETURN v_created;
END;
$function$;

CREATE OR REPLACE FUNCTION public.desk_customer_contact_remove(p_actor uuid, p_account uuid, p_customer uuid, p_contact uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_n integer;
BEGIN
  IF NOT public.desk_customer_can_read(p_actor, p_account, p_customer) THEN
    PERFORM public.desk_refuse('desk_customer_contact_remove', 'CUSTOMER_NOT_FOUND', 'company not found');
  END IF;
  IF NOT public.desk_customer_can_manage(p_actor, p_account, p_customer) THEN
    PERFORM public.desk_refuse('desk_customer_contact_remove', 'NOT_ALLOWED', 'you cannot change this company');
  END IF;
  -- 316: as desk_customer_contact_set.
  IF p_contact IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.contacts c WHERE c.id = p_contact AND c.account_id = p_account)
     OR NOT public.memory_can_read(p_actor, p_account, 'contact', p_contact) THEN
    PERFORM public.desk_refuse('desk_customer_contact_remove', 'CONTACT_INVALID', 'not a contact you can see');
  END IF;
  -- 330: as desk_customer_contact_set: the one who receives reminders.
  IF coalesce(public.case_account_role(p_account, p_actor), '') NOT IN ('super_admin', 'admin', 'team_lead')
     AND EXISTS (SELECT 1 FROM public.desk_customer_contacts l
                  WHERE l.customer_id = p_customer AND l.contact_id = p_contact
                    AND l.account_id = p_account AND l.authorised) THEN
    PERFORM public.desk_refuse('desk_customer_contact_remove', 'NOT_ALLOWED', 'a team leader chooses who receives reminders');
  END IF;
  DELETE FROM public.desk_customer_contacts l
   WHERE l.customer_id = p_customer AND l.contact_id = p_contact AND l.account_id = p_account;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n > 0;
END;
$function$;

RESET lock_timeout;
