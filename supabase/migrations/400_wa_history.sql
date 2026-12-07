-- ============================================================
-- 400: WhatsApp history import (wa-history)
-- ============================================================
-- An owner/admin imports the full WhatsApp history of one customer's
-- number from a phone backup. The server extracts it (a sidecar) and
-- stores it here, attached to the contact, losslessly: text, captions,
-- replies, reactions, media and the exporter's own record (raw). It never
-- touches `messages` (the inbound pipeline and its idempotency boundary
-- stay as they are) and nothing here sends anything.
--
--  * wa_history_imports: one row per import run (queued -> running ->
--    done | failed). At most one queued/running import per contact (a
--    partial unique index, so two concurrent creates cannot both pass).
--  * wa_history_messages: the imported messages. account_id, contact_id
--    and import_id always come from the import row (a composite FK pins
--    them to it); (account_id, contact_id, from_me, wa_key_id) is unique
--    (a WhatsApp message's identity includes from_me), so a second import
--    of the same backup counts duplicates, never doubles.
--  * Reading: SELECT only, for the caller's ACTIVE account, staff only
--    (is_account_member(..., 'viewer'): a bank_guest never), and only a
--    contact the caller may view (can_view_contact, 072/190's
--    three-argument form, as 178's customer_documents does; not the
--    contacts policy alone, which carries 133's coordinator branch).
--  * Writing: SECURITY DEFINER RPCs, service_role only. Clients write
--    nothing; the service role reads both tables and writes only through
--    the RPCs.
--  * Storage: private buckets `wa-history-media` (a signed-in person
--    reads an object only while a wa_history_messages row they can see
--    names it in media_path or thumb_path) and `wa-history-staging` (no client policy:
--    the server issues signed upload URLs and reads with the service role).
--    wa_history_orphan_media lists media no row names any more (a deleted
--    contact's rows cascade away, its objects do not), past 24 hours, for
--    the automations cron's sweep to remove; wa_history_stale_staging
--    lists the staged backup, key file and media zip of an import that
--    has ended, for the same sweep.
--  * PDPL: both tables are exported and erased through 229's
--    privacy_extensions (privacy_wa_history_export / _erase); the erase
--    returns the media objects and the staging objects of the customer's
--    imports, and 262's privacy_objects_unreferenced is restated with
--    wa_history_messages.media_path and thumb_path in its `used` list.
--
-- Refusals: ZWH01 HINT IMPORT_RUNNING (another import of the contact is
-- queued or running), ZWH02 HINT NOT_QUEUED (start, cancel), ZWH03 HINT
-- NOT_RUNNING (messages_add, or finish 'done' of an import never
-- started), ZWH04 HINT ALREADY_FINISHED (finish), 42501 HINT NOT_ALLOWED,
-- P0002 HINT CONTACT_NOT_FOUND / IMPORT_NOT_FOUND, 22023 HINT
-- INVALID_SOURCE / INVALID_STATUS / INVALID_ROWS / INVALID_ROW.
--
-- APPLY IN ORDER, ONCE (privacy_objects_unreferenced): this file restates
-- 262's privacy_objects_unreferenced. Re-applying 262 after 400 drops
-- wa-history-media from its `used` list; re-apply 400 afterwards.
-- APPLY IN ORDER, ONCE (wa_history_import_fail_stale): 405 restates this
-- file's wa_history_import_fail_stale (a queued import ages from its last
-- upload-token touch). Re-applying 400 after 405 puts the 3-hours-since-
-- created_at rule back; re-apply 405 afterwards.
-- Otherwise re-runnable: IF NOT EXISTS, CREATE OR REPLACE, DROP POLICY IF
-- EXISTS, ON CONFLICT. Nothing to scan on existing data: every object
-- here is new. Asserted by supabase/ci/verify-wa-history.sql.
-- docs/agents/privacy.md, docs/privacy.md.
-- ============================================================

SET lock_timeout = '5s';

-- Before any change: the privacy registry (229) and 262's file filter
-- must be there, or the erase would miss these tables.
DO $$ BEGIN
  IF to_regclass('public.privacy_extensions') IS NULL
     OR to_regprocedure('public.privacy_objects_unreferenced(uuid, jsonb)') IS NULL
     OR to_regprocedure('public.privacy_media_path(text)') IS NULL THEN
    RAISE EXCEPTION '400: apply 229_desk_customer_contacts.sql and 262_privacy_fixes.sql first';
  END IF;
END $$;

-- ------------------------------------------------------------
-- 1. Tables
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.wa_history_imports (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id           uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id           uuid NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  status               text NOT NULL DEFAULT 'queued',
  source               text NOT NULL,
  error_code           text NULL,
  message_count        integer NOT NULL DEFAULT 0,
  inserted_count       integer NOT NULL DEFAULT 0,
  duplicate_count      integer NOT NULL DEFAULT 0,
  media_count          integer NOT NULL DEFAULT 0,
  media_missing_count  integer NOT NULL DEFAULT 0,
  chat_name            text NULL,
  content_sha256       text NULL,
  requested_by         uuid NOT NULL,          -- auth user id (no FK: an import outlives its requester)
  team_chat_channel_id uuid NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  started_at           timestamptz NULL,
  heartbeat_at         timestamptz NULL,     -- last sign of life of a running import (stale sweep)
  finished_at          timestamptz NULL,
  CONSTRAINT wa_history_imports_status_check
    CHECK (status IN ('queued', 'running', 'done', 'failed')),
  CONSTRAINT wa_history_imports_source_check
    CHECK (source IN ('android_crypt15', 'android_crypt14', 'android_crypt12', 'android_plain')),
  CONSTRAINT wa_history_imports_counts_check
    CHECK (message_count >= 0 AND inserted_count >= 0 AND duplicate_count >= 0
           AND media_count >= 0 AND media_missing_count >= 0),
  -- The target of wa_history_messages' composite FK.
  CONSTRAINT wa_history_imports_scope_key UNIQUE (id, account_id, contact_id)
);

-- One queued/running import per contact; the create RPC turns a
-- violation into ZWH01.
CREATE UNIQUE INDEX IF NOT EXISTS wa_history_imports_one_open
  ON public.wa_history_imports (contact_id) WHERE status IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS wa_history_imports_contact
  ON public.wa_history_imports (contact_id, created_at DESC);
CREATE INDEX IF NOT EXISTS wa_history_imports_open
  ON public.wa_history_imports (created_at) WHERE status IN ('queued', 'running');
-- heartbeat_at came after the table's first draft: a database that applied
-- that draft gets it here (a no-op otherwise).
ALTER TABLE public.wa_history_imports ADD COLUMN IF NOT EXISTS heartbeat_at timestamptz NULL;

CREATE TABLE IF NOT EXISTS public.wa_history_messages (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  import_id        uuid NOT NULL,
  account_id       uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  contact_id       uuid NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  wa_key_id        text NOT NULL,
  from_me          boolean NOT NULL,
  sent_at          timestamptz NOT NULL,
  sender           text NULL,
  kind             text NOT NULL,
  body             text NULL,                  -- never truncated
  caption          text NULL,
  media_path       text NULL,                  -- object in bucket wa-history-media
  media_mime       text NULL,
  media_size       bigint NULL,
  media_name       text NULL,
  media_sha256     text NULL,
  media_missing    boolean NOT NULL DEFAULT false,
  thumb_path       text NULL,                  -- the exporter's thumbnail, object in wa-history-media
  reply_to_key_id  text NULL,
  quoted_text      text NULL,
  reactions        jsonb NOT NULL DEFAULT '{}'::jsonb,
  raw              jsonb NOT NULL,             -- the exporter's message object, verbatim
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT wa_history_messages_kind_check
    CHECK (kind IN ('text', 'image', 'video', 'audio', 'voice', 'document', 'sticker',
                    'location', 'contact', 'system', 'deleted', 'other')),
  CONSTRAINT wa_history_messages_key_check CHECK (wa_key_id <> ''),
  CONSTRAINT wa_history_messages_unique_key UNIQUE (account_id, contact_id, from_me, wa_key_id),
  CONSTRAINT wa_history_messages_import_fkey FOREIGN KEY (import_id, account_id, contact_id)
    REFERENCES public.wa_history_imports (id, account_id, contact_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS wa_history_messages_contact_sent
  ON public.wa_history_messages (contact_id, sent_at);
CREATE INDEX IF NOT EXISTS wa_history_messages_import
  ON public.wa_history_messages (import_id);
-- The storage policy looks objects up by path.
CREATE INDEX IF NOT EXISTS wa_history_messages_media_path
  ON public.wa_history_messages (media_path) WHERE media_path IS NOT NULL;
-- thumb_path came after the table's first draft: a database that applied
-- that draft gets it here (a no-op otherwise).
ALTER TABLE public.wa_history_messages ADD COLUMN IF NOT EXISTS thumb_path text NULL;
CREATE INDEX IF NOT EXISTS wa_history_messages_thumb_path
  ON public.wa_history_messages (thumb_path) WHERE thumb_path IS NOT NULL;

-- ------------------------------------------------------------
-- 2. RLS: SELECT only, active account, staff, a contact the caller sees
-- ------------------------------------------------------------
ALTER TABLE public.wa_history_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.wa_history_imports FORCE ROW LEVEL SECURITY;
ALTER TABLE public.wa_history_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.wa_history_messages FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.wa_history_imports, public.wa_history_messages
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.wa_history_imports, public.wa_history_messages TO authenticated, service_role;

-- Set-based, as 177 (contacts) and 217 (conversations): the policies
-- below restate can_view_contact(c.account_id, c.id, c.user_id) as
-- membership in one set computed once per statement. The per-row form
-- (EXISTS over contacts calling can_view_contact) became a hashed SubPlan
-- that ran the function for every contact the caller could see: a
-- 50-message page cost about 1 s for an agent and 2 s for a team leader
-- with 5,000 contacts, and grew with the workspace. For a staff caller
-- inside their ACTIVE account, can_view_contact is exactly (177's note):
-- admin and up (rank >= 4), or the contact's owner is one of
-- contact_visibility_people(), or the contact is in
-- contact_visibility_chat_contact_ids() (190's form, with the personal-
-- number branch). The coordinator policy of contacts (133) is not part of
-- it, on purpose. The policies test rank >= 4 themselves before reaching
-- this helper (as 177's contacts_select does): for an admin the helper is
-- every contact of the workspace, and hashing that whole list in every
-- statement (each page, each media check through the Storage policy) is
-- the cost this form exists to avoid. The helper keeps its own rank
-- branch, so it stays exactly can_view_contact for any caller. If
-- can_view_contact changes, change this helper with it;
-- supabase/ci/verify-wa-history.sql compares them per person and pins the
-- policies' text.
CREATE OR REPLACE FUNCTION public.contact_visibility_contact_ids()
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
ROWS 100
SET search_path TO ''
AS $$
  SELECT c.id
    FROM public.contacts c
   WHERE c.account_id = (SELECT public.current_account_id())
     AND ((SELECT public.current_role_rank()) >= 4
          OR c.user_id IN (SELECT public.contact_visibility_people())
          OR c.id IN (SELECT public.contact_visibility_chat_contact_ids()));
$$;

COMMENT ON FUNCTION public.contact_visibility_contact_ids() IS
  'The contacts of the caller''s active account for which can_view_contact(account_id, id, user_id) is true, as one set. Set form for the wa_history_* SELECT policies; see migration 400.';

REVOKE ALL ON FUNCTION public.contact_visibility_contact_ids() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.contact_visibility_contact_ids() TO authenticated, service_role;

-- Each DROP + CREATE pair in one block (217's note): a CREATE that hit
-- the lock_timeout after its DROP had committed would leave the table
-- with no SELECT policy.
DO $swap$
BEGIN
DROP POLICY IF EXISTS wa_history_imports_select ON public.wa_history_imports;
CREATE POLICY wa_history_imports_select ON public.wa_history_imports
  FOR SELECT TO authenticated
  USING (account_id = (SELECT public.current_account_id())
         AND (SELECT public.is_account_member(public.current_account_id(), 'viewer'))
         AND ((SELECT public.current_role_rank()) >= 4
              OR contact_id IN (SELECT public.contact_visibility_contact_ids())));
END
$swap$;

DO $swap$
BEGIN
DROP POLICY IF EXISTS wa_history_messages_select ON public.wa_history_messages;
CREATE POLICY wa_history_messages_select ON public.wa_history_messages
  FOR SELECT TO authenticated
  USING (account_id = (SELECT public.current_account_id())
         AND (SELECT public.is_account_member(public.current_account_id(), 'viewer'))
         AND ((SELECT public.current_role_rank()) >= 4
              OR contact_id IN (SELECT public.contact_visibility_contact_ids())));
END
$swap$;

-- ------------------------------------------------------------
-- 3. Write RPCs (service_role only)
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.wa_history_import_create(p_account uuid, p_contact uuid, p_user uuid, p_source text)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_source IS NULL OR p_source NOT IN ('android_crypt15', 'android_crypt14', 'android_crypt12', 'android_plain') THEN
    RAISE EXCEPTION 'wa_history_import_create: unknown source' USING ERRCODE = '22023', HINT = 'INVALID_SOURCE';
  END IF;
  -- Defence in depth (the route checks too): an owner/admin of THIS
  -- account, not deactivated.
  IF NOT EXISTS (SELECT 1 FROM public.profiles p
                  WHERE p.user_id = p_user AND p.account_id = p_account
                    AND p.account_role IN ('owner', 'admin') AND p.deactivated_at IS NULL) THEN
    RAISE EXCEPTION 'wa_history_import_create: not an owner or admin of the account'
      USING ERRCODE = '42501', HINT = 'NOT_ALLOWED';
  END IF;
  -- The contact must be the account's; locking it serialises creates.
  PERFORM 1 FROM public.contacts c WHERE c.id = p_contact AND c.account_id = p_account FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'wa_history_import_create: contact not in account'
      USING ERRCODE = 'P0002', HINT = 'CONTACT_NOT_FOUND';
  END IF;
  BEGIN
    INSERT INTO public.wa_history_imports (account_id, contact_id, source, requested_by)
    VALUES (p_account, p_contact, p_source, p_user)
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'wa_history_import_create: another import of this contact is queued or running'
      USING ERRCODE = 'ZWH01', HINT = 'IMPORT_RUNNING';
  END;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.wa_history_import_start(p_import uuid)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.wa_history_imports i
     SET status = 'running', started_at = now(), heartbeat_at = now()
   WHERE i.id = p_import AND i.status = 'queued';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'wa_history_import_start: import is not queued'
      USING ERRCODE = 'ZWH02', HINT = 'NOT_QUEUED';
  END IF;
END;
$$;

-- p_rows: a JSON array of message objects. Keys account_id, contact_id,
-- import_id and id are ignored: the scope is the import row's. A batch
-- with any row lacking wa_key_id / from_me / sent_at / kind / raw is
-- refused whole (22023 INVALID_ROW, DETAIL the 0-based index). sent_at is
-- an ISO timestamp or epoch seconds. Every value cast below is checked
-- first, so a malformed one is that refusal, never a raw cast error that
-- names no row: from_me (and media_missing, when given) a JSON boolean,
-- as parse.ts sends; media_size, when given, a whole JSON number from 0 to
-- bigint's maximum; sent_at a finite timestamp; wa_key_id at most 200
-- characters (a WhatsApp key id is a few dozen; a longer one could pass
-- the btree entry limit, about 2.7 kB, of the unique key's index and fail
-- the insert). media_path and thumb_path must sit
-- under the contact's own folder, so a row can never point the storage policy at
-- another customer's object.
CREATE OR REPLACE FUNCTION public.wa_history_messages_add(p_import uuid, p_rows jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  imp      public.wa_history_imports%ROWTYPE;
  v_prefix text;
  r        jsonb;
  i        integer := 0;
  v_total  integer;
  v_ins    integer := 0;
  v_n      integer;
  v_sent   timestamptz;
  v_media  text;
  v_thumb  text;
  v_react  jsonb;
  v_size   numeric;
BEGIN
  SELECT * INTO imp FROM public.wa_history_imports x WHERE x.id = p_import FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'wa_history_messages_add: no such import' USING ERRCODE = 'P0002', HINT = 'IMPORT_NOT_FOUND';
  END IF;
  IF imp.status <> 'running' THEN
    RAISE EXCEPTION 'wa_history_messages_add: import is not running' USING ERRCODE = 'ZWH03', HINT = 'NOT_RUNNING';
  END IF;
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' THEN
    RAISE EXCEPTION 'wa_history_messages_add: rows must be a JSON array' USING ERRCODE = '22023', HINT = 'INVALID_ROWS';
  END IF;
  v_total := jsonb_array_length(p_rows);
  v_prefix := 'account-' || imp.account_id::text || '/wa-history/' || imp.contact_id::text || '/';

  FOR r IN SELECT e FROM jsonb_array_elements(p_rows) AS t(e) LOOP
    IF jsonb_typeof(r) <> 'object'
       OR coalesce(jsonb_typeof(r -> 'wa_key_id'), '') NOT IN ('string', 'number')
       OR coalesce(r ->> 'wa_key_id', '') = ''
       OR char_length(r ->> 'wa_key_id') > 200
       OR coalesce(jsonb_typeof(r -> 'from_me'), '') <> 'boolean'
       OR coalesce(jsonb_typeof(r -> 'media_missing'), 'null') NOT IN ('null', 'boolean')
       OR coalesce(jsonb_typeof(r -> 'media_size'), 'null') NOT IN ('null', 'number')
       OR coalesce(jsonb_typeof(r -> 'sent_at'), '') NOT IN ('string', 'number')
       OR coalesce(r ->> 'kind', '') NOT IN ('text', 'image', 'video', 'audio', 'voice', 'document', 'sticker',
                                            'location', 'contact', 'system', 'deleted', 'other')
       OR coalesce(jsonb_typeof(r -> 'raw'), 'null') = 'null' THEN
      RAISE EXCEPTION 'wa_history_messages_add: row % lacks or mistypes wa_key_id, from_me, sent_at, kind or raw', i
        USING ERRCODE = '22023', HINT = 'INVALID_ROW', DETAIL = i::text;
    END IF;
    -- Separate statements, not one OR: the numeric cast runs only on a
    -- JSON number, whatever order the planner picks.
    v_size := NULL;
    IF jsonb_typeof(r -> 'media_size') = 'number' THEN
      v_size := (r -> 'media_size')::numeric;
      IF v_size < 0 OR v_size <> trunc(v_size) OR v_size > 9223372036854775807 THEN
        RAISE EXCEPTION 'wa_history_messages_add: row % media_size is not a whole number from 0 to 2^63-1', i
          USING ERRCODE = '22023', HINT = 'INVALID_ROW', DETAIL = i::text;
      END IF;
    END IF;
    -- A string the timestamp input rejects, or epoch seconds to_timestamp
    -- cannot hold, is this row's refusal (data_exception: 22007, 22008,
    -- 22P02 …); 'infinity' parses but is no time a message was sent.
    BEGIN
      v_sent := CASE jsonb_typeof(r -> 'sent_at')
                  WHEN 'number' THEN to_timestamp((r ->> 'sent_at')::double precision)
                  ELSE (r ->> 'sent_at')::timestamptz END;
    EXCEPTION WHEN data_exception THEN
      v_sent := NULL;
    END;
    IF v_sent IS NULL OR NOT isfinite(v_sent) THEN
      RAISE EXCEPTION 'wa_history_messages_add: row % sent_at is not a timestamp', i
        USING ERRCODE = '22023', HINT = 'INVALID_ROW', DETAIL = i::text;
    END IF;
    v_media := nullif(r ->> 'media_path', '');
    IF v_media IS NOT NULL AND (NOT starts_with(v_media, v_prefix) OR v_media ~ '(^|/)[.]{0,2}(/|$)'
                                OR position('/' IN substr(v_media, length(v_prefix) + 1)) > 0) THEN
      RAISE EXCEPTION 'wa_history_messages_add: row % media_path is outside the contact''s folder', i
        USING ERRCODE = '22023', HINT = 'INVALID_ROW', DETAIL = i::text;
    END IF;
    v_thumb := nullif(r ->> 'thumb_path', '');
    IF v_thumb IS NOT NULL AND (NOT starts_with(v_thumb, v_prefix) OR v_thumb ~ '(^|/)[.]{0,2}(/|$)'
                                OR position('/' IN substr(v_thumb, length(v_prefix) + 1)) > 0) THEN
      RAISE EXCEPTION 'wa_history_messages_add: row % thumb_path is outside the contact''s folder', i
        USING ERRCODE = '22023', HINT = 'INVALID_ROW', DETAIL = i::text;
    END IF;
    v_react := CASE WHEN jsonb_typeof(r -> 'reactions') = 'object' THEN r -> 'reactions' ELSE '{}'::jsonb END;

    INSERT INTO public.wa_history_messages (
      import_id, account_id, contact_id, wa_key_id, from_me, sent_at, sender, kind, body, caption,
      media_path, media_mime, media_size, media_name, media_sha256, media_missing, thumb_path,
      reply_to_key_id, quoted_text, reactions, raw)
    VALUES (
      imp.id, imp.account_id, imp.contact_id, r ->> 'wa_key_id', (r ->> 'from_me')::boolean, v_sent,
      r ->> 'sender', r ->> 'kind', r ->> 'body', r ->> 'caption',
      v_media, r ->> 'media_mime', v_size::bigint, r ->> 'media_name', r ->> 'media_sha256',
      coalesce((r ->> 'media_missing')::boolean, false), v_thumb,
      r ->> 'reply_to_key_id', r ->> 'quoted_text', v_react, r -> 'raw')
    ON CONFLICT (account_id, contact_id, from_me, wa_key_id) DO NOTHING;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_ins := v_ins + v_n;
    i := i + 1;
  END LOOP;

  UPDATE public.wa_history_imports x
     SET inserted_count = x.inserted_count + v_ins,
         duplicate_count = x.duplicate_count + (v_total - v_ins),
         heartbeat_at = now()
   WHERE x.id = imp.id;
  RETURN jsonb_build_object('inserted', v_ins, 'duplicate', v_total - v_ins);
END;
$$;

-- p_counts: any of message_count, inserted_count, duplicate_count,
-- media_count, media_missing_count (non-negative integers) and chat_name;
-- a key left out keeps the stored value (messages_add keeps inserted /
-- duplicate up to date). error_code is set only for 'failed'.
CREATE OR REPLACE FUNCTION public.wa_history_import_finish(p_import uuid, p_status text, p_error text,
  p_counts jsonb, p_sha256 text)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  imp public.wa_history_imports%ROWTYPE;
  c   jsonb := CASE WHEN jsonb_typeof(p_counts) = 'object' THEN p_counts ELSE '{}'::jsonb END;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('done', 'failed') THEN
    RAISE EXCEPTION 'wa_history_import_finish: status must be done or failed'
      USING ERRCODE = '22023', HINT = 'INVALID_STATUS';
  END IF;
  SELECT * INTO imp FROM public.wa_history_imports x WHERE x.id = p_import FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'wa_history_import_finish: no such import' USING ERRCODE = 'P0002', HINT = 'IMPORT_NOT_FOUND';
  END IF;
  IF imp.status IN ('done', 'failed') THEN
    RAISE EXCEPTION 'wa_history_import_finish: import already finished'
      USING ERRCODE = 'ZWH04', HINT = 'ALREADY_FINISHED';
  END IF;
  IF p_status = 'done' AND imp.status <> 'running' THEN
    RAISE EXCEPTION 'wa_history_import_finish: import is not running' USING ERRCODE = 'ZWH03', HINT = 'NOT_RUNNING';
  END IF;
  UPDATE public.wa_history_imports x
     SET status = p_status,
         error_code = CASE WHEN p_status = 'failed' THEN coalesce(nullif(p_error, ''), 'failed') END,
         message_count = coalesce((c ->> 'message_count')::integer, x.message_count),
         inserted_count = coalesce((c ->> 'inserted_count')::integer, x.inserted_count),
         duplicate_count = coalesce((c ->> 'duplicate_count')::integer, x.duplicate_count),
         media_count = coalesce((c ->> 'media_count')::integer, x.media_count),
         media_missing_count = coalesce((c ->> 'media_missing_count')::integer, x.media_missing_count),
         chat_name = coalesce(c ->> 'chat_name', x.chat_name),
         content_sha256 = coalesce(nullif(p_sha256, ''), x.content_sha256),
         finished_at = now()
   WHERE x.id = imp.id;
END;
$$;

-- Ends an import that is still QUEUED (failed, error_code p_error, else
-- 'cancelled'); anything else is refused ZWH02 NOT_QUEUED, as start
-- refuses. The cancel route and the start route's refusals use it, never
-- wa_history_import_finish (which also fails a RUNNING import, for the
-- run itself): a cancel that races /start must not end a run under way.
-- One UPDATE decides, so the check and the write cannot be split.
CREATE OR REPLACE FUNCTION public.wa_history_import_cancel(p_import uuid, p_error text)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.wa_history_imports i
     SET status = 'failed', error_code = coalesce(nullif(p_error, ''), 'cancelled'), finished_at = now()
   WHERE i.id = p_import AND i.status = 'queued';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'wa_history_import_cancel: import is not queued'
      USING ERRCODE = 'ZWH02', HINT = 'NOT_QUEUED';
  END IF;
END;
$$;

-- The app calls this every 60 seconds while a run is alive (start and
-- every messages_add batch stamp heartbeat_at too), so the stale sweep can
-- tell a run cut off by an app restart from a long one. Only a running
-- import's heartbeat moves, and the answer says so: true when the import
-- is running (heartbeat_at moved), false for any other import or an
-- unknown id, never an error. The app stops a run whose heartbeat answers
-- false (the import was failed meanwhile, by the stale sweep or an erase).
CREATE OR REPLACE FUNCTION public.wa_history_import_heartbeat(p_import uuid)
RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH beat AS (
    UPDATE public.wa_history_imports i
       SET heartbeat_at = now()
     WHERE i.id = p_import AND i.status = 'running'
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM beat);
$$;

-- An import has lost its worker (failed, error_code 'stale'; returns how
-- many) when it is queued for more than 3 hours (by created_at), or
-- running with no sign of life for 10 minutes (heartbeat_at, else
-- started_at: a long queue must not cut a fresh run short), or running for
-- more than 6 hours in all (a hard ceiling: a run whose heartbeat timer
-- still beats while its work is hung must not live for ever).
CREATE OR REPLACE FUNCTION public.wa_history_import_fail_stale()
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_n integer;
BEGIN
  UPDATE public.wa_history_imports x
     SET status = 'failed', error_code = 'stale', finished_at = now()
   WHERE (x.status = 'queued' AND x.created_at < now() - interval '3 hours')
      OR (x.status = 'running'
          AND (coalesce(x.heartbeat_at, x.started_at, x.created_at) < now() - interval '10 minutes'
               OR coalesce(x.started_at, x.created_at) < now() - interval '6 hours'));
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

-- The sweep (src/lib/wa-history/housekeeping.ts, from the automations
-- cron): wa-history-media objects no history row names, past a 24-hour
-- grace, oldest first, at most p_limit (capped at 1000). A deleted
-- contact's rows cascade away and leave its media behind; an import that
-- died between upload and insert does too. The grace is because an
-- import uploads its media BEFORE inserting the rows that name it.
-- Nothing under the folder of a contact with a queued or running import
-- is listed (account-<id>/wa-history/<contact id>/, the prefix
-- messages_add pins every path to): a re-import uploads with upsert off
-- and counts "already exists" as done, which leaves an object's
-- updated_at old, so an object it is about to name again would look like
-- an orphan past the grace until its rows are in.
-- Otherwise the same rule as section 6's `used` entries for this bucket:
-- a row naming the exact path (media_path or thumb_path) keeps the object
-- (messages_add pins a path to its own account's folder, so the account
-- filter there changes nothing). The open-import guard is the sweep's
-- alone: the erase removes the contact's imports with its rows.
-- The caller removes the objects through the storage API: deleting the
-- storage.objects row alone would leave the bytes. Mirrors 093's
-- pbx_orphan_recordings.
CREATE OR REPLACE FUNCTION public.wa_history_orphan_media(p_limit integer)
RETURNS SETOF text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT o.name
    FROM storage.objects o
   WHERE o.bucket_id = 'wa-history-media'
     AND GREATEST(o.created_at, o.updated_at) < now() - interval '24 hours'
     AND NOT EXISTS (SELECT 1 FROM public.wa_history_messages w
                      WHERE w.media_path = o.name OR w.thumb_path = o.name)
     AND NOT EXISTS (
           SELECT 1 FROM public.wa_history_imports i
            WHERE i.status IN ('queued', 'running')
              AND starts_with(o.name, 'account-' || i.account_id::text || '/wa-history/' || i.contact_id::text || '/'))
   ORDER BY o.created_at, o.name
   LIMIT GREATEST(LEAST(p_limit, 1000), 0)
$$;

-- The staging sweep (the same caller, after wa_history_import_fail_stale):
-- wa-history-staging objects of an import that is no longer queued or
-- running (done, failed, failed as stale, erased) or of no import at all,
-- past a 1-hour grace for an upload still under way. Staging holds the
-- whole phone backup, its key file and the media zip, which carry every
-- chat on the phone, not just this customer's: nothing may keep them
-- after their import ends. Paths are account-<id>/staging/<import id>/
-- <part> (section 5's erase builds the same names). The caller removes
-- the objects through the storage API.
CREATE OR REPLACE FUNCTION public.wa_history_stale_staging(p_limit integer)
RETURNS SETOF text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT o.name
    FROM storage.objects o
   WHERE o.bucket_id = 'wa-history-staging'
     AND GREATEST(o.created_at, o.updated_at) < now() - interval '1 hour'
     AND NOT EXISTS (
           SELECT 1 FROM public.wa_history_imports i
            WHERE i.status IN ('queued', 'running')
              AND starts_with(o.name, 'account-' || i.account_id::text || '/staging/' || i.id::text || '/'))
   ORDER BY o.created_at, o.name
   LIMIT GREATEST(LEAST(p_limit, 1000), 0)
$$;

REVOKE ALL ON FUNCTION public.wa_history_import_create(uuid, uuid, uuid, text),
  public.wa_history_import_start(uuid),
  public.wa_history_messages_add(uuid, jsonb),
  public.wa_history_import_finish(uuid, text, text, jsonb, text),
  public.wa_history_import_cancel(uuid, text),
  public.wa_history_import_heartbeat(uuid),
  public.wa_history_import_fail_stale(),
  public.wa_history_orphan_media(integer),
  public.wa_history_stale_staging(integer)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.wa_history_import_create(uuid, uuid, uuid, text),
  public.wa_history_import_start(uuid),
  public.wa_history_messages_add(uuid, jsonb),
  public.wa_history_import_finish(uuid, text, text, jsonb, text),
  public.wa_history_import_cancel(uuid, text),
  public.wa_history_import_heartbeat(uuid),
  public.wa_history_import_fail_stale(),
  public.wa_history_orphan_media(integer),
  public.wa_history_stale_staging(integer)
TO service_role;

-- ------------------------------------------------------------
-- 4. Storage: two private buckets
-- ------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public)
VALUES ('wa-history-media', 'wa-history-media', false),
       ('wa-history-staging', 'wa-history-staging', false)
ON CONFLICT (id) DO UPDATE SET public = false;

-- An object of wa-history-media is readable exactly while a history row
-- the caller can see (the subquery runs under wa_history_messages_select)
-- names it in media_path or thumb_path. No INSERT/UPDATE/DELETE policy: the server writes with the
-- service role. wa-history-staging has no client policy at all.
DO $swap$
BEGIN
DROP POLICY IF EXISTS "WhatsApp history media follows its message (select)" ON storage.objects;
CREATE POLICY "WhatsApp history media follows its message (select)"
  ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'wa-history-media'
         AND EXISTS (SELECT 1 FROM public.wa_history_messages w
                      WHERE w.media_path = objects.name OR w.thumb_path = objects.name));
END
$swap$;

-- ------------------------------------------------------------
-- 5. PDPL: export and erase through privacy_extensions
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.privacy_wa_history_export(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'imports', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                  'id', i.id, 'status', i.status, 'source', i.source, 'error_code', i.error_code,
                  'message_count', i.message_count, 'inserted_count', i.inserted_count,
                  'duplicate_count', i.duplicate_count, 'media_count', i.media_count,
                  'media_missing_count', i.media_missing_count, 'chat_name', i.chat_name,
                  'content_sha256', i.content_sha256, 'created_at', i.created_at,
                  'started_at', i.started_at, 'finished_at', i.finished_at) ORDER BY i.created_at), '[]'::jsonb)
                  FROM public.wa_history_imports i
                 WHERE i.account_id = p_account AND i.contact_id = p_contact),
    'messages', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                  'import_id', m.import_id, 'wa_key_id', m.wa_key_id, 'from_me', m.from_me,
                  'sent_at', m.sent_at, 'sender', m.sender, 'kind', m.kind, 'body', m.body,
                  'caption', m.caption, 'media_path', m.media_path, 'media_mime', m.media_mime,
                  'media_size', m.media_size, 'media_name', m.media_name, 'media_sha256', m.media_sha256,
                  'media_missing', m.media_missing, 'thumb_path', m.thumb_path,
                  'reply_to_key_id', m.reply_to_key_id,
                  'quoted_text', m.quoted_text, 'reactions', m.reactions, 'raw', m.raw)
                  ORDER BY m.sent_at, m.wa_key_id), '[]'::jsonb)
                  FROM public.wa_history_messages m
                 WHERE m.account_id = p_account AND m.contact_id = p_contact))
$$;

-- The customer's media objects and the staging objects of their imports
-- (fixed names, account-<id>/staging/<import id>/<part>; a missing one is
-- harmless), collected before the rows go. 262's
-- privacy_objects_unreferenced (restated below) then keeps any object a
-- remaining row still names.
CREATE OR REPLACE FUNCTION public.privacy_wa_history_erase(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_obj jsonb;
  v_m   integer;
  v_i   integer;
BEGIN
  SELECT coalesce(jsonb_agg(o), '[]'::jsonb) INTO v_obj FROM (
    SELECT DISTINCT jsonb_build_object('bucket', 'wa-history-media', 'path', x.path) AS o
      FROM public.wa_history_messages m
     CROSS JOIN LATERAL (VALUES (m.media_path), (m.thumb_path)) AS x(path)
     WHERE m.account_id = p_account AND m.contact_id = p_contact AND x.path IS NOT NULL
    UNION ALL
    SELECT jsonb_build_object('bucket', 'wa-history-staging',
             'path', 'account-' || p_account::text || '/staging/' || i.id::text || '/' || p.part)
      FROM public.wa_history_imports i
     CROSS JOIN (VALUES ('backup'), ('key_file'), ('wa_db'), ('media')) AS p(part)
     WHERE i.account_id = p_account AND i.contact_id = p_contact) s;
  DELETE FROM public.wa_history_messages m WHERE m.account_id = p_account AND m.contact_id = p_contact;
  GET DIAGNOSTICS v_m = ROW_COUNT;
  DELETE FROM public.wa_history_imports i WHERE i.account_id = p_account AND i.contact_id = p_contact;
  GET DIAGNOSTICS v_i = ROW_COUNT;
  RETURN jsonb_build_object('counts', jsonb_build_object('wa_history_messages', v_m, 'wa_history_imports', v_i),
                            'objects', v_obj);
END;
$$;

REVOKE ALL ON FUNCTION public.privacy_wa_history_export(uuid, uuid),
  public.privacy_wa_history_erase(uuid, uuid)
FROM PUBLIC, anon, authenticated, service_role;

INSERT INTO public.privacy_extensions (name, export_fn, erase_fn, added_in)
VALUES ('wa_history', 'privacy_wa_history_export', 'privacy_wa_history_erase', '400')
ON CONFLICT (name) DO UPDATE SET export_fn = excluded.export_fn, erase_fn = excluded.erase_fn;

-- ------------------------------------------------------------
-- 6. 262's privacy_objects_unreferenced, restated: wa_history_messages.
--    media_path and thumb_path join `used` (bucket wa-history-media). The
--    rest is 262's body unchanged. Apply in order, once (see the header).
--    Keep the wa-history-media entries and wa_history_orphan_media
--    (section 3) the same rule: an exact media_path or thumb_path match
--    keeps an object.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.privacy_objects_unreferenced(p_account uuid, p_objects jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
SET enable_nestloop = off
AS $$
DECLARE
  v_token text := 'account-' || p_account::text || '/[^"?#\\[:space:]]+';
  v_like  text := '%account-' || p_account::text || '/%';
  v_out   jsonb;
BEGIN
  IF p_objects IS NULL OR jsonb_typeof(p_objects) <> 'array' OR p_objects = '[]'::jsonb THEN
    RETURN '[]'::jsonb;
  END IF;
  WITH cand AS MATERIALIZED (
    SELECT DISTINCT x.bucket, x.path
      FROM (SELECT e ->> 'bucket' AS bucket, coalesce(e ->> 'path', public.privacy_media_path(e ->> 'url')) AS path
              FROM jsonb_array_elements(p_objects) AS t(e)) x
     WHERE x.bucket IS NOT NULL
       AND (starts_with(x.path, 'account-' || p_account::text || '/')
            OR (x.bucket <> 'chat-media' AND starts_with(x.path, p_account::text || '/'))
            -- case-files paths carry no account (cases/<case id>/…,
            -- intake/<item id>/…). Only service-role RPCs write them; the
            -- owner, if it still exists, must not be another workspace's.
            OR (x.bucket = 'case-files' AND x.path ~ '^(cases|intake)/[0-9a-f-]{36}/[^/]+$'
                AND NOT EXISTS (SELECT 1 FROM public.cases k
                                 WHERE k.id::text = split_part(x.path, '/', 2) AND k.account_id <> p_account)
                AND NOT EXISTS (SELECT 1 FROM public.intake_items i
                                 WHERE i.id::text = split_part(x.path, '/', 2) AND i.account_id <> p_account)))
       AND x.path !~ '(^|/)[.]{0,2}(/|$)'),
  texts AS (  -- free-form columns that may quote a path or a URL
    SELECT g.media::text AS t FROM public.group_messages g WHERE g.media IS NOT NULL
    UNION ALL SELECT g.media::text FROM public.whatsapp_group_messages g WHERE g.media IS NOT NULL
    UNION ALL SELECT g.media::text FROM public.submission_group_messages g WHERE g.media IS NOT NULL
    UNION ALL SELECT n.config::text FROM public.flow_nodes n
    UNION ALL SELECT s.step_config::text FROM public.automation_steps s
    UNION ALL SELECT d.state::text FROM public.broadcast_drafts d),
  urls AS (
    SELECT m.media_url AS u FROM public.messages m WHERE m.media_url IS NOT NULL
    UNION ALL SELECT d.media_url FROM public.customer_documents d WHERE d.media_url IS NOT NULL
    UNION ALL SELECT n.media_url FROM public.voice_note_entries n WHERE n.media_url IS NOT NULL
    UNION ALL SELECT t.header_media_url FROM public.message_templates t WHERE t.header_media_url IS NOT NULL
    UNION ALL SELECT b.header_media_url FROM public.broadcasts b WHERE b.header_media_url IS NOT NULL),
  used AS (
    SELECT 'chat-media'::text AS bucket, public.privacy_media_path(u.u) AS path FROM urls u WHERE u.u LIKE v_like
    UNION ALL SELECT 'chat-media', n.storage_path FROM public.voice_note_entries n
    UNION ALL SELECT 'chat-media', r.m[1] FROM texts x
              CROSS JOIN LATERAL regexp_matches(x.t, '(' || v_token || ')', 'g') AS r(m) WHERE x.t LIKE v_like
    UNION ALL SELECT 'call-recordings', c.storage_path FROM public.call_recordings c
    UNION ALL SELECT 'deal-files', f.storage_path FROM public.deal_files f
    UNION ALL SELECT d.storage_bucket, d.storage_path FROM public.customer_documents d WHERE d.storage_path IS NOT NULL
    UNION ALL SELECT 'case-files', i.storage_path FROM public.intake_items i
    UNION ALL SELECT 'wa-history-media', w.media_path FROM public.wa_history_messages w
              WHERE w.media_path IS NOT NULL AND w.account_id = p_account
    UNION ALL SELECT 'wa-history-media', w.thumb_path FROM public.wa_history_messages w
              WHERE w.thumb_path IS NOT NULL AND w.account_id = p_account)
  SELECT jsonb_agg(jsonb_build_object('bucket', c.bucket, 'path', c.path) ORDER BY c.bucket, c.path) INTO v_out
    FROM cand c
   WHERE NOT EXISTS (SELECT 1 FROM used u WHERE u.bucket = c.bucket AND u.path = c.path);
  RETURN coalesce(v_out, '[]'::jsonb);
END;
$$;

-- 262's grant state for it, restated with the body: an internal helper of
-- the SECURITY DEFINER privacy functions, executable by no client role.
REVOKE ALL ON FUNCTION public.privacy_objects_unreferenced(uuid, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

RESET lock_timeout;
NOTIFY pgrst, 'reload schema';
