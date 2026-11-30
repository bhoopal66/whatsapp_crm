-- ============================================================
-- 367_desk_judgments.sql — Jev on the case desk's uploads, in SHADOW
-- mode first (desk design v2, section 7: judgments J1-J10, shadow mode,
-- thresholds and evaluation, `jev_judgments`).
--
--  * desk_judge_settings: per workspace, the kill switch (OFF by default,
--    no row = off) and the precision a "Strong" band must keep (default
--    0.98, an ASSUMPTION for the owner). Owners and admins.
--  * desk_judge_banks: per bank, off / shadow / on (no row = off). In
--    shadow Jev answers and the answers are stored; nothing is shown. An
--    upload with no bank is judged in shadow only (whose mode would
--    decide is not known until a person sorts it).
--  * desk_judge_thresholds: per question, the probability a band needs
--    (NULL = that band is never given). Set by owners and admins after
--    the shadow evaluation; demoted_at marks a band switched off by the
--    precision check (desk_judge_demote_due below: daily, over 7 days).
--  * desk_judgments (`jev_judgments` in the design): per upload and
--    question version, the sha256 of the state sent, the answer (an
--    option label: a kind, a bank code, a doc key, `yes`/`no`, an
--    ordinal), the probabilities, the band it earns, whether it was
--    shown, the person's final decision and the latency. NO raw document
--    text, file name, caption or note is stored here (CHECKs keep answers
--    to option-shaped labels).
--  * desk_judgment_record (service role): the runner's one writer. The
--    band and `shown` are decided HERE from the stored mode and
--    thresholds, never by the caller. Idempotent per (item, question,
--    version).
--  * The person's decision: when an upload is filed, rejected or marked
--    a duplicate, J1 (kind), J2 (bank) and J3 (document) rows get the
--    decision from intake_items (filed_kind / the filed case's bank /
--    filed_doc_key; 'rejected' when rejected). A trigger, wrapped so a
--    bug only warns and never fails the sort.
--  * desk_judge_items_due (service role): untagged uploads of switched-on
--    workspaces whose bank is in shadow or on (or that have no bank),
--    received in the last 7 days, with no judgment for the given
--    questions version yet and not given up on: desk_judge_attempt
--    (service role) records a failed or empty try; an upload is tried at
--    most 3 times, 10 minutes apart, and never again once final (nothing
--    to ask). So one workspace's unanswerable uploads never hold the
--    queue for another's.
--  * desk_judge_precision: per question and bank, over a window, how
--    often a Strong (and a Possible) answer matched the person's
--    decision, shown or not. Team leaders and up.
--  * desk_judge_demote_due (service role, the cron, daily): per
--    switched-on workspace and question with a Strong threshold, the last
--    7 days' Strong answers that have a person's decision; with at least
--    p_min_decided (20) of them and fewer right than the workspace's
--    target, Strong is switched off for that question (demoted_at; a
--    person sets the threshold again to restore it). Returns the questions
--    demoted in the last day, with the lead to tell (232's desk_lead_for),
--    so a task the app failed to raise is raised on the next run (the
--    task itself is deduplicated on its source_ref).
--
-- Jev output is a suggestion: nothing here files, links, rejects, marks
-- a duplicate, changes a stage or sends anything.
-- PRIVILEGES: SECURITY DEFINER, search_path '', service_role only; the
-- tables are FORCE RLS with no grants. Apply as a superuser or BYPASSRLS
-- role after 366. Re-runnable. Asserted by
-- supabase/ci/verify-desk-judgments.sql. docs/case-desk.md.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '367 must be applied by a superuser or BYPASSRLS role (the desk tables force RLS)';
  END IF;
  IF to_regclass('public.intake_items') IS NULL OR to_regprocedure('public.desk_refuse(text, text, text)') IS NULL THEN
    RAISE EXCEPTION '367: apply 220 first';
  END IF;
END $$;

-- ---------- 1. Settings ----------

CREATE TABLE IF NOT EXISTS public.desk_judge_settings (
  account_id    uuid PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  enabled       boolean NOT NULL DEFAULT false,
  strong_target numeric(4, 3) NOT NULL DEFAULT 0.98,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  updated_by    uuid NULL,
  CONSTRAINT desk_judge_settings_target_check CHECK (strong_target >= 0.5 AND strong_target <= 1)
);

CREATE TABLE IF NOT EXISTS public.desk_judge_banks (
  account_id uuid NOT NULL,
  bank_code  text NOT NULL,
  mode       text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid NULL,
  CONSTRAINT desk_judge_banks_pkey PRIMARY KEY (account_id, bank_code),
  CONSTRAINT desk_judge_banks_bank_fkey FOREIGN KEY (account_id, bank_code)
    REFERENCES public.case_banks (account_id, code) ON DELETE CASCADE,
  CONSTRAINT desk_judge_banks_mode_check CHECK (mode IN ('off', 'shadow', 'on'))
);

CREATE TABLE IF NOT EXISTS public.desk_judge_thresholds (
  account_id     uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  question_id    text NOT NULL,
  strong         numeric(4, 3) NULL,
  possible       numeric(4, 3) NULL,
  demoted_at     timestamptz NULL,
  demoted_reason text NULL,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  updated_by     uuid NULL,
  CONSTRAINT desk_judge_thresholds_pkey PRIMARY KEY (account_id, question_id),
  CONSTRAINT desk_judge_thresholds_question_check CHECK (question_id ~ '^J[0-9]{1,2}[a-z]?$'),
  CONSTRAINT desk_judge_thresholds_range_check CHECK (
    (strong IS NULL OR (strong > 0 AND strong <= 1))
    AND (possible IS NULL OR (possible > 0 AND possible <= 1))
    AND (strong IS NULL OR possible IS NULL OR possible <= strong)),
  CONSTRAINT desk_judge_thresholds_reason_check CHECK (demoted_reason IS NULL OR char_length(demoted_reason) <= 300)
);

-- ---------- 2. The judgments ----------

CREATE TABLE IF NOT EXISTS public.desk_judgments (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  item_id          uuid NOT NULL REFERENCES public.intake_items(id) ON DELETE CASCADE,
  bank_code        text NULL,
  question_id      text NOT NULL,
  question_version text NOT NULL,
  state_sha256     text NOT NULL,
  answer           text NOT NULL,
  probabilities    jsonb NOT NULL,
  p_answer         numeric(5, 4) NOT NULL,
  mode             text NOT NULL,
  band             text NOT NULL,
  shown            boolean NOT NULL,
  latency_ms       integer NOT NULL,
  human_decision   text NULL,
  decided_at       timestamptz NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT desk_judgments_one UNIQUE (item_id, question_id, question_version),
  CONSTRAINT desk_judgments_question_check CHECK (question_id ~ '^J[0-9]{1,2}[a-z]?$'),
  CONSTRAINT desk_judgments_version_check CHECK (question_version ~ '^[a-z0-9-]{1,40}$'),
  CONSTRAINT desk_judgments_sha_check CHECK (state_sha256 ~ '^[0-9a-f]{64}$'),
  -- Option labels only: never free text from the document or the upload.
  CONSTRAINT desk_judgments_answer_check CHECK (answer ~ '^[A-Za-z0-9_]{1,64}$'),
  CONSTRAINT desk_judgments_decision_check CHECK (human_decision IS NULL OR human_decision ~ '^[A-Za-z0-9_]{1,64}$'),
  CONSTRAINT desk_judgments_probs_check CHECK (jsonb_typeof(probabilities) = 'object'
    AND octet_length(probabilities::text) <= 4000),
  CONSTRAINT desk_judgments_p_check CHECK (p_answer >= 0 AND p_answer <= 1),
  CONSTRAINT desk_judgments_mode_check CHECK (mode IN ('shadow', 'on')),
  CONSTRAINT desk_judgments_band_check CHECK (band IN ('strong', 'possible', 'none')),
  CONSTRAINT desk_judgments_shown_check CHECK (NOT shown OR (mode = 'on' AND band <> 'none')),
  CONSTRAINT desk_judgments_latency_check CHECK (latency_ms >= 0 AND latency_ms <= 600000)
);
CREATE TABLE IF NOT EXISTS public.desk_judge_attempts (
  item_id          uuid NOT NULL REFERENCES public.intake_items(id) ON DELETE CASCADE,
  question_version text NOT NULL,
  attempts         integer NOT NULL DEFAULT 0,
  final            boolean NOT NULL DEFAULT false,
  last_error       text NULL,
  last_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT desk_judge_attempts_pkey PRIMARY KEY (item_id, question_version),
  CONSTRAINT desk_judge_attempts_error_check CHECK (last_error IS NULL OR last_error ~ '^[A-Za-z0-9_]{1,64}$')
);

CREATE INDEX IF NOT EXISTS desk_judgments_account_idx
  ON public.desk_judgments (account_id, question_id, created_at);
CREATE INDEX IF NOT EXISTS desk_judgments_item_idx ON public.desk_judgments (item_id);

ALTER TABLE public.desk_judge_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.desk_judge_settings FORCE ROW LEVEL SECURITY;
ALTER TABLE public.desk_judge_banks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.desk_judge_banks FORCE ROW LEVEL SECURITY;
ALTER TABLE public.desk_judge_thresholds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.desk_judge_thresholds FORCE ROW LEVEL SECURITY;
ALTER TABLE public.desk_judgments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.desk_judgments FORCE ROW LEVEL SECURITY;
ALTER TABLE public.desk_judge_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.desk_judge_attempts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.desk_judge_settings, public.desk_judge_banks, public.desk_judge_thresholds,
  public.desk_judgments, public.desk_judge_attempts FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE public.desk_judge_attempts IS
  'Jev on desk uploads: tries that stored nothing (an error code, or final: nothing to ask), so an upload is retried at most 3 times. Migration 367.';

COMMENT ON TABLE public.desk_judge_settings IS
  'Jev on desk uploads: the workspace kill switch (off by default, no row = off) and the Strong precision target. Migration 367.';
COMMENT ON TABLE public.desk_judge_banks IS
  'Jev on desk uploads, per bank: off / shadow (answers stored, nothing shown) / on. No row = off. Migration 367.';
COMMENT ON TABLE public.desk_judge_thresholds IS
  'Jev on desk uploads, per question: the probability the Strong and Possible bands need (NULL = never). Migration 367.';
COMMENT ON TABLE public.desk_judgments IS
  'Jev''s answers on desk uploads and the person''s final decision (design jev_judgments). Option labels, probabilities and a state hash only: no document text. Written only by desk_judgment_record and 367''s decision trigger.';

-- ---------- 3. Settings functions ----------

CREATE OR REPLACE FUNCTION public.desk_judge_settings_get(p_actor uuid, p_account uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_actor IS NULL OR p_account IS NULL OR public.case_account_role(p_account, p_actor) IS NULL THEN
    PERFORM public.desk_refuse('desk_judge_settings_get', 'NOT_ALLOWED', 'staff of the workspace only');
  END IF;
  RETURN jsonb_build_object(
    'enabled', coalesce((SELECT s.enabled FROM public.desk_judge_settings s WHERE s.account_id = p_account), false),
    'strong_target', coalesce((SELECT s.strong_target FROM public.desk_judge_settings s WHERE s.account_id = p_account), 0.98),
    'banks', coalesce((SELECT jsonb_agg(jsonb_build_object('bank_code', cb.code,
                         'mode', coalesce(b.mode, 'off')) ORDER BY cb.code COLLATE "C")
                         FROM public.case_banks cb
                         LEFT JOIN public.desk_judge_banks b ON b.account_id = cb.account_id AND b.bank_code = cb.code
                        WHERE cb.account_id = p_account), '[]'::jsonb),
    'thresholds', coalesce((SELECT jsonb_agg(jsonb_build_object('question_id', t.question_id,
                         'strong', t.strong, 'possible', t.possible, 'demoted_at', t.demoted_at)
                         ORDER BY t.question_id COLLATE "C")
                         FROM public.desk_judge_thresholds t WHERE t.account_id = p_account), '[]'::jsonb));
END;
$$;

CREATE OR REPLACE FUNCTION public.desk_judge_admin_check(p_fn text, p_actor uuid, p_account uuid)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_actor IS NULL OR p_account IS NULL
     OR coalesce(public.case_account_role(p_account, p_actor) IN ('admin', 'super_admin'), false) IS NOT TRUE THEN
    PERFORM public.desk_refuse(p_fn, 'NOT_ALLOWED', 'owners and admins only');
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.desk_judge_set(p_actor uuid, p_account uuid, p_enabled boolean,
  p_strong_target numeric)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM public.desk_judge_admin_check('desk_judge_set', p_actor, p_account);
  IF p_enabled IS NULL OR p_strong_target IS NULL OR p_strong_target < 0.5 OR p_strong_target > 1 THEN
    PERFORM public.desk_refuse('desk_judge_set', 'INVALID', 'enabled, and a target from 0.5 to 1');
  END IF;
  INSERT INTO public.desk_judge_settings AS s (account_id, enabled, strong_target, updated_at, updated_by)
  VALUES (p_account, p_enabled, round(p_strong_target, 3), now(), p_actor)
  ON CONFLICT (account_id) DO UPDATE
    SET enabled = EXCLUDED.enabled, strong_target = EXCLUDED.strong_target,
        updated_at = now(), updated_by = EXCLUDED.updated_by;
  RETURN public.desk_judge_settings_get(p_actor, p_account);
END;
$$;

CREATE OR REPLACE FUNCTION public.desk_judge_bank_set(p_actor uuid, p_account uuid, p_bank text, p_mode text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM public.desk_judge_admin_check('desk_judge_bank_set', p_actor, p_account);
  IF p_mode IS NULL OR p_mode NOT IN ('off', 'shadow', 'on') THEN
    PERFORM public.desk_refuse('desk_judge_bank_set', 'INVALID', 'mode is off, shadow or on');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.case_banks cb WHERE cb.account_id = p_account AND cb.code = p_bank) THEN
    PERFORM public.desk_refuse('desk_judge_bank_set', 'BANK_UNKNOWN', 'no such bank');
  END IF;
  INSERT INTO public.desk_judge_banks AS b (account_id, bank_code, mode, updated_at, updated_by)
  VALUES (p_account, p_bank, p_mode, now(), p_actor)
  ON CONFLICT (account_id, bank_code) DO UPDATE
    SET mode = EXCLUDED.mode, updated_at = now(), updated_by = EXCLUDED.updated_by;
  RETURN public.desk_judge_settings_get(p_actor, p_account);
END;
$$;

-- Setting a threshold clears a demotion: a person chose it again.
CREATE OR REPLACE FUNCTION public.desk_judge_threshold_set(p_actor uuid, p_account uuid, p_question text,
  p_strong numeric, p_possible numeric)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM public.desk_judge_admin_check('desk_judge_threshold_set', p_actor, p_account);
  IF p_question IS NULL OR p_question !~ '^J[0-9]{1,2}[a-z]?$'
     OR (p_strong IS NOT NULL AND (p_strong <= 0 OR p_strong > 1))
     OR (p_possible IS NOT NULL AND (p_possible <= 0 OR p_possible > 1))
     OR (p_strong IS NOT NULL AND p_possible IS NOT NULL AND p_possible > p_strong) THEN
    PERFORM public.desk_refuse('desk_judge_threshold_set', 'INVALID',
      'a question id, and thresholds in (0, 1] with Possible at or below Strong');
  END IF;
  INSERT INTO public.desk_judge_thresholds AS t (account_id, question_id, strong, possible, demoted_at,
    demoted_reason, updated_at, updated_by)
  VALUES (p_account, p_question, round(p_strong, 3), round(p_possible, 3), NULL, NULL, now(), p_actor)
  ON CONFLICT (account_id, question_id) DO UPDATE
    SET strong = EXCLUDED.strong, possible = EXCLUDED.possible, demoted_at = NULL, demoted_reason = NULL,
        updated_at = now(), updated_by = EXCLUDED.updated_by;
  RETURN public.desk_judge_settings_get(p_actor, p_account);
END;
$$;

-- ---------- 4. The runner's reads and writes ----------

-- The mode an upload is judged in: its bank's (the tagged bank, else the
-- queue it waits in); an upload with no bank is judged in shadow only.
CREATE OR REPLACE FUNCTION public.desk_judge_mode_for(p_account uuid, p_bank text)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE
    WHEN NOT coalesce((SELECT s.enabled FROM public.desk_judge_settings s WHERE s.account_id = p_account), false)
      THEN 'off'
    WHEN p_bank IS NULL THEN 'shadow'
    ELSE coalesce((SELECT b.mode FROM public.desk_judge_banks b
                    WHERE b.account_id = p_account AND b.bank_code = p_bank), 'off')
  END
$$;

CREATE OR REPLACE FUNCTION public.desk_judge_items_due(p_version text, p_limit integer DEFAULT 20,
  p_now timestamptz DEFAULT NULL)
RETURNS TABLE (item_id uuid, account_id uuid, bank_code text, mode text, kind text, doc_key text,
  case_ref text, note text, original_name text, mime text, storage_path text, received_at timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT i.id, i.account_id, coalesce(i.bank_code, i.queue_bank_code),
         public.desk_judge_mode_for(i.account_id, coalesce(i.bank_code, i.queue_bank_code)),
         i.kind, i.doc_key, i.case_ref, i.note, i.original_name, i.mime, i.storage_path, i.received_at
    FROM public.intake_items i
   WHERE i.state = 'untagged'
     AND i.received_at >= coalesce(p_now, now()) - interval '7 days'
     AND public.desk_judge_mode_for(i.account_id, coalesce(i.bank_code, i.queue_bank_code)) IN ('shadow', 'on')
     AND NOT EXISTS (SELECT 1 FROM public.desk_judgments j
                      WHERE j.item_id = i.id AND j.question_version = p_version)
     AND NOT EXISTS (SELECT 1 FROM public.desk_judge_attempts a
                      WHERE a.item_id = i.id AND a.question_version = p_version
                        AND (a.final OR a.attempts >= 3
                             OR a.last_at > coalesce(p_now, now()) - interval '10 minutes'))
   ORDER BY i.received_at
   LIMIT greatest(1, least(coalesce(p_limit, 20), 100))
$$;

-- p_rows: [{question_id, answer, probabilities, p_answer}], one request's
-- answers. The band and `shown` come from the stored thresholds and mode.
CREATE OR REPLACE FUNCTION public.desk_judgment_record(p_item uuid, p_version text, p_state_sha256 text,
  p_latency_ms integer, p_rows jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  i      public.intake_items%ROWTYPE;
  v_bank text;
  v_mode text;
  r      jsonb;
  v_p    numeric;
  v_band text;
  t      public.desk_judge_thresholds%ROWTYPE;
  n      integer := 0;
  c      integer;
BEGIN
  SELECT * INTO i FROM public.intake_items x WHERE x.id = p_item;
  IF NOT FOUND THEN
    PERFORM public.desk_refuse('desk_judgment_record', 'ITEM_NOT_FOUND', 'no such upload');
  END IF;
  IF jsonb_typeof(p_rows) IS DISTINCT FROM 'array' OR jsonb_array_length(p_rows) > 20 THEN
    PERFORM public.desk_refuse('desk_judgment_record', 'INVALID', 'rows must be an array of at most 20');
  END IF;
  v_bank := coalesce(i.bank_code, i.queue_bank_code);
  v_mode := public.desk_judge_mode_for(i.account_id, v_bank);
  -- Switched off since it was asked: nothing is stored.
  IF v_mode NOT IN ('shadow', 'on') THEN RETURN 0; END IF;
  FOR r IN SELECT x FROM jsonb_array_elements(p_rows) x LOOP
    v_p := (r ->> 'p_answer')::numeric;
    SELECT * INTO t FROM public.desk_judge_thresholds x
     WHERE x.account_id = i.account_id AND x.question_id = r ->> 'question_id';
    v_band := CASE
      WHEN t.strong IS NOT NULL AND t.demoted_at IS NULL AND v_p >= t.strong THEN 'strong'
      WHEN t.possible IS NOT NULL AND v_p >= t.possible THEN 'possible'
      ELSE 'none'
    END;
    INSERT INTO public.desk_judgments (account_id, item_id, bank_code, question_id, question_version,
      state_sha256, answer, probabilities, p_answer, mode, band, shown, latency_ms)
    VALUES (i.account_id, i.id, v_bank, r ->> 'question_id', p_version, p_state_sha256, r ->> 'answer',
      r -> 'probabilities', round(v_p, 4), v_mode, v_band, v_mode = 'on' AND v_band <> 'none',
      greatest(0, coalesce(p_latency_ms, 0)))
    ON CONFLICT (item_id, question_id, question_version) DO NOTHING;
    GET DIAGNOSTICS c = ROW_COUNT;
    n := n + c;
  END LOOP;
  RETURN n;
END;
$$;

-- A try that stored nothing: p_error an error code; p_final = never again
-- for this version (nothing to ask).
CREATE OR REPLACE FUNCTION public.desk_judge_attempt(p_item uuid, p_version text, p_error text,
  p_final boolean, p_now timestamptz DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_n integer;
BEGIN
  IF p_version IS NULL OR p_version !~ '^[a-z0-9-]{1,40}$'
     OR (p_error IS NOT NULL AND p_error !~ '^[A-Za-z0-9_]{1,64}$') THEN
    PERFORM public.desk_refuse('desk_judge_attempt', 'INVALID', 'a version and an error code');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.intake_items x WHERE x.id = p_item) THEN
    PERFORM public.desk_refuse('desk_judge_attempt', 'ITEM_NOT_FOUND', 'no such upload');
  END IF;
  INSERT INTO public.desk_judge_attempts AS a (item_id, question_version, attempts, final, last_error, last_at)
  VALUES (p_item, p_version, 1, coalesce(p_final, false), p_error, coalesce(p_now, now()))
  ON CONFLICT (item_id, question_version) DO UPDATE
    SET attempts = a.attempts + 1, final = a.final OR EXCLUDED.final,
        last_error = EXCLUDED.last_error, last_at = EXCLUDED.last_at
  RETURNING attempts INTO v_n;
  RETURN v_n;
END;
$$;

-- ---------- 5. The person's decision ----------

CREATE OR REPLACE FUNCTION public.desk_judgments_on_decided()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_bank text;
BEGIN
  IF NEW.state = OLD.state OR NEW.state = 'untagged' THEN RETURN NULL; END IF;
  BEGIN
    SELECT k.bank_code INTO v_bank FROM public.cases k WHERE k.id = NEW.filed_case_id;
    UPDATE public.desk_judgments j
       SET human_decision = CASE
             WHEN NEW.state = 'rejected' THEN 'rejected'
             WHEN j.question_id = 'J1' THEN NEW.filed_kind
             WHEN j.question_id = 'J2' THEN coalesce(v_bank, 'none_stated')
             WHEN j.question_id = 'J3' THEN coalesce(NEW.filed_doc_key, 'none')
           END,
           decided_at = now()
     WHERE j.item_id = NEW.id AND j.question_id IN ('J1', 'J2', 'J3') AND j.human_decision IS NULL;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'desk_judgments_on_decided: % (%)', SQLERRM, SQLSTATE;
  END;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS desk_judgments_decided ON public.intake_items;
CREATE TRIGGER desk_judgments_decided
  AFTER UPDATE OF state ON public.intake_items
  FOR EACH ROW EXECUTE FUNCTION public.desk_judgments_on_decided();

-- ---------- 6. Precision ----------

CREATE OR REPLACE FUNCTION public.desk_judge_precision(p_actor uuid, p_account uuid, p_since timestamptz,
  p_until timestamptz DEFAULT NULL)
RETURNS TABLE (question_id text, bank_code text, band text, decided integer, correct integer,
  hit_rate numeric)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
BEGIN
  IF p_actor IS NOT NULL
     AND coalesce(public.case_account_role(p_account, p_actor), '') NOT IN ('team_lead', 'admin', 'super_admin') THEN
    PERFORM public.desk_refuse('desk_judge_precision', 'NOT_ALLOWED', 'team leaders and up only');
  END IF;
  RETURN QUERY
  SELECT j.question_id, j.bank_code, j.band, count(*)::integer,
         count(*) FILTER (WHERE j.answer = j.human_decision)::integer,
         round(count(*) FILTER (WHERE j.answer = j.human_decision)::numeric / count(*), 4)
    FROM public.desk_judgments j
   WHERE j.account_id = p_account AND j.band IN ('strong', 'possible') AND j.human_decision IS NOT NULL
     AND j.created_at >= p_since AND j.created_at < coalesce(p_until, now())
   GROUP BY j.question_id, j.bank_code, j.band
   ORDER BY j.question_id COLLATE "C", j.bank_code COLLATE "C" NULLS LAST, j.band;
END;
$$;

CREATE OR REPLACE FUNCTION public.desk_judge_demote_due(p_now timestamptz DEFAULT NULL,
  p_min_decided integer DEFAULT 20)
RETURNS TABLE (account_id uuid, question_id text, decided integer, correct integer, hit_rate numeric,
  target numeric, demoted_at timestamptz, lead_id uuid)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_now timestamptz := coalesce(p_now, now());
  v_min integer := greatest(1, coalesce(p_min_decided, 20));
BEGIN
  WITH stats AS (
    SELECT t.account_id, t.question_id, s.strong_target AS target,
           count(*)::integer AS decided,
           count(*) FILTER (WHERE j.answer = j.human_decision)::integer AS correct
      FROM public.desk_judge_thresholds t
      JOIN public.desk_judge_settings s ON s.account_id = t.account_id AND s.enabled
      JOIN public.desk_judgments j
        ON j.account_id = t.account_id AND j.question_id = t.question_id
       AND j.band = 'strong' AND j.human_decision IS NOT NULL
       AND j.created_at >= v_now - interval '7 days' AND j.created_at < v_now
     WHERE t.strong IS NOT NULL AND t.demoted_at IS NULL
     GROUP BY t.account_id, t.question_id, s.strong_target
  )
  UPDATE public.desk_judge_thresholds t
     SET demoted_at = v_now,
         demoted_reason = format('Strong was right %s of %s times in 7 days (%s%%), below the %s%% target',
           st.correct, st.decided, round(100.0 * st.correct / st.decided, 1), round(100 * st.target, 1)),
         updated_at = v_now
    FROM stats st
   WHERE t.account_id = st.account_id AND t.question_id = st.question_id
     AND st.decided >= v_min AND st.correct::numeric / st.decided < st.target;

  RETURN QUERY
  SELECT t.account_id, t.question_id, st.decided, st.correct,
         CASE WHEN st.decided > 0 THEN round(st.correct::numeric / st.decided, 4) END,
         s.strong_target, t.demoted_at, public.desk_lead_for(t.account_id)
    FROM public.desk_judge_thresholds t
    JOIN public.desk_judge_settings s ON s.account_id = t.account_id
    LEFT JOIN LATERAL (
      SELECT count(*)::integer AS decided,
             count(*) FILTER (WHERE j.answer = j.human_decision)::integer AS correct
        FROM public.desk_judgments j
       WHERE j.account_id = t.account_id AND j.question_id = t.question_id AND j.band = 'strong'
         AND j.human_decision IS NOT NULL
         AND j.created_at >= t.demoted_at - interval '7 days' AND j.created_at < t.demoted_at
    ) st ON true
   WHERE t.demoted_at IS NOT NULL AND t.demoted_at > v_now - interval '1 day' AND t.demoted_at <= v_now
   ORDER BY t.account_id, t.question_id COLLATE "C";
END;
$$;

-- ---------- 7. Privileges ----------

REVOKE ALL ON FUNCTION
  public.desk_judge_settings_get(uuid, uuid),
  public.desk_judge_admin_check(text, uuid, uuid),
  public.desk_judge_set(uuid, uuid, boolean, numeric),
  public.desk_judge_bank_set(uuid, uuid, text, text),
  public.desk_judge_threshold_set(uuid, uuid, text, numeric, numeric),
  public.desk_judge_mode_for(uuid, text),
  public.desk_judge_items_due(text, integer, timestamptz),
  public.desk_judgment_record(uuid, text, text, integer, jsonb),
  public.desk_judge_attempt(uuid, text, text, boolean, timestamptz),
  public.desk_judge_demote_due(timestamptz, integer),
  public.desk_judgments_on_decided(),
  public.desk_judge_precision(uuid, uuid, timestamptz, timestamptz)
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.desk_judge_settings_get(uuid, uuid),
  public.desk_judge_set(uuid, uuid, boolean, numeric),
  public.desk_judge_bank_set(uuid, uuid, text, text),
  public.desk_judge_threshold_set(uuid, uuid, text, numeric, numeric),
  public.desk_judge_items_due(text, integer, timestamptz),
  public.desk_judgment_record(uuid, text, text, integer, jsonb),
  public.desk_judge_attempt(uuid, text, text, boolean, timestamptz),
  public.desk_judge_demote_due(timestamptz, integer),
  public.desk_judge_precision(uuid, uuid, timestamptz, timestamptz)
TO service_role;
