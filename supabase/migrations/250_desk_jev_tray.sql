-- ============================================================
-- 250_desk_jev_tray.sql — Jev judgments for TRAY documents (230's
-- desk_tray: customer WhatsApp documents the router could not place),
-- on top of 247's judgment layer for sorting-queue uploads.
--
-- The same hard limits as 247 (R1): every answer is a suggestion;
-- nothing here, and nothing in src/lib/judge, files, links, rejects,
-- dismisses, changes a stage, drafts or sends. A person files or
-- dismisses the tray item; nothing is pre-selected for them.
--
--  * jev_judgments (247) gains a nullable `tray_id` (NO foreign key, as
--    248's desk_file_previews: a contact erasure that deletes a tray row
--    is never blocked by it). `intake_item_id` becomes nullable and a
--    CHECK holds exactly one of the two. 247 has no unique key on the
--    table (each judgment is its own row), so none is adjusted; a tray
--    index mirrors 247's item index. Rows about a tray document whose
--    tray row is deleted (any path: 222's erase, a cascade from the
--    contact or the customer document) are deleted with it by an AFTER
--    DELETE trigger on desk_tray, which never refuses.
--  * desk_jev_tray_input(actor, account, tray): what a judgment may see
--    of one OPEN tray document the actor may sort (230's
--    desk_tray_can_sort, like 248's preview): the document's kind, type,
--    caption, file name and storage location (the app reads the first
--    page itself; bytes never leave the app), the workspace's banks and
--    checklists, the banks the tray's candidates name, and the tray's own
--    candidate cases (in the tray's order) that the actor may file to
--    (220's intake_scope_ok) and read (case_can_read): case number, bank,
--    product, the company's legal name and the required documents still
--    missing. No person's name or phone (235's rule). Anything else:
--    TRAY_NOT_FOUND.
--  * desk_jev_tray_versions: earlier files of a candidate case at a doc
--    key, for the re-scan hint (J9). Same access.
--  * desk_jev_tray_record(account, tray, rows): stores judgments about a
--    tray document, shape-checked exactly like 247's desk_jev_record
--    (option keys, never text).
--  * desk_jev_tray_decide(actor, account, tray): the person's final
--    decision, an ADDITIVE hook the TS routes call after 230's
--    desk_tray_file / desk_tray_resolve / desk_tray_dismiss returned:
--    filed -> j4_case = the case, j2_bank = its bank, j3_doc_type = the
--    filed doc key when known; dismissed -> j4_case = 'none'. Still open:
--    0. Decided once.
--  * Weekly precision: 247's desk_jev_precision_rows reads every
--    jev_judgments row without joining the intake, so tray judgments are
--    counted (and demoted) by 247's desk_jev_precision as they are; they
--    carry their own question version (qs-desk-tray-v1), so they never
--    mix with the queue's figures. No function of 247 is restated.
--  * PDPL: a NEW privacy_extensions registration ('desk_jev_tray') exports
--    and erases the judgments about the contact's tray documents. Its
--    name sorts before 230's 'desk_tray', so it runs while the tray rows
--    still exist (222 runs extensions ORDER BY name); the trigger above
--    covers every other path.
--
-- PRIVILEGES: SECURITY DEFINER, search_path '', service_role only (the
-- trigger function: nobody). Apply as a superuser or BYPASSRLS role after
-- 230, 235, 247 and 248. Re-runnable; restates no other migration's
-- function. Asserted by supabase/ci/verify-desk-jev-tray.sql.
-- docs/plans/track-c-jev-tray-notes.md.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '250 must be applied by a superuser or BYPASSRLS role (the desk functions read RLS-forced tables)';
  END IF;
  IF to_regclass('public.jev_judgments') IS NULL
     OR to_regprocedure('public.desk_tray_can_sort(uuid, uuid, jsonb)') IS NULL
     OR to_regprocedure('public.desk_tray_suggest_input(uuid, uuid, uuid)') IS NULL
     OR to_regclass('public.privacy_extensions') IS NULL THEN
    RAISE EXCEPTION '250 needs migrations 229, 230, 235 and 247 applied first';
  END IF;
END $$;

-- ---------- 1. The table: a tray subject ----------

ALTER TABLE public.jev_judgments ADD COLUMN IF NOT EXISTS tray_id uuid NULL;
ALTER TABLE public.jev_judgments ALTER COLUMN intake_item_id DROP NOT NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.jev_judgments'::regclass AND conname = 'jev_judgments_one_subject') THEN
    ALTER TABLE public.jev_judgments
      ADD CONSTRAINT jev_judgments_one_subject CHECK ((intake_item_id IS NULL) <> (tray_id IS NULL));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS jev_judgments_tray_idx
  ON public.jev_judgments (tray_id, question_id, created_at DESC) WHERE tray_id IS NOT NULL;
COMMENT ON COLUMN public.jev_judgments.tray_id IS
  'The tray document (230 desk_tray.id) the judgment is about, when it is not a queue upload. No foreign key '
  '(an erasure is never blocked); deleted with the tray row by desk_jev_tray_forget. Migration 250.';

-- A tray row leaving (erasure, cascade, anything) takes its judgments.
-- Never refuses: a plain DELETE of rows nothing references.
CREATE OR REPLACE FUNCTION public.desk_jev_tray_forget()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  DELETE FROM public.jev_judgments j WHERE j.tray_id = OLD.id;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS desk_tray_jev_forget ON public.desk_tray;
CREATE TRIGGER desk_tray_jev_forget AFTER DELETE ON public.desk_tray
  FOR EACH ROW EXECUTE FUNCTION public.desk_jev_tray_forget();

-- ---------- 2. What a judgment may see ----------

CREATE OR REPLACE FUNCTION public.desk_jev_tray_input(p_actor uuid, p_account uuid, p_tray uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  t public.desk_tray%ROWTYPE;
  d public.customer_documents%ROWTYPE;
BEGIN
  SELECT * INTO t FROM public.desk_tray x WHERE x.id = p_tray AND x.account_id = p_account;
  IF NOT FOUND
     OR public.case_account_role(p_account, p_actor) IS NULL
     OR t.state <> 'open'
     OR NOT public.desk_tray_can_sort(p_actor, p_account, t.candidates) THEN
    PERFORM public.desk_refuse('desk_jev_tray_input', 'TRAY_NOT_FOUND', 'tray item not found');
  END IF;
  SELECT * INTO d FROM public.customer_documents x
   WHERE x.id = t.customer_document_id AND x.account_id = p_account;
  RETURN jsonb_build_object(
    'tray', jsonb_build_object(
      'id', t.id, 'reason', t.reason, 'document_kind', d.kind, 'mime', d.mime, 'caption', d.caption,
      'original_name', d.original_name, 'storage_bucket', d.storage_bucket, 'storage_path', d.storage_path,
      'media_url', d.media_url),
    'candidate_banks', (SELECT coalesce(jsonb_agg(DISTINCT e.c->>'bank_code'), '[]'::jsonb)
                          FROM jsonb_array_elements(t.candidates) e(c)
                         WHERE coalesce(e.c->>'bank_code', '') <> ''),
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
               'legal_name', cu.legal_name, 'by_ref', false,
               'missing', (SELECT coalesce(jsonb_agg(s.doc_key ORDER BY s."position"), '[]'::jsonb)
                             FROM public.case_file_spec_rows(k.id) s
                            WHERE s.required
                              AND public.desk_case_doc_cell(k.id, s.doc_key)->>'status' IN ('missing', 'failed')))
             ORDER BY e.ord), '[]'::jsonb)
        FROM (SELECT DISTINCT ON ((x.c->>'case_id')) x.c, x.ord
                FROM jsonb_array_elements(t.candidates) WITH ORDINALITY x(c, ord)
               WHERE (x.c->>'case_id') ~ '^[0-9a-f-]{36}$'
               ORDER BY (x.c->>'case_id'), x.ord) e
        JOIN public.cases k ON k.id = (e.c->>'case_id')::uuid AND k.account_id = p_account
        LEFT JOIN public.desk_customers cu ON cu.id = k.desk_customer_id
       WHERE k.closed_at IS NULL
         AND public.intake_scope_ok(p_actor, p_account, k.bank_code)
         AND public.case_can_read(k.id, p_actor))
  );
END;
$$;

-- Earlier files at one candidate case and doc key (newest first, at most
-- 2), for the re-scan hint (J9). Same access as desk_jev_tray_input, and
-- the case must be one the actor reads.
CREATE OR REPLACE FUNCTION public.desk_jev_tray_versions(p_actor uuid, p_account uuid, p_tray uuid, p_case uuid,
  p_doc_key text)
RETURNS TABLE (version_key text, storage_bucket text, storage_path text, mime text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  t public.desk_tray%ROWTYPE;
BEGIN
  SELECT * INTO t FROM public.desk_tray x WHERE x.id = p_tray AND x.account_id = p_account;
  IF NOT FOUND
     OR public.case_account_role(p_account, p_actor) IS NULL
     OR t.state <> 'open'
     OR NOT public.desk_tray_can_sort(p_actor, p_account, t.candidates) THEN
    PERFORM public.desk_refuse('desk_jev_tray_versions', 'TRAY_NOT_FOUND', 'tray item not found');
  END IF;
  IF p_doc_key IS NULL OR p_doc_key !~ '^[a-z0-9_]{1,64}$' THEN
    PERFORM public.desk_refuse('desk_jev_tray_versions', 'INVALID', 'doc_key invalid');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.cases c WHERE c.id = p_case AND c.account_id = p_account)
     OR NOT public.case_can_read(p_case, p_actor) THEN
    PERFORM public.desk_refuse('desk_jev_tray_versions', 'CASE_NOT_FOUND', 'case not found');
  END IF;
  RETURN QUERY
  SELECT 'v' || row_number() OVER (ORDER BY f.registered_at DESC, f.id), d.storage_bucket, d.storage_path, d.mime
    FROM public.case_document_files f
    JOIN public.customer_documents d ON d.id = f.customer_document_id
   WHERE f.case_id = p_case AND f.account_id = p_account AND f.doc_key = p_doc_key
     AND f.status <> 'superseded' AND d.storage_path IS NOT NULL
     AND d.id <> t.customer_document_id
   ORDER BY f.registered_at DESC, f.id
   LIMIT 2;
END;
$$;

-- ---------- 3. Recording ----------

-- As 247's desk_jev_record, for a tray document of the workspace: all or
-- nothing, every field shape-checked by the table's CHECKs, so a row can
-- never carry document text. Returns the count.
CREATE OR REPLACE FUNCTION public.desk_jev_tray_record(p_account uuid, p_tray uuid, p_rows jsonb,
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
  IF NOT EXISTS (SELECT 1 FROM public.desk_tray x WHERE x.id = p_tray AND x.account_id = p_account) THEN
    PERFORM public.desk_refuse('desk_jev_tray_record', 'TRAY_NOT_FOUND', 'tray item not found');
  END IF;
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' OR jsonb_array_length(p_rows) > 40 THEN
    PERFORM public.desk_refuse('desk_jev_tray_record', 'INVALID', 'rows: an array of at most 40');
  END IF;
  FOR r IN SELECT * FROM jsonb_array_elements(p_rows) LOOP
    IF jsonb_typeof(r) <> 'object' THEN
      PERFORM public.desk_refuse('desk_jev_tray_record', 'INVALID', 'row: an object');
    END IF;
    IF r ? 'probabilities' AND jsonb_typeof(r->'probabilities') = 'object' THEN
      IF (SELECT count(*) FROM jsonb_object_keys(r->'probabilities')) > 40 THEN
        PERFORM public.desk_refuse('desk_jev_tray_record', 'INVALID', 'probabilities: at most 40 keys');
      END IF;
      FOR v_k, v_v IN SELECT * FROM jsonb_each(r->'probabilities') LOOP
        IF v_k !~ '^[A-Za-z0-9_:.-]{1,80}$' OR jsonb_typeof(v_v) <> 'number'
           OR (v_v::text)::numeric NOT BETWEEN 0 AND 1 THEN
          PERFORM public.desk_refuse('desk_jev_tray_record', 'INVALID', 'probabilities: option key -> 0..1');
        END IF;
      END LOOP;
    END IF;
    INSERT INTO public.jev_judgments (account_id, intake_item_id, tray_id, question_id, question_version, sub_key,
                                      bank_code, state_sha256, mode, answer, p, probabilities, band, band_shown,
                                      latency_ms, error_code, created_at)
    VALUES (p_account, NULL, p_tray, r->>'question_id', r->>'question_version', r->>'sub_key', r->>'bank_code',
            r->>'state_sha256', r->>'mode', r->>'answer', (r->>'p')::numeric,
            CASE WHEN jsonb_typeof(r->'probabilities') = 'object' THEN r->'probabilities' END,
            r->>'band', r->>'band_shown', (r->>'latency_ms')::integer, r->>'error_code',
            coalesce(p_now, now()));
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
EXCEPTION
  WHEN check_violation OR not_null_violation OR invalid_text_representation OR numeric_value_out_of_range THEN
    IF SQLERRM LIKE 'desk_jev_tray_record:%' THEN
      RAISE;
    END IF;
    PERFORM public.desk_refuse('desk_jev_tray_record', 'INVALID', 'a row does not have the expected shape');
    RETURN 0;
END;
$$;

-- ---------- 4. The person's final decision ----------

-- After 230's desk_tray_file ('filed'), desk_tray_resolve or
-- desk_tray_dismiss returned, the route calls this. Filed: the case
-- (J4), its bank (J2) and the filed doc key (J3: the case file's, else
-- the intake copy's) become the decisions; dismissed: J4 'none' (it
-- belonged to no candidate). The latest undecided judgment of each
-- question gets it, once. Still open: 0. A sorter of the item, or
-- whoever resolved it.
CREATE OR REPLACE FUNCTION public.desk_jev_tray_decide(p_actor uuid, p_account uuid, p_tray uuid,
  p_now timestamptz DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  t     public.desk_tray%ROWTYPE;
  v_d   jsonb;
  v_q   text;
  v_v   text;
  v_n   integer := 0;
  v_one integer;
BEGIN
  SELECT * INTO t FROM public.desk_tray x WHERE x.id = p_tray AND x.account_id = p_account;
  IF NOT FOUND
     OR public.case_account_role(p_account, p_actor) IS NULL
     OR NOT (public.desk_tray_can_sort(p_actor, p_account, t.candidates)
             OR t.resolved_by IS NOT DISTINCT FROM p_actor) THEN
    PERFORM public.desk_refuse('desk_jev_tray_decide', 'TRAY_NOT_FOUND', 'tray item not found');
  END IF;
  IF t.state = 'filed' THEN
    v_d := jsonb_strip_nulls(jsonb_build_object(
      'j2_bank', (SELECT c.bank_code FROM public.cases c WHERE c.id = t.resolved_case_id),
      'j3_doc_type', coalesce(
        (SELECT f.doc_key FROM public.case_document_files f
          WHERE f.case_id = t.resolved_case_id AND f.customer_document_id = t.customer_document_id),
        (SELECT i.filed_doc_key FROM public.intake_items i WHERE i.id = t.resolved_item_id)),
      'j4_case', t.resolved_case_id::text));
  ELSIF t.state = 'dismissed' THEN
    v_d := jsonb_build_object('j4_case', 'none');
  ELSE
    RETURN 0;
  END IF;
  FOR v_q, v_v IN SELECT key, value FROM jsonb_each_text(v_d) LOOP
    UPDATE public.jev_judgments j
       SET human_decision = v_v, human_correct = (j.answer IS NOT DISTINCT FROM v_v),
           decided_by = p_actor, decided_at = coalesce(p_now, now())
     WHERE j.id = (SELECT x.id FROM public.jev_judgments x
                    WHERE x.tray_id = p_tray AND x.account_id = p_account AND x.question_id = v_q
                      AND x.error_code IS NULL AND x.human_decision IS NULL
                    ORDER BY x.created_at DESC, x.id LIMIT 1);
    GET DIAGNOSTICS v_one = ROW_COUNT;
    v_n := v_n + v_one;
  END LOOP;
  RETURN v_n;
END;
$$;

-- ---------- 5. Privacy (229's registry) ----------

-- The judgments about the contact's tray documents. Answers and bands
-- only (no text exists).
CREATE OR REPLACE FUNCTION public.privacy_desk_jev_tray_export(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object('tray_judgments', coalesce((SELECT jsonb_agg(jsonb_build_object(
           'question_id', j.question_id, 'question_version', j.question_version, 'answer', j.answer,
           'band', j.band, 'human_decision', j.human_decision, 'created_at', j.created_at)
           ORDER BY j.created_at)
      FROM public.jev_judgments j
      JOIN public.desk_tray t ON t.id = j.tray_id
     WHERE j.account_id = p_account AND t.account_id = p_account AND t.contact_id = p_contact), '[]'::jsonb))
$$;

CREATE OR REPLACE FUNCTION public.privacy_desk_jev_tray_erase(p_account uuid, p_contact uuid)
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
   USING public.desk_tray t
   WHERE j.tray_id = t.id AND j.account_id = p_account
     AND t.account_id = p_account AND t.contact_id = p_contact;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN jsonb_build_object('counts', jsonb_build_object('jev_judgments_tray', v_n), 'objects', '[]'::jsonb);
END;
$$;

INSERT INTO public.privacy_extensions (name, export_fn, erase_fn, added_in)
VALUES ('desk_jev_tray', 'privacy_desk_jev_tray_export', 'privacy_desk_jev_tray_erase', '250')
ON CONFLICT (name) DO UPDATE SET export_fn = excluded.export_fn, erase_fn = excluded.erase_fn;

-- ---------- 6. Privileges ----------

REVOKE ALL ON FUNCTION
  public.desk_jev_tray_forget(),
  public.desk_jev_tray_input(uuid, uuid, uuid),
  public.desk_jev_tray_versions(uuid, uuid, uuid, uuid, text),
  public.desk_jev_tray_record(uuid, uuid, jsonb, timestamptz),
  public.desk_jev_tray_decide(uuid, uuid, uuid, timestamptz),
  public.privacy_desk_jev_tray_export(uuid, uuid),
  public.privacy_desk_jev_tray_erase(uuid, uuid)
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.desk_jev_tray_input(uuid, uuid, uuid),
  public.desk_jev_tray_versions(uuid, uuid, uuid, uuid, text),
  public.desk_jev_tray_record(uuid, uuid, jsonb, timestamptz),
  public.desk_jev_tray_decide(uuid, uuid, uuid, timestamptz)
TO service_role;
