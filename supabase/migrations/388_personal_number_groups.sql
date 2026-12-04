-- ============================================================
-- 388_personal_number_groups.sql — WhatsApp groups on a staff
-- member's personal OpenWA number
--
-- 208 refused a group row on a personal number (190: a person's own
-- phone, whatsapp_config.is_personal, owner whatsapp_config.user_id).
-- Those phones are in groups all the same, and the product owner wants
-- them in the CRM under the rule the number's 1:1 chats already follow
-- (191's can_view_personal_chat): the number's owner, the owner's team
-- leader(s) and owners/admins see them, and the same people may send
-- in them. Nobody else gets in through the company-group mechanisms
-- (creator, manager rows, a saved staff number in the group).
--
--  * whatsapp_groups.personal_owner_id: NULL = company group. Stamped
--    by whatsapp_groups_guard on INSERT from the number's owner when the
--    number is personal (whatever the writer sent), frozen afterwards.
--    The number going away (channel_id ON DELETE SET NULL) keeps it.
--    No foreign key: a deleted login must not delete the group
--    (CASCADE) nor turn it into a company group (SET NULL); with the
--    owner gone the group is left to owners/admins.
--  * whatsapp_groups_guard (208): a personal number is accepted when it
--    is OpenWA; Meta and any other provider stay refused with 208's
--    message. Creating a group on a personal number stays refused
--    (whatsapp_group_can_create, 208, untouched).
--  * whatsapp_group_visible_ids (299): company groups exactly as
--    before; a personal group to owner/admin (rank >= 4) or, ranks 1-3,
--    when its owner is in contact_visibility_people() (me + members of
--    the teams I lead, 177/286). The creator / manager / leader-of-
--    creator branches apply only to company groups.
--  * whatsapp_group_manageable_ids (299; the set gates SEND): admins
--    all; ranks 2-3 the company groups as before, plus a personal group
--    whose owner is in contact_visibility_people() while it has a
--    number. 218's rule (no can_use_channel here) is kept.
--  * whatsapp_group_managers_not_personal: a manager row on a personal
--    group is refused (check_violation), whoever writes it. 219's two
--    staff-number triggers skip personal groups first, so a number in
--    both a company and a personal group still grants the company one
--    (their INSERT ... SELECT is one statement: one refused row would
--    lose the rest to their WARNING handler).
--  * desk_group_can_see (355) is 299's visible_ids with the actor passed
--    in, and verify-desk-group-intake compares the two: it gets the
--    same personal rule (owner, or a team lead of the owner; admins
--    all).
--  * desk_group_link_set / desk_group_link_for_group (355): a personal
--    group is read and reply only, and no bot runs on a personal number
--    (190), so the case desk never links one: link_set refuses it
--    (check_violation, hint NOT_ALLOWED, message personal_group_read_only)
--    and link_for_group, the inbound hook's read, returns no row for it.
--  * 146/173's whatsapp_group_unread_count reads visible_ids, so it
--    follows without change.
--
-- TS mirrors (src/lib/groups/access.ts canViewGroup / canManageGroup,
-- isGroupCapableNumber) change with this file.
--
-- Apply in order, once. This file CREATE OR REPLACEs functions that
-- earlier files also define: re-applying 114 or 208 puts back a guard
-- that refuses personal numbers and stamps nothing; re-applying 114,
-- 218 or 299 puts back visible/manageable bodies that ignore
-- personal_owner_id (a personal group then follows its creator and
-- managers, and its owner and leader lose it); re-applying 219 puts
-- back the unfiltered staff-number triggers (a number in a personal
-- group then logs a WARNING and its company grants in the same
-- statement are lost) and its backfill fails on the refusal; re-applying
-- 355 puts back the company-only desk mirror and a desk link that
-- accepts a personal group (the desk bot would then answer from a staff
-- member's own phone). Re-apply 388 after any of them. (The 194
-- to_regprocedure pattern would mean editing five earlier files; this
-- file is the one place the rule lives.)
--
-- No refusal scan: before this file no group could sit on a personal
-- number (208's guard), so every existing row is a company group and
-- takes NULL.
--
-- The SECURITY DEFINER bodies read RLS-forced tables, so, as 114 and
-- 208, apply as a superuser or BYPASSRLS role. Re-runnable: ADD COLUMN
-- IF NOT EXISTS, CREATE INDEX IF NOT EXISTS, CREATE OR REPLACE, DROP
-- TRIGGER IF EXISTS. Asserted by
-- supabase/ci/verify-personal-number-groups.sql.
-- ============================================================

SET lock_timeout = '5s';

-- Preconditions, before any change. As 130: the check stores the
-- refusal and makes the session read-only without raising (so it
-- persists under autocommit), the next statement raises it; a plain
-- `psql -f` carries on and the read-only session refuses every later
-- statement.
DO $$
DECLARE
  v_refusal text := '';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    v_refusal := '388 must be applied by a superuser or BYPASSRLS role (the group functions read RLS-forced tables)';
  ELSIF to_regprocedure('public.contact_visibility_people()') IS NULL
     OR to_regclass('public.submission_groups') IS NULL
     OR to_regprocedure('public.desk_group_is_mirror(uuid, uuid)') IS NULL THEN
    v_refusal := '388: apply 177, 299 and 355 first';
  END IF;
  PERFORM set_config('pg388.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('pg388.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '388 refused, nothing changed (this session is now read-only; reconnect): %',
      current_setting('pg388.refusal')
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;

-- ---------- 1. Column ----------

ALTER TABLE public.whatsapp_groups
  ADD COLUMN IF NOT EXISTS personal_owner_id uuid NULL;

COMMENT ON COLUMN public.whatsapp_groups.personal_owner_id IS
  'NULL = company group. Otherwise the group is on that staff member''s own number (whatsapp_config.is_personal): seen and sent in by the owner, the owner''s team leaders and admins only. Stamped by whatsapp_groups_guard on insert, frozen after. Migration 388.';

CREATE INDEX IF NOT EXISTS whatsapp_groups_personal_owner_idx
  ON public.whatsapp_groups (account_id, personal_owner_id)
  WHERE personal_owner_id IS NOT NULL;

-- ---------- 2. Integrity (every writer, the service role included) ----------

CREATE OR REPLACE FUNCTION public.whatsapp_groups_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_account  uuid;
  v_provider text;
  v_personal boolean;
  v_owner    uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.account_id IS DISTINCT FROM OLD.account_id
       OR NEW.wa_group_id IS DISTINCT FROM OLD.wa_group_id
       -- An unowned row may be stamped once: the groups.post webhook for a
       -- group our number just created can land before the create route
       -- stamps its creator. A set creator never changes.
       OR NEW.created_by IS DISTINCT FROM OLD.created_by AND OLD.created_by IS NOT NULL THEN
      RAISE EXCEPTION 'A group''s workspace, WhatsApp id and creator cannot be changed'
        USING ERRCODE = 'check_violation';
    END IF;
    -- A personal group never becomes a company one, nor the reverse (388).
    IF NEW.personal_owner_id IS DISTINCT FROM OLD.personal_owner_id THEN
      RAISE EXCEPTION 'A group''s personal owner cannot be changed'
        USING ERRCODE = 'check_violation';
    END IF;
    -- The number only goes away (ON DELETE SET NULL); it never moves.
    IF NEW.channel_id IS DISTINCT FROM OLD.channel_id AND NEW.channel_id IS NOT NULL THEN
      RAISE EXCEPTION 'A group cannot move to another number'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF NEW.channel_id IS NULL THEN
      RAISE EXCEPTION 'A group lives on a Whapi or company OpenWA number'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT w.account_id, w.provider, coalesce(w.is_personal, false), w.user_id
      INTO v_account, v_provider, v_personal, v_owner
      FROM whatsapp_config w WHERE w.id = NEW.channel_id;
    IF v_account IS NULL OR v_account IS DISTINCT FROM NEW.account_id THEN
      RAISE EXCEPTION 'That number is not in the group''s workspace'
        USING ERRCODE = 'check_violation';
    END IF;
    -- 208's message kept: a personal number is accepted on OpenWA only.
    IF v_provider IS NULL OR v_provider NOT IN ('whapi', 'openwa')
       OR (v_personal AND (v_provider IS DISTINCT FROM 'openwa' OR v_owner IS NULL)) THEN
      RAISE EXCEPTION 'Groups need a Whapi or company OpenWA number'
        USING ERRCODE = 'check_violation';
    END IF;
    -- The number decides, never the writer (388).
    NEW.personal_owner_id := CASE WHEN v_personal THEN v_owner END;
  END IF;

  -- left_at is trigger-owned.
  IF NEW.our_role = 'left' THEN
    NEW.left_at := CASE WHEN TG_OP = 'UPDATE' AND OLD.our_role = 'left'
                        THEN OLD.left_at ELSE now() END;
  ELSE
    NEW.left_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;
COMMENT ON FUNCTION public.whatsapp_groups_guard() IS
  'whatsapp_groups integrity: workspace, WhatsApp id, a set creator and personal_owner_id never change; the number only goes away; a new group is on a Whapi or OpenWA number of its workspace (a personal number only on OpenWA), personal_owner_id stamped from the personal number''s owner; left_at trigger-owned. Migrations 114, 208, 388.';
REVOKE ALL ON FUNCTION public.whatsapp_groups_guard() FROM PUBLIC, anon, authenticated;

-- ---------- 3. Who sees and manages a group ----------

CREATE OR REPLACE FUNCTION public.whatsapp_group_visible_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH ctx AS (
    SELECT current_account_id() AS acct, current_role_rank() AS rnk
  ), ppl AS (
    SELECT auth.uid() AS user_id
    UNION
    SELECT tm.user_id
      FROM teams t
      JOIN team_members tm ON tm.team_id = t.id AND tm.account_id = t.account_id, ctx
     WHERE ctx.rnk = 3
       AND t.account_id = ctx.acct
       AND t.leader_user_id = auth.uid()
  ), ids AS (
    SELECT g.id FROM whatsapp_groups g, ctx
     WHERE g.account_id = ctx.acct AND ctx.rnk >= 4
    UNION
    SELECT g.id FROM whatsapp_groups g, ctx
     WHERE g.account_id = ctx.acct AND ctx.rnk BETWEEN 1 AND 3
       AND g.personal_owner_id IS NULL
       AND g.created_by IN (SELECT user_id FROM ppl)
    UNION
    SELECT m.group_id FROM whatsapp_group_managers m
      JOIN whatsapp_groups g ON g.id = m.group_id, ctx
     WHERE m.account_id = ctx.acct AND ctx.rnk BETWEEN 1 AND 3
       AND g.personal_owner_id IS NULL
       AND m.user_id IN (SELECT user_id FROM ppl)
    UNION
    -- A personal number's group: as its 1:1 chats (191), the owner and
    -- the owner's team leaders.
    SELECT g.id FROM whatsapp_groups g, ctx
     WHERE g.account_id = ctx.acct AND ctx.rnk BETWEEN 1 AND 3
       AND g.personal_owner_id IN (SELECT contact_visibility_people())
  )
  SELECT g.id FROM ids JOIN whatsapp_groups g ON g.id = ids.id
   WHERE NOT EXISTS (
     SELECT 1 FROM submission_groups s
      WHERE s.account_id = g.account_id AND s.wa_group_id = g.wa_group_id)
$$;
COMMENT ON FUNCTION public.whatsapp_group_visible_ids() IS
  'The groups of the active workspace the caller sees: owner/admin all; else a company group created or managed by the caller or, for a team leader, by a person in a team they lead; a personal-number group (personal_owner_id) when its owner is the caller or in a team they lead (contact_visibility_people). Never the mirror of a submission group, ACTIVE or ENDED. Read once per query by the policies. Migrations 114, 286, 299, 388.';

CREATE OR REPLACE FUNCTION public.whatsapp_group_manageable_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH ctx AS (
    SELECT current_account_id() AS acct, current_role_rank() AS rnk
  ), ids AS (
    SELECT g.id FROM whatsapp_groups g, ctx
     WHERE g.account_id = ctx.acct AND ctx.rnk >= 4
    UNION
    SELECT g.id FROM whatsapp_groups g, ctx
     WHERE g.account_id = ctx.acct AND ctx.rnk IN (2, 3)
       AND g.channel_id IS NOT NULL
       AND g.personal_owner_id IS NULL
       AND (g.created_by = auth.uid()
            OR EXISTS (SELECT 1 FROM whatsapp_group_managers m
                        WHERE m.group_id = g.id AND m.user_id = auth.uid()))
    UNION
    SELECT g.id FROM whatsapp_groups g, ctx
     WHERE g.account_id = ctx.acct AND ctx.rnk IN (2, 3)
       AND g.channel_id IS NOT NULL
       AND g.personal_owner_id IN (SELECT contact_visibility_people())
  )
  SELECT g.id FROM ids JOIN whatsapp_groups g ON g.id = ids.id
   WHERE NOT EXISTS (
     SELECT 1 FROM submission_groups s
      WHERE s.account_id = g.account_id AND s.wa_group_id = g.wa_group_id)
$$;
COMMENT ON FUNCTION public.whatsapp_group_manageable_ids() IS
  'The groups of the active workspace the caller manages (edit, members, invite link, send): owner/admin all; an agent or team leader the company groups they created or manage, and the personal-number groups whose owner is them or in a team they lead (contact_visibility_people), while the group has a number, whoever the number is allocated to. Never the mirror of a submission group, ACTIVE or ENDED. Migrations 114, 218, 299, 388.';

REVOKE ALL ON FUNCTION public.whatsapp_group_visible_ids(),
  public.whatsapp_group_manageable_ids() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.whatsapp_group_visible_ids(),
  public.whatsapp_group_manageable_ids()
  TO authenticated, service_role;

-- ---------- 4. Nobody is made a manager of a personal group ----------

CREATE OR REPLACE FUNCTION public.whatsapp_group_managers_not_personal()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM whatsapp_groups g
              WHERE g.id = NEW.group_id AND g.personal_owner_id IS NOT NULL) THEN
    RAISE EXCEPTION 'A group on a personal number has no managers'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
COMMENT ON FUNCTION public.whatsapp_group_managers_not_personal() IS
  'Refuses a manager row on a personal-number group (whatsapp_groups.personal_owner_id), whoever writes it: who sees and sends there follows the number''s owner only. Migration 388.';
REVOKE ALL ON FUNCTION public.whatsapp_group_managers_not_personal() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS whatsapp_group_managers_not_personal ON public.whatsapp_group_managers;
CREATE TRIGGER whatsapp_group_managers_not_personal
  BEFORE INSERT OR UPDATE OF group_id ON public.whatsapp_group_managers
  FOR EACH ROW EXECUTE FUNCTION public.whatsapp_group_managers_not_personal();

-- ---------- 5. 219's staff numbers skip personal groups ----------

CREATE OR REPLACE FUNCTION public.whatsapp_group_participants_staff_manager()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user uuid;
BEGIN
  BEGIN
    -- A personal-number group has no managers (388).
    IF EXISTS (SELECT 1 FROM whatsapp_groups g
                WHERE g.id = NEW.group_id AND g.personal_owner_id IS NULL) THEN
      v_user := staff_by_saved_phone(NEW.account_id, NEW.wa_id);
      IF v_user IS NOT NULL THEN
        INSERT INTO whatsapp_group_managers (group_id, account_id, user_id)
        VALUES (NEW.group_id, NEW.account_id, v_user)
        ON CONFLICT DO NOTHING;
      END IF;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'whatsapp_group_participants_staff_manager: group %: % (%)',
      NEW.group_id, SQLERRM, SQLSTATE;
  END;
  RETURN NULL;
END;
$$;
COMMENT ON FUNCTION public.whatsapp_group_participants_staff_manager() IS
  'A participant inserted with the saved number of one live agent / team leader makes them a manager of a company group; never of a personal-number group. Never fails the insert. Migrations 219, 388.';
REVOKE ALL ON FUNCTION public.whatsapp_group_participants_staff_manager() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.coordinator_phones_staff_manager()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.phone IS NOT DISTINCT FROM OLD.phone THEN
    RETURN NULL;
  END IF;
  BEGIN
    IF staff_by_saved_phone(NEW.account_id, NEW.phone) IS NOT DISTINCT FROM NEW.user_id THEN
      INSERT INTO whatsapp_group_managers (group_id, account_id, user_id)
      SELECT DISTINCT p.group_id, p.account_id, NEW.user_id
        FROM whatsapp_group_participants p
        JOIN whatsapp_groups g ON g.id = p.group_id
       WHERE p.account_id = NEW.account_id
         AND p.wa_id = NEW.phone
         -- A personal-number group has no managers (388).
         AND g.personal_owner_id IS NULL
      ON CONFLICT DO NOTHING;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'coordinator_phones_staff_manager: user %: % (%)',
      NEW.user_id, SQLERRM, SQLSTATE;
  END;
  RETURN NULL;
END;
$$;
COMMENT ON FUNCTION public.coordinator_phones_staff_manager() IS
  'Saving a live agent / team leader''s number makes them a manager of every company group the number is already in; never of a personal-number group. Never fails the write. Migrations 219, 388.';
REVOKE ALL ON FUNCTION public.coordinator_phones_staff_manager() FROM PUBLIC, anon, authenticated;

-- ---------- 6. The desk's mirror of visible_ids (355) ----------

CREATE OR REPLACE FUNCTION public.desk_group_can_see(p_actor uuid, p_account uuid, p_group uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH r AS (SELECT public.case_account_role(p_account, p_actor) AS role),
  ppl AS (
    SELECT p_actor AS user_id
    UNION
    SELECT tm.user_id
      FROM public.teams t
      JOIN public.team_members tm ON tm.team_id = t.id AND tm.account_id = t.account_id, r
     WHERE r.role = 'team_lead' AND t.account_id = p_account AND t.leader_user_id = p_actor
  )
  SELECT EXISTS (
    SELECT 1 FROM public.whatsapp_groups g, r
     WHERE g.id = p_group AND g.account_id = p_account AND r.role IS NOT NULL
       AND (r.role IN ('admin', 'super_admin')
            OR g.personal_owner_id IS NULL
               AND (g.created_by IN (SELECT ppl.user_id FROM ppl)
                    OR EXISTS (SELECT 1 FROM public.whatsapp_group_managers m
                                WHERE m.group_id = g.id AND m.account_id = p_account
                                  AND m.user_id IN (SELECT ppl.user_id FROM ppl)))
            OR g.personal_owner_id IN (SELECT ppl.user_id FROM ppl))
       AND NOT public.desk_group_is_mirror(p_account, g.id))
$$;
COMMENT ON FUNCTION public.desk_group_can_see(uuid, uuid, uuid) IS
  'whatsapp_group_visible_ids with the actor passed in, for live staff of p_account: owner/admin every group; else a company group created or managed by the actor or, for a team leader, a person in a team they lead; a personal-number group whose owner is the actor or in a team they lead. Never a submission group''s mirror. Migrations 355, 388.';

-- ---------- 7. The desk never links a personal group (355) ----------

-- 355's bodies, with the personal-group refusal / filter added; the
-- grants are 355's (CREATE OR REPLACE keeps them).

-- Owner / admin / team leader who can see the group: link it to a bank
-- (NULL bank removes the link). Replies only with intake. Never a
-- personal-number group (388).
CREATE OR REPLACE FUNCTION public.desk_group_link_set(p_actor uuid, p_account uuid, p_group uuid, p_bank_code text,
  p_intake boolean, p_replies boolean, p_now timestamptz DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_wa text;
BEGIN
  IF coalesce(public.case_account_role(p_account, p_actor) IN ('team_lead', 'admin', 'super_admin'), false) IS NOT TRUE THEN
    PERFORM public.desk_refuse('desk_group_link_set', 'NOT_ALLOWED', 'owners, admins and team leaders only');
  END IF;
  IF p_group IS NULL OR NOT public.desk_group_can_see(p_actor, p_account, p_group) THEN
    PERFORM public.desk_refuse('desk_group_link_set', 'GROUP_NOT_FOUND', 'a group of this workspace you can see');
  END IF;
  -- A personal-number group is read and reply only and no bot runs on a
  -- personal number (190): the desk would file and answer from a staff
  -- member's own phone (388).
  IF EXISTS (SELECT 1 FROM public.whatsapp_groups g
              WHERE g.id = p_group AND g.account_id = p_account AND g.personal_owner_id IS NOT NULL) THEN
    PERFORM public.desk_refuse('desk_group_link_set', 'NOT_ALLOWED', 'personal_group_read_only: a group on a personal number is never linked');
  END IF;
  IF p_bank_code IS NULL THEN
    DELETE FROM public.desk_group_links l WHERE l.account_id = p_account AND l.group_id = p_group;
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.case_banks b WHERE b.account_id = p_account AND b.code = p_bank_code) THEN
    PERFORM public.desk_refuse('desk_group_link_set', 'BANK_NOT_FOUND', 'a bank of this workspace');
  END IF;
  IF p_intake IS NULL OR p_replies IS NULL OR (p_replies AND NOT p_intake) THEN
    PERFORM public.desk_refuse('desk_group_link_set', 'INVALID', 'replies only with intake on');
  END IF;
  -- Each of our numbers keeps its own whatsapp_groups row for one WhatsApp
  -- group and message ids differ per gateway: a second linked row would
  -- file and reply twice. Two numbers' rows linked at once would both pass
  -- the check, so the check and the insert hold one lock per WhatsApp group.
  SELECT g.wa_group_id INTO v_wa FROM public.whatsapp_groups g WHERE g.id = p_group AND g.account_id = p_account;
  PERFORM pg_advisory_xact_lock(hashtextextended(p_account::text || ':' || coalesce(v_wa, p_group::text), 0));
  IF EXISTS (SELECT 1 FROM public.whatsapp_groups g, public.whatsapp_groups o, public.desk_group_links ol WHERE g.id = p_group AND g.account_id = p_account AND o.account_id = g.account_id AND o.wa_group_id = g.wa_group_id AND o.id <> g.id AND ol.account_id = o.account_id AND ol.group_id = o.id) THEN
    PERFORM public.desk_refuse('desk_group_link_set', 'GROUP_ALREADY_LINKED', 'a group not linked through another of our numbers');
  END IF;
  INSERT INTO public.desk_group_links AS l (account_id, group_id, bank_code, intake_enabled, replies_enabled,
                                            updated_by, updated_at)
  VALUES (p_account, p_group, p_bank_code, p_intake, p_replies, p_actor, coalesce(p_now, now()))
  ON CONFLICT (account_id, group_id) DO UPDATE
     SET bank_code = excluded.bank_code, intake_enabled = excluded.intake_enabled,
         replies_enabled = excluded.replies_enabled, updated_by = excluded.updated_by,
         updated_at = excluded.updated_at;
END;
$$;

-- The inbound hook (no actor): one group's link, or no row for an
-- unlinked group, a submission group's mirror or a personal-number
-- group (388).
CREATE OR REPLACE FUNCTION public.desk_group_link_for_group(p_account uuid, p_group uuid)
RETURNS TABLE (bank_code text, intake_enabled boolean, replies_enabled boolean, bank_name text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT l.bank_code, l.intake_enabled, l.replies_enabled, b.name
    FROM public.desk_group_links l
    JOIN public.case_banks b ON b.account_id = l.account_id AND b.code = l.bank_code
   WHERE l.account_id = p_account AND l.group_id = p_group
     AND NOT public.desk_group_is_mirror(p_account, p_group)
     AND NOT EXISTS (SELECT 1 FROM public.whatsapp_groups g
                      WHERE g.id = p_group AND g.account_id = p_account
                        AND g.personal_owner_id IS NOT NULL)
$$;
