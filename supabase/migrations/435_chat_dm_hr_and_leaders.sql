-- ============================================================
-- 435_chat_dm_hr_and_leaders.sql — team chat: HR may message everyone,
-- and a team leader only the people above them and their own team.
--
-- The product owner's rule for direct messages (2026-12-15): an agent
-- sees only the people above them, never another agent; a team leader the
-- people above them and their own team's members; HR and admins everyone.
-- 143 keeps a rule per pair of classes but has no class for HR: someone in
-- HR was just an agent or a team leader there, so the rules that keep
-- agents apart kept HR from everyone as well.
--
--  1. A sixth class, 'hr': whoever is in the HR department (192's
--     profiles.department = 'hr'), whatever their role. Like 'coordinator'
--     it comes beside the class of the role, and the most permissive pair
--     of classes wins, so being in HR only ever opens DMs. As for every
--     pair, no row means 'all': HR reaches everyone and everyone reaches
--     HR until an admin restricts it.
--  2. Once only: each workspace that keeps its agents apart (agent/agent
--     is 'none') gets the rest of the recommended rules
--     (RECOMMENDED_DM_RULES in dm-rules.ts) for the pairs it has no rule
--     for. The live one lacked those for team leaders among themselves
--     ('team': two leaders share a DM only when they share a team or one
--     leads the other's) and for viewers, who count as agents do. A
--     workspace without rules stays open, as 143 leaves it. The CHECK on
--     the classes decides "once": a later run finds 'hr' in it and leaves
--     the rules the admins have saved since alone.
--
-- As in 143, a DM that a rule now forbids is hidden from its members, not
-- deleted: relaxing the rule shows it again.
--
-- Restates chat_dm_pair_allowed (143, with the account 286 put on each
-- roster row) and chat_set_dm_rules (143): re-apply this file after 143.
-- 286 finds nothing to change in it.
--
-- Apply after 286, as a superuser or BYPASSRLS role: the functions read
-- RLS-forced tables as their definer (143). Additive for the previous
-- build, whose settings screen leaves out a class it does not know.
-- Re-runnable. verify-chat-dm-rules.sql, docs/internal-chat.md,
-- src/lib/chat/dm-rules.ts (the classes and the recommended rules).
-- ============================================================

SET lock_timeout = '5s';

-- As 434: the refusal is stored and the session made read-only without
-- raising (so it holds under autocommit), and the next statement raises.
-- Widening the CHECK cannot fail on existing rows (every stored class is
-- still listed), so nothing else is scanned.
DO $$
DECLARE
  v_refusal text := '';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    v_refusal := '435 must be applied by a superuser or BYPASSRLS role (chat_dm_pair_allowed reads RLS-forced tables)';
  ELSIF to_regclass('public.chat_dm_rules') IS NULL
     OR to_regprocedure('public.chat_dm_pair_allowed(uuid,uuid,uuid)') IS NULL
     OR to_regprocedure('public.chat_set_dm_rules(uuid,jsonb)') IS NULL THEN
    v_refusal := '435: the direct message rules (143) are missing';
  ELSIF NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'public' AND table_name = 'profiles' AND column_name = 'department') THEN
    v_refusal := '435: profiles.department (192) is missing';
  END IF;
  PERFORM set_config('dm435.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('dm435.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '435 refused, nothing changed (this session is now read-only; reconnect): %',
      current_setting('dm435.refusal')
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;

-- ---------- 1. The class, and 2. the missing rules ----------

-- One statement, so the CHECK that marks this as done and the rules it
-- stands for are written together or not at all.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint
              WHERE conrelid = 'public.chat_dm_rules'::regclass
                AND conname = 'chat_dm_rules_class_a_check'
                AND pg_get_constraintdef(oid) LIKE '%''hr''%') THEN
    RETURN;
  END IF;

  ALTER TABLE public.chat_dm_rules
    DROP CONSTRAINT IF EXISTS chat_dm_rules_class_a_check,
    DROP CONSTRAINT IF EXISTS chat_dm_rules_class_b_check;
  ALTER TABLE public.chat_dm_rules
    ADD CONSTRAINT chat_dm_rules_class_a_check
      CHECK (class_a IN ('admin','hr','team_leader','coordinator','agent','viewer')),
    ADD CONSTRAINT chat_dm_rules_class_b_check
      CHECK (class_b IN ('admin','hr','team_leader','coordinator','agent','viewer'));

  INSERT INTO public.chat_dm_rules (account_id, class_a, class_b, scope)
  SELECT r.account_id, n.class_a, n.class_b, n.scope
    FROM public.chat_dm_rules r
   CROSS JOIN (VALUES
          ('agent',       'team_leader', 'team'),
          ('agent',       'viewer',      'none'),
          ('team_leader', 'team_leader', 'team'),
          ('team_leader', 'viewer',      'team'),
          ('viewer',      'viewer',      'none')) AS n(class_a, class_b, scope)
   WHERE r.class_a = 'agent' AND r.class_b = 'agent' AND r.scope = 'none'
  ON CONFLICT (account_id, class_a, class_b) DO NOTHING;
END $$;

-- ---------- The rule (143, with 286's accounts and the class hr) ----------

-- May p_a and p_b share a DM in p_ws? Someone with no live non-guest
-- profile there is answered true: the other gates (membership,
-- chat_open_dm's guest check, chat_user_role) already decide for them.
CREATE OR REPLACE FUNCTION public.chat_dm_pair_allowed(p_ws uuid, p_a uuid, p_b uuid)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_ra    text;
  v_rb    text;
  v_da    text;
  v_db    text;
  v_ca    text[];
  v_cb    text[];
  v_scope integer;
BEGIN
  IF p_a IS NULL OR p_b IS NULL OR p_a = p_b THEN
    RETURN true;
  END IF;
  SELECT p.account_role::text, p.department INTO v_ra, v_da FROM public.profiles p
   WHERE p.account_id = p_ws AND p.user_id = p_a AND p.deactivated_at IS NULL;
  SELECT p.account_role::text, p.department INTO v_rb, v_db FROM public.profiles p
   WHERE p.account_id = p_ws AND p.user_id = p_b AND p.deactivated_at IS NULL;
  IF v_ra IS NULL OR v_rb IS NULL OR v_ra = 'bank_guest' OR v_rb = 'bank_guest' THEN
    RETURN true;
  END IF;
  IF v_ra = 'owner' OR v_rb = 'owner' THEN
    RETURN true;   -- owners are exempt (143's header)
  END IF;

  v_ca := ARRAY[v_ra];
  IF v_da = 'hr' THEN
    v_ca := v_ca || 'hr'::text;
  END IF;
  IF v_ra IN ('agent','team_leader')
     AND EXISTS (SELECT 1 FROM public.coordinator_banks cb WHERE cb.account_id = p_ws AND cb.user_id = p_a) THEN
    v_ca := v_ca || 'coordinator'::text;
  END IF;
  v_cb := ARRAY[v_rb];
  IF v_db = 'hr' THEN
    v_cb := v_cb || 'hr'::text;
  END IF;
  IF v_rb IN ('agent','team_leader')
     AND EXISTS (SELECT 1 FROM public.coordinator_banks cb WHERE cb.account_id = p_ws AND cb.user_id = p_b) THEN
    v_cb := v_cb || 'coordinator'::text;
  END IF;

  -- Most permissive over every class combination; a missing row is 'all'.
  SELECT max(CASE coalesce(r.scope, 'all') WHEN 'all' THEN 2 WHEN 'team' THEN 1 ELSE 0 END)
    INTO v_scope
    FROM unnest(v_ca) x(c)
   CROSS JOIN unnest(v_cb) y(c)
    LEFT JOIN public.chat_dm_rules r
      ON r.account_id = p_ws AND r.class_a = least(x.c, y.c) AND r.class_b = greatest(x.c, y.c);

  IF v_scope = 2 THEN
    RETURN true;
  ELSIF v_scope = 0 THEN
    RETURN false;
  END IF;
  -- 'team': both in one team, or one leads the team the other is in.
  RETURN EXISTS (SELECT 1 FROM public.team_members ma
                   JOIN public.team_members mb ON mb.team_id = ma.team_id AND mb.account_id = ma.account_id
                  WHERE ma.account_id = p_ws AND ma.user_id = p_a AND mb.user_id = p_b)
      OR EXISTS (SELECT 1 FROM public.teams t
                   JOIN public.team_members m ON m.team_id = t.id AND m.account_id = t.account_id
                  WHERE t.account_id = p_ws
                    AND ((t.leader_user_id = p_a AND m.user_id = p_b)
                         OR (t.leader_user_id = p_b AND m.user_id = p_a)));
END $$;

-- ---------- Saving the rules (143, with the class hr) ----------

-- Replace p_ws's whole rule set: a JSON array of
-- {"class_a", "class_b", "scope"}, the classes in either order. Works
-- while internal chat is disabled (the rules are set up before it is
-- switched on). 'all' rows are validated and then dropped (143's
-- header); an empty array opens every DM again.
CREATE OR REPLACE FUNCTION public.chat_set_dm_rules(p_ws uuid, p_rules jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_uid uuid := auth.uid();
BEGIN
  IF v_uid IS NULL OR coalesce(public.chat_ws_role(p_ws), '') NOT IN ('owner','admin') THEN
    RAISE EXCEPTION 'chat_set_dm_rules: owner or admin role required' USING ERRCODE = '42501';
  END IF;
  IF p_rules IS NULL OR jsonb_typeof(p_rules) <> 'array' THEN
    RAISE EXCEPTION 'chat_set_dm_rules: rules must be a JSON array' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_rules) e
              WHERE jsonb_typeof(e) <> 'object'
                 OR jsonb_typeof(e->'class_a') IS DISTINCT FROM 'string'
                 OR jsonb_typeof(e->'class_b') IS DISTINCT FROM 'string'
                 OR jsonb_typeof(e->'scope') IS DISTINCT FROM 'string'
                 OR e->>'class_a' NOT IN ('admin','hr','team_leader','coordinator','agent','viewer')
                 OR e->>'class_b' NOT IN ('admin','hr','team_leader','coordinator','agent','viewer')
                 OR e->>'scope' NOT IN ('none','team','all')) THEN
    RAISE EXCEPTION 'chat_set_dm_rules: each rule needs class_a and class_b (admin, hr, team_leader, coordinator, agent, viewer) and scope (none, team, all)'
      USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_rules) e
              GROUP BY least(e->>'class_a', e->>'class_b'), greatest(e->>'class_a', e->>'class_b')
             HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'chat_set_dm_rules: a pair of classes appears more than once' USING ERRCODE = '22023';
  END IF;

  -- Two admins saving at once would otherwise both DELETE first and
  -- leave the union of their sets (or a 23505): one save at a time.
  PERFORM pg_advisory_xact_lock(hashtextextended('chat_dm_rules:' || p_ws::text, 0));
  DELETE FROM public.chat_dm_rules WHERE account_id = p_ws;
  INSERT INTO public.chat_dm_rules (account_id, class_a, class_b, scope, updated_by, updated_at)
  SELECT p_ws, least(e->>'class_a', e->>'class_b'), greatest(e->>'class_a', e->>'class_b'), e->>'scope', v_uid, now()
    FROM jsonb_array_elements(p_rules) e
   WHERE e->>'scope' <> 'all';
END $$;

-- As 143: the rule stays internal, saving is for signed-in people.
REVOKE ALL ON FUNCTION public.chat_dm_pair_allowed(uuid, uuid, uuid), public.chat_set_dm_rules(uuid, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.chat_set_dm_rules(uuid, jsonb) TO authenticated;

RESET lock_timeout;
