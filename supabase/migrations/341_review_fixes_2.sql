-- ============================================================
-- 341_review_fixes_2.sql — fixes from the review of migrations 256-299.
--
-- A. Session permissions an admin could misuse
--  A1. api_keys (287): sessions may set revoked_at only from NULL to a
--      time. Before, any admin could write revoked_at = NULL and quietly
--      bring back a key the owner (or another admin) had revoked. A
--      BEFORE UPDATE trigger refuses any change to a revoked_at already
--      set (42501); the service role is unaffected.
--  A2. webhook_endpoints (289): sessions kept UPDATE on url, events,
--      is_active and failure_count, so an admin could re-enable an
--      endpoint 293 switched off, point it anywhere or store unknown
--      events, bypassing the rule that an endpoint is switched on only
--      through the v1 API with a live key. Sessions now hold UPDATE
--      (is_active) only, and a trigger refuses off -> on (42501).
-- B. member_handover (266). RESTATES 266: apply in order, once.
--  B1. Handing over contacts now also moves the owner (user_id) of their
--      unassigned company chats still owned by the leaver, so the new
--      holder sees those chats, not only the customers. The result gains
--      `contact_chats` when above 0.
--  B2. A receiver whose department has its own inbox (HR) is refused
--      chats, deals and contacts from another department, as a giver's
--      already was; owners and admins still receive anything.
-- C. Bells and PDPL
--  C1. response_escalation_sweep (RESTATES 263): an escalated wait whose
--      assignee is then removed or deactivated gets its "nobody is
--      assigned" bell again (256 had lost it); chats already rung at
--      their level still never take a place under the LIMIT.
--  C2. chat_edit_message (RESTATES 307): an edit that removes an @mention
--      also removes that person's mention bell and its unsent push.
--  C3. privacy_broadcast_drafts_export / _erase (RESTATE 263 §8): a
--      last-9-digit match counts only when no other contact of the
--      account has the number (222's call rule,
--      privacy_phone_is_contacts), so one customer's export or erase
--      never reaches another's draft row.
--  C4. webhook_inbox (264) is personal: its payloads hold the customer's
--      number and words. privacy_webhook_inbox_export / _erase join
--      221/222 through privacy_extensions; erase empties the payload and
--      marks the row done (it still recognises a redelivery).
-- D. Smaller fixes
--  D1. describe_meta_failure (RESTATES 292) trims every kind of white
--      space, like describeMetaFailure in TS (btrim strips spaces only).
--  D2. kb_learn_record_draft (RESTATES 318) refuses a question or answer
--      of only tabs or newlines.
--  D3. privacy_retention_failed (RESTATES 282) no longer rings
--      deactivated owners.
--  D4. enforce_conversation_channel (284) gets search_path public,
--      pg_temp, so a temp table cannot shadow whatsapp_config.
--
-- Correction to 297's header: re-running 123 after 297 does not undo it
-- quietly. It recreates the two-argument case_doc_request_begin beside
-- 297's, and every two-argument call fails as "not unique" until 297 is
-- applied again.
--
-- Apply as a superuser or BYPASSRLS role after 340. Guarded and
-- re-runnable. Asserted by supabase/ci/verify-review-fixes-2.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '341 must be applied by a superuser or BYPASSRLS role';
  END IF;
  IF to_regclass('public.webhook_inbox') IS NULL OR to_regprocedure('public.member_handover(uuid, uuid, text[])') IS NULL THEN
    RAISE EXCEPTION '341: apply 264 and 266 first';
  END IF;
END $$;


-- ---------- A1. A revoked API key stays revoked ----------
-- 287 grants sessions UPDATE (revoked_at) on api_keys under an admin-only
-- USING with no WITH CHECK, so an admin could set revoked_at back to NULL
-- (or move it) and bring any key back, the owner's included. A WITH CHECK
-- cannot see OLD, so a trigger does it: a session (authenticated / anon)
-- may only revoke, NULL -> a time. The service role and postgres are not
-- affected. 315's AFTER trigger api_keys_webhooks_off still fires on the
-- revoke itself.
CREATE OR REPLACE FUNCTION public.api_keys_revoke_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon')
     AND OLD.revoked_at IS NOT NULL
     AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'api key %: a revoked key cannot be restored or changed; make a new key', OLD.id
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.api_keys_revoke_guard() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS api_keys_guard_revoke ON public.api_keys;
CREATE TRIGGER api_keys_guard_revoke
  BEFORE UPDATE OF revoked_at ON public.api_keys
  FOR EACH ROW EXECUTE FUNCTION public.api_keys_revoke_guard();

-- ---------- A2. A session may only switch a webhook off ----------
-- 289 granted sessions UPDATE (url, events, is_active, failure_count), so an
-- admin could, straight through PostgREST, switch an endpoint back on (past
-- 315's live-key rule only when its key is gone), point it at a new url or
-- store events the API would refuse. The app's only session write is
-- PATCH /api/account/webhooks/[id] with { is_active: false }; every other
-- change goes through the v1 API on the service role. So sessions keep
-- UPDATE (is_active) and a trigger refuses false -> true for them. Named
-- "guard" so it fires before 315's webhook_endpoints_key and 293's
-- webhook_endpoints_streak (BEFORE triggers run in name order).
REVOKE UPDATE (url, events, is_active, failure_count) ON public.webhook_endpoints FROM PUBLIC, anon, authenticated;
REVOKE UPDATE ON public.webhook_endpoints FROM PUBLIC, anon, authenticated;
GRANT UPDATE (is_active) ON public.webhook_endpoints TO authenticated;

CREATE OR REPLACE FUNCTION public.webhook_endpoints_session_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon')
     AND NEW.is_active AND NOT OLD.is_active THEN
    RAISE EXCEPTION 'webhook %: a webhook is switched on through the API, with a live API key', OLD.id
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.webhook_endpoints_session_guard() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS webhook_endpoints_guard_session ON public.webhook_endpoints;
CREATE TRIGGER webhook_endpoints_guard_session
  BEFORE UPDATE OF is_active ON public.webhook_endpoints
  FOR EACH ROW EXECUTE FUNCTION public.webhook_endpoints_session_guard();

-- ---------- B. member_handover: contacts take their chats; no handover into an own inbox ----------
-- RESTATES 266's member_handover (apply in order, once); 266's body with
-- two changes, nothing else:
--  B1. The 'contacts' arm also moves those customers' unassigned company
--      chats owned by the leaver (conversations.user_id), so the new
--      holder can see them; counted as contact_chats when any moved.
--      Chats assigned to someone else stay: their contact is not in that
--      arm (it follows its chat, 169), and the assignee already sees them.
--  B2. Between departments, a receiver whose department has its own inbox
--      is refused too (owners and admins still take anything).
-- member_work is unchanged: those chats move with the customers counted.
CREATE OR REPLACE FUNCTION public.member_handover(p_from uuid, p_to uuid, p_what text[])
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_acct      uuid := public.current_account_id();
  v_from_role text;
  v_from_name text;
  v_from_dept text;
  v_to        record;
  v_ids       uuid[];
  n_chats     integer := 0;
  n_tasks     integer := 0;
  n_deals     integer := 0;
  n_contacts  integer := 0;
  n_contact_chats integer := 0;
  v_convs     uuid[];
  v_moved     jsonb;
BEGIN
  IF auth.uid() IS NULL OR v_acct IS NULL OR public.current_role_rank() < 4 THEN
    RAISE EXCEPTION 'This action requires the admin role or higher' USING ERRCODE = '42501';
  END IF;
  IF p_what IS NULL OR cardinality(p_what) = 0
     OR NOT p_what <@ ARRAY['chats', 'tasks', 'deals', 'contacts'] THEN
    RAISE EXCEPTION 'Choose what to hand over: chats, tasks, deals or contacts' USING ERRCODE = '22023';
  END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_from = p_to THEN
    RAISE EXCEPTION 'Choose someone else to hand the work to' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('member_handover:' || v_acct::text, 0));
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(public.inbox_department_lock_key(v_acct));

  SELECT p.account_role::text, nullif(btrim(p.full_name), ''), p.department
    INTO v_from_role, v_from_name, v_from_dept
    FROM public.profiles p WHERE p.user_id = p_from AND p.account_id = v_acct;
  IF NOT FOUND THEN
    PERFORM public.raise_not_a_member(p_from);
  END IF;
  IF v_from_role = 'bank_guest' THEN
    RAISE EXCEPTION 'A bank guest has no work to hand over' USING ERRCODE = '22023';
  END IF;
  SELECT p.id, p.account_role::text AS role, p.deactivated_at, p.department INTO v_to
    FROM public.profiles p WHERE p.user_id = p_to AND p.account_id = v_acct;
  IF NOT FOUND THEN
    PERFORM public.raise_not_a_member(p_to);
  END IF;
  IF v_to.deactivated_at IS NOT NULL THEN
    RAISE EXCEPTION 'The person receiving the work is deactivated' USING ERRCODE = '22023';
  END IF;
  IF v_to.role NOT IN ('owner', 'admin', 'team_leader', 'agent') THEN
    RAISE EXCEPTION 'Work can only be handed to an agent, team leader, admin or owner' USING ERRCODE = '22023';
  END IF;
  -- Between departments (192), tasks aside: a restricted one has no sales
  -- areas, and one with its own inbox (HR) keeps its chats, and takes in
  -- none from elsewhere (341: the moved chats would land in its inbox,
  -- their customers with them). Colleagues of the same department take
  -- everything over, owners and admins always.
  IF p_what && ARRAY['chats', 'deals', 'contacts']
     AND v_to.role NOT IN ('owner', 'admin')
     AND v_to.department IS DISTINCT FROM v_from_dept THEN
    IF public.department_restricted(v_acct, v_to.department) THEN
      RAISE EXCEPTION 'This person''s department has no access to sales: they can only take over tasks'
        USING ERRCODE = '22023';
    END IF;
    IF public.department_own_inbox(v_acct, v_from_dept) THEN
      RAISE EXCEPTION 'This person''s department has its own inbox: hand their work to a colleague there, an admin or the owner'
        USING ERRCODE = '22023';
    END IF;
    IF public.department_own_inbox(v_acct, v_to.department) THEN
      RAISE EXCEPTION 'The receiving person''s department has its own inbox: hand this work to a colleague in the same department, an admin or the owner'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  PERFORM pg_catalog.set_config('app.member_handover', 'on', true);

  IF 'chats' = ANY (p_what) THEN
    v_ids := ARRAY(
      SELECT c.id FROM public.conversations c
       WHERE c.account_id = v_acct AND c.assigned_agent_id = p_from AND c.personal_owner_id IS NULL
       ORDER BY c.id FOR NO KEY UPDATE);
    -- 169's trigger moves each contact as its chat moves.
    PERFORM 1 FROM public.contacts k
      WHERE k.account_id = v_acct
        AND k.id IN (SELECT c.contact_id FROM public.conversations c WHERE c.id = ANY (v_ids))
      ORDER BY k.id FOR NO KEY UPDATE;
    UPDATE public.conversations c SET assigned_agent_id = p_to WHERE c.id = ANY (v_ids);
    GET DIAGNOSTICS n_chats = ROW_COUNT;
  END IF;

  IF 'contacts' = ANY (p_what) THEN
    -- 341: their company chats owned by the leaver go with them, or the
    -- new holder sees the customer but not the chat (the chat's owner is
    -- conversations.user_id). Such a contact has no assigned company chat,
    -- so these are all unassigned. Chats before contacts, as above.
    v_convs := ARRAY(
      SELECT c.id FROM public.conversations c
       WHERE c.account_id = v_acct AND c.user_id = p_from
         AND c.personal_owner_id IS NULL AND c.assigned_agent_id IS NULL
         AND c.contact_id IN (
           SELECT k.id FROM public.contacts k
            WHERE k.account_id = v_acct AND k.user_id = p_from)
       ORDER BY c.id FOR NO KEY UPDATE);
    v_ids := ARRAY(
      SELECT k.id FROM public.contacts k
       WHERE k.account_id = v_acct AND k.user_id = p_from
         AND NOT EXISTS (SELECT 1 FROM public.conversations c
                          WHERE c.contact_id = k.id AND c.account_id = v_acct
                            AND c.personal_owner_id IS NULL
                            AND c.assigned_agent_id IS NOT NULL)
       ORDER BY k.id FOR NO KEY UPDATE);
    UPDATE public.contacts k SET user_id = p_to WHERE k.id = ANY (v_ids);
    GET DIAGNOSTICS n_contacts = ROW_COUNT;
    -- Only user_id changes: 169's trigger watches assigned_agent_id alone.
    UPDATE public.conversations c SET user_id = p_to
     WHERE c.id = ANY (v_convs) AND c.contact_id = ANY (v_ids)
       AND c.user_id = p_from AND c.assigned_agent_id IS NULL;
    GET DIAGNOSTICS n_contact_chats = ROW_COUNT;
  END IF;

  IF 'tasks' = ANY (p_what) THEN
    v_ids := ARRAY(
      SELECT t.id FROM public.tasks t
       WHERE t.account_id = v_acct AND t.assigned_to = p_from AND t.status = 'open'
       ORDER BY t.id FOR NO KEY UPDATE);
    UPDATE public.tasks t SET assigned_to = p_to WHERE t.id = ANY (v_ids);
    GET DIAGNOSTICS n_tasks = ROW_COUNT;
  END IF;

  IF 'deals' = ANY (p_what) THEN
    v_ids := ARRAY(
      SELECT d.id FROM public.deals d
       WHERE d.account_id = v_acct AND d.status = 'open'
         AND public.deal_owner(d.assigned_to, d.user_id) = p_from
       ORDER BY d.id FOR NO KEY UPDATE);
    -- The assignee is the owner, so the creator (user_id) stays (080).
    UPDATE public.deals d SET assigned_to = v_to.id WHERE d.id = ANY (v_ids);
    GET DIAGNOSTICS n_deals = ROW_COUNT;
  END IF;

  PERFORM pg_catalog.set_config('app.member_handover', '', true);

  -- contact_chats (341): the customers' unassigned chats that went with
  -- them; only present when some did, so the four counts keep their shape.
  v_moved := jsonb_build_object(
    'chats', n_chats, 'tasks', n_tasks, 'deals', n_deals, 'contacts', n_contacts)
    || CASE WHEN n_contact_chats > 0
            THEN jsonb_build_object('contact_chats', n_contact_chats)
            ELSE '{}'::jsonb END;
  IF n_chats + n_tasks + n_deals + n_contacts = 0 THEN
    RETURN v_moved;
  END IF;

  IF p_to <> auth.uid() THEN
    INSERT INTO public.notifications (account_id, user_id, type, actor_user_id, title, body, meta)
    VALUES (v_acct, p_to, 'work_handed_over', auth.uid(), 'Work handed over to you',
      concat_ws(', ',
        CASE WHEN n_chats > 0 THEN n_chats || CASE WHEN n_chats = 1 THEN ' chat' ELSE ' chats' END END,
        CASE WHEN n_tasks > 0 THEN n_tasks || CASE WHEN n_tasks = 1 THEN ' task' ELSE ' tasks' END END,
        CASE WHEN n_deals > 0 THEN n_deals || CASE WHEN n_deals = 1 THEN ' deal' ELSE ' deals' END END,
        CASE WHEN n_contacts > 0 THEN n_contacts || CASE WHEN n_contacts = 1 THEN ' customer' ELSE ' customers' END END)
        || ' from ' || coalesce(v_from_name, 'a colleague'),
      jsonb_build_object('from', p_from) || v_moved);
  END IF;

  -- name: how the audit screen shows someone with no profile left (092).
  INSERT INTO public.workspace_audit (account_id, actor_id, action, target_user_id, detail)
  VALUES (v_acct, auth.uid(), 'work_handed_over', p_from,
          jsonb_strip_nulls(jsonb_build_object('to', p_to, 'name', v_from_name)) || v_moved);
  RETURN v_moved;
END;
$$;

REVOKE ALL ON FUNCTION public.member_handover(uuid, uuid, text[]) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.member_handover(uuid, uuid, text[]) TO authenticated;

-- ---------- C1. An escalated wait still rings "nobody is assigned" (RESTATES 263) ----------
-- 263's body (237, 256), except the pre-filter: a chat already rung at
-- 'escalated' is left out only while its assignee is still live staff.
-- Removed or deactivated afterwards, its level is 'unassigned' and owners
-- and admins are rung once, as 237 did. Chats rung at their current level
-- still never reach the LIMIT (256). Apply in order, once.

CREATE OR REPLACE FUNCTION public.response_escalation_sweep()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  s           record;
  c           record;
  v_mins      integer;
  v_assignee  uuid;
  v_name      text;
  v_leaders   uuid[];
  v_meta      jsonb;
  v_wait      text;
  n_accounts  integer := 0;
  n_failed    integer := 0;
  n_chats     integer := 0;
  n_bells     integer := 0;
  n_trimmed   integer := 0;
BEGIN
  FOR s IN
    SELECT r.account_id, r.timezone, r.hours, r.target_minutes,
           -- 263: waits from before the switch went on ring nobody.
           coalesce(r.enabled_at, now()) AS enabled_at
      FROM public.response_settings r
      JOIN public.accounts a ON a.id = r.account_id
     WHERE r.enabled
       AND a.archived_at IS NULL
  LOOP
    n_accounts := n_accounts + 1;
    BEGIN
      -- Each chat's level is worked out before the LIMIT (256): business
      -- minutes, and whether its assignee is live staff here (else it is
      -- 'unassigned'). Chats under target, or already rung at their
      -- level, are left out so they cannot crowd out newer waits.
      FOR c IN
        SELECT q.id, q.contact_id, q.assigned_agent_id, q.since, q.who, q.mins
          FROM (
            SELECT cv.id, cv.contact_id, cv.assigned_agent_id,
                   cv.customer_waiting_since AS since,
                   coalesce(nullif(btrim(ct.name), ''), ct.phone, 'A customer') AS who,
                   bm.mins,
                   CASE
                     WHEN NOT EXISTS (
                       SELECT 1 FROM public.profiles p
                        WHERE p.user_id = cv.assigned_agent_id
                          AND p.account_id = s.account_id
                          AND p.deactivated_at IS NULL
                          AND p.account_role <> 'bank_guest') THEN 'unassigned'
                     WHEN bm.mins >= 2 * s.target_minutes THEN 'escalated'
                     ELSE 'target'
                   END AS level
              FROM public.conversations cv
              LEFT JOIN public.contacts ct ON ct.id = cv.contact_id
             CROSS JOIN LATERAL (
               SELECT public.response_business_minutes(
                        s.hours, s.timezone, cv.customer_waiting_since, now()) AS mins) bm
             WHERE cv.account_id = s.account_id
               AND cv.customer_waiting_since IS NOT NULL
               AND cv.personal_owner_id IS NULL
               AND cv.status <> 'closed'
               AND cv.customer_waiting_since <= now() - make_interval(mins => s.target_minutes)
               AND cv.customer_waiting_since >= now() - interval '7 days'
               AND cv.customer_waiting_since >= s.enabled_at
               -- 341: an escalated wait is done only while its assignee is
               -- still live staff here. Once they are removed or
               -- deactivated the chat's level is 'unassigned', and the
               -- per-level check below decides (237 rang owners and admins).
               AND NOT (
                 EXISTS (
                   SELECT 1 FROM public.response_escalations e
                    WHERE e.conversation_id = cv.id
                      AND e.waiting_since = cv.customer_waiting_since
                      AND e.level = 'escalated')
                 AND EXISTS (
                   SELECT 1 FROM public.profiles p
                    WHERE p.user_id = cv.assigned_agent_id
                      AND p.account_id = s.account_id
                      AND p.deactivated_at IS NULL
                      AND p.account_role <> 'bank_guest'))
          ) q
         WHERE q.mins >= s.target_minutes
           AND NOT EXISTS (
             SELECT 1 FROM public.response_escalations e
              WHERE e.conversation_id = q.id
                AND e.waiting_since = q.since
                AND e.level = q.level)
         ORDER BY q.since
         LIMIT 500
      LOOP
        v_mins := c.mins;
        CONTINUE WHEN v_mins < s.target_minutes;
        n_chats := n_chats + 1;
        v_wait := public.response_minutes_label(v_mins);

        -- A live, non-guest assignee in this workspace, else none.
        SELECT p.user_id, coalesce(nullif(btrim(p.full_name), ''), p.email)
          INTO v_assignee, v_name
          FROM public.profiles p
         WHERE p.user_id = c.assigned_agent_id
           AND p.account_id = s.account_id
           AND p.deactivated_at IS NULL
           AND p.account_role <> 'bank_guest'
         LIMIT 1;
        IF NOT FOUND THEN
          v_assignee := NULL;
          v_name := NULL;
        END IF;

        v_meta := jsonb_build_object(
          'waiting_since', c.since,
          'business_minutes', v_mins,
          'target_minutes', s.target_minutes,
          'assignee_id', v_assignee);

        IF v_assignee IS NULL THEN
          n_bells := n_bells + public.response_ring(
            s.account_id, c.id, c.contact_id, c.since, 'unassigned',
            public.response_admins(s.account_id), v_mins,
            'response_unassigned',
            'A customer is waiting and nobody is assigned',
            c.who || ' has waited ' || v_wait || ' (business hours) with no one assigned.',
            v_meta || jsonb_build_object('level', 'unassigned'));
          CONTINUE;
        END IF;

        n_bells := n_bells + public.response_ring(
          s.account_id, c.id, c.contact_id, c.since, 'target',
          ARRAY[v_assignee], v_mins,
          'response_target_missed',
          'A customer is waiting for your reply',
          c.who || ' has waited ' || v_wait || ' (business hours), past the '
            || public.response_minutes_label(s.target_minutes) || ' target.',
          v_meta || jsonb_build_object('level', 'target'));

        IF v_mins >= 2 * s.target_minutes THEN
          SELECT coalesce(array_agg(DISTINCT t.leader_user_id), '{}')
            INTO v_leaders
            FROM public.team_members tm
            JOIN public.teams t ON t.id = tm.team_id AND t.account_id = s.account_id
            JOIN public.profiles lp ON lp.user_id = t.leader_user_id
                                   AND lp.account_id = s.account_id
                                   AND lp.deactivated_at IS NULL
           WHERE tm.account_id = s.account_id
             AND tm.user_id = v_assignee
             AND t.leader_user_id IS NOT NULL
             AND t.leader_user_id <> v_assignee;
          IF cardinality(v_leaders) = 0 THEN
            v_leaders := public.response_admins(s.account_id);
          END IF;
          n_bells := n_bells + public.response_ring(
            s.account_id, c.id, c.contact_id, c.since, 'escalated',
            v_leaders, v_mins,
            'response_escalated',
            'A customer has waited twice the target',
            c.who || ' has waited ' || v_wait || ' (business hours) for '
              || coalesce(v_name, 'their agent') || '.',
            v_meta || jsonb_build_object('level', 'escalated'));
        END IF;
      END LOOP;
    EXCEPTION WHEN OTHERS THEN
      n_failed := n_failed + 1;
      RAISE WARNING 'response_escalation_sweep: account % failed: % (%)',
        s.account_id, SQLERRM, SQLSTATE;
    END;
  END LOOP;

  DELETE FROM public.response_escalations
   WHERE id IN (SELECT e.id FROM public.response_escalations e
                 WHERE e.created_at < now() - interval '14 days'
                 LIMIT 5000);
  GET DIAGNOSTICS n_trimmed = ROW_COUNT;

  RETURN jsonb_build_object(
    'accounts', n_accounts,
    'failed', n_failed,
    'chats', n_chats,
    'notifications', n_bells,
    'trimmed', n_trimmed);
END $function$;

-- ---------- C2. An edit that drops a mention drops its bell (RESTATES 307) ----------
-- 307's body (277), plus: the people whose mention this edit removed lose
-- their 'mention' chat_notifications row, their chat_mention bell for this
-- message and that bell's undelivered push. Other kinds (DM, thread reply,
-- broadcast) and people still named are untouched. CREATE OR REPLACE keeps
-- 277's grants (authenticated only). Apply in order, once.

CREATE OR REPLACE FUNCTION public.chat_edit_message(p_message uuid, p_body text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_msg      public.internal_messages;
  v_mentions uuid[];
  v_removed  uuid[];
BEGIN
  SELECT * INTO v_msg FROM public.internal_messages WHERE id = p_message FOR UPDATE;
  IF NOT FOUND OR NOT public.chat_can_read_channel(v_msg.channel_id) THEN
    RAISE EXCEPTION 'chat_edit_message: message not found' USING ERRCODE = 'P0002';
  END IF;
  IF v_msg.author_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'chat_edit_message: only the author can edit' USING ERRCODE = '42501';
  END IF;
  IF v_msg.deleted_at IS NOT NULL OR v_msg.erased_at IS NOT NULL THEN
    RAISE EXCEPTION 'chat_edit_message: message was deleted' USING ERRCODE = '42501';
  END IF;
  PERFORM public.chat_assert_can_write(v_msg.channel_id, false);
  -- 157: only the author edits, so edit_own and the edit window always apply.
  PERFORM public.chat_assert_permission(v_msg.account_id, 'edit_own');
  PERFORM public.chat_assert_window(v_msg, 'edit');
  UPDATE public.internal_messages SET body = p_body WHERE id = p_message;
  -- The bell rows keep a copy of the body: rebuild it from the new text,
  -- or a recipient keeps reading what was edited away (the edit history
  -- is owner/admin only).
  UPDATE public.notifications
     SET body = public.chat_bell_body(p_body, v_msg.account_id)
   WHERE account_id = v_msg.account_id
     AND type IN ('chat_mention','chat_dm','chat_thread_reply','chat_broadcast')
     AND meta->>'message_id' = p_message::text
     -- 307: not the bell of somebody who may no longer read the channel
     AND public.chat_user_can_read_channel(v_msg.channel_id, user_id, true);

  -- 277: the mentions are those of the new text, by chat_post_message's
  -- rules. @channel / @here are not recalculated: an edit notifies nobody
  -- but the people it names.
  SELECT coalesce(array_agg(DISTINCT (t[1])::uuid), '{}') INTO v_mentions
    FROM regexp_matches(p_body, '<@([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})>', 'g') t;
  WITH gone AS (
    DELETE FROM public.message_mentions
     WHERE message_id = p_message AND user_id <> ALL (v_mentions)
    RETURNING user_id)
  SELECT coalesce(array_agg(DISTINCT user_id), '{}') INTO v_removed FROM gone;
  -- 341: a person this edit no longer names loses the mention's bell,
  -- and its push if it has not gone out (push_on_notification tags it
  -- 'bell:<id>'). A DM, thread-reply or broadcast bell stays.
  IF cardinality(v_removed) > 0 THEN
    DELETE FROM public.chat_notifications
     WHERE message_id = p_message AND kind = 'mention'
       AND user_id = ANY (v_removed);
    WITH b AS (
      DELETE FROM public.notifications
       WHERE account_id = v_msg.account_id
         AND type = 'chat_mention'
         AND meta->>'message_id' = p_message::text
         AND user_id = ANY (v_removed)
      RETURNING id, user_id)
    DELETE FROM public.push_outbox o
     USING b
     WHERE o.tag = 'bell:' || b.id
       AND o.user_id = b.user_id
       AND o.account_id = v_msg.account_id
       AND o.sent_at IS NULL;
  END IF;
  -- Only a mention this edit added rings, and nobody this message has
  -- already rung (as a mention, a DM, a thread reply or a broadcast).
  WITH added AS (
    INSERT INTO public.message_mentions (message_id, user_id)
    SELECT p_message, u FROM unnest(v_mentions) u
     WHERE public.chat_user_can_read_channel(v_msg.channel_id, u, true)
    ON CONFLICT DO NOTHING
    RETURNING user_id)
  INSERT INTO public.chat_notifications (user_id, account_id, message_id, kind)
  SELECT a.user_id, v_msg.account_id, p_message, 'mention'
    FROM added a WHERE a.user_id <> v_msg.author_id
  ON CONFLICT (user_id, message_id) DO NOTHING;
END $function$;

-- ---------- C3. Draft rows: another contact's number is theirs (RESTATES 263 §8) ----------
-- A last-9-digit match counts only when no other contact of the account
-- holds that number exactly (222's call match, pbx_phone_variants on
-- phone_normalized). An exact digit match always counts. The helper is
-- shared with C4. Apply in order, once.

CREATE OR REPLACE FUNCTION public.privacy_phone_is_contacts(
  p_account uuid, p_contact uuid, p_digits text, p_phone text)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_digits IS NULL OR public.privacy_digits(p_phone) IS NULL THEN false
    WHEN public.privacy_digits(p_phone) = p_digits THEN true
    ELSE length(public.privacy_digits(p_phone)) >= 9 AND length(p_digits) >= 9
     AND right(public.privacy_digits(p_phone), 9) = right(p_digits, 9)
     AND NOT EXISTS (
       SELECT 1 FROM public.contacts o
        WHERE o.account_id = p_account
          AND o.id <> p_contact
          AND o.phone_normalized = ANY (public.pbx_phone_variants(public.privacy_digits(p_phone))))
  END
$$;
REVOKE ALL ON FUNCTION public.privacy_phone_is_contacts(uuid, uuid, text, text)
FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.privacy_broadcast_drafts_erase(p_account uuid, p_contact uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_digits text;
  v_n int := 0;
BEGIN
  SELECT public.privacy_digits(coalesce(c.phone_normalized, c.phone)) INTO v_digits
    FROM public.contacts c
   WHERE c.account_id = p_account AND c.id = p_contact;
  IF v_digits IS NOT NULL THEN
    DELETE FROM public.broadcast_drafts d
     WHERE d.account_id = p_account
       AND jsonb_typeof(d.state -> 'audience' -> 'csvContacts') = 'array'
       AND EXISTS (
         SELECT 1 FROM jsonb_array_elements(d.state -> 'audience' -> 'csvContacts') e
          WHERE jsonb_typeof(e) = 'object'
            AND public.privacy_phone_is_contacts(p_account, p_contact, v_digits, e ->> 'phone'));
    GET DIAGNOSTICS v_n = ROW_COUNT;
  END IF;
  RETURN jsonb_build_object('counts', jsonb_build_object('broadcast_drafts', v_n),
                            'objects', '[]'::jsonb);
END;
$function$;

CREATE OR REPLACE FUNCTION public.privacy_broadcast_drafts_export(p_account uuid, p_contact uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  WITH c AS (
    SELECT public.privacy_digits(coalesce(ct.phone_normalized, ct.phone)) AS digits
      FROM public.contacts ct
     WHERE ct.account_id = p_account AND ct.id = p_contact
  )
  SELECT jsonb_build_object('broadcast_drafts', coalesce(jsonb_agg(
           jsonb_build_object('broadcast_id', d.broadcast_id, 'updated_at', d.updated_at,
                              'csv_row', e.row) ORDER BY d.updated_at), '[]'::jsonb))
    FROM c
    JOIN public.broadcast_drafts d ON d.account_id = p_account
   CROSS JOIN LATERAL jsonb_array_elements(
           CASE WHEN jsonb_typeof(d.state -> 'audience' -> 'csvContacts') = 'array'
                THEN d.state -> 'audience' -> 'csvContacts' ELSE '[]'::jsonb END) AS e(row)
   WHERE c.digits IS NOT NULL
     AND jsonb_typeof(e.row) = 'object'
     AND public.privacy_phone_is_contacts(p_account, p_contact, c.digits, e.row ->> 'phone')
$function$;


REVOKE ALL ON FUNCTION public.privacy_broadcast_drafts_export(uuid, uuid),
  public.privacy_broadcast_drafts_erase(uuid, uuid)
FROM PUBLIC, anon, authenticated, service_role;

-- ---------- C4. webhook_inbox joins PDPL export and erase ----------
-- 264's rows hold a raw inbound event until it is done (a dead one 14
-- days): the customer's number and words. The number is at
-- message.from (message), status.recipientPhone (status),
-- ownSend.peerPhone (own_send) or message.senderWaId (group_message).
-- Export lists the rows naming the contact's number (C3's match); erase
-- settles them as done with the payload emptied, as webhook_inbox_settle
-- does, so the row still recognises a redelivery for its 24 h and is
-- never processed.

CREATE OR REPLACE FUNCTION public.privacy_webhook_inbox_export(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH c AS (
    SELECT public.privacy_digits(coalesce(ct.phone_normalized, ct.phone)) AS digits
      FROM public.contacts ct
     WHERE ct.account_id = p_account AND ct.id = p_contact
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'kind', w.kind, 'provider', w.provider, 'payload', w.payload,
           'received_at', w.received_at, 'done_at', w.done_at, 'dead_at', w.dead_at)
           ORDER BY w.received_at, w.id), '[]'::jsonb)
    FROM c
    JOIN public.webhook_inbox w ON w.account_id = p_account
   WHERE c.digits IS NOT NULL
     AND public.privacy_phone_is_contacts(p_account, p_contact, c.digits,
           coalesce(w.payload -> 'message' ->> 'from',
                    w.payload -> 'status' ->> 'recipientPhone',
                    w.payload -> 'ownSend' ->> 'peerPhone',
                    w.payload -> 'message' ->> 'senderWaId'))
$$;

CREATE OR REPLACE FUNCTION public.privacy_webhook_inbox_erase(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_digits text;
  v_n integer := 0;
BEGIN
  SELECT public.privacy_digits(coalesce(c.phone_normalized, c.phone)) INTO v_digits
    FROM public.contacts c
   WHERE c.account_id = p_account AND c.id = p_contact;
  IF v_digits IS NOT NULL THEN
    UPDATE public.webhook_inbox w
       SET payload = '{}'::jsonb, done_at = coalesce(w.done_at, now()), dead_at = NULL,
           claimed_at = NULL, last_error = 'erased'
     WHERE w.account_id = p_account
       AND w.payload <> '{}'::jsonb
       AND public.privacy_phone_is_contacts(p_account, p_contact, v_digits,
             coalesce(w.payload -> 'message' ->> 'from',
                      w.payload -> 'status' ->> 'recipientPhone',
                      w.payload -> 'ownSend' ->> 'peerPhone',
                      w.payload -> 'message' ->> 'senderWaId'));
    GET DIAGNOSTICS v_n = ROW_COUNT;
  END IF;
  RETURN jsonb_build_object('counts', jsonb_build_object('webhook_inbox', v_n),
                            'objects', '[]'::jsonb);
END;
$$;

INSERT INTO public.privacy_extensions (name, export_fn, erase_fn, added_in)
VALUES ('webhook_inbox', 'privacy_webhook_inbox_export', 'privacy_webhook_inbox_erase', '341')
ON CONFLICT (name) DO UPDATE SET export_fn = excluded.export_fn, erase_fn = excluded.erase_fn;

REVOKE ALL ON FUNCTION public.privacy_webhook_inbox_export(uuid, uuid),
  public.privacy_webhook_inbox_erase(uuid, uuid)
FROM PUBLIC, anon, authenticated, service_role;

-- ---------- D1. describe_meta_failure trims like its TS mirror ----------
-- btrim() strips spaces only; describeMetaFailure (src/lib/whatsapp/
-- meta-failure.ts) uses String.trim(), which strips every kind of white
-- space, so a Meta title of only a newline gave two reasons for one
-- failure. RESTATES 292's body with each btrim(x) replaced by a
-- [[:space:]] trim: apply in order, once.
CREATE OR REPLACE FUNCTION public.describe_meta_failure(
  p_code    text,
  p_title   text,
  p_details text
)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public, pg_temp
AS $$
  SELECT CASE nullif(regexp_replace(p_code, '^[[:space:]]+|[[:space:]]+$', '', 'g'), '')
    WHEN '131049' THEN 'Meta is limiting marketing messages to this person to keep engagement healthy. Do not retry soon. (Meta 131049)'
    WHEN '131026' THEN 'Undeliverable: the number is not on WhatsApp, runs an old app version, or has not accepted the latest terms. (Meta 131026)'
    WHEN '130472' THEN 'Not delivered: the person is in a Meta marketing experiment that holds back some messages. (Meta 130472)'
    WHEN '131047' THEN 'The 24-hour service window is closed. Send an approved template instead. (Meta 131047)'
    WHEN '131031' THEN 'The WhatsApp Business Account is locked. Check WhatsApp Manager for restrictions or pending verification. (Meta 131031)'
    WHEN '131042' THEN 'Meta could not charge for this message. The account owner must check the payment method in Meta Business settings. (Meta 131042)'
    WHEN '131048' THEN 'Meta is limiting this number because people blocked or reported earlier messages. Check its quality in WhatsApp Manager. (Meta 131048)'
    WHEN '131050' THEN 'This person chose to stop receiving marketing messages from this business. Do not retry. (Meta 131050)'
    WHEN '131053' THEN 'WhatsApp could not use the picture or file of this message. (Meta 131053)'
    WHEN '131056' THEN 'Too many messages to this person in a short time. Wait a few minutes. (Meta 131056)'
    WHEN '130429' THEN 'Too many messages from this number in a short time. Try again later. (Meta 130429)'
    WHEN '132015' THEN 'Meta paused this template because of low quality. Use another one. (Meta 132015)'
    WHEN '132016' THEN 'Meta disabled this template for good. Use another one. (Meta 132016)'
    WHEN '368' THEN 'Meta has blocked this WhatsApp Business Account for a policy violation. Check WhatsApp Manager. (Meta 368)'
    ELSE CASE
      WHEN nullif(regexp_replace(p_code, '^[[:space:]]+|[[:space:]]+$', '', 'g'), '') IS NOT NULL
       AND coalesce(nullif(regexp_replace(p_title, '^[[:space:]]+|[[:space:]]+$', '', 'g'), ''), nullif(regexp_replace(p_details, '^[[:space:]]+|[[:space:]]+$', '', 'g'), '')) IS NOT NULL
        THEN format('Meta %s: %s', regexp_replace(p_code, '^[[:space:]]+|[[:space:]]+$', '', 'g'),
                    coalesce(nullif(regexp_replace(p_title, '^[[:space:]]+|[[:space:]]+$', '', 'g'), ''), nullif(regexp_replace(p_details, '^[[:space:]]+|[[:space:]]+$', '', 'g'), '')))
      WHEN nullif(regexp_replace(p_code, '^[[:space:]]+|[[:space:]]+$', '', 'g'), '') IS NOT NULL
        THEN 'Meta ' || regexp_replace(p_code, '^[[:space:]]+|[[:space:]]+$', '', 'g')
      WHEN coalesce(nullif(regexp_replace(p_title, '^[[:space:]]+|[[:space:]]+$', '', 'g'), ''), nullif(regexp_replace(p_details, '^[[:space:]]+|[[:space:]]+$', '', 'g'), '')) IS NOT NULL
        THEN 'Meta: ' || coalesce(nullif(regexp_replace(p_title, '^[[:space:]]+|[[:space:]]+$', '', 'g'), ''), nullif(regexp_replace(p_details, '^[[:space:]]+|[[:space:]]+$', '', 'g'), ''))
      ELSE 'Meta reported the message as failed without giving a reason.'
    END
  END
$$;

-- ---------- D2. kb_learn_record_draft: a blank question or answer is refused ----------
-- btrim(x) = '' let a question or answer of only a tab or newline through
-- (CLAUDE.md, SQL habits). RESTATES 318's body with the two blank checks
-- changed: apply in order, once.
CREATE OR REPLACE FUNCTION public.kb_learn_record_draft(
  p_account        uuid,
  p_topic_id       uuid,
  p_topic_key      text,
  p_gap_ids        uuid[],
  p_ref            text,
  p_question       text,
  p_answer_en      text,
  p_answer_ar      text,
  p_notes          text,
  p_evidence_count integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_gaps  uuid[];
  v_entry uuid;
BEGIN
  -- One writer per account at a time: the "already" check and the
  -- insert cannot interleave with another run's.
  PERFORM pg_advisory_xact_lock(hashtext('kb_learn:' || coalesce(p_account::text, '')));

  IF NOT EXISTS (SELECT 1 FROM public.kb_learn_settings
                  WHERE account_id = p_account AND enabled) THEN
    RETURN jsonb_build_object('status', 'disabled');
  END IF;

  IF p_ref IS NULL OR p_ref !~ '^LRN-[A-Z0-9]{6,12}$'
     OR p_topic_key IS NULL OR p_topic_key !~ '^[0-9a-f]{64}$'
     OR p_question IS NULL OR p_question ~ '^[[:space:]]*$' OR char_length(p_question) > 2000
     OR p_answer_en IS NULL OR p_answer_en ~ '^[[:space:]]*$' OR char_length(p_answer_en) > 4000
     OR char_length(coalesce(p_answer_ar, '')) > 4000
     OR char_length(coalesce(p_notes, '')) > 1000
     OR p_evidence_count IS NULL OR p_evidence_count NOT BETWEEN 1 AND 50 THEN
    RETURN jsonb_build_object('status', 'invalid');
  END IF;

  -- Only this account's gaps count.
  SELECT coalesce(array_agg(DISTINCT g.id), '{}') INTO v_gaps
    FROM public.ai_knowledge_gaps g
   WHERE g.account_id = p_account AND g.id = ANY (coalesce(p_gap_ids, '{}'));
  IF cardinality(v_gaps) = 0 THEN
    RETURN jsonb_build_object('status', 'invalid');
  END IF;

  IF public.kb_learn_topic_drafted(p_account, v_gaps, p_topic_key) THEN
    RETURN jsonb_build_object('status', 'already');
  END IF;

  BEGIN
    INSERT INTO public.kb_entries
      (account_id, ref, audience, category, question, answer_en, answer_ar,
       status, handoff_after, source, reviewer_notes)
    VALUES
      (p_account, p_ref, 'prospective_client', '', btrim(p_question), btrim(p_answer_en),
       nullif(btrim(coalesce(p_answer_ar, '')), ''),
       'draft', false, 'learned', nullif(btrim(coalesce(p_notes, '')), ''))
    RETURNING id INTO v_entry;
  EXCEPTION WHEN unique_violation THEN
    RETURN jsonb_build_object('status', 'ref_taken');
  END;

  INSERT INTO public.kb_learned_drafts
    (account_id, topic_id, topic_key, gap_ids, entry_id, evidence_count, draft_answer_en)
  VALUES
    (p_account, p_topic_id, p_topic_key, v_gaps, v_entry, p_evidence_count,
     btrim(p_answer_en));

  RETURN jsonb_build_object('status', 'drafted', 'entry_id', v_entry);
END $$;

-- ---------- D3. The retention-failure bell skips deactivated owners ----------
-- RESTATES 282's privacy_retention_failed with deactivated_at IS NULL on
-- the owners it rings: apply in order, once.
CREATE OR REPLACE FUNCTION public.privacy_retention_failed(p_account uuid, p_code text)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_ring boolean;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('privacy_retention_failed:' || p_account::text, 282));
  v_ring := NOT EXISTS (SELECT 1 FROM public.privacy_requests r
                         WHERE r.account_id = p_account AND r.kind = 'retention_failed'
                           AND r.detail -> 'rang' = 'true'::jsonb AND r.at > now() - interval '23 hours');
  IF v_ring THEN
    BEGIN
      INSERT INTO public.notifications (account_id, user_id, type, title, body)
      SELECT p_account, p.user_id, 'retention_failed', 'Automatic data removal failed',
             'The daily retention sweep stopped with an error. It is tried again automatically; see Settings, Privacy.'
        FROM public.profiles p WHERE p.account_id = p_account AND p.account_role = 'owner'
           AND p.deactivated_at IS NULL;
    EXCEPTION WHEN OTHERS THEN
      v_ring := false;  -- the row below still records the failure
    END;
  END IF;
  IF v_ring OR public.privacy_retention_last_run(p_account) ->> 'mode' IS DISTINCT FROM 'failed' THEN
    INSERT INTO public.privacy_requests (account_id, kind, actor_label, detail)
    VALUES (p_account, 'retention_failed', 'system:retention',
            jsonb_build_object('code', left(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g'), 10), 'rang', v_ring));
  END IF;
  RETURN v_ring;
END;
$$;

-- ---------- D4. enforce_conversation_channel resolves tables in public first ----------
-- 284 made it SECURITY DEFINER with search_path = public; without pg_temp
-- listed, pg_temp is searched first, so a session's temp table named
-- whatsapp_config could shadow the real one.
ALTER FUNCTION public.enforce_conversation_channel() SET search_path = public, pg_temp;
