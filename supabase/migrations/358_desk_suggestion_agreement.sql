-- ============================================================
-- 358_desk_suggestion_agreement.sql — how often the desk's suggested
-- case (235, design 035 D12) matched what the sorter finally did.
--
--  * desk_suggestion_outcomes: one row per tray document a suggestion
--    was shown for (the latest one shown before the decision): the case
--    suggested, who saw it and when, and, once the item is sorted, the
--    outcome: same_case | different_case | new_case (filed on a case
--    opened after the suggestion was shown) | rejected (dismissed).
--  * desk_suggestion_shown(actor, account, tray, case[, now]): records a
--    suggestion shown to someone who may sort the OPEN item, for one of
--    its candidates, while undecided. Returns whether it recorded; never
--    refuses.
--  * desk_suggestion_outcome(actor, account, tray[, now]): reads the
--    outcome from desk_tray itself (state, resolved_case_id, set by 230's
--    file/resolve/dismiss), never from the caller, and only for the
--    person who sorted it. Returns the outcome or NULL; never refuses.
--  * desk_suggestion_agreement(actor, account[, now]): owners and admins
--    only: the last 7 days of decided suggestions as counts.
--
-- ADVICE ONLY: nothing here files, links, pre-selects or calls a model.
-- The app records best-effort (lib/desk/suggestion-agreement.ts): a
-- failed record never blocks filing or dismissing.
--
-- PRIVILEGES: SECURITY DEFINER, search_path '', service_role only; the
-- table is FORCE RLS with no grants. Apply as a superuser or BYPASSRLS
-- role after 235. Re-runnable. Asserted by
-- supabase/ci/verify-desk-suggestion-agreement.sql. docs/case-desk.md.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '358 must be applied by a superuser or BYPASSRLS role (the desk functions read RLS-forced tables)';
  END IF;
  IF to_regprocedure('public.desk_tray_suggest_input(uuid, uuid, uuid)') IS NULL THEN
    RAISE EXCEPTION '358: apply 235_desk_worklist_suggest.sql first';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.desk_suggestion_outcomes (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id         uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  tray_id            uuid NOT NULL REFERENCES public.desk_tray(id) ON DELETE CASCADE,
  suggested_case_id  uuid NOT NULL,
  shown_by           uuid NOT NULL,
  shown_at           timestamptz NOT NULL,
  outcome            text NULL,
  filed_case_id      uuid NULL,
  decided_by         uuid NULL,
  decided_at         timestamptz NULL,
  CONSTRAINT desk_suggestion_outcomes_one_per_tray UNIQUE (tray_id),
  CONSTRAINT desk_suggestion_outcomes_outcome_check CHECK (
    outcome IS NULL OR outcome IN ('same_case', 'different_case', 'new_case', 'rejected')),
  CONSTRAINT desk_suggestion_outcomes_cols CHECK (
    (outcome IS NULL AND decided_at IS NULL AND filed_case_id IS NULL)
    OR (outcome = 'rejected' AND decided_at IS NOT NULL AND filed_case_id IS NULL)
    OR (outcome IN ('same_case', 'different_case', 'new_case') AND decided_at IS NOT NULL
        AND filed_case_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS desk_suggestion_outcomes_decided_idx
  ON public.desk_suggestion_outcomes (account_id, decided_at) WHERE outcome IS NOT NULL;
ALTER TABLE public.desk_suggestion_outcomes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.desk_suggestion_outcomes FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.desk_suggestion_outcomes FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE public.desk_suggestion_outcomes IS
  'Per tray document a case suggestion was shown for: the case suggested and what the sorter finally did. '
  'Ids and times only; advice is never acted on. Migration 358.';

CREATE OR REPLACE FUNCTION public.desk_suggestion_shown(p_actor uuid, p_account uuid, p_tray uuid, p_case uuid,
  p_now timestamptz DEFAULT NULL)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  t public.desk_tray%ROWTYPE;
BEGIN
  SELECT * INTO t FROM public.desk_tray x WHERE x.id = p_tray AND x.account_id = p_account;
  IF NOT FOUND OR t.state <> 'open' OR NOT public.desk_tray_can_sort(p_actor, p_account, t.candidates)
     OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(t.candidates) e WHERE e->>'case_id' = p_case::text) THEN
    RETURN false;
  END IF;
  INSERT INTO public.desk_suggestion_outcomes AS o (account_id, tray_id, suggested_case_id, shown_by, shown_at)
  VALUES (p_account, p_tray, p_case, p_actor, coalesce(p_now, now()))
  ON CONFLICT (tray_id) DO UPDATE
     -- The latest suggestion wins, but shown_at keeps the first time it was
     -- shown: the new-case test compares a case's opening with it, and
     -- asking again must not turn a case opened in between into 'different'.
     SET suggested_case_id = excluded.suggested_case_id, shown_by = excluded.shown_by,
         shown_at = least(o.shown_at, excluded.shown_at)
   WHERE o.outcome IS NULL;
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.desk_suggestion_outcome(p_actor uuid, p_account uuid, p_tray uuid,
  p_now timestamptz DEFAULT NULL)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  t   public.desk_tray%ROWTYPE;
  o   public.desk_suggestion_outcomes%ROWTYPE;
  v   text;
BEGIN
  SELECT * INTO o FROM public.desk_suggestion_outcomes x
   WHERE x.tray_id = p_tray AND x.account_id = p_account FOR UPDATE;
  IF NOT FOUND OR o.outcome IS NOT NULL THEN
    RETURN NULL;
  END IF;
  SELECT * INTO t FROM public.desk_tray x WHERE x.id = p_tray AND x.account_id = p_account;
  IF NOT FOUND OR t.state = 'open' OR t.resolved_by IS DISTINCT FROM p_actor THEN
    RETURN NULL;
  END IF;
  IF t.state = 'dismissed' THEN
    v := 'rejected';
  ELSIF t.resolved_case_id = o.suggested_case_id THEN
    v := 'same_case';
  ELSIF EXISTS (SELECT 1 FROM public.cases k WHERE k.id = t.resolved_case_id AND k.opened_at > o.shown_at) THEN
    v := 'new_case';
  ELSE
    v := 'different_case';
  END IF;
  UPDATE public.desk_suggestion_outcomes x
     SET outcome = v, filed_case_id = CASE WHEN v = 'rejected' THEN NULL ELSE t.resolved_case_id END,
         decided_by = p_actor, decided_at = coalesce(t.resolved_at, p_now, now())
   WHERE x.id = o.id;
  RETURN v;
END;
$$;

CREATE OR REPLACE FUNCTION public.desk_suggestion_agreement(p_actor uuid, p_account uuid, p_now timestamptz DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_until timestamptz := coalesce(p_now, now());
  v_since timestamptz := coalesce(p_now, now()) - interval '7 days';
BEGIN
  -- case_account_role answers super_admin for an owner (122).
  IF coalesce(public.case_account_role(p_account, p_actor) IN ('admin', 'super_admin'), false) IS NOT TRUE THEN
    PERFORM public.desk_refuse('desk_suggestion_agreement', 'NOT_ALLOWED', 'owners and admins only');
  END IF;
  RETURN (
    SELECT jsonb_build_object(
      'since', v_since, 'until', v_until,
      'shown', (SELECT count(*) FROM public.desk_suggestion_outcomes s
                 WHERE s.account_id = p_account AND s.shown_at > v_since AND s.shown_at <= v_until),
      'same_case', count(*) FILTER (WHERE o.outcome = 'same_case'),
      'different_case', count(*) FILTER (WHERE o.outcome = 'different_case'),
      'new_case', count(*) FILTER (WHERE o.outcome = 'new_case'),
      'rejected', count(*) FILTER (WHERE o.outcome = 'rejected'))
      FROM public.desk_suggestion_outcomes o
     WHERE o.account_id = p_account AND o.outcome IS NOT NULL
       AND o.decided_at > v_since AND o.decided_at <= v_until
  );
END;
$$;

REVOKE ALL ON FUNCTION public.desk_suggestion_shown(uuid, uuid, uuid, uuid, timestamptz),
  public.desk_suggestion_outcome(uuid, uuid, uuid, timestamptz),
  public.desk_suggestion_agreement(uuid, uuid, timestamptz)
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.desk_suggestion_shown(uuid, uuid, uuid, uuid, timestamptz),
  public.desk_suggestion_outcome(uuid, uuid, uuid, timestamptz),
  public.desk_suggestion_agreement(uuid, uuid, timestamptz)
TO service_role;
