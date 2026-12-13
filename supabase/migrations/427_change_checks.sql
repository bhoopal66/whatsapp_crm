-- ============================================================
-- 427_change_checks.sql — the change checker's SQL layer: rule checks
-- that verify a change a person made in the CRM (v1: a case's stage
-- change and a document filed to a case) and, on a problem, tell the
-- person who made it (the maker) and the person who checks their work
-- (the checker) at once. Rule checks only: no AI, no customer text.
-- The checks themselves run in the app (lib/change-checks/*), as the
-- service role; this file holds what they read and write.
--
--  1. change_check_settings: one switch per check per workspace. Every
--     check starts ON: a missing row is on (change_check_enabled). Members
--     read their workspace's rows; only change_check_set writes, for an
--     owner or admin of the caller's ACTIVE workspace.
--  2. change_check_findings: one row per (workspace, check, changed row).
--     evidence holds ids, codes, stage names and dates only, never message
--     or document text. Read by owners/admins, the maker, the checker and
--     anyone who can read the case (case_rls_can_read, as case_notes /
--     case_tasks); written by the service role only, apart from
--     change_check_dismiss (maker, checker, owner/admin; active workspace).
--  3. Bell type 'change_check_failed' in notifications_type_check;
--     push_bell_url opens the case (meta.case_id), as 391 does: the
--     constraint and the function are changed by a line, not restated.
--     Pairs with hrefFor in src/lib/notifications/target.ts.
--  4. change_check_checker(case, maker): the case's coordinator, else the
--     team leader of the case's agent, never the maker, else NULL.
--  5. change_check_stage_docs: on every move to Approved or Funded (the
--     TS DOCS_REQUIRED_STAGES), a trigger on case_stage_history records
--     which checklist doc keys were requested or rejected at that moment,
--     as codes only. case_documents keeps no status history and a
--     re-request moves its updated_at, so the move's own record is what
--     case_stage_docs_missing reads. Service role reads; nobody writes
--     but the trigger.
--
-- The v1 check keys are listed twice here, in the settings and findings
-- CHECKs and in change_check_keys(); verify-change-checks.sql compares
-- them. Re-running 308 or 391 puts an older push_bell_url back: re-run
-- 427 after either. Apply after 426. Additive for the previous build.
-- Re-runnable. docs/agents/change-checks.md, verify-change-checks.sql.
-- ============================================================

SET lock_timeout = '5s';

-- Precondition, before any change. As 130 / 391: the check stores the
-- refusal and makes the session read-only without raising (so it
-- persists under autocommit), the next statement raises it; a plain
-- `psql -f` carries on and the read-only session refuses every later
-- statement.
DO $$
DECLARE
  v_refusal text := '';
  v_fn      text;
BEGIN
  -- to_regclass / to_regprocedure, not casts: a cast to a missing object
  -- throws while the statement is planned, before the refusal is stored.
  IF to_regprocedure('public.push_bell_url(public.notifications)') IS NULL
     OR to_regprocedure('public.case_rls_can_read(uuid)') IS NULL
     OR to_regclass('public.cases') IS NULL
     OR to_regclass('public.case_stage_history') IS NULL
     OR to_regclass('public.case_documents') IS NULL
     OR to_regnamespace('private') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.notifications')
                     AND conname = 'notifications_type_check') THEN
    v_refusal := '427: notifications_type_check, push_bell_url, cases, case_stage_history, case_documents, case_rls_can_read or the schema private is missing';
  ELSE
    v_fn := pg_get_functiondef(to_regprocedure('public.push_bell_url(public.notifications)'));
    -- The line 427 inserts before, unless an earlier run already did.
    IF position('change_check_failed' IN v_fn) = 0
       AND position('WHEN n.type = ''work_handed_over'' THEN' IN v_fn) = 0 THEN
      v_refusal := '427: push_bell_url is not as 391 left it';
    END IF;
  END IF;
  PERFORM set_config('cc427.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('cc427.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '427 refused, nothing changed (this session is now read-only; reconnect): %',
      current_setting('cc427.refusal')
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;

-- ---------- 0: the v1 check keys ----------

-- The one list the functions read. The table CHECKs below repeat it
-- (a CHECK cannot follow a function a later migration replaces).
CREATE OR REPLACE FUNCTION public.change_check_keys()
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$ SELECT ARRAY['case_stage_docs_missing', 'case_final_open_tasks',
                   'case_file_wrong_contact', 'case_file_expired_passed']::text[] $$;

REVOKE ALL ON FUNCTION public.change_check_keys() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.change_check_keys() TO authenticated, service_role;

-- ---------- 1: the switches ----------

CREATE TABLE IF NOT EXISTS public.change_check_settings (
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  check_key  text NOT NULL,
  enabled    boolean NOT NULL DEFAULT true,
  -- Who changed it last (auth user id).
  updated_by uuid NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, check_key),
  CONSTRAINT change_check_settings_key_check CHECK (check_key IN (
    'case_stage_docs_missing', 'case_final_open_tasks',
    'case_file_wrong_contact', 'case_file_expired_passed'))
);

COMMENT ON TABLE public.change_check_settings IS
  'Change checker switches, one per check per workspace; a missing row is on. Written only by change_check_set. Migration 427.';

ALTER TABLE public.change_check_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.change_check_settings FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.change_check_settings TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.change_check_settings TO service_role;

DROP POLICY IF EXISTS change_check_settings_select ON public.change_check_settings;
CREATE POLICY change_check_settings_select ON public.change_check_settings FOR SELECT TO authenticated
  USING (public.is_account_member(account_id, 'viewer'));

-- Is a check on in a workspace? A missing row is on; a key that is not a
-- v1 check is off, so a misspelt key never runs anything.
CREATE OR REPLACE FUNCTION public.change_check_enabled(p_account_id uuid, p_key text)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT CASE
           WHEN p_key IS NULL OR NOT (p_key = ANY (public.change_check_keys())) THEN false
           ELSE coalesce((SELECT s.enabled FROM public.change_check_settings s
                           WHERE s.account_id = p_account_id AND s.check_key = p_key), true)
         END
$$;

REVOKE ALL ON FUNCTION public.change_check_enabled(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.change_check_enabled(uuid, text) TO authenticated, service_role;

-- The one writer of the switches: an owner or admin of the caller's
-- ACTIVE workspace (current_account_id), never another workspace's row.
CREATE OR REPLACE FUNCTION public.change_check_set(p_key text, p_enabled boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_account uuid := current_account_id();
  v_row     public.change_check_settings;
BEGIN
  IF p_key IS NULL OR NOT (p_key = ANY (change_check_keys())) THEN
    RAISE EXCEPTION 'unknown check' USING ERRCODE = '22023', HINT = 'UNKNOWN_CHECK';
  END IF;
  IF p_enabled IS NULL THEN
    RAISE EXCEPTION 'enabled must be true or false' USING ERRCODE = '22023';
  END IF;
  IF v_account IS NULL OR NOT is_account_member(v_account, 'admin') THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.change_check_settings AS s (account_id, check_key, enabled, updated_by, updated_at)
  VALUES (v_account, p_key, p_enabled, auth.uid(), now())
  ON CONFLICT (account_id, check_key) DO UPDATE
    SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = now()
  RETURNING * INTO v_row;
  RETURN jsonb_build_object('key', v_row.check_key, 'enabled', v_row.enabled,
                            'updated_at', v_row.updated_at);
END $$;

REVOKE ALL ON FUNCTION public.change_check_set(text, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.change_check_set(text, boolean) TO authenticated;

-- ---------- 2: the findings ----------

CREATE TABLE IF NOT EXISTS public.change_check_findings (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      uuid NOT NULL,
  check_key       text NOT NULL,
  case_id         uuid NOT NULL,
  -- The changed row: its table and id as text ('case_stage_history', ...).
  source_table    text NOT NULL,
  source_id       text NOT NULL,
  -- Auth user ids. The maker is NULL for a change no person made.
  maker_user_id   uuid NULL,
  checker_user_id uuid NULL,
  -- Ids, codes, stage names and dates only: never message or document text.
  evidence        jsonb NOT NULL DEFAULT '{}'::jsonb,
  status          text NOT NULL DEFAULT 'open',
  created_at      timestamptz NOT NULL DEFAULT now(),
  -- When it stopped being open, resolved or dismissed.
  resolved_at     timestamptz NULL,
  dismissed_by    uuid NULL,
  CONSTRAINT change_check_findings_once UNIQUE (account_id, check_key, source_table, source_id),
  CONSTRAINT change_check_findings_case_fkey FOREIGN KEY (case_id, account_id)
    REFERENCES public.cases (id, account_id),
  CONSTRAINT change_check_findings_key_check CHECK (check_key IN (
    'case_stage_docs_missing', 'case_final_open_tasks',
    'case_file_wrong_contact', 'case_file_expired_passed')),
  CONSTRAINT change_check_findings_status_check CHECK (status IN ('open', 'resolved', 'dismissed')),
  CONSTRAINT change_check_findings_closed_check CHECK ((status = 'open') = (resolved_at IS NULL)),
  CONSTRAINT change_check_findings_dismissed_check CHECK (dismissed_by IS NULL OR status = 'dismissed'),
  CONSTRAINT change_check_findings_source_check CHECK (
    source_table ~ '^[a-z_][a-z0-9_]{0,62}$' AND char_length(source_id) BETWEEN 1 AND 200),
  -- An object of a few ids and codes; the size cap keeps text out.
  CONSTRAINT change_check_findings_evidence_check CHECK (
    jsonb_typeof(evidence) = 'object' AND octet_length(evidence::text) <= 4000)
);

COMMENT ON TABLE public.change_check_findings IS
  'Change checker findings: one per check per changed row; ids, codes, stage names and dates only. Written by the service role; change_check_dismiss for people. Migration 427.';

CREATE INDEX IF NOT EXISTS change_check_findings_case_idx
  ON public.change_check_findings (case_id, created_at DESC);
CREATE INDEX IF NOT EXISTS change_check_findings_open_idx
  ON public.change_check_findings (account_id, created_at DESC) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS change_check_findings_maker_idx
  ON public.change_check_findings (maker_user_id) WHERE maker_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS change_check_findings_checker_idx
  ON public.change_check_findings (checker_user_id) WHERE checker_user_id IS NOT NULL;

ALTER TABLE public.change_check_findings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.change_check_findings FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.change_check_findings TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.change_check_findings TO service_role;

-- Active workspace only; then owner/admin, the maker, the checker, or a
-- reader of the case (case_rls_can_read, the case_notes / case_tasks rule).
DROP POLICY IF EXISTS change_check_findings_select ON public.change_check_findings;
CREATE POLICY change_check_findings_select ON public.change_check_findings FOR SELECT TO authenticated
  USING (account_id = (SELECT public.current_account_id())
         AND (maker_user_id = (SELECT auth.uid())
              OR checker_user_id = (SELECT auth.uid())
              OR public.is_account_member(account_id, 'admin')
              OR public.case_rls_can_read(case_id)));

-- A person sets an open finding aside: its maker, its checker, or an
-- owner/admin, in the caller's ACTIVE workspace. Already dismissed answers
-- as it stands; a resolved finding stays resolved. A finding the caller
-- may not dismiss, or that is not in their active workspace, is 42501
-- either way, so the answer never says whether it exists.
CREATE OR REPLACE FUNCTION public.change_check_dismiss(p_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_account uuid := current_account_id();
  v_uid     uuid := auth.uid();
  v_row     public.change_check_findings;
BEGIN
  IF p_id IS NULL THEN
    RAISE EXCEPTION 'id is required' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_row FROM public.change_check_findings f
   WHERE f.id = p_id AND f.account_id = v_account
   FOR UPDATE;
  IF v_account IS NULL OR v_uid IS NULL OR NOT FOUND
     -- A finding may have no maker (Compass) or no checker: NULL = v_uid
     -- is NULL, and NOT (NULL OR false) would let anyone through.
     OR NOT (v_row.maker_user_id IS NOT DISTINCT FROM v_uid
             OR v_row.checker_user_id IS NOT DISTINCT FROM v_uid
             OR coalesce(is_account_member(v_account, 'admin'), false)) THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF v_row.status = 'resolved' THEN
    RAISE EXCEPTION 'finding is resolved' USING ERRCODE = '55000', HINT = 'RESOLVED';
  END IF;
  IF v_row.status = 'open' THEN
    UPDATE public.change_check_findings
       SET status = 'dismissed', resolved_at = now(), dismissed_by = v_uid
     WHERE id = p_id
     RETURNING * INTO v_row;
  END IF;
  RETURN jsonb_build_object('id', v_row.id, 'status', v_row.status,
                            'resolved_at', v_row.resolved_at, 'dismissed_by', v_row.dismissed_by);
END $$;

REVOKE ALL ON FUNCTION public.change_check_dismiss(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.change_check_dismiss(uuid) TO authenticated;

-- ---------- 3: the bell type and where it leads ----------

DO $$
DECLARE
  v_def  text := (SELECT pg_get_constraintdef(oid) FROM pg_constraint
                   WHERE conrelid = 'public.notifications'::regclass AND conname = 'notifications_type_check');
  v_fn   text := pg_get_functiondef('public.push_bell_url(public.notifications)'::regprocedure);
  v_list text;
BEGIN
  -- Every type the constraint has now, plus ours (as 274, 282, 293, 391).
  IF position('''change_check_failed''' IN v_def) = 0 THEN
    SELECT string_agg(quote_literal(x), ', ') INTO v_list
      FROM (SELECT DISTINCT q.m[1] AS x FROM regexp_matches(v_def, '''([^'']+)''', 'g') AS q(m)
            UNION SELECT 'change_check_failed') vals;
    ALTER TABLE public.notifications DROP CONSTRAINT notifications_type_check;
    EXECUTE format('ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check CHECK (type IN (%s)) NOT VALID', v_list);
    ALTER TABLE public.notifications VALIDATE CONSTRAINT notifications_type_check;
  END IF;
  -- The case the finding is on (meta.case_id); the case page decides who
  -- may open it. Pairs with hrefFor in src/lib/notifications/target.ts.
  IF position('change_check_failed' IN v_fn) = 0 THEN
    EXECUTE replace(v_fn, 'WHEN n.type = ''work_handed_over'' THEN',
      'WHEN n.type = ''change_check_failed'' THEN
      RETURN CASE WHEN public.push_is_uuid(n.meta ->> ''case_id'')
                  THEN ''/cases/'' || (n.meta ->> ''case_id'') ELSE ''/notifications'' END;
    WHEN n.type = ''work_handed_over'' THEN');
  END IF;
END $$;

-- ---------- 4: who checks the maker's work ----------

-- The case's coordinator when there is one and it is not the maker; else
-- the leader of the case agent's team (one team per person, 044) when
-- that is not the maker; else NULL. Either must still be a live staff
-- member of the case's workspace. For the service-role runner.
CREATE OR REPLACE FUNCTION public.change_check_checker(p_case_id uuid, p_maker uuid)
RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT coalesce(
    (SELECT c.coordinator_id
       FROM public.cases c
      WHERE c.id = p_case_id
        AND c.coordinator_id IS NOT NULL
        AND c.coordinator_id IS DISTINCT FROM p_maker
        AND EXISTS (SELECT 1 FROM public.profiles p
                     WHERE p.user_id = c.coordinator_id AND p.account_id = c.account_id
                       AND p.deactivated_at IS NULL AND p.account_role <> 'bank_guest')),
    (SELECT t.leader_user_id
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
      LIMIT 1))
$$;

REVOKE ALL ON FUNCTION public.change_check_checker(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.change_check_checker(uuid, uuid) TO service_role;

-- ---------- 5: the documents missing at a move ----------

-- One row per move to Approved or Funded: the checklist doc keys that
-- were requested or rejected when the move was written (an empty list
-- when none were). Doc keys are codes (123: ^[a-z0-9_]{1,64}$), never a
-- document's text. A move without a row (written before 427) is judged
-- by case_documents.updated_at in the app.
CREATE TABLE IF NOT EXISTS public.change_check_stage_docs (
  -- No foreign key to case_stage_history: that table is append-only, and
  -- a reference to it turns its refused TRUNCATE into a different error
  -- (verify-cases.sql pins the append-only one). Its rows are never deleted.
  history_id bigint PRIMARY KEY,
  account_id uuid NOT NULL,
  case_id    uuid NOT NULL,
  doc_keys   text[] NOT NULL DEFAULT '{}',
  taken_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT change_check_stage_docs_case_fkey FOREIGN KEY (case_id, account_id)
    REFERENCES public.cases (id, account_id)
);

ALTER TABLE public.change_check_stage_docs DROP CONSTRAINT IF EXISTS change_check_stage_docs_history_id_fkey;

COMMENT ON TABLE public.change_check_stage_docs IS
  'Change checker: the checklist doc keys requested or rejected at each move to Approved or Funded (codes only). Written only by the case_stage_history trigger; read by the service role. Migration 427.';

ALTER TABLE public.change_check_stage_docs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.change_check_stage_docs FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.change_check_stage_docs TO service_role;

-- The stage list is DOCS_REQUIRED_STAGES (src/lib/change-checks/rules.ts);
-- keys.test.ts compares them. SECURITY DEFINER: the stage-move functions
-- run as their owner, but the record must not depend on who inserts.
CREATE OR REPLACE FUNCTION private.change_check_stage_docs_take()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.change_check_stage_docs (history_id, account_id, case_id, doc_keys, taken_at)
  VALUES (NEW.id, NEW.account_id, NEW.case_id,
          coalesce((SELECT array_agg(d.doc_key ORDER BY d.doc_key)
                      FROM public.case_documents d
                     WHERE d.case_id = NEW.case_id AND d.account_id = NEW.account_id
                       AND d.status IN ('requested', 'rejected')), '{}'),
          NEW.changed_at)
  ON CONFLICT (history_id) DO NOTHING;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  -- The snapshot never blocks a stage move: with no row, the rule falls
  -- back to the documents as they are.
  RAISE WARNING 'change_check_stage_docs_take: % (%)', SQLERRM, SQLSTATE;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION private.change_check_stage_docs_take() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS change_check_stage_docs_take ON public.case_stage_history;
CREATE TRIGGER change_check_stage_docs_take
  AFTER INSERT ON public.case_stage_history
  FOR EACH ROW WHEN (NEW.to_stage IN ('Approved', 'Funded'))
  EXECUTE FUNCTION private.change_check_stage_docs_take();

RESET lock_timeout;

NOTIFY pgrst, 'reload schema';
