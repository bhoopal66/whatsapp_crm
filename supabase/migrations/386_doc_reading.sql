-- ============================================================
-- 386_doc_reading.sql — reading the text of a customer's document
--
-- What it is. When a workspace switches it on, every customer document
-- recorded from then on (178/180, except a case file the CRM built) gets
-- one customer_doc_readings row. The automations cron
-- (src/lib/doc-reading/tick.ts) claims pending readings and reads the
-- file: the PDF's text layer, else Tesseract in the app server; Jev
-- (TypeSafe) says whether the result is readable; only when it is not,
-- and the workspace allows it, the workspace's AI vision key reads the
-- same image, and then a self-hosted image enhancer (Kandinsky
-- ImageSR) may make a sharper copy, stored beside the original under
-- chat-media/account-<id>/doc-enhanced/<document id>.png. Text read from
-- an enhanced copy is never trusted as fact: it waits as 'needs_check'
-- until a member of staff confirms it (and may correct it).
--
-- What it is not. The original file is never changed or replaced.
-- Nothing is sent to the customer. Nothing else reads these rows.
--
-- Who sees. A reading is visible to exactly the people who can see its
-- document: the SELECT policy is an EXISTS on customer_documents, run
-- under the caller's own customer_documents policies (178, 191, 330), so
-- a change there carries over. Settings are readable by every member of
-- the workspace; only an owner or admin writes them.
--
-- Writes. No client role writes either table. Every write is a
-- SECURITY DEFINER function:
--   doc_reading_settings_set  owner/admin, version-checked (STALE)
--   doc_reading_claim         service role, 5-minute lease
--   doc_reading_settle        service role, the claim's token
--   doc_reading_confirm       agent and up who can see the document
--   doc_reading_retry         owner/admin
-- The enqueue is an AFTER INSERT trigger on customer_documents that
-- never raises: a document that was not queued for reading is never
-- worth failing its filing over.
--
-- doc_reading_doc_visible(document) restates customer_documents' SELECT
-- policies (191's customer_documents_select and 330's
-- customer_documents_case_only) for auth.uid(), because a definer
-- function cannot ask RLS as its caller. Change those policies, change
-- this function; supabase/ci/verify-doc-reading.sql compares the two.
--
-- Storage. Only the service role writes under doc-enhanced/: RESTRICTIVE
-- policies (as 242's voice library) refuse every signed-in insert,
-- update, delete and read there. The app serves the copy through
-- /api/media with a short-lived pass minted after the caller's own RLS
-- showed them the reading (src/lib/media/chat-media-scope.ts lists the
-- folder as a customer's).
--
-- PDPL. Both tables are in src/lib/privacy/data-map.ts; the readings
-- register an export and an erase in 229's privacy_extensions (as 241).
-- The erase deletes the readings of the documents 311's erase deletes
-- (a document filed to a case keeps its reading) and returns their
-- enhanced copies in `objects`.
--
-- Re-runnable: CREATE … IF NOT EXISTS, guarded constraints, CREATE OR
-- REPLACE (functions this file creates), DROP POLICY / TRIGGER IF EXISTS.
-- Needs 178, 180, 191, 229 and 330. Verify:
-- supabase/ci/verify-doc-reading.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF to_regclass('public.customer_documents') IS NULL
     OR to_regclass('public.privacy_extensions') IS NULL
     OR to_regprocedure('public.customer_document_chat_visible(uuid)') IS NULL
     OR to_regprocedure('public.case_rls_can_read(uuid)') IS NULL THEN
    RAISE EXCEPTION '386: apply 178, 180, 191, 229 and the case files migrations first';
  END IF;
END $$;

-- ------------------------------------------------------------
-- 1. Settings (one row per workspace; no row = all off)
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.doc_reading_settings (
  account_id         uuid PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  enabled            boolean NOT NULL DEFAULT false,
  ai_vision          boolean NOT NULL DEFAULT false,
  enhance            boolean NOT NULL DEFAULT false,
  enhance_creativity smallint NOT NULL DEFAULT 1,
  enhance_factor     smallint NOT NULL DEFAULT 2,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  updated_by         uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL
);

ALTER TABLE public.doc_reading_settings DROP CONSTRAINT IF EXISTS doc_reading_settings_creativity_check;
ALTER TABLE public.doc_reading_settings ADD CONSTRAINT doc_reading_settings_creativity_check
  CHECK (enhance_creativity BETWEEN 0 AND 8);
ALTER TABLE public.doc_reading_settings DROP CONSTRAINT IF EXISTS doc_reading_settings_factor_check;
ALTER TABLE public.doc_reading_settings ADD CONSTRAINT doc_reading_settings_factor_check
  CHECK (enhance_factor IN (1, 2, 4));

COMMENT ON TABLE public.doc_reading_settings IS
  'Customer document reading, per workspace: on/off, AI vision, image enhancement and its creativity/factor. No row = off. Written only by doc_reading_settings_set (owner/admin). Migration 386.';

ALTER TABLE public.doc_reading_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.doc_reading_settings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS doc_reading_settings_select ON public.doc_reading_settings;
CREATE POLICY doc_reading_settings_select ON public.doc_reading_settings
  FOR SELECT TO authenticated
  USING (account_id = (SELECT public.current_account_id()));

REVOKE ALL ON public.doc_reading_settings FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.doc_reading_settings TO authenticated, service_role;

-- ------------------------------------------------------------
-- 2. Readings (one per customer document)
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.customer_doc_readings (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  document_id     uuid NOT NULL REFERENCES public.customer_documents(id) ON DELETE CASCADE,
  status          text NOT NULL DEFAULT 'pending',
  -- The last pass's engine; every pass is in `passes` (no text there).
  engine          text NULL,
  enhanced        boolean NOT NULL DEFAULT false,
  enhanced_path   text NULL,
  read_text       text NULL,
  corrected_text  text NULL,
  fields          jsonb NOT NULL DEFAULT '{}'::jsonb,
  missing_fields  text[] NOT NULL DEFAULT '{}',
  doc_type        text NULL,
  p_doc_type      real NULL,
  readability     text NULL,
  p_readable      real NULL,
  passes          jsonb NOT NULL DEFAULT '[]'::jsonb,
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  claimed_at      timestamptz NULL,
  last_error      text NULL,
  read_at         timestamptz NULL,
  confirmed_by    uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  confirmed_at    timestamptz NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT customer_doc_readings_document_key UNIQUE (document_id)
);

DO $$
DECLARE
  c record;
BEGIN
  FOR c IN SELECT * FROM (VALUES
    ('customer_doc_readings_status_check',
     $c$CHECK (status IN ('pending', 'reading', 'read', 'needs_check', 'confirmed', 'partly',
                         'unreadable', 'unjudged', 'failed', 'skipped'))$c$),
    ('customer_doc_readings_engine_check',
     $c$CHECK (engine IS NULL OR engine IN ('text_layer', 'tesseract', 'ai_vision'))$c$),
    ('customer_doc_readings_readability_check',
     $c$CHECK (readability IS NULL OR readability IN ('readable', 'partly', 'unreadable'))$c$),
    ('customer_doc_readings_enhanced_path_check',
     $c$CHECK (enhanced_path IS NULL
               OR enhanced_path = 'account-' || account_id::text || '/doc-enhanced/' || document_id::text || '.png')$c$),
    ('customer_doc_readings_text_check',
     $c$CHECK (coalesce(char_length(read_text), 0) <= 60000 AND coalesce(char_length(corrected_text), 0) <= 60000)$c$),
    ('customer_doc_readings_p_check',
     $c$CHECK ((p_doc_type IS NULL OR p_doc_type BETWEEN 0 AND 1) AND (p_readable IS NULL OR p_readable BETWEEN 0 AND 1))$c$),
    ('customer_doc_readings_doc_type_check',
     $c$CHECK (doc_type IS NULL OR doc_type ~ '^[a-z_]{1,40}$')$c$),
    ('customer_doc_readings_json_check',
     $c$CHECK (jsonb_typeof(fields) = 'object' AND jsonb_typeof(passes) = 'array')$c$),
    ('customer_doc_readings_error_check',
     $c$CHECK (last_error IS NULL OR last_error ~ '^[a-z0-9_]{1,60}$')$c$),
    ('customer_doc_readings_confirmed_check',
     $c$CHECK ((status = 'confirmed') = (confirmed_at IS NOT NULL))$c$)
  ) t(name, def) LOOP
    EXECUTE format('ALTER TABLE public.customer_doc_readings DROP CONSTRAINT IF EXISTS %I', c.name);
    EXECUTE format('ALTER TABLE public.customer_doc_readings ADD CONSTRAINT %I %s', c.name, c.def);
  END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS customer_doc_readings_due_idx
  ON public.customer_doc_readings (next_attempt_at) WHERE status IN ('pending', 'reading');
CREATE INDEX IF NOT EXISTS customer_doc_readings_account_idx
  ON public.customer_doc_readings (account_id);

COMMENT ON TABLE public.customer_doc_readings IS
  'The text read from one customer document, its detected fields, the readability Jev judged and whether it came from an enhanced copy (then needs_check until staff confirm). As sensitive as the document. Written only by the doc_reading_* functions. Migration 386.';

ALTER TABLE public.customer_doc_readings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customer_doc_readings FORCE ROW LEVEL SECURITY;

-- Under the caller's own customer_documents policies.
DROP POLICY IF EXISTS customer_doc_readings_select ON public.customer_doc_readings;
CREATE POLICY customer_doc_readings_select ON public.customer_doc_readings
  FOR SELECT TO authenticated
  USING (account_id = (SELECT public.current_account_id())
         AND EXISTS (SELECT 1 FROM public.customer_documents d
                      WHERE d.id = customer_doc_readings.document_id));

REVOKE ALL ON public.customer_doc_readings FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.customer_doc_readings TO authenticated, service_role;

-- ------------------------------------------------------------
-- 3. Whether the caller may see a document (for the definer functions)
-- ------------------------------------------------------------
-- 191's customer_documents_select AND 330's customer_documents_case_only,
-- for auth.uid() in their active account. Keep in step with both.
CREATE OR REPLACE FUNCTION public.doc_reading_doc_visible(p_document uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce((
    SELECT d.account_id = public.current_account_id()
           AND (public.current_role_rank() >= 4
                OR ((EXISTS (SELECT 1 FROM public.contacts c
                              WHERE c.id = d.contact_id
                                AND public.can_view_contact(c.account_id, c.id, c.user_id))
                     OR (d.conversation_id IS NOT NULL
                         AND public.coordinator_share_grants(d.conversation_id)))
                    AND (d.conversation_id IS NULL
                         OR public.customer_document_chat_visible(d.conversation_id))))
           AND (d.case_id IS NULL OR d.source NOT IN ('case_build', 'staff_upload')
                OR public.current_role_rank() >= 4
                OR public.case_rls_can_read(d.case_id))
      FROM public.customer_documents d
     WHERE d.id = p_document), false)
$$;

REVOKE ALL ON FUNCTION public.doc_reading_doc_visible(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- ------------------------------------------------------------
-- 4. Settings write (owner/admin, version-checked)
-- ------------------------------------------------------------
-- p_expected_updated_at is the updated_at the screen showed (NULL when
-- there was no row yet). A row changed since answers STALE.
CREATE OR REPLACE FUNCTION public.doc_reading_settings_set(
  p_enabled boolean, p_ai_vision boolean, p_enhance boolean,
  p_creativity smallint, p_factor smallint, p_expected_updated_at timestamptz DEFAULT NULL)
RETURNS public.doc_reading_settings
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account uuid := public.current_account_id();
  v_row     public.doc_reading_settings%ROWTYPE;
BEGIN
  IF v_account IS NULL OR public.current_role_rank() < 4 THEN
    RAISE EXCEPTION 'doc_reading_settings_set: only an owner or admin may change document reading'
      USING ERRCODE = 'insufficient_privilege', HINT = 'NOT_ALLOWED';
  END IF;
  IF p_enabled IS NULL OR p_ai_vision IS NULL OR p_enhance IS NULL
     OR p_creativity IS NULL OR p_creativity NOT BETWEEN 0 AND 8
     OR p_factor IS NULL OR p_factor NOT IN (1, 2, 4) THEN
    RAISE EXCEPTION 'doc_reading_settings_set: a value is missing or out of range'
      USING ERRCODE = 'invalid_parameter_value', HINT = 'INVALID';
  END IF;
  SELECT * INTO v_row FROM public.doc_reading_settings s WHERE s.account_id = v_account FOR UPDATE;
  IF FOUND AND v_row.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION 'doc_reading_settings_set: changed by someone else since it was read'
      USING ERRCODE = 'serialization_failure', HINT = 'STALE';
  END IF;
  INSERT INTO public.doc_reading_settings AS s
    (account_id, enabled, ai_vision, enhance, enhance_creativity, enhance_factor, updated_at, updated_by)
  VALUES (v_account, p_enabled, p_ai_vision, p_enhance, p_creativity, p_factor, clock_timestamp(), auth.uid())
  ON CONFLICT (account_id) DO UPDATE
    SET enabled = excluded.enabled, ai_vision = excluded.ai_vision, enhance = excluded.enhance,
        enhance_creativity = excluded.enhance_creativity, enhance_factor = excluded.enhance_factor,
        updated_at = excluded.updated_at, updated_by = excluded.updated_by
  RETURNING * INTO v_row;
  RETURN v_row;
END;
$$;

-- ------------------------------------------------------------
-- 5. Enqueue (trigger on customer_documents; never raises)
-- ------------------------------------------------------------
-- A case file the CRM assembled (case_build) is our own text and is not
-- read. A type the reader cannot open (not a PDF or a picture) is not
-- queued; a missing type is, and the reader decides. A generic
-- application/octet-stream counts by its file name's extension, or as a
-- picture when the kind is 'image': the same rule as fileKind() in
-- src/lib/doc-reading/tick.ts (DOC_FILE_EXTENSIONS; tick.test.ts reads
-- this file to keep the two equal).
CREATE OR REPLACE FUNCTION public.doc_reading_enqueue()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  BEGIN
    IF NEW.source IS DISTINCT FROM 'case_build'
       AND (NEW.mime IS NULL OR NEW.mime ~* '^(image/|application/pdf)'
            OR (lower(NEW.mime) = 'application/octet-stream'
                AND (NEW.kind = 'image'
                     OR NEW.original_name ~* '\.(pdf|jpe?g|png|webp|tiff?|bmp|heic|heif)$')))
       AND EXISTS (SELECT 1 FROM public.doc_reading_settings s
                    WHERE s.account_id = NEW.account_id AND s.enabled) THEN
      INSERT INTO public.customer_doc_readings (account_id, document_id)
      VALUES (NEW.account_id, NEW.id)
      ON CONFLICT (document_id) DO NOTHING;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'doc_reading_enqueue: not queued (%)', SQLSTATE;
  END;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS customer_documents_doc_reading_enqueue ON public.customer_documents;
CREATE TRIGGER customer_documents_doc_reading_enqueue
  AFTER INSERT ON public.customer_documents
  FOR EACH ROW EXECUTE FUNCTION public.doc_reading_enqueue();

-- ------------------------------------------------------------
-- 6. The reader (service role)
-- ------------------------------------------------------------
-- Claims up to p_limit due readings, oldest first: pending, or reading
-- under a lease older than 5 minutes (the tick died mid-read). A reading
-- whose lease ran out with 5 attempts spent is settled 'failed'
-- (lease_expired) instead: a file that kills or hangs the process must
-- not be picked up forever. A claimed item the tick never started (past
-- its deadline) is handed back with settle's 'release', which returns
-- the attempt. The
-- workspace's settings come with each row (no row reads as off: the
-- reader settles it 'skipped'). claimed_at is the claim's token, as 178.
CREATE OR REPLACE FUNCTION public.doc_reading_claim(p_limit integer DEFAULT 5)
RETURNS TABLE (id uuid, account_id uuid, document_id uuid, attempts integer, claimed_at timestamptz,
               kind text, mime text, original_name text, source text, media_url text,
               storage_bucket text, storage_path text, sha256 text,
               enabled boolean, ai_vision boolean, enhance boolean,
               enhance_creativity smallint, enhance_factor smallint)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_at timestamptz := clock_timestamp();
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 20 THEN
    RAISE EXCEPTION 'doc_reading_claim: limit % is outside 1..20', p_limit
      USING ERRCODE = 'invalid_parameter_value', HINT = 'INVALID';
  END IF;
  UPDATE public.customer_doc_readings r
     SET status = 'failed', last_error = 'lease_expired', claimed_at = NULL, updated_at = v_at
   WHERE r.status = 'reading' AND r.claimed_at < v_at - interval '5 minutes'
     AND r.attempts >= 5;
  RETURN QUERY
  WITH picked AS (
    SELECT r.id
      FROM public.customer_doc_readings r
     WHERE r.next_attempt_at <= v_at
       AND (r.status = 'pending'
            OR (r.status = 'reading' AND r.claimed_at < v_at - interval '5 minutes'))
     ORDER BY r.next_attempt_at, r.id
     LIMIT p_limit
       FOR UPDATE SKIP LOCKED
  ), upd AS (
    UPDATE public.customer_doc_readings r
       SET status = 'reading', claimed_at = v_at, attempts = r.attempts + 1, updated_at = v_at
      FROM picked
     WHERE r.id = picked.id
    RETURNING r.id, r.account_id, r.document_id, r.attempts, r.claimed_at, r.next_attempt_at
  )
  SELECT upd.id, upd.account_id, upd.document_id, upd.attempts, upd.claimed_at,
         d.kind, d.mime, d.original_name, d.source, d.media_url,
         d.storage_bucket, d.storage_path, d.sha256,
         coalesce(s.enabled, false), coalesce(s.ai_vision, false), coalesce(s.enhance, false),
         coalesce(s.enhance_creativity, 1::smallint), coalesce(s.enhance_factor, 2::smallint)
    FROM upd
    JOIN public.customer_documents d ON d.id = upd.document_id
    LEFT JOIN public.doc_reading_settings s ON s.account_id = upd.account_id
   ORDER BY upd.next_attempt_at, upd.id;
END;
$$;

-- Settles a claimed reading. p_outcome:
--   'done'   p_result carries the outcome: status (read | needs_check |
--            partly | unreadable | unjudged | skipped), engine, enhanced,
--            enhanced_path, text, fields, missing_fields, doc_type,
--            p_doc_type, readability, p_readable, passes.
--   'retry'  back to pending with a backoff; 'failed' once 5 attempts
--            are spent.
--   'release' never started (the tick's deadline): back to pending now,
--            the attempt the claim counted returned.
--   'failed' p_error is a code ([a-z0-9_], no document text).
-- A row claimed since by another run, or not claimed, answers
-- STALE_CLAIM and is left untouched.
CREATE OR REPLACE FUNCTION public.doc_reading_settle(
  p_id uuid, p_claimed_at timestamptz, p_outcome text,
  p_result jsonb DEFAULT NULL, p_error text DEFAULT NULL)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_row    public.customer_doc_readings%ROWTYPE;
  v_status text;
  v_error  text := CASE WHEN p_error ~ '^[a-z0-9_]{1,60}$' THEN p_error ELSE 'error' END;
  v_fields jsonb;
  v_passes jsonb;
  v_missing text[];
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('done', 'retry', 'failed', 'release') THEN
    RAISE EXCEPTION 'doc_reading_settle: outcome % is not valid', p_outcome
      USING ERRCODE = 'invalid_parameter_value', HINT = 'INVALID';
  END IF;
  IF p_claimed_at IS NULL THEN
    RAISE EXCEPTION 'doc_reading_settle: claimed_at is missing'
      USING ERRCODE = 'invalid_parameter_value', HINT = 'INVALID';
  END IF;
  IF p_outcome = 'done' THEN
    v_status := p_result ->> 'status';
    IF p_result IS NULL OR jsonb_typeof(p_result) <> 'object' OR v_status IS NULL
       OR v_status NOT IN ('read', 'needs_check', 'partly', 'unreadable', 'unjudged', 'skipped') THEN
      RAISE EXCEPTION 'doc_reading_settle: result status % is not valid', v_status
        USING ERRCODE = 'invalid_parameter_value', HINT = 'INVALID';
    END IF;
    -- Text from an enhanced copy is never trusted until a person
    -- confirms it: anything but 'unreadable' waits as needs_check.
    IF coalesce((p_result ->> 'enhanced')::boolean, false)
       AND nullif(btrim(coalesce(p_result ->> 'text', '')), '') IS NOT NULL
       AND v_status <> 'unreadable' THEN
      v_status := 'needs_check';
    END IF;
    v_fields := CASE WHEN jsonb_typeof(p_result -> 'fields') = 'object' THEN p_result -> 'fields' ELSE '{}'::jsonb END;
    v_passes := CASE WHEN jsonb_typeof(p_result -> 'passes') = 'array' THEN p_result -> 'passes' ELSE '[]'::jsonb END;
    v_missing := CASE WHEN jsonb_typeof(p_result -> 'missing_fields') = 'array'
                      THEN ARRAY(SELECT left(x, 40) FROM jsonb_array_elements_text(p_result -> 'missing_fields') x LIMIT 20)
                      ELSE '{}'::text[] END;
  END IF;

  SELECT * INTO v_row FROM public.customer_doc_readings r WHERE r.id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'doc_reading_settle: reading % not found', p_id
      USING ERRCODE = 'no_data_found', HINT = 'NOT_FOUND';
  END IF;
  IF v_row.status <> 'reading' OR v_row.claimed_at IS DISTINCT FROM p_claimed_at THEN
    RAISE EXCEPTION 'doc_reading_settle: reading % is not held by this claim', p_id
      USING ERRCODE = 'object_not_in_prerequisite_state', HINT = 'STALE_CLAIM';
  END IF;

  IF p_outcome = 'done' THEN
    UPDATE public.customer_doc_readings r
       SET status = v_status,
           engine = p_result ->> 'engine',
           enhanced = coalesce((p_result ->> 'enhanced')::boolean, false),
           -- A copy stored by an earlier run stays named (the erase finds
           -- it by path anyway).
           enhanced_path = coalesce(p_result ->> 'enhanced_path', r.enhanced_path),
           read_text = left(p_result ->> 'text', 60000),
           corrected_text = NULL,
           fields = v_fields,
           missing_fields = v_missing,
           doc_type = p_result ->> 'doc_type',
           p_doc_type = (p_result ->> 'p_doc_type')::real,
           readability = p_result ->> 'readability',
           p_readable = (p_result ->> 'p_readable')::real,
           passes = v_passes,
           last_error = CASE WHEN p_result ->> 'reason' ~ '^[a-z0-9_]{1,60}$' THEN p_result ->> 'reason' END,
           claimed_at = NULL, read_at = now(), updated_at = now(),
           confirmed_by = NULL, confirmed_at = NULL
     WHERE r.id = p_id;
    RETURN v_status;
  END IF;

  IF p_outcome = 'release' THEN
    UPDATE public.customer_doc_readings r
       SET status = 'pending', attempts = greatest(r.attempts - 1, 0), claimed_at = NULL,
           updated_at = now()
     WHERE r.id = p_id;
    RETURN 'pending';
  END IF;

  IF p_outcome = 'retry' AND v_row.attempts < 5 THEN
    UPDATE public.customer_doc_readings r
       SET status = 'pending', last_error = v_error, claimed_at = NULL, updated_at = now(),
           next_attempt_at = now() + least(power(2, v_row.attempts), 120) * interval '1 minute'
     WHERE r.id = p_id;
    RETURN 'pending';
  END IF;

  UPDATE public.customer_doc_readings r
     SET status = 'failed', last_error = v_error, claimed_at = NULL, updated_at = now()
   WHERE r.id = p_id;
  RETURN 'failed';
END;
$$;

-- ------------------------------------------------------------
-- 7. A person confirms (and may correct) the text
-- ------------------------------------------------------------
-- Agent and up, in the reading's workspace, who can see its document.
-- Only from read, needs_check or partly. p_text NULL (or the same as
-- what was read) confirms the text as read; anything else is kept as
-- corrected_text beside it. Another workspace's reading, or one the
-- caller cannot see, answers NOT_FOUND.
CREATE OR REPLACE FUNCTION public.doc_reading_confirm(p_reading uuid, p_text text DEFAULT NULL)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account uuid := public.current_account_id();
  v_row     public.customer_doc_readings%ROWTYPE;
  v_text    text := nullif(btrim(p_text), '');
BEGIN
  IF v_account IS NULL OR public.current_role_rank() < 2 THEN
    RAISE EXCEPTION 'doc_reading_confirm: only an agent or above may confirm a reading'
      USING ERRCODE = 'insufficient_privilege', HINT = 'NOT_ALLOWED';
  END IF;
  IF char_length(v_text) > 60000 THEN
    RAISE EXCEPTION 'doc_reading_confirm: the text is too long'
      USING ERRCODE = 'invalid_parameter_value', HINT = 'INVALID';
  END IF;
  SELECT * INTO v_row FROM public.customer_doc_readings r
   WHERE r.id = p_reading AND r.account_id = v_account
     FOR UPDATE;
  IF NOT FOUND OR NOT public.doc_reading_doc_visible(v_row.document_id) THEN
    RAISE EXCEPTION 'doc_reading_confirm: reading % not found', p_reading
      USING ERRCODE = 'no_data_found', HINT = 'NOT_FOUND';
  END IF;
  IF v_row.status NOT IN ('read', 'needs_check', 'partly') THEN
    RAISE EXCEPTION 'doc_reading_confirm: reading % is %', p_reading, v_row.status
      USING ERRCODE = 'object_not_in_prerequisite_state', HINT = 'STATE';
  END IF;
  UPDATE public.customer_doc_readings r
     SET status = 'confirmed',
         corrected_text = CASE WHEN v_text IS NULL OR v_text = btrim(coalesce(v_row.read_text, ''))
                               THEN NULL ELSE v_text END,
         confirmed_by = auth.uid(), confirmed_at = now(), updated_at = now()
   WHERE r.id = p_reading;
  RETURN 'confirmed';
END;
$$;

-- ------------------------------------------------------------
-- 8. Owner/admin: read a document (again)
-- ------------------------------------------------------------
-- Queues a reading for a document of the active workspace: a new one
-- (a document recorded before the switch was on) or one that finished
-- in any state but pending, reading or confirmed.
CREATE OR REPLACE FUNCTION public.doc_reading_retry(p_document uuid)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_account uuid := public.current_account_id();
  v_status  text;
BEGIN
  IF v_account IS NULL OR public.current_role_rank() < 4 THEN
    RAISE EXCEPTION 'doc_reading_retry: only an owner or admin may read a document again'
      USING ERRCODE = 'insufficient_privilege', HINT = 'NOT_ALLOWED';
  END IF;
  PERFORM 1 FROM public.customer_documents d
   WHERE d.id = p_document AND d.account_id = v_account AND d.source IS DISTINCT FROM 'case_build';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'doc_reading_retry: document % not found', p_document
      USING ERRCODE = 'no_data_found', HINT = 'NOT_FOUND';
  END IF;
  SELECT r.status INTO v_status FROM public.customer_doc_readings r
   WHERE r.document_id = p_document FOR UPDATE;
  IF v_status IN ('pending', 'reading', 'confirmed') THEN
    RAISE EXCEPTION 'doc_reading_retry: the reading is %', v_status
      USING ERRCODE = 'object_not_in_prerequisite_state', HINT = 'STATE';
  END IF;
  INSERT INTO public.customer_doc_readings AS r (account_id, document_id)
  VALUES (v_account, p_document)
  ON CONFLICT (document_id) DO UPDATE
    SET status = 'pending', attempts = 0, next_attempt_at = now(), claimed_at = NULL,
        last_error = NULL, updated_at = now();
  RETURN 'pending';
END;
$$;

-- ------------------------------------------------------------
-- 9. Storage: only the server writes or reads doc-enhanced/
-- ------------------------------------------------------------
DROP POLICY IF EXISTS "Enhanced document copies are server-written (insert)" ON storage.objects;
CREATE POLICY "Enhanced document copies are server-written (insert)"
  ON storage.objects AS RESTRICTIVE FOR INSERT TO authenticated
  WITH CHECK (NOT (bucket_id = 'chat-media'
                   AND coalesce((storage.foldername(name))[2] = 'doc-enhanced', false)));

DROP POLICY IF EXISTS "Enhanced document copies are server-written (update)" ON storage.objects;
CREATE POLICY "Enhanced document copies are server-written (update)"
  ON storage.objects AS RESTRICTIVE FOR UPDATE TO authenticated
  USING (NOT (bucket_id = 'chat-media'
              AND coalesce((storage.foldername(name))[2] = 'doc-enhanced', false)))
  WITH CHECK (NOT (bucket_id = 'chat-media'
                   AND coalesce((storage.foldername(name))[2] = 'doc-enhanced', false)));

DROP POLICY IF EXISTS "Enhanced document copies are server-written (delete)" ON storage.objects;
CREATE POLICY "Enhanced document copies are server-written (delete)"
  ON storage.objects AS RESTRICTIVE FOR DELETE TO authenticated
  USING (NOT (bucket_id = 'chat-media'
              AND coalesce((storage.foldername(name))[2] = 'doc-enhanced', false)));

DROP POLICY IF EXISTS "Enhanced document copies are server-read (select)" ON storage.objects;
CREATE POLICY "Enhanced document copies are server-read (select)"
  ON storage.objects AS RESTRICTIVE FOR SELECT TO authenticated
  USING (NOT (bucket_id = 'chat-media'
              AND coalesce((storage.foldername(name))[2] = 'doc-enhanced', false)));

-- ------------------------------------------------------------
-- 10. PDPL: export and erase through privacy_extensions
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.privacy_doc_readings_export(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'document_id', r.document_id, 'status', r.status, 'doc_type', r.doc_type,
           'read_text', r.read_text, 'corrected_text', r.corrected_text,
           'fields', r.fields, 'missing_fields', r.missing_fields, 'enhanced', r.enhanced,
           'read_at', r.read_at, 'confirmed_at', r.confirmed_at) ORDER BY r.created_at), '[]'::jsonb)
    FROM public.customer_doc_readings r
    JOIN public.customer_documents d ON d.id = r.document_id
   WHERE r.account_id = p_account AND d.account_id = p_account AND d.contact_id = p_contact
$$;

-- The readings of the documents the erase deletes (311: unfiled ones),
-- and their enhanced copies: the copy's path is fixed by the document
-- (account-<id>/doc-enhanced/<document id>.png), so it is returned for
-- every such document that has a reading, whatever enhanced_path holds
-- (a run that stored a copy may have lost its claim before saying so).
CREATE OR REPLACE FUNCTION public.privacy_doc_readings_erase(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_n   integer;
  v_obj jsonb;
BEGIN
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'bucket', 'chat-media',
           'path', 'account-' || p_account::text || '/doc-enhanced/' || d.id::text || '.png')), '[]'::jsonb)
    INTO v_obj
    FROM public.customer_doc_readings r
    JOIN public.customer_documents d ON d.id = r.document_id
   WHERE r.account_id = p_account AND d.account_id = p_account AND d.contact_id = p_contact
     AND d.case_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM public.case_document_files f WHERE f.customer_document_id = d.id);
  DELETE FROM public.customer_doc_readings r
   USING public.customer_documents d
   WHERE d.id = r.document_id
     AND r.account_id = p_account AND d.account_id = p_account AND d.contact_id = p_contact
     AND d.case_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM public.case_document_files f WHERE f.customer_document_id = d.id);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN jsonb_build_object('counts', jsonb_build_object('customer_doc_readings', v_n), 'objects', v_obj);
END;
$$;

INSERT INTO public.privacy_extensions (name, export_fn, erase_fn, added_in)
VALUES ('customer_doc_readings', 'privacy_doc_readings_export', 'privacy_doc_readings_erase', '386')
ON CONFLICT (name) DO UPDATE SET export_fn = excluded.export_fn, erase_fn = excluded.erase_fn;

-- ------------------------------------------------------------
-- 11. Grants
-- ------------------------------------------------------------
REVOKE ALL ON FUNCTION public.privacy_doc_readings_export(uuid, uuid),
  public.privacy_doc_readings_erase(uuid, uuid)
FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.doc_reading_enqueue() FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.doc_reading_claim(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc_reading_claim(integer) TO service_role;

REVOKE ALL ON FUNCTION public.doc_reading_settle(uuid, timestamptz, text, jsonb, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.doc_reading_settle(uuid, timestamptz, text, jsonb, text) TO service_role;

REVOKE ALL ON FUNCTION public.doc_reading_settings_set(boolean, boolean, boolean, smallint, smallint, timestamptz)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc_reading_settings_set(boolean, boolean, boolean, smallint, smallint, timestamptz)
  TO authenticated;

REVOKE ALL ON FUNCTION public.doc_reading_confirm(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc_reading_confirm(uuid, text) TO authenticated;

REVOKE ALL ON FUNCTION public.doc_reading_retry(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.doc_reading_retry(uuid) TO authenticated;

RESET lock_timeout;
NOTIFY pgrst, 'reload schema';
