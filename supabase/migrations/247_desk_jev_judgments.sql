-- ============================================================
-- 247_desk_jev_judgments.sql — the Jev judgment layer for the case
-- desk (spec v2 section 7, J1-J10; track C gap report section D).
--
-- Jev (TypeSafe System One) answers typed questions about ONE upload in
-- the sorting queue: what kind of upload it is, which bank, which
-- document, which case, whether the company is the same legal entity,
-- whether it is the document asked for, legible and complete, which
-- code-found span is the licence number / expiry / legal name, whether
-- it re-scans an existing version, and whether an info note needs a
-- coordinator. EVERY answer is a suggestion (R1): nothing here, and
-- nothing in src/lib/judge, files, links, rejects, marks a duplicate,
-- changes a stage, drafts or sends a message. A person files.
--
--  * desk_jev_settings: per workspace, OFF by default; mode 'shadow'
--    (answers are stored, nothing is shown) or 'live'; band thresholds
--    (Strong >= 0.90, Possible >= 0.60, 0.10 margin between the top two)
--    with per-question overrides; the target precision of Strong (0.98).
--  * desk_jev_band_state: per question, question VERSION and bank, the
--    weekly precision of Strong and whether Strong is demoted. Keyed by
--    version: a wording change (a new version) starts a fresh evaluation.
--  * jev_judgments: one row per question asked about an item: question
--    id and version, the sha256 of the state sent, the answer (an option
--    key, 'yes'/'no' or a score level; never text from the document),
--    the probabilities, the band computed and the band shown (NULL in
--    shadow), latency, error code, and the person's final decision once
--    they file. NO document text, no span, no file name.
--
-- Functions (service role only, SECURITY DEFINER, search_path ''):
--   desk_jev_settings_get / _set (owner/admin, version-checked: STALE),
--   desk_jev_item_input (what a judgment may see of one queue item, for a
--   sorter in scope), desk_jev_versions (earlier files of a case at a doc
--   key, for the re-scan hint), desk_jev_record (store judgments),
--   desk_jev_record_decisions / desk_jev_decide_from_item (the person's
--   final decision: an ADDITIVE hook the TS route calls after 220's
--   intake_file / intake_file_new_case returned; no other feature's
--   function is restated), desk_jev_precision (weekly: precision of
--   Strong per question/version/bank; demotes below target and returns
--   the newly demoted rows for the app to raise a follow-up task through
--   085's createSystemTask), desk_jev_precision_report (team leads up,
--   read-only), and the PDPL export/erase registered in 229's
--   privacy_extensions.
--
-- No new notification type: the team lead hears of a demotion through a
-- system task (`source_ref desk_jev:...`), which rings 085's
-- task_assigned bell.
--
-- PRIVILEGES: tables FORCE RLS with no policy and no grants. Apply as a
-- superuser or BYPASSRLS role after 220, 229, 230, 233 and 235.
-- Re-runnable; restates no other migration's function. Asserted by
-- supabase/ci/verify-desk-jev.sql. docs/plans/track-c-jev-notes.md.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '247 must be applied by a superuser or BYPASSRLS role (the desk functions read RLS-forced tables)';
  END IF;
  IF to_regprocedure('public.desk_tray_suggest_input(uuid, uuid, uuid)') IS NULL
     OR to_regprocedure('public.desk_case_doc_cell(uuid, text)') IS NULL
     OR to_regclass('public.privacy_extensions') IS NULL THEN
    RAISE EXCEPTION '247 needs migrations 220, 229, 233 and 235 applied first';
  END IF;
END $$;

-- ---------- 1. Tables ----------

CREATE TABLE IF NOT EXISTS public.desk_jev_settings (
  account_id        uuid PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  enabled           boolean NOT NULL DEFAULT false,
  mode              text NOT NULL DEFAULT 'shadow',
  strong_min        numeric(4,3) NOT NULL DEFAULT 0.900,
  possible_min      numeric(4,3) NOT NULL DEFAULT 0.600,
  margin_min        numeric(4,3) NOT NULL DEFAULT 0.100,
  target_precision  numeric(4,3) NOT NULL DEFAULT 0.980,
  -- per question id: {"strong": n, "possible": n, "margin": n}, each optional
  thresholds        jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_by        uuid NULL,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT desk_jev_settings_mode_check CHECK (mode IN ('shadow', 'live')),
  CONSTRAINT desk_jev_settings_band_check
    CHECK (possible_min >= 0.5 AND possible_min < strong_min AND strong_min <= 0.999
           AND margin_min BETWEEN 0 AND 0.5 AND target_precision BETWEEN 0.5 AND 0.999),
  CONSTRAINT desk_jev_settings_thresholds_check CHECK (jsonb_typeof(thresholds) = 'object')
);
ALTER TABLE public.desk_jev_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.desk_jev_settings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.desk_jev_settings FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE public.desk_jev_settings IS
  'Jev judgments on the case desk, per workspace: off by default; shadow (stored, not shown) or live; band thresholds. Migration 247.';

CREATE TABLE IF NOT EXISTS public.desk_jev_band_state (
  account_id        uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  question_id       text NOT NULL,
  question_version  text NOT NULL,
  -- a bank code, '*' for every bank together, '-' for items with no bank
  bank_code         text NOT NULL,
  strong_total      integer NOT NULL DEFAULT 0,
  strong_correct    integer NOT NULL DEFAULT 0,
  strong_precision  numeric(5,4) NULL,
  strong_demoted    boolean NOT NULL DEFAULT false,
  demoted_at        timestamptz NULL,
  evaluated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT desk_jev_band_state_pkey PRIMARY KEY (account_id, question_id, question_version, bank_code),
  CONSTRAINT desk_jev_band_state_question_check CHECK (question_id ~ '^j[0-9]{1,2}_[a-z_]{1,40}$'),
  CONSTRAINT desk_jev_band_state_version_check CHECK (question_version ~ '^qs-[a-z0-9-]{1,60}$'),
  CONSTRAINT desk_jev_band_state_bank_check CHECK (bank_code ~ '^([A-Z0-9_]{2,32}|\*|-)$'),
  CONSTRAINT desk_jev_band_state_demoted_check CHECK (strong_demoted = (demoted_at IS NOT NULL))
);
ALTER TABLE public.desk_jev_band_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.desk_jev_band_state FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.desk_jev_band_state FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE public.desk_jev_band_state IS
  'Weekly precision of the Strong band per question, question version and bank, and whether Strong is demoted. Counts only. Migration 247.';

CREATE TABLE IF NOT EXISTS public.jev_judgments (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id        uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  intake_item_id    uuid NOT NULL REFERENCES public.intake_items(id) ON DELETE CASCADE,
  question_id       text NOT NULL,
  question_version  text NOT NULL,
  -- one question asked several times about an item (J9 per version): 'v1' …
  sub_key           text NULL,
  bank_code         text NULL,
  state_sha256      text NOT NULL,
  mode              text NOT NULL,
  answer            text NULL,
  p                 numeric(5,4) NULL,
  probabilities     jsonb NULL,
  band              text NOT NULL,
  band_shown        text NULL,
  latency_ms        integer NULL,
  error_code        text NULL,
  human_decision    text NULL,
  human_correct     boolean NULL,
  decided_by        uuid NULL,
  decided_at        timestamptz NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT jev_judgments_question_check CHECK (question_id ~ '^j[0-9]{1,2}_[a-z_]{1,40}$'),
  CONSTRAINT jev_judgments_version_check CHECK (question_version ~ '^qs-[a-z0-9-]{1,60}$'),
  CONSTRAINT jev_judgments_sub_check CHECK (sub_key IS NULL OR sub_key ~ '^[a-z0-9_]{1,20}$'),
  CONSTRAINT jev_judgments_bank_check CHECK (bank_code IS NULL OR bank_code ~ '^[A-Z0-9_]{2,32}$'),
  CONSTRAINT jev_judgments_sha_check CHECK (state_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT jev_judgments_mode_check CHECK (mode IN ('shadow', 'live')),
  -- an option key, 'yes'/'no', a score level or a case id: never free text
  CONSTRAINT jev_judgments_answer_check CHECK (answer IS NULL OR answer ~ '^[A-Za-z0-9_:.-]{1,80}$'),
  CONSTRAINT jev_judgments_decision_check
    CHECK (human_decision IS NULL OR human_decision ~ '^[A-Za-z0-9_:.-]{1,80}$'),
  CONSTRAINT jev_judgments_p_check CHECK (p IS NULL OR p BETWEEN 0 AND 1),
  CONSTRAINT jev_judgments_probs_check CHECK (probabilities IS NULL OR jsonb_typeof(probabilities) = 'object'),
  CONSTRAINT jev_judgments_band_check CHECK (band IN ('strong', 'possible', 'none')),
  CONSTRAINT jev_judgments_shown_check
    CHECK (band_shown IS NULL OR (mode = 'live' AND band_shown IN ('strong', 'possible', 'none'))),
  CONSTRAINT jev_judgments_error_check CHECK (error_code IS NULL OR error_code ~ '^[A-Z_]{1,40}$'),
  CONSTRAINT jev_judgments_error_band_check CHECK (error_code IS NULL OR (band = 'none' AND answer IS NULL)),
  CONSTRAINT jev_judgments_latency_check CHECK (latency_ms IS NULL OR latency_ms BETWEEN 0 AND 600000),
  CONSTRAINT jev_judgments_decided_check
    CHECK ((human_decision IS NULL) = (decided_at IS NULL) AND (human_decision IS NULL) = (human_correct IS NULL))
);
CREATE INDEX IF NOT EXISTS jev_judgments_item_idx ON public.jev_judgments (intake_item_id, question_id, created_at DESC);
CREATE INDEX IF NOT EXISTS jev_judgments_precision_idx
  ON public.jev_judgments (account_id, question_id, question_version, created_at)
  WHERE band = 'strong' AND human_correct IS NOT NULL;
ALTER TABLE public.jev_judgments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.jev_judgments FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.jev_judgments FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE public.jev_judgments IS
  'One Jev judgment about one desk upload: question, version, state hash, answer key, probabilities, bands, latency, the person''s final decision. No document text. Migration 247.';

-- ---------- 2. Settings ----------

CREATE OR REPLACE FUNCTION public.desk_jev_settings_get(p_actor uuid, p_account uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  s public.desk_jev_settings%ROWTYPE;
BEGIN
  IF public.case_account_role(p_account, p_actor) IS NULL THEN
    PERFORM public.desk_refuse('desk_jev_settings_get', 'NOT_ALLOWED', 'staff only');
  END IF;
  SELECT * INTO s FROM public.desk_jev_settings x WHERE x.account_id = p_account;
  RETURN jsonb_build_object(
    'enabled', coalesce(s.enabled, false),
    'mode', coalesce(s.mode, 'shadow'),
    'strong_min', coalesce(s.strong_min, 0.900),
    'possible_min', coalesce(s.possible_min, 0.600),
    'margin_min', coalesce(s.margin_min, 0.100),
    'target_precision', coalesce(s.target_precision, 0.980),
    'thresholds', coalesce(s.thresholds, '{}'::jsonb),
    'updated_at', s.updated_at,
    'demoted', coalesce((SELECT jsonb_agg(jsonb_build_object('question_id', b.question_id,
                                 'question_version', b.question_version, 'bank_code', b.bank_code)
                                 ORDER BY b.question_id, b.bank_code)
                           FROM public.desk_jev_band_state b
                          WHERE b.account_id = p_account AND b.strong_demoted), '[]'::jsonb));
END;
$$;

-- Version-checked: p_expected is the updated_at the editor read (NULL for
-- a workspace that never saved); anything else stored is STALE.
CREATE OR REPLACE FUNCTION public.desk_jev_settings_set(p_actor uuid, p_account uuid, p_enabled boolean,
  p_mode text, p_strong numeric, p_possible numeric, p_margin numeric, p_target numeric, p_thresholds jsonb,
  p_reset_demotions boolean, p_expected timestamptz, p_now timestamptz DEFAULT NULL)
RETURNS timestamptz
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now timestamptz := coalesce(p_now, clock_timestamp());
  v_cur timestamptz;
  v_q   text;
  v_o   jsonb;
  v_k   text;
  v_n   jsonb;
BEGIN
  IF coalesce(public.case_account_role(p_account, p_actor) IN ('admin', 'super_admin'), false) IS NOT TRUE THEN
    PERFORM public.desk_refuse('desk_jev_settings_set', 'NOT_ALLOWED', 'owners and admins only');
  END IF;
  IF p_enabled IS NULL OR p_mode IS NULL OR p_mode NOT IN ('shadow', 'live')
     OR p_strong IS NULL OR p_possible IS NULL OR p_margin IS NULL OR p_target IS NULL
     OR NOT (p_possible >= 0.5 AND p_possible < p_strong AND p_strong <= 0.999
             AND p_margin BETWEEN 0 AND 0.5 AND p_target BETWEEN 0.5 AND 0.999)
     OR p_thresholds IS NULL OR jsonb_typeof(p_thresholds) <> 'object' THEN
    PERFORM public.desk_refuse('desk_jev_settings_set', 'INVALID',
      'mode shadow|live; 0.5 <= possible < strong <= 0.999; margin 0-0.5; target 0.5-0.999');
  END IF;
  -- Overrides: known question ids only, each {strong, possible, margin} in range.
  FOR v_q, v_o IN SELECT * FROM jsonb_each(p_thresholds) LOOP
    IF v_q !~ '^j[0-9]{1,2}_[a-z_]{1,40}$' OR jsonb_typeof(v_o) <> 'object' THEN
      PERFORM public.desk_refuse('desk_jev_settings_set', 'INVALID', 'threshold override: question id -> object');
    END IF;
    FOR v_k, v_n IN SELECT * FROM jsonb_each(v_o) LOOP
      IF v_k NOT IN ('strong', 'possible', 'margin') OR jsonb_typeof(v_n) <> 'number'
         OR (v_n::text)::numeric NOT BETWEEN 0 AND 0.999 THEN
        PERFORM public.desk_refuse('desk_jev_settings_set', 'INVALID', 'threshold override: strong|possible|margin, 0-0.999');
      END IF;
    END LOOP;
  END LOOP;
  SELECT s.updated_at INTO v_cur FROM public.desk_jev_settings s WHERE s.account_id = p_account FOR UPDATE;
  IF v_cur IS DISTINCT FROM p_expected THEN
    RAISE EXCEPTION 'desk_jev_settings_set: the settings changed since they were read'
      USING ERRCODE = 'serialization_failure', HINT = 'STALE';
  END IF;
  INSERT INTO public.desk_jev_settings AS s (account_id, enabled, mode, strong_min, possible_min, margin_min,
                                            target_precision, thresholds, updated_by, updated_at)
  VALUES (p_account, p_enabled, p_mode, p_strong, p_possible, p_margin, p_target, p_thresholds, p_actor, v_now)
  ON CONFLICT (account_id) DO UPDATE
     SET enabled = excluded.enabled, mode = excluded.mode, strong_min = excluded.strong_min,
         possible_min = excluded.possible_min, margin_min = excluded.margin_min,
         target_precision = excluded.target_precision, thresholds = excluded.thresholds,
         updated_by = excluded.updated_by, updated_at = excluded.updated_at;
  IF coalesce(p_reset_demotions, false) THEN
    UPDATE public.desk_jev_band_state b SET strong_demoted = false, demoted_at = NULL
     WHERE b.account_id = p_account AND b.strong_demoted;
  END IF;
  RETURN v_now;
END;
$$;

-- ---------- 3. What a judgment may see ----------

-- A sorter in scope of an untagged queue item (220's intake_scope_ok on
-- its queue bank). Everyone else, another workspace and an unknown id:
-- ITEM_NOT_FOUND. Returns the item's tags and file location (the app
-- reads the first page's text itself; bytes never leave the app), the
-- workspace's banks, each bank's checklist (doc key and label, over
-- every product), and up to six candidate open cases the actor may read
-- and sort: the case its reference names, the company's cases by trade
-- licence or legal name, and the contact's.
CREATE OR REPLACE FUNCTION public.desk_jev_item_input(p_actor uuid, p_account uuid, p_item uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  i      public.intake_items%ROWTYPE;
  v_ref  uuid;
BEGIN
  SELECT * INTO i FROM public.intake_items x WHERE x.id = p_item AND x.account_id = p_account;
  IF NOT FOUND
     OR public.case_account_role(p_account, p_actor) IS NULL
     OR i.state <> 'untagged'
     OR NOT public.intake_scope_ok(p_actor, p_account, i.queue_bank_code) THEN
    PERFORM public.desk_refuse('desk_jev_item_input', 'ITEM_NOT_FOUND', 'item not found');
  END IF;
  v_ref := public.intake_case_by_ref(p_account, i.case_ref);
  RETURN jsonb_build_object(
    'item', jsonb_build_object(
      'id', i.id, 'kind', i.kind, 'bank_code', i.bank_code, 'doc_key', i.doc_key, 'case_ref', i.case_ref,
      'company_name', i.company_name, 'note', i.note, 'original_name', i.original_name, 'mime', i.mime,
      'storage_path', i.storage_path, 'size_bytes', i.size_bytes, 'queue_bank_code', i.queue_bank_code,
      'queue_reason', i.queue_reason),
    'banks', (SELECT coalesce(jsonb_agg(jsonb_build_object('code', b.code, 'name', b.name) ORDER BY b.code), '[]'::jsonb)
                FROM public.case_banks b WHERE b.account_id = p_account),
    'checklists', (SELECT coalesce(jsonb_object_agg(q.bank_code, q.docs), '{}'::jsonb)
                     FROM (SELECT r.bank_code,
                                  jsonb_agg(jsonb_build_object('doc_key', r.doc_key, 'label', r.label)
                                            ORDER BY r.pos, r.doc_key) AS docs
                             FROM (SELECT x.bank_code, x.doc_key, min(x.label) AS label, min(x.position) AS pos
                                     FROM public.case_doc_requirements x
                                    WHERE x.account_id = p_account
                                    GROUP BY x.bank_code, x.doc_key) r
                            GROUP BY r.bank_code) q),
    'candidates', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
               'case_id', k.id, 'case_number', k.case_number, 'bank_code', k.bank_code, 'product', k.product,
               'legal_name', cu.legal_name, 'by_ref', k.id = v_ref,
               'missing', (SELECT coalesce(jsonb_agg(s.doc_key ORDER BY s."position"), '[]'::jsonb)
                             FROM public.case_file_spec_rows(k.id) s
                            WHERE s.required
                              AND public.desk_case_doc_cell(k.id, s.doc_key)->>'status' IN ('missing', 'failed')))
             ORDER BY (k.id = v_ref) DESC, k.created_at DESC), '[]'::jsonb)
        FROM (SELECT c.* FROM public.cases c
               WHERE c.account_id = p_account AND c.closed_at IS NULL
                 AND (c.id = v_ref
                      OR (i.contact_id IS NOT NULL AND c.contact_id = i.contact_id)
                      OR c.desk_customer_id IN (
                           SELECT cu2.id FROM public.desk_customers cu2
                            WHERE cu2.account_id = p_account AND cu2.merged_into IS NULL
                              AND ((i.trade_licence_no IS NOT NULL
                                    AND cu2.trade_licence_no = public.desk_normalise_licence(i.trade_licence_no))
                                   OR (i.company_name IS NOT NULL
                                       AND public.desk_normalise_name(cu2.legal_name)
                                           = public.desk_normalise_name(i.company_name)))))
                 AND public.intake_scope_ok(p_actor, p_account, c.bank_code)
                 AND public.case_can_read(c.id, p_actor)
               ORDER BY (c.id = v_ref) DESC, c.created_at DESC
               LIMIT 6) k
        LEFT JOIN public.desk_customers cu ON cu.id = k.desk_customer_id)
  );
END;
$$;

-- Earlier files at one case and doc key (newest first, at most 2), for
-- the re-scan hint (J9). Same access as desk_jev_item_input, plus the
-- case must be one the actor reads.
CREATE OR REPLACE FUNCTION public.desk_jev_versions(p_actor uuid, p_account uuid, p_item uuid, p_case uuid,
  p_doc_key text)
RETURNS TABLE (version_key text, storage_bucket text, storage_path text, mime text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  i public.intake_items%ROWTYPE;
BEGIN
  SELECT * INTO i FROM public.intake_items x WHERE x.id = p_item AND x.account_id = p_account;
  IF NOT FOUND
     OR public.case_account_role(p_account, p_actor) IS NULL
     OR i.state <> 'untagged'
     OR NOT public.intake_scope_ok(p_actor, p_account, i.queue_bank_code) THEN
    PERFORM public.desk_refuse('desk_jev_versions', 'ITEM_NOT_FOUND', 'item not found');
  END IF;
  IF p_doc_key IS NULL OR p_doc_key !~ '^[a-z0-9_]{1,64}$' THEN
    PERFORM public.desk_refuse('desk_jev_versions', 'INVALID', 'doc_key invalid');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.cases c WHERE c.id = p_case AND c.account_id = p_account)
     OR NOT public.case_can_read(p_case, p_actor) THEN
    PERFORM public.desk_refuse('desk_jev_versions', 'CASE_NOT_FOUND', 'case not found');
  END IF;
  RETURN QUERY
  SELECT 'v' || row_number() OVER (ORDER BY f.registered_at DESC, f.id), d.storage_bucket, d.storage_path, d.mime
    FROM public.case_document_files f
    JOIN public.customer_documents d ON d.id = f.customer_document_id
   WHERE f.case_id = p_case AND f.account_id = p_account AND f.doc_key = p_doc_key
     AND f.status <> 'superseded' AND d.storage_path IS NOT NULL
   ORDER BY f.registered_at DESC, f.id
   LIMIT 2;
END;
$$;

-- ---------- 4. Recording ----------

-- p_rows: [{question_id, question_version, sub_key?, bank_code?,
-- state_sha256, mode, answer?, p?, probabilities?, band, band_shown?,
-- latency_ms?, error_code?}]. All or nothing; returns the count. Every
-- field is shape-checked, so a row can never carry document text.
CREATE OR REPLACE FUNCTION public.desk_jev_record(p_account uuid, p_item uuid, p_rows jsonb,
  p_now timestamptz DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  r     jsonb;
  v_n   integer := 0;
  v_k   text;
  v_v   jsonb;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.intake_items x WHERE x.id = p_item AND x.account_id = p_account) THEN
    PERFORM public.desk_refuse('desk_jev_record', 'ITEM_NOT_FOUND', 'item not found');
  END IF;
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' OR jsonb_array_length(p_rows) > 40 THEN
    PERFORM public.desk_refuse('desk_jev_record', 'INVALID', 'rows: an array of at most 40');
  END IF;
  FOR r IN SELECT * FROM jsonb_array_elements(p_rows) LOOP
    IF jsonb_typeof(r) <> 'object' THEN
      PERFORM public.desk_refuse('desk_jev_record', 'INVALID', 'row: an object');
    END IF;
    IF r ? 'probabilities' AND jsonb_typeof(r->'probabilities') = 'object' THEN
      IF (SELECT count(*) FROM jsonb_object_keys(r->'probabilities')) > 40 THEN
        PERFORM public.desk_refuse('desk_jev_record', 'INVALID', 'probabilities: at most 40 keys');
      END IF;
      FOR v_k, v_v IN SELECT * FROM jsonb_each(r->'probabilities') LOOP
        IF v_k !~ '^[A-Za-z0-9_:.-]{1,80}$' OR jsonb_typeof(v_v) <> 'number'
           OR (v_v::text)::numeric NOT BETWEEN 0 AND 1 THEN
          PERFORM public.desk_refuse('desk_jev_record', 'INVALID', 'probabilities: option key -> 0..1');
        END IF;
      END LOOP;
    END IF;
    INSERT INTO public.jev_judgments (account_id, intake_item_id, question_id, question_version, sub_key, bank_code,
                                      state_sha256, mode, answer, p, probabilities, band, band_shown, latency_ms,
                                      error_code, created_at)
    VALUES (p_account, p_item, r->>'question_id', r->>'question_version', r->>'sub_key', r->>'bank_code',
            r->>'state_sha256', r->>'mode', r->>'answer', (r->>'p')::numeric,
            CASE WHEN jsonb_typeof(r->'probabilities') = 'object' THEN r->'probabilities' END,
            r->>'band', r->>'band_shown', (r->>'latency_ms')::integer, r->>'error_code',
            coalesce(p_now, now()));
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
EXCEPTION
  WHEN check_violation OR not_null_violation OR invalid_text_representation OR numeric_value_out_of_range THEN
    IF SQLERRM LIKE 'desk_jev_record:%' THEN
      RAISE;
    END IF;
    PERFORM public.desk_refuse('desk_jev_record', 'INVALID', 'a row does not have the expected shape');
    RETURN 0;
END;
$$;

-- The person's final decision on an item, per question: the latest
-- undecided judgment of each named question gets it, and whether Jev's
-- answer matched. Decided once (a second call changes nothing). A sorter
-- of the workspace or whoever decided the item.
CREATE OR REPLACE FUNCTION public.desk_jev_record_decisions(p_actor uuid, p_account uuid, p_item uuid,
  p_decisions jsonb, p_now timestamptz DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  i     public.intake_items%ROWTYPE;
  v_q   text;
  v_d   text;
  v_n   integer := 0;
  v_one integer;
BEGIN
  SELECT * INTO i FROM public.intake_items x WHERE x.id = p_item AND x.account_id = p_account;
  IF NOT FOUND
     OR public.case_account_role(p_account, p_actor) IS NULL
     OR NOT (public.intake_is_sorter(p_actor, p_account) OR i.decided_by = p_actor) THEN
    PERFORM public.desk_refuse('desk_jev_record_decisions', 'ITEM_NOT_FOUND', 'item not found');
  END IF;
  IF p_decisions IS NULL OR jsonb_typeof(p_decisions) <> 'object' THEN
    PERFORM public.desk_refuse('desk_jev_record_decisions', 'INVALID', 'decisions: question id -> value');
  END IF;
  FOR v_q, v_d IN SELECT key, value FROM jsonb_each_text(p_decisions) LOOP
    IF v_q !~ '^j[0-9]{1,2}_[a-z_]{1,40}$' OR v_d IS NULL OR v_d !~ '^[A-Za-z0-9_:.-]{1,80}$' THEN
      PERFORM public.desk_refuse('desk_jev_record_decisions', 'INVALID', 'decisions: question id -> value');
    END IF;
    UPDATE public.jev_judgments j
       SET human_decision = v_d, human_correct = (j.answer IS NOT DISTINCT FROM v_d),
           decided_by = p_actor, decided_at = coalesce(p_now, now())
     WHERE j.id = (SELECT x.id FROM public.jev_judgments x
                    WHERE x.intake_item_id = p_item AND x.account_id = p_account AND x.question_id = v_q
                      AND x.error_code IS NULL AND x.human_decision IS NULL
                    ORDER BY x.created_at DESC, x.id LIMIT 1);
    GET DIAGNOSTICS v_one = ROW_COUNT;
    v_n := v_n + v_one;
  END LOOP;
  RETURN v_n;
END;
$$;

-- After 220's intake_file / intake_file_new_case returned, the route
-- calls this: the filed kind (J1), the case's bank (J2), the filed doc
-- key (J3) and the case (J4) become the decisions. Not filed: 0.
CREATE OR REPLACE FUNCTION public.desk_jev_decide_from_item(p_actor uuid, p_account uuid, p_item uuid,
  p_now timestamptz DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  i public.intake_items%ROWTYPE;
  v_bank text;
  v_d jsonb;
BEGIN
  SELECT * INTO i FROM public.intake_items x WHERE x.id = p_item AND x.account_id = p_account;
  IF NOT FOUND OR i.state <> 'filed' THEN
    RETURN 0;
  END IF;
  SELECT c.bank_code INTO v_bank FROM public.cases c WHERE c.id = i.filed_case_id;
  v_d := jsonb_strip_nulls(jsonb_build_object(
    'j1_kind', i.filed_kind, 'j2_bank', v_bank, 'j3_doc_type', i.filed_doc_key,
    'j4_case', i.filed_case_id::text));
  RETURN public.desk_jev_record_decisions(p_actor, p_account, p_item, v_d, p_now);
END;
$$;

-- ---------- 5. Weekly precision and demotion ----------

-- Precision of the Strong band over the last p_days, per question,
-- question version and bank ('*' = all banks, '-' = no bank), counting
-- only judgments a person has decided. Fewer than 20 decided Strong
-- answers: no verdict.
CREATE OR REPLACE FUNCTION public.desk_jev_precision_rows(p_account uuid, p_days integer, p_now timestamptz)
RETURNS TABLE (question_id text, question_version text, bank_code text, strong_total integer,
  strong_correct integer, strong_precision numeric)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT j.question_id, j.question_version,
         CASE WHEN GROUPING(coalesce(j.bank_code, '-')) = 1 THEN '*' ELSE coalesce(j.bank_code, '-') END,
         count(*)::integer, count(*) FILTER (WHERE j.human_correct)::integer,
         round(count(*) FILTER (WHERE j.human_correct)::numeric / count(*), 4)
    FROM public.jev_judgments j
   WHERE j.account_id = p_account AND j.band = 'strong' AND j.human_correct IS NOT NULL
     AND j.created_at >= p_now - make_interval(days => greatest(1, least(coalesce(p_days, 7), 90)))
   GROUP BY GROUPING SETS ((j.question_id, j.question_version, coalesce(j.bank_code, '-')),
                           (j.question_id, j.question_version))
$$;

-- The weekly job: stores the figures and demotes Strong where precision
-- is below the workspace's target with at least 20 decided Strong
-- answers. A demotion holds until an admin resets it or the question's
-- version changes. Returns the rows demoted by THIS call, each with the
-- person to tell (desk_lead_for, 232), for the app to raise one task.
CREATE OR REPLACE FUNCTION public.desk_jev_precision(p_account uuid, p_days integer DEFAULT 7,
  p_now timestamptz DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now    timestamptz := coalesce(p_now, now());
  v_target numeric;
  r        record;
  v_was    boolean;
  v_demote boolean;
  v_new    jsonb := '[]'::jsonb;
  v_rows   jsonb := '[]'::jsonb;
BEGIN
  SELECT coalesce(s.target_precision, 0.980) INTO v_target
    FROM (SELECT 1) one LEFT JOIN public.desk_jev_settings s ON s.account_id = p_account;
  FOR r IN SELECT * FROM public.desk_jev_precision_rows(p_account, p_days, v_now) LOOP
    SELECT b.strong_demoted INTO v_was FROM public.desk_jev_band_state b
     WHERE b.account_id = p_account AND b.question_id = r.question_id
       AND b.question_version = r.question_version AND b.bank_code = r.bank_code;
    v_demote := r.strong_total >= 20 AND r.strong_precision < v_target;
    INSERT INTO public.desk_jev_band_state AS b (account_id, question_id, question_version, bank_code, strong_total,
                                                strong_correct, strong_precision, strong_demoted, demoted_at, evaluated_at)
    VALUES (p_account, r.question_id, r.question_version, r.bank_code, r.strong_total, r.strong_correct, r.strong_precision,
            v_demote, CASE WHEN v_demote THEN v_now END, v_now)
    ON CONFLICT (account_id, question_id, question_version, bank_code) DO UPDATE
       SET strong_total = excluded.strong_total, strong_correct = excluded.strong_correct,
           strong_precision = excluded.strong_precision, evaluated_at = excluded.evaluated_at,
           strong_demoted = b.strong_demoted OR excluded.strong_demoted,
           demoted_at = CASE WHEN b.strong_demoted THEN b.demoted_at ELSE excluded.demoted_at END;
    v_rows := v_rows || jsonb_build_object('question_id', r.question_id, 'question_version', r.question_version,
                'bank_code', r.bank_code, 'strong_total', r.strong_total, 'strong_correct', r.strong_correct,
                'precision', r.strong_precision);
    IF v_demote AND NOT coalesce(v_was, false) THEN
      v_new := v_new || jsonb_build_object('question_id', r.question_id, 'question_version', r.question_version,
                 'bank_code', r.bank_code, 'precision', r.strong_precision, 'strong_total', r.strong_total);
    END IF;
  END LOOP;
  RETURN jsonb_build_object('target', v_target, 'rows', v_rows, 'demoted', v_new,
                            'notify', public.desk_lead_for(p_account));
END;
$$;

-- Every workspace with the judgments switched on (the cron's pass).
CREATE OR REPLACE FUNCTION public.desk_jev_precision_all(p_days integer DEFAULT 7, p_now timestamptz DEFAULT NULL)
RETURNS TABLE (account_id uuid, result jsonb)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  a uuid;
BEGIN
  FOR a IN SELECT s.account_id FROM public.desk_jev_settings s WHERE s.enabled ORDER BY s.account_id LOOP
    account_id := a;
    result := public.desk_jev_precision(a, p_days, p_now);
    RETURN NEXT;
  END LOOP;
END;
$$;

-- Read-only, for team leaders and up: the figures and what is demoted.
CREATE OR REPLACE FUNCTION public.desk_jev_precision_report(p_actor uuid, p_account uuid, p_days integer DEFAULT 7,
  p_now timestamptz DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF coalesce(public.case_account_role(p_account, p_actor) IN ('team_lead', 'admin', 'super_admin'), false) IS NOT TRUE THEN
    PERFORM public.desk_refuse('desk_jev_precision_report', 'NOT_ALLOWED', 'team leaders and up');
  END IF;
  RETURN jsonb_build_object(
    'target', (SELECT coalesce(s.target_precision, 0.980)
                 FROM (SELECT 1) one LEFT JOIN public.desk_jev_settings s ON s.account_id = p_account),
    'rows', (SELECT coalesce(jsonb_agg(jsonb_build_object(
               'question_id', x.question_id, 'question_version', x.question_version, 'bank_code', x.bank_code,
               'strong_total', x.strong_total, 'strong_correct', x.strong_correct, 'precision', x.strong_precision,
               'demoted', coalesce(b.strong_demoted, false))
               ORDER BY x.question_id, x.question_version, x.bank_code), '[]'::jsonb)
               FROM public.desk_jev_precision_rows(p_account, p_days, coalesce(p_now, now())) x
               LEFT JOIN public.desk_jev_band_state b
                 ON b.account_id = p_account AND b.question_id = x.question_id
                AND b.question_version = x.question_version AND b.bank_code = x.bank_code));
END;
$$;

-- ---------- 6. Privacy (229's registry) ----------

-- A customer's judgments: those about uploads naming the contact, or
-- filed to a case of the contact. Answers and bands only (no text exists).
CREATE OR REPLACE FUNCTION public.privacy_desk_jev_export(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object('judgments', coalesce((SELECT jsonb_agg(jsonb_build_object(
           'question_id', j.question_id, 'question_version', j.question_version, 'answer', j.answer,
           'band', j.band, 'human_decision', j.human_decision, 'created_at', j.created_at)
           ORDER BY j.created_at)
      FROM public.jev_judgments j
      JOIN public.intake_items i ON i.id = j.intake_item_id
      LEFT JOIN public.cases c ON c.id = i.filed_case_id
     WHERE j.account_id = p_account AND (i.contact_id = p_contact OR c.contact_id = p_contact)), '[]'::jsonb))
$$;

CREATE OR REPLACE FUNCTION public.privacy_desk_jev_erase(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_n integer;
BEGIN
  DELETE FROM public.jev_judgments j
   USING public.intake_items i
   LEFT JOIN public.cases c ON c.id = i.filed_case_id
   WHERE j.intake_item_id = i.id AND j.account_id = p_account
     AND (i.contact_id = p_contact OR c.contact_id = p_contact);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN jsonb_build_object('counts', jsonb_build_object('jev_judgments', v_n), 'objects', '[]'::jsonb);
END;
$$;

INSERT INTO public.privacy_extensions (name, export_fn, erase_fn, added_in)
VALUES ('desk_jev', 'privacy_desk_jev_export', 'privacy_desk_jev_erase', '247')
ON CONFLICT (name) DO UPDATE SET export_fn = excluded.export_fn, erase_fn = excluded.erase_fn;

-- ---------- 7. Privileges ----------

REVOKE ALL ON FUNCTION
  public.desk_jev_settings_get(uuid, uuid),
  public.desk_jev_settings_set(uuid, uuid, boolean, text, numeric, numeric, numeric, numeric, jsonb, boolean,
                               timestamptz, timestamptz),
  public.desk_jev_item_input(uuid, uuid, uuid),
  public.desk_jev_versions(uuid, uuid, uuid, uuid, text),
  public.desk_jev_record(uuid, uuid, jsonb, timestamptz),
  public.desk_jev_record_decisions(uuid, uuid, uuid, jsonb, timestamptz),
  public.desk_jev_decide_from_item(uuid, uuid, uuid, timestamptz),
  public.desk_jev_precision_rows(uuid, integer, timestamptz),
  public.desk_jev_precision(uuid, integer, timestamptz),
  public.desk_jev_precision_all(integer, timestamptz),
  public.desk_jev_precision_report(uuid, uuid, integer, timestamptz),
  public.privacy_desk_jev_export(uuid, uuid),
  public.privacy_desk_jev_erase(uuid, uuid)
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.desk_jev_settings_get(uuid, uuid),
  public.desk_jev_settings_set(uuid, uuid, boolean, text, numeric, numeric, numeric, numeric, jsonb, boolean,
                               timestamptz, timestamptz),
  public.desk_jev_item_input(uuid, uuid, uuid),
  public.desk_jev_versions(uuid, uuid, uuid, uuid, text),
  public.desk_jev_record(uuid, uuid, jsonb, timestamptz),
  public.desk_jev_record_decisions(uuid, uuid, uuid, jsonb, timestamptz),
  public.desk_jev_decide_from_item(uuid, uuid, uuid, timestamptz),
  public.desk_jev_precision(uuid, integer, timestamptz),
  public.desk_jev_precision_all(integer, timestamptz),
  public.desk_jev_precision_report(uuid, uuid, integer, timestamptz)
TO service_role;
