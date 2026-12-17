-- ============================================================
-- 446_leaver_to_team_leader.sql: a leaver's team leader takes over
--
-- Deactivating somebody takes them off their team (199), and their team
-- leader lost sight of their cases with it: a case in Returned to RO then
-- had nobody who saw the banner (444). Their chats and customers stayed
-- with them until an admin handed them over (266).
--
--  1. member_last_teams: the last team each person left and who led it
--     then. Triggers on team_members and teams write it, so every way out
--     of a team is covered: a deactivation (199), a removal (306), an
--     edit, the team itself being deleted.
--  2. private.member_leader: somebody's team leader, or, once they have
--     no team, the one of their last team.
--  3. private.case_agent_leaders: who leads a case's agent. As before the
--     leader of the agent's team; new: for an agent without a live staff
--     login, member_leader. The functions that say which cases a team
--     leader has (case_role, case_inbox, case_task_overdue,
--     bank_ws_viewer, bank_ws_summary), which submission groups
--     (sg_leads_group_agent), and whom to ask about a case
--     (cwa_leader_of 429, agent_bank_pack_cases 433,
--     change_check_checker 427) read it.
--  4. The Returned to RO banner (444) shows such a case to that leader,
--     with its agent's name, and the settings card counts it for them.
--  5. member_handover_leader: who takes over somebody's chats and
--     customers when they are deactivated. The app asks it, then calls
--     member_handover (266) as the admin. Nothing moves in this file.
--
-- These nine are PATCHED from their live body, as in 286: only the question
-- who leads the agent changes, and a body that is not as this file knows it
-- is refused before anything is changed. Restates two functions of 444.
-- Re-running an earlier file that defines one of them (122 to 185, 427, 429,
-- 433, 444) undoes its part: apply in order, or apply 446 again after it.
--
-- Additive for the previous build. Apply as the functions' owner, a
-- superuser or BYPASSRLS role, before the new build is started. Safe to run
-- twice.
-- Asserted by supabase/ci/verify-leaver-to-team-leader.sql.
-- ============================================================

SET lock_timeout = '5s';

-- ---------- 0. Every refusal, before anything is changed ----------

-- What section 3 changes: the function, the text it has, the text it gets.
-- Gone with the session; the check below and the patch read the same list.
CREATE OR REPLACE FUNCTION pg_temp.leader_patches()
RETURNS TABLE (fn text, ord integer, old_text text, new_text text)
LANGUAGE sql
AS $list$
  VALUES
      ('public.case_role(uuid,uuid)', 1,
$old$EXISTS (SELECT 1 FROM public.teams t
                              JOIN public.team_members m ON m.team_id = t.id
                             WHERE t.account_id = c.account_id AND m.account_id = c.account_id
                               AND m.user_id = c.agent_id AND t.leader_user_id = p_user)$old$,
$new$private.leads_case_agent(c.account_id, c.agent_id, p_user)$new$),
      ('public.case_inbox(uuid,uuid,jsonb,timestamptz,integer,text)', 2,
$old$SELECT coalesce(array_agg(DISTINCT m.user_id), '{}') INTO v_team_agents
      FROM public.teams t
      JOIN public.team_members m ON m.team_id = t.id
     WHERE t.account_id = p_account AND m.account_id = p_account AND t.leader_user_id = p_actor;$old$,
$new$SELECT coalesce(array_agg(DISTINCT l.agent_id), '{}') INTO v_team_agents
      FROM private.case_agent_leaders l
     WHERE l.account_id = p_account AND l.leader_id = p_actor;$new$),
      ('public.case_task_overdue(uuid,uuid,timestamptz)', 3,
$old$SELECT coalesce(array_agg(DISTINCT m.user_id), '{}') INTO v_team_agents
      FROM public.teams t
      JOIN public.team_members m ON m.team_id = t.id
     WHERE t.account_id = p_account AND m.account_id = p_account AND t.leader_user_id = p_actor;$old$,
$new$SELECT coalesce(array_agg(DISTINCT l.agent_id), '{}') INTO v_team_agents
      FROM private.case_agent_leaders l
     WHERE l.account_id = p_account AND l.leader_id = p_actor;$new$),
      ('public.bank_ws_viewer(uuid,uuid)', 4,
$old$(SELECT coalesce(array_agg(DISTINCT m.user_id), '{}')
              FROM public.teams t
              JOIN public.team_members m ON m.team_id = t.id
             WHERE t.account_id = p_account AND m.account_id = p_account AND t.leader_user_id = p_user)$old$,
$new$(SELECT coalesce(array_agg(DISTINCT l.agent_id), '{}')
              FROM private.case_agent_leaders l
             WHERE l.account_id = p_account AND l.leader_id = p_user)$new$),
      ('public.bank_ws_summary(uuid,uuid)', 5,
$old$UNION SELECT t.leader_user_id
            FROM oc JOIN ws ON true
            JOIN public.team_members m ON m.user_id = oc.agent_id AND m.account_id = ws.account_id
            JOIN public.teams t ON t.id = m.team_id AND t.account_id = ws.account_id
           WHERE t.leader_user_id IS NOT NULL$old$,
$new$UNION SELECT l.leader_id
            FROM oc JOIN ws ON true
            JOIN private.case_agent_leaders l ON l.account_id = ws.account_id AND l.agent_id = oc.agent_id
           WHERE l.leader_id IS NOT NULL$new$),
      ('public.bank_ws_summary(uuid,uuid)', 6,
$old$EXISTS (SELECT 1 FROM oc JOIN ws ON true
                               JOIN public.team_members m ON m.user_id = oc.agent_id AND m.account_id = ws.account_id
                               JOIN public.teams t ON t.id = m.team_id AND t.account_id = ws.account_id
                              WHERE t.leader_user_id = p.user_id)$old$,
$new$EXISTS (SELECT 1 FROM oc JOIN ws ON true
                               JOIN private.case_agent_leaders l ON l.account_id = ws.account_id AND l.agent_id = oc.agent_id
                              WHERE l.leader_id = p.user_id)$new$),
      ('public.sg_leads_group_agent(uuid,uuid)', 7,
$old$JOIN public.teams t
        ON t.account_id = c.account_id AND t.leader_user_id = p_user
      JOIN public.team_members m
        ON m.team_id = t.id AND m.account_id = c.account_id AND m.user_id = c.agent_id
     WHERE c.group_id = p_group$old$,
$new$WHERE c.group_id = p_group
       AND private.leads_case_agent(c.account_id, c.agent_id, p_user)$new$),
      ('private.cwa_leader_of(uuid,uuid)', 8,
$old$SELECT t.leader_user_id
    FROM public.team_members m JOIN public.teams t ON t.id = m.team_id
    JOIN public.profiles lp ON lp.user_id = t.leader_user_id AND lp.account_id = p_account
                           AND lp.deactivated_at IS NULL
   WHERE m.account_id = p_account AND t.account_id = p_account
     AND m.user_id = p_agent AND t.leader_user_id IS NOT NULL AND t.leader_user_id <> p_agent
   ORDER BY t.name LIMIT 1$old$,
$new$SELECT l.leader_id
    FROM private.case_agent_leaders l
    JOIN public.profiles lp ON lp.user_id = l.leader_id AND lp.account_id = p_account
                           AND lp.deactivated_at IS NULL
   WHERE l.account_id = p_account AND l.agent_id = p_agent AND l.leader_id <> p_agent
   LIMIT 1$new$),
      ('public.agent_bank_pack_cases(uuid,timestamptz,integer)', 9,
$old$(SELECT t.leader_user_id
                     FROM public.teams t
                     JOIN public.team_members m ON m.team_id = t.id AND m.account_id = t.account_id
                    WHERE t.account_id = r.account_id AND m.account_id = r.account_id
                      AND m.user_id = r.agent_id AND t.leader_user_id IS NOT NULL
                      AND coalesce(public.case_role(r.id, t.leader_user_id)
                                     IN ('team_lead', 'admin', 'super_admin'), false)
                    ORDER BY t.leader_user_id
                    LIMIT 1)$old$,
$new$(SELECT l.leader_id
                     FROM private.case_agent_leaders l
                    WHERE l.account_id = r.account_id AND l.agent_id = r.agent_id AND l.leader_id IS NOT NULL
                      AND coalesce(public.case_role(r.id, l.leader_id)
                                     IN ('team_lead', 'admin', 'super_admin'), false)
                    ORDER BY l.leader_id
                    LIMIT 1)$new$),
      ('public.change_check_checker(uuid,uuid)', 10,
$old$(SELECT t.leader_user_id
       FROM public.cases c
       JOIN public.team_members m ON m.user_id = c.agent_id AND m.account_id = c.account_id
       JOIN public.teams t ON t.id = m.team_id AND t.account_id = c.account_id
      WHERE c.id = p_case_id
        AND t.leader_user_id IS NOT NULL
        AND t.leader_user_id IS DISTINCT FROM p_maker
        AND EXISTS (SELECT 1 FROM public.profiles p
                     WHERE p.user_id = t.leader_user_id AND p.account_id = c.account_id
                       AND p.deactivated_at IS NULL AND p.account_role <> 'bank_guest')
      ORDER BY t.created_at, t.id
      LIMIT 1)$old$,
$new$(SELECT l.leader_id
       FROM public.cases c
       JOIN private.case_agent_leaders l ON l.account_id = c.account_id AND l.agent_id = c.agent_id
      WHERE c.id = p_case_id
        AND l.leader_id IS NOT NULL
        AND l.leader_id IS DISTINCT FROM p_maker
        AND EXISTS (SELECT 1 FROM public.profiles p
                     WHERE p.user_id = l.leader_id AND p.account_id = c.account_id
                       AND p.deactivated_at IS NULL AND p.account_role <> 'bank_guest')
      ORDER BY l.leader_id
      LIMIT 1)$new$)
$list$;

-- A plain `psql -f` carries on after an error, so a refusal also makes the
-- session read-only (as 436 does).
DO $$
DECLARE
  v_refusal text := '';
  f         record;
  def       text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles r
     WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)
  ) THEN
    v_refusal := 'it must be applied by a superuser or a BYPASSRLS role';
  ELSIF to_regnamespace('private') IS NULL
     OR to_regprocedure('private.returned_cases(uuid)') IS NULL
     OR to_regprocedure('public.member_handover(uuid,uuid,text[])') IS NULL
     OR to_regprocedure('public.department_own_inbox(uuid,text)') IS NULL THEN
    v_refusal := 'it needs 192, 266, 407 and 444';
  ELSE
    FOR f IN SELECT * FROM pg_temp.leader_patches() x ORDER BY x.ord LOOP
      IF to_regprocedure(f.fn) IS NULL THEN
        v_refusal := f.fn || ' is not there';
        EXIT;
      END IF;
      def := pg_get_functiondef(f.fn::regprocedure);
      IF position(f.new_text IN def) = 0
         AND length(replace(def, f.old_text, '')) <> length(def) - length(f.old_text) THEN
        v_refusal := f.fn || ' is not as this file knows it; look at it first';
        EXIT;
      END IF;
      -- It runs as its owner, who alone may run the new private functions.
      IF (SELECT pg_get_userbyid(p.proowner) FROM pg_proc p WHERE p.oid = f.fn::regprocedure) <> current_user THEN
        v_refusal := 'it must be applied by the owner of ' || f.fn;
        EXIT;
      END IF;
    END LOOP;
  END IF;
  PERFORM set_config('leader446.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('leader446.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '446 refused, nothing changed (this session is now read-only; reconnect): %',
      current_setting('leader446.refusal')
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;

-- ---------- 1. The last team each person left ----------

CREATE TABLE IF NOT EXISTS public.member_last_teams (
  account_id     uuid        NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  user_id        uuid        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  -- Both NULL once the team and the leader are deleted.
  team_id        uuid        NULL REFERENCES public.teams(id) ON DELETE SET NULL,
  leader_user_id uuid        NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  left_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, user_id)
);

ALTER TABLE public.member_last_teams ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.member_last_teams FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.member_last_teams FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON TABLE public.member_last_teams IS
  'The last team each person left and who led it then, so that a leaver''s team leader can take over. Written only by the triggers on team_members and teams, read only through private.member_leader. Migration 446.';

CREATE OR REPLACE FUNCTION private.team_members_remember()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- Nothing to remember when the team, the workspace or the login itself
  -- is being deleted: this row only goes with it.
  INSERT INTO public.member_last_teams AS x (account_id, user_id, team_id, leader_user_id)
  SELECT OLD.account_id, OLD.user_id, t.id, t.leader_user_id
    FROM public.teams t
   WHERE t.id = OLD.team_id AND t.account_id = OLD.account_id
     AND EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = OLD.account_id)
     AND EXISTS (SELECT 1 FROM auth.users u WHERE u.id = OLD.user_id)
  ON CONFLICT (account_id, user_id) DO UPDATE
    SET team_id = excluded.team_id, leader_user_id = excluded.leader_user_id, left_at = now();
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION private.team_members_remember() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS team_members_remember ON public.team_members;
CREATE TRIGGER team_members_remember
  AFTER DELETE ON public.team_members
  FOR EACH ROW EXECUTE FUNCTION private.team_members_remember();

-- A team that is deleted takes its members' rows with it, and the trigger
-- above then finds no team. So its members are remembered before it goes,
-- and those who had left it keep its last leader.
CREATE OR REPLACE FUNCTION private.teams_remember()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.member_last_teams l SET leader_user_id = OLD.leader_user_id
   WHERE l.team_id = OLD.id AND OLD.leader_user_id IS NOT NULL;
  INSERT INTO public.member_last_teams AS x (account_id, user_id, team_id, leader_user_id)
  SELECT m.account_id, m.user_id, OLD.id, OLD.leader_user_id
    FROM public.team_members m
   WHERE m.team_id = OLD.id AND m.account_id = OLD.account_id
     AND EXISTS (SELECT 1 FROM public.accounts a WHERE a.id = OLD.account_id)
  ON CONFLICT (account_id, user_id) DO UPDATE
    SET team_id = excluded.team_id, leader_user_id = excluded.leader_user_id, left_at = now();
  RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION private.teams_remember() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS teams_remember ON public.teams;
CREATE TRIGGER teams_remember
  BEFORE DELETE ON public.teams
  FOR EACH ROW EXECUTE FUNCTION private.teams_remember();

-- ---------- 2. Somebody's team leader ----------

-- The leader of their team, or, without a team, of the last one they had;
-- when nobody leads that one now, who led it when they left. Only a leader
-- with a live login, never themselves. NULL: nobody.
CREATE OR REPLACE FUNCTION private.member_leader(p_account uuid, p_user uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  WITH team AS (
    SELECT m.team_id, NULL::uuid AS led_then
      FROM public.team_members m
     WHERE m.account_id = p_account AND m.user_id = p_user
    UNION ALL
    SELECT l.team_id, l.leader_user_id
      FROM public.member_last_teams l
     WHERE l.account_id = p_account AND l.user_id = p_user
       AND NOT EXISTS (SELECT 1 FROM public.team_members m
                        WHERE m.account_id = p_account AND m.user_id = p_user)
  )
  SELECT p.user_id
    FROM team
    LEFT JOIN public.teams t ON t.id = team.team_id AND t.account_id = p_account
    JOIN public.profiles p ON p.account_id = p_account
     AND p.user_id IN (t.leader_user_id, team.led_then)
   WHERE p.deactivated_at IS NULL
     AND p.account_role IN ('team_leader', 'admin', 'owner')
     AND p.user_id <> p_user
   ORDER BY p.user_id IS DISTINCT FROM t.leader_user_id
   LIMIT 1
$$;

REVOKE ALL ON FUNCTION private.member_leader(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- ---------- 3. Who leads a case's agent ----------

-- The leader of the agent's team and, for an agent without a live staff
-- login (deactivated, removed, a viewer now), member_leader.
CREATE OR REPLACE VIEW private.case_agent_leaders AS
  SELECT m.account_id, m.user_id AS agent_id, t.leader_user_id AS leader_id
    FROM public.team_members m
    JOIN public.teams t ON t.id = m.team_id AND t.account_id = m.account_id
   WHERE t.leader_user_id IS NOT NULL
  UNION ALL
  SELECT l.account_id, l.user_id, private.member_leader(l.account_id, l.user_id)
    FROM public.member_last_teams l
   WHERE public.case_account_role(l.account_id, l.user_id) IS NULL;

REVOKE ALL ON private.case_agent_leaders FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON VIEW private.case_agent_leaders IS
  'Who leads the agent of a case: the leader of their team, or, once they have no live staff login, of the last team they had. The one definition behind a team leader''s cases and submission groups. Migration 446.';

-- The same for one case: case_role runs for every row a policy checks.
-- plpgsql on purpose: it keeps its plan, where the join inside case_role
-- was planned again for every row.
CREATE OR REPLACE FUNCTION private.leads_case_agent(p_account uuid, p_agent uuid, p_leader uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
BEGIN
  RETURN EXISTS (SELECT 1 FROM private.case_agent_leaders l
                  WHERE l.account_id = p_account AND l.agent_id = p_agent AND l.leader_id = p_leader);
END;
$$;

REVOKE ALL ON FUNCTION private.leads_case_agent(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

DO $patch$
DECLARE
  f   record;
  def text;
BEGIN
  FOR f IN SELECT * FROM pg_temp.leader_patches() x ORDER BY x.ord LOOP
    def := pg_get_functiondef(f.fn::regprocedure);
    CONTINUE WHEN position(f.new_text IN def) > 0;
    EXECUTE replace(def, f.old_text, f.new_text);
  END LOOP;
END
$patch$;

-- The app calls this one as the service role, which may not read private.
ALTER FUNCTION public.change_check_checker(uuid, uuid) SECURITY DEFINER;

-- ---------- 4. The Returned to RO banner (444) ----------

-- Who sees the banner for a case of this agent: the agent, or, without a
-- live staff login, their team leader. NULL: nobody.
CREATE OR REPLACE FUNCTION private.case_banner_viewer(p_account uuid, p_agent uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN public.case_account_role(p_account, p_agent) IS NOT NULL THEN p_agent
              ELSE private.member_leader(p_account, p_agent) END
$$;

REVOKE ALL ON FUNCTION private.case_banner_viewer(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- 444's body; a case of somebody else's says whose it is (agent).
CREATE OR REPLACE FUNCTION public.returned_cases_banner()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object('text', s.banner_text, 'cases', mine.cases)
    FROM public.staff_alert_returned s
    CROSS JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('id', r.case_id, 'company', r.company, 'bank', r.bank_name, 'since', r.since,
                                          'agent', CASE WHEN r.agent_id <> auth.uid() THEN coalesce(
                                             (SELECT p.full_name FROM public.profiles p
                                               WHERE p.account_id = s.account_id AND p.user_id = r.agent_id),
                                             -- Removed from the workspace: the name they had (092).
                                             (SELECT w.detail ->> 'name' FROM public.workspace_audit w
                                               WHERE w.account_id = s.account_id AND w.target_user_id = r.agent_id
                                                 AND w.action = 'member_removed'
                                               ORDER BY w.at DESC LIMIT 1)) END)
                       ORDER BY r.since NULLS FIRST, r.case_id) AS cases
        FROM private.returned_cases(s.account_id) r
       WHERE private.case_banner_viewer(s.account_id, r.agent_id) = auth.uid()
    ) mine
   WHERE s.account_id = public.current_account_id()
     AND s.enabled
     AND mine.cases IS NOT NULL
$$;

REVOKE ALL ON FUNCTION public.returned_cases_banner() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.returned_cases_banner() TO authenticated;

COMMENT ON FUNCTION public.returned_cases_banner() IS
  'The caller''s own cases in Returned to RO, those of people without a live login whose team leader they are or were (agent: whose), and the workspace''s words for the banner; NULL when there are none or it is switched off. Migrations 444, 446.';

-- 444's body; a case counts for the person who sees its banner.
CREATE OR REPLACE FUNCTION public.staff_alert_returned_get()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_acct uuid := public.current_account_id();
  s      public.staff_alert_returned;
BEGIN
  IF v_acct IS NULL OR public.current_role_rank() < 4 THEN
    RAISE EXCEPTION 'Only a Superadmin or admin can see the banner settings' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO s FROM public.staff_alert_returned x WHERE x.account_id = v_acct;
  RETURN (
    WITH c AS (
      SELECT m.user_id, m.full_name, count(*) AS n
        FROM private.returned_cases(v_acct) r
        LEFT JOIN public.profiles m ON m.account_id = v_acct
         AND m.user_id = private.case_banner_viewer(v_acct, r.agent_id)
       GROUP BY m.user_id, m.full_name)
    SELECT jsonb_build_object(
      'enabled', coalesce(s.enabled, false),
      'banner_text', s.banner_text,
      'people', coalesce(jsonb_agg(jsonb_build_object('user_id', c.user_id, 'full_name', c.full_name, 'cases', c.n)
                                   ORDER BY c.n DESC, c.full_name, c.user_id) FILTER (WHERE c.user_id IS NOT NULL), '[]'::jsonb),
      'unseen', coalesce(max(c.n) FILTER (WHERE c.user_id IS NULL), 0))
      FROM c);
END;
$$;

REVOKE ALL ON FUNCTION public.staff_alert_returned_get() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.staff_alert_returned_get() TO authenticated;

-- ---------- 5. Who takes over when somebody is deactivated ----------

-- The team leader who takes over this person's chats and customers, or
-- NULL: nobody leads them, or member_handover would refuse that leader.
-- For owners and admins of the active workspace.
CREATE OR REPLACE FUNCTION public.member_handover_leader(p_user uuid)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_acct uuid := public.current_account_id();
  v_dept text;
  v_to   record;
BEGIN
  IF auth.uid() IS NULL OR v_acct IS NULL OR public.current_role_rank() < 4 THEN
    RAISE EXCEPTION 'This action requires the admin role or higher' USING ERRCODE = '42501';
  END IF;
  SELECT p.department INTO v_dept FROM public.profiles p WHERE p.user_id = p_user AND p.account_id = v_acct;
  IF NOT FOUND THEN
    PERFORM public.raise_not_a_member(p_user);
  END IF;
  SELECT p.user_id, p.account_role::text AS role, p.department INTO v_to
    FROM public.profiles p
   WHERE p.account_id = v_acct AND p.user_id = private.member_leader(v_acct, p_user);
  -- The departments member_handover (368) keeps apart.
  IF v_to.role NOT IN ('owner', 'admin') AND v_to.department IS DISTINCT FROM v_dept
     AND (public.department_restricted(v_acct, v_to.department)
          OR public.department_own_inbox(v_acct, v_dept)
          OR public.department_own_inbox(v_acct, v_to.department)) THEN
    RETURN NULL;
  END IF;
  RETURN v_to.user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.member_handover_leader(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.member_handover_leader(uuid) TO authenticated;

COMMENT ON FUNCTION public.member_handover_leader(uuid) IS
  'The team leader, now or of the last team, who takes over this person''s chats and customers when they are deactivated; NULL when there is none or member_handover would refuse them. Owners and admins. Migration 446.';

DROP FUNCTION IF EXISTS pg_temp.leader_patches();
RESET lock_timeout;
