-- ============================================================
-- 394_desk_judge_previous_files.sql — Jev's J9, "is this the same
-- document as that one, re-scanned?" (desk design v2, 7), asked where
-- re-scans actually arrive.
--
-- 367 built J9 into the questions (J9a … J9c, one per earlier version)
-- but nothing ever handed the runner an earlier version, and an upload
-- that names its case and kind is filed straight onto the case by 220's
-- intake_route, so it never waits in the queue Jev reads. Two places:
--
--  * A WAITING upload that names an open case (no kind, a bank mismatch,
--    a filing that failed): desk_judge_previous_files(p_item) lists that
--    case's earlier PDFs of the upload's document type, and the runner
--    asks J9 inside 367's one request per upload (desk_judgment_record,
--    unchanged).
--  * A FILED case file (any classified file on an open case whose bank
--    Jev is in shadow or on for, a PDF registered in the last 7 days,
--    with at least one earlier PDF version of the same document type):
--    desk_judge_files_due lists them, desk_judge_file_previous gives the
--    earlier versions (newest first, at most 3), desk_file_judgment_record
--    stores the answers. J9a is the newest earlier version, J9b the one
--    before, J9c the one before that; each row names the file it was
--    compared with (compared_file_id).
--
-- Earlier versions: the same case and document type, classified (not
-- 'unclassified'; a superseded version still counts), a PDF, and never a
-- file with the new file's own bytes (same sha256): an exact copy is
-- code's to see, not Jev's.
--
-- desk_judgments (367) holds both. A row is about an upload (item_id) or
-- a filed file (file_id plus compared_file_id, J9a-c only), never both;
-- so 367's thresholds, bands, desk_judge_precision and the daily
-- desk_judge_demote_due cover J9 on files with no change. The band and
-- `shown` are decided here from the case's bank mode and the thresholds,
-- as 367 does. A filed file's answers have no upload, so the person's
-- decision comes from the case's files screen: desk_file_judgment_decide
-- (who may change the case) records yes or no on a shown answer, and
-- that is what precision is measured on.
--
--  * desk_file_judgments_shown(p_actor, p_account, p_case): for someone
--    who may read the case, the shown "yes, a re-scan" answers on its
--    files while the case's bank is in mode on, each with the band the
--    CURRENT thresholds give it (as 383 does for the queue) and the
--    decision recorded so far. Advice only.
--  * desk_file_judge_attempts: a try that stored nothing, so a file is
--    tried at most 3 times, 10 minutes apart (367's rule for uploads).
--
-- Refusals (HINT): INVALID, NOT_ALLOWED, FILE_NOT_FOUND (all already in
-- DESK_REFUSALS). SECURITY DEFINER, search_path '', service role only;
-- the tables keep 367's forced RLS with no policy and no grants.
-- Re-runnable; restates nothing. Asserted by
-- supabase/ci/verify-desk-judge-rescans.sql.
-- ============================================================

-- ---------- 1. desk_judgments: about an upload, or about a filed file ----------

ALTER TABLE public.desk_judgments ALTER COLUMN item_id DROP NOT NULL;
ALTER TABLE public.desk_judgments
  ADD COLUMN IF NOT EXISTS file_id uuid NULL REFERENCES public.case_document_files(id) ON DELETE CASCADE;
ALTER TABLE public.desk_judgments
  ADD COLUMN IF NOT EXISTS compared_file_id uuid NULL REFERENCES public.case_document_files(id) ON DELETE CASCADE;
ALTER TABLE public.desk_judgments ADD COLUMN IF NOT EXISTS decided_by uuid NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'desk_judgments_subject_check'
                    AND conrelid = 'public.desk_judgments'::regclass) THEN
    ALTER TABLE public.desk_judgments ADD CONSTRAINT desk_judgments_subject_check CHECK (
      (item_id IS NOT NULL AND file_id IS NULL AND compared_file_id IS NULL)
      OR (item_id IS NULL AND file_id IS NOT NULL AND compared_file_id IS NOT NULL
          AND compared_file_id <> file_id AND question_id ~ '^J9[a-c]$'));
  END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS desk_judgments_file_one
  ON public.desk_judgments (file_id, question_id, question_version) WHERE file_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS desk_judgments_compared_idx
  ON public.desk_judgments (compared_file_id) WHERE compared_file_id IS NOT NULL;

COMMENT ON COLUMN public.desk_judgments.file_id IS
  'J9 on a filed case file (394): the new file. NULL for an answer about an upload (item_id).';
COMMENT ON COLUMN public.desk_judgments.compared_file_id IS
  'J9 on a filed case file (394): the earlier version it was compared with.';

-- ---------- 2. tries on a filed file that stored nothing ----------

CREATE TABLE IF NOT EXISTS public.desk_file_judge_attempts (
  file_id          uuid NOT NULL REFERENCES public.case_document_files(id) ON DELETE CASCADE,
  account_id       uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  question_version text NOT NULL,
  attempts         integer NOT NULL DEFAULT 0,
  final            boolean NOT NULL DEFAULT false,
  last_error       text NULL,
  last_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT desk_file_judge_attempts_pkey PRIMARY KEY (file_id, question_version),
  CONSTRAINT desk_file_judge_attempts_version_check CHECK (question_version ~ '^[a-z0-9-]{1,40}$'),
  CONSTRAINT desk_file_judge_attempts_error_check
    CHECK (last_error IS NULL OR last_error ~ '^[A-Za-z0-9_]{1,64}$')
);
ALTER TABLE public.desk_file_judge_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.desk_file_judge_attempts FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.desk_file_judge_attempts FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON TABLE public.desk_file_judge_attempts IS
  'Jev''s J9 on filed case files: tries that stored nothing (an error code, or final: nothing to compare), so a file is retried at most 3 times. Migration 394.';

-- ---------- 3. earlier versions ----------

-- The one rule for "an earlier version" (internal): files of the case in
-- its own workspace, classified, of the document type when one is given,
-- below p_before_version when one is given, PDFs, never p_exclude_sha's
-- bytes; newest version first, at most 3.
CREATE OR REPLACE FUNCTION public.desk_judge_earlier_files(p_account uuid, p_case uuid, p_doc_key text,
  p_before_version integer, p_exclude_sha text, p_limit integer)
RETURNS TABLE (file_id uuid, doc_key text, version integer, customer_document_id uuid, mime text,
  storage_bucket text, storage_path text, media_url text, sha256 text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT f.id, f.doc_key, f.version, d.id, d.mime, d.storage_bucket, d.storage_path, d.media_url, d.sha256
    FROM public.case_document_files f
    JOIN public.customer_documents d ON d.id = f.customer_document_id AND d.account_id = f.account_id
   WHERE f.case_id = p_case
     AND f.account_id = p_account
     AND f.status <> 'unclassified'
     AND (p_doc_key IS NULL OR f.doc_key = p_doc_key)
     AND (p_before_version IS NULL OR f.version < p_before_version)
     AND d.mime = 'application/pdf'
     AND (p_exclude_sha IS NULL OR d.sha256 IS NULL OR d.sha256 <> p_exclude_sha)
   ORDER BY f.version DESC NULLS LAST, f.registered_at DESC, f.id
   LIMIT greatest(1, least(coalesce(p_limit, 3), 3))
$$;

-- A waiting upload's case's earlier PDFs of its document type (nothing
-- when it is not waiting, names no case or no document type, or the case
-- is not an open one of its own workspace).
CREATE OR REPLACE FUNCTION public.desk_judge_previous_files(p_item uuid, p_limit integer DEFAULT 3)
RETURNS TABLE (file_id uuid, doc_key text, version integer, customer_document_id uuid, account_id uuid,
  mime text, storage_bucket text, storage_path text, media_url text, sha256 text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  i      public.intake_items%ROWTYPE;
  v_case uuid;
BEGIN
  SELECT * INTO i FROM public.intake_items x WHERE x.id = p_item;
  -- Versions of ONE document: an upload naming no type has none.
  IF NOT FOUND OR i.state <> 'untagged' OR public.desk_blank(i.case_ref) OR i.doc_key IS NULL THEN
    RETURN;
  END IF;
  v_case := public.intake_case_by_ref(i.account_id, i.case_ref);
  IF v_case IS NULL OR NOT EXISTS (SELECT 1 FROM public.cases c
                                    WHERE c.id = v_case AND c.account_id = i.account_id
                                      AND c.closed_at IS NULL) THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT e.file_id, e.doc_key, e.version, e.customer_document_id, i.account_id, e.mime, e.storage_bucket,
         e.storage_path, e.media_url, e.sha256
    FROM public.desk_judge_earlier_files(i.account_id, v_case, i.doc_key, NULL, i.sha256, p_limit) e;
END;
$$;

-- ---------- 4. filed files due for J9 ----------

CREATE OR REPLACE FUNCTION public.desk_judge_files_due(p_version text, p_limit integer DEFAULT 5,
  p_now timestamptz DEFAULT NULL)
RETURNS TABLE (file_id uuid, account_id uuid, case_id uuid, bank_code text, mode text, doc_key text,
  version integer, customer_document_id uuid, mime text, storage_bucket text, storage_path text,
  media_url text, sha256 text, registered_at timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT f.id, f.account_id, f.case_id, c.bank_code, public.desk_judge_mode_for(f.account_id, c.bank_code),
         f.doc_key, f.version, d.id, d.mime, d.storage_bucket, d.storage_path, d.media_url, d.sha256,
         f.registered_at
    FROM public.case_document_files f
    JOIN public.cases c ON c.id = f.case_id AND c.account_id = f.account_id
    JOIN public.customer_documents d ON d.id = f.customer_document_id AND d.account_id = f.account_id
   WHERE f.status NOT IN ('unclassified', 'superseded')
     AND f.doc_key IS NOT NULL AND f.version IS NOT NULL
     AND c.closed_at IS NULL
     AND d.mime = 'application/pdf'
     AND f.registered_at >= coalesce(p_now, now()) - interval '7 days'
     AND c.bank_code IS NOT NULL
     AND public.desk_judge_mode_for(f.account_id, c.bank_code) IN ('shadow', 'on')
     AND EXISTS (SELECT 1 FROM public.desk_judge_earlier_files(f.account_id, f.case_id, f.doc_key, f.version,
                                                               d.sha256, 1))
     AND NOT EXISTS (SELECT 1 FROM public.desk_judgments j
                      WHERE j.file_id = f.id AND j.question_version = p_version)
     AND NOT EXISTS (SELECT 1 FROM public.desk_file_judge_attempts a
                      WHERE a.file_id = f.id AND a.question_version = p_version
                        AND (a.final OR a.attempts >= 3
                             OR a.last_at > coalesce(p_now, now()) - interval '10 minutes'))
   ORDER BY f.registered_at, f.id
   LIMIT greatest(1, least(coalesce(p_limit, 5), 50))
$$;

-- A filed file's earlier versions (nothing when it is unclassified or its
-- case is closed).
CREATE OR REPLACE FUNCTION public.desk_judge_file_previous(p_file uuid, p_limit integer DEFAULT 3)
RETURNS TABLE (file_id uuid, doc_key text, version integer, customer_document_id uuid, mime text,
  storage_bucket text, storage_path text, media_url text, sha256 text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  f     public.case_document_files%ROWTYPE;
  v_sha text;
BEGIN
  SELECT * INTO f FROM public.case_document_files x WHERE x.id = p_file;
  IF NOT FOUND OR f.status = 'unclassified' OR f.doc_key IS NULL OR f.version IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.cases c
                     WHERE c.id = f.case_id AND c.account_id = f.account_id AND c.closed_at IS NULL) THEN
    RETURN;
  END IF;
  SELECT d.sha256 INTO v_sha FROM public.customer_documents d WHERE d.id = f.customer_document_id;
  RETURN QUERY
  SELECT e.* FROM public.desk_judge_earlier_files(f.account_id, f.case_id, f.doc_key, f.version, v_sha, p_limit) e;
END;
$$;

-- ---------- 5. recording ----------

-- p_rows: [{question_id: 'J9a'|'J9b'|'J9c', compared_file_id, answer,
-- probabilities, p_answer}], one request's J9 answers about one file.
-- Every compared file must be one of the file's earlier versions; the
-- band and `shown` come from the case's bank mode and the thresholds.
CREATE OR REPLACE FUNCTION public.desk_file_judgment_record(p_file uuid, p_version text, p_state_sha256 text,
  p_latency_ms integer, p_rows jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  f      public.case_document_files%ROWTYPE;
  v_bank text;
  v_mode text;
  r      jsonb;
  v_p    numeric;
  v_cmp  uuid;
  v_band text;
  t      public.desk_judge_thresholds%ROWTYPE;
  n      integer := 0;
  c      integer;
BEGIN
  SELECT * INTO f FROM public.case_document_files x WHERE x.id = p_file;
  IF NOT FOUND THEN
    PERFORM public.desk_refuse('desk_file_judgment_record', 'FILE_NOT_FOUND', 'no such case file');
  END IF;
  IF jsonb_typeof(p_rows) IS DISTINCT FROM 'array' OR jsonb_array_length(p_rows) > 3 THEN
    PERFORM public.desk_refuse('desk_file_judgment_record', 'INVALID', 'rows must be an array of at most 3');
  END IF;
  SELECT c2.bank_code INTO v_bank FROM public.cases c2 WHERE c2.id = f.case_id AND c2.account_id = f.account_id;
  v_mode := CASE WHEN v_bank IS NULL THEN 'off' ELSE public.desk_judge_mode_for(f.account_id, v_bank) END;
  -- Switched off since it was asked: nothing is stored.
  IF v_mode NOT IN ('shadow', 'on') THEN RETURN 0; END IF;
  FOR r IN SELECT x FROM jsonb_array_elements(p_rows) x LOOP
    IF coalesce(r ->> 'question_id', '') !~ '^J9[a-c]$'
       OR coalesce(r ->> 'compared_file_id', '') !~ '^[0-9a-fA-F-]{36}$' THEN
      PERFORM public.desk_refuse('desk_file_judgment_record', 'INVALID', 'a J9 row names its question and file');
    END IF;
    IF coalesce(r ->> 'answer', '') NOT IN ('yes', 'no')
       OR jsonb_typeof(r -> 'p_answer') IS DISTINCT FROM 'number'
       OR (r ->> 'p_answer')::numeric NOT BETWEEN 0 AND 1
       OR jsonb_typeof(r -> 'probabilities') IS DISTINCT FROM 'object' THEN
      PERFORM public.desk_refuse('desk_file_judgment_record', 'INVALID', 'a yes/no answer with its probability');
    END IF;
    v_cmp := (r ->> 'compared_file_id')::uuid;
    IF NOT EXISTS (SELECT 1 FROM public.desk_judge_file_previous(f.id, 3) e WHERE e.file_id = v_cmp) THEN
      PERFORM public.desk_refuse('desk_file_judgment_record', 'INVALID', 'not an earlier version of this file');
    END IF;
    v_p := (r ->> 'p_answer')::numeric;
    SELECT * INTO t FROM public.desk_judge_thresholds x
     WHERE x.account_id = f.account_id AND x.question_id = r ->> 'question_id';
    v_band := CASE
      WHEN t.strong IS NOT NULL AND t.demoted_at IS NULL AND v_p >= t.strong THEN 'strong'
      WHEN t.possible IS NOT NULL AND v_p >= t.possible THEN 'possible'
      ELSE 'none'
    END;
    INSERT INTO public.desk_judgments (account_id, item_id, file_id, compared_file_id, bank_code, question_id,
      question_version, state_sha256, answer, probabilities, p_answer, mode, band, shown, latency_ms)
    VALUES (f.account_id, NULL, f.id, v_cmp, v_bank, r ->> 'question_id', p_version, p_state_sha256,
      r ->> 'answer', r -> 'probabilities', round(v_p, 4), v_mode, v_band, v_mode = 'on' AND v_band <> 'none',
      greatest(0, coalesce(p_latency_ms, 0)))
    ON CONFLICT (file_id, question_id, question_version) WHERE file_id IS NOT NULL DO NOTHING;
    GET DIAGNOSTICS c = ROW_COUNT;
    n := n + c;
  END LOOP;
  RETURN n;
END;
$$;

-- A try that stored nothing: p_error an error code; p_final = never again
-- for this version (nothing to compare).
CREATE OR REPLACE FUNCTION public.desk_file_judge_attempt(p_file uuid, p_version text, p_error text,
  p_final boolean, p_now timestamptz DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account uuid;
  v_n       integer;
BEGIN
  IF p_version IS NULL OR p_version !~ '^[a-z0-9-]{1,40}$'
     OR (p_error IS NOT NULL AND p_error !~ '^[A-Za-z0-9_]{1,64}$') THEN
    PERFORM public.desk_refuse('desk_file_judge_attempt', 'INVALID', 'a version and an error code');
  END IF;
  SELECT f.account_id INTO v_account FROM public.case_document_files f WHERE f.id = p_file;
  IF v_account IS NULL THEN
    PERFORM public.desk_refuse('desk_file_judge_attempt', 'FILE_NOT_FOUND', 'no such case file');
  END IF;
  INSERT INTO public.desk_file_judge_attempts AS a (file_id, account_id, question_version, attempts, final,
    last_error, last_at)
  VALUES (p_file, v_account, p_version, 1, coalesce(p_final, false), p_error, coalesce(p_now, now()))
  ON CONFLICT (file_id, question_version) DO UPDATE
    SET attempts = a.attempts + 1, final = a.final OR EXCLUDED.final,
        last_error = EXCLUDED.last_error, last_at = EXCLUDED.last_at
  RETURNING a.attempts INTO v_n;
  RETURN v_n;
END;
$$;

-- ---------- 6. the case's files screen ----------

-- Shown "yes, a re-scan" answers on the case's files, for someone who may
-- read the case, while its bank is in mode on. One row per file and
-- question (the newest question version), the band from the CURRENT
-- thresholds (a demoted or raised one lowers or hides it, as 383).
CREATE OR REPLACE FUNCTION public.desk_file_judgments_shown(p_actor uuid, p_account uuid, p_case uuid)
RETURNS TABLE (file_id uuid, question_id text, compared_file_id uuid, compared_version integer, band text,
  human_decision text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_bank text;
BEGIN
  SELECT c.bank_code INTO v_bank FROM public.cases c WHERE c.id = p_case AND c.account_id = p_account;
  IF NOT FOUND OR p_actor IS NULL OR NOT coalesce(public.case_can_read(p_case, p_actor), false) THEN
    PERFORM public.desk_refuse('desk_file_judgments_shown', 'NOT_ALLOWED', 'not a case you may read');
  END IF;
  IF v_bank IS NULL OR public.desk_judge_mode_for(p_account, v_bank) <> 'on' THEN
    RETURN;
  END IF;
  RETURN QUERY
  WITH newest AS (
    SELECT DISTINCT ON (j.file_id, j.question_id) j.file_id, j.question_id, j.compared_file_id, j.p_answer,
           j.human_decision
      FROM public.desk_judgments j
      JOIN public.case_document_files f ON f.id = j.file_id AND f.case_id = p_case AND f.account_id = p_account
     WHERE j.account_id = p_account AND j.file_id IS NOT NULL
       AND j.shown AND j.mode = 'on' AND j.band IN ('strong', 'possible') AND j.answer = 'yes'
     ORDER BY j.file_id, j.question_id, j.created_at DESC, j.id
  ),
  now_band AS (
    SELECT n.*, CASE
        WHEN t.strong IS NOT NULL AND t.demoted_at IS NULL AND n.p_answer >= t.strong THEN 'strong'
        WHEN t.possible IS NOT NULL AND n.p_answer >= t.possible THEN 'possible'
        ELSE 'none' END AS band_now
      FROM newest n
      LEFT JOIN public.desk_judge_thresholds t ON t.account_id = p_account AND t.question_id = n.question_id
  )
  SELECT b.file_id, b.question_id, b.compared_file_id, cf.version, b.band_now, b.human_decision
    FROM now_band b
    JOIN public.case_document_files cf ON cf.id = b.compared_file_id
   WHERE b.band_now <> 'none'
   ORDER BY b.file_id, b.question_id;
END;
$$;

-- The person's answer on a shown re-scan hint: 'yes' (it is a re-scan of
-- that file) or 'no', on a file of p_case. Who may change the case; a later answer replaces an
-- earlier one. Only the rows the screen shows for that pair are decided
-- (FILE_NOT_FOUND when there are none, e.g. the bank is no longer on).
-- What precision is measured on.
CREATE OR REPLACE FUNCTION public.desk_file_judgment_decide(p_actor uuid, p_account uuid, p_case uuid,
  p_file uuid, p_compared uuid, p_decision text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_case uuid;
  v_n    integer;
BEGIN
  IF p_decision IS NULL OR p_decision NOT IN ('yes', 'no') THEN
    PERFORM public.desk_refuse('desk_file_judgment_decide', 'INVALID', 'decision: yes or no');
  END IF;
  -- The file must be on the case the caller is looking at.
  SELECT f.case_id INTO v_case FROM public.case_document_files f
   WHERE f.id = p_file AND f.account_id = p_account AND f.case_id = p_case;
  IF v_case IS NULL OR p_actor IS NULL OR NOT coalesce(public.case_can_write(v_case, p_actor), false) THEN
    PERFORM public.desk_refuse('desk_file_judgment_decide', 'NOT_ALLOWED', 'not a case you may change');
  END IF;
  -- Exactly the answers the screen shows for that pair: per question the
  -- newest shown "yes" (desk_file_judgments_shown's row), still banded
  -- under the current thresholds while the bank is on. An older version's
  -- answer, or a "no" that was never shown as a hint, is not decided here.
  UPDATE public.desk_judgments j
     SET human_decision = p_decision, decided_at = now(), decided_by = p_actor
   WHERE j.id IN (
           SELECT DISTINCT ON (x.question_id) x.id
             FROM public.desk_judgments x
            WHERE x.account_id = p_account AND x.file_id = p_file
              AND x.shown AND x.mode = 'on' AND x.band IN ('strong', 'possible') AND x.answer = 'yes'
            ORDER BY x.question_id, x.created_at DESC, x.id)
     AND j.compared_file_id = p_compared
     AND EXISTS (SELECT 1 FROM public.desk_file_judgments_shown(p_actor, p_account, v_case) s
                  WHERE s.file_id = p_file AND s.question_id = j.question_id
                    AND s.compared_file_id = p_compared);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n = 0 THEN
    PERFORM public.desk_refuse('desk_file_judgment_decide', 'FILE_NOT_FOUND', 'no re-scan answer on that file');
  END IF;
  RETURN v_n;
END;
$$;

-- ---------- 7. privileges ----------

REVOKE ALL ON FUNCTION
  public.desk_judge_earlier_files(uuid, uuid, text, integer, text, integer),
  public.desk_judge_previous_files(uuid, integer),
  public.desk_judge_files_due(text, integer, timestamptz),
  public.desk_judge_file_previous(uuid, integer),
  public.desk_file_judgment_record(uuid, text, text, integer, jsonb),
  public.desk_file_judge_attempt(uuid, text, text, boolean, timestamptz),
  public.desk_file_judgments_shown(uuid, uuid, uuid),
  public.desk_file_judgment_decide(uuid, uuid, uuid, uuid, uuid, text)
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.desk_judge_previous_files(uuid, integer),
  public.desk_judge_files_due(text, integer, timestamptz),
  public.desk_judge_file_previous(uuid, integer),
  public.desk_file_judgment_record(uuid, text, text, integer, jsonb),
  public.desk_file_judge_attempt(uuid, text, text, boolean, timestamptz),
  public.desk_file_judgments_shown(uuid, uuid, uuid),
  public.desk_file_judgment_decide(uuid, uuid, uuid, uuid, uuid, text)
TO service_role;

COMMENT ON FUNCTION public.desk_judge_previous_files(uuid, integer) IS
  'For a waiting desk upload that names an open case, that case''s earlier PDFs of its document type (newest first, at most 3, never its own bytes): what Jev''s J9 compares it with. Service role only; no text. Migration 394.';
COMMENT ON FUNCTION public.desk_judge_files_due(text, integer, timestamptz) IS
  'Filed case files Jev''s J9 should compare with their earlier versions: classified PDFs of the last 7 days on open cases whose bank Jev is in shadow or on for. Service role only. Migration 394.';
COMMENT ON FUNCTION public.desk_file_judgments_shown(uuid, uuid, uuid) IS
  'Jev''s shown "a re-scan of an earlier file" answers on a case''s files, with the band the current thresholds give them, for someone who may read the case. Advice only. Migration 394.';
