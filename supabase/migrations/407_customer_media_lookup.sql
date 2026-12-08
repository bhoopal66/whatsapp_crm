-- ============================================================
-- 407_customer_media_lookup.sql — a customer's file opens in
-- milliseconds, for the same people as before
--
-- customer_media_visible (382) answers whether the caller can see a row
-- that names a chat-media object. Measured on production on 2026-12-08:
-- 980 ms a call on average, 1.9 s at worst, about 230 calls an hour,
-- most of them the contact pictures of the inbox list. Every picture,
-- voice note and document waited for it.
--
-- Why it was slow: 382 expected each branch to be "one index probe, then
-- the table's own SELECT policy". Under row-level security the planner
-- may not test `customer_media_key(url) = path` before the policy has
-- passed a row, because that expression is not LEAKPROOF (only a
-- superuser can mark it so, and Supabase's postgres role is not one). So
-- the indexes of 382 were walked from end to end and the policy ran on
-- every row that names any chat-media file: 5,810 messages, 2,454
-- contact pictures, and so on, for each file asked about. The policies of
-- contacts and of the group tables call a function per row, which is
-- where the second went for an agent or a team leader.
--
-- The fix keeps the decision where it was and only tells it where to
-- look:
--
--   private.customer_media_rows(path)   SECURITY DEFINER. The ids of the
--     rows that name the object, found with 382's indexes, without
--     row-level security. It decides nothing.
--   public.customer_media_visible(path) still SECURITY INVOKER. Each
--     branch is 382's own condition (the row names the object), read
--     under the CALLER's row-level security, with one condition added:
--     the row is one the lookup named. A row is found by its primary key
--     (an `=` on an id is leakproof, so the planner may probe first) and
--     the policy runs on that row alone.
--
-- So the function cannot answer yes where 382 answered no, whatever the
-- lookup returns: every branch is 382's branch AND one more condition.
-- It answers no where 382 answered yes only if the lookup misses a row,
-- and the lookup's conditions are 382's branches, word for word.
--
-- The lookup lives in the schema `private`, which the API does not
-- expose (PostgREST serves the schemas in PGRST_DB_SCHEMAS: public and
-- graphql_public), so no client can call it: asked directly it would say
-- whether a path is in use, and by which row ids, to someone who cannot
-- see those rows. NEVER add `private` to the exposed schemas. Staff reach
-- it only from inside customer_media_visible, which needs USAGE on the
-- schema and EXECUTE on the function for `authenticated`.
--
-- Apply as a role that bypasses row-level security (postgres on
-- Supabase), like 087 and 088: the lookup runs as its owner and must see
-- every row (the two group tables FORCE row-level security, so owning
-- them is not enough). Refused otherwise, before anything is created.
--
-- 382 is changed with this file: it defines customer_media_visible only
-- while this lookup does not exist, so applying 382 again later does not
-- put the slow body back.
--
-- Re-runnable. Asserted by supabase/ci/verify-chat-media-per-chat.sql.
-- ============================================================

SET lock_timeout = '5s';

-- Every refusal before the first DDL.
DO $$ BEGIN
  IF to_regprocedure('public.customer_media_key(text)') IS NULL
     OR to_regprocedure('public.customer_media_visible(text)') IS NULL
     OR to_regclass('public.messages_customer_media_key_idx') IS NULL THEN
    RAISE EXCEPTION '407: apply 382 first';
  END IF;
  IF NOT (SELECT r.rolsuper OR r.rolbypassrls
            FROM pg_catalog.pg_roles r WHERE r.rolname = current_user) THEN
    RAISE EXCEPTION '407: apply as a role that bypasses row-level security (postgres on Supabase): the lookup runs as its owner and must see every row';
  END IF;
END $$;

CREATE SCHEMA IF NOT EXISTS private;
COMMENT ON SCHEMA private IS
  'Functions that other functions call and no client may: never list this schema in the API''s exposed schemas (PGRST_DB_SCHEMAS). Migration 407.';
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon;
GRANT USAGE ON SCHEMA private TO authenticated;

-- The conditions are 382's branches, word for word: the indexed
-- expression and its partial predicate. Change one, change both.
--
-- plpgsql, here and below, because the check is a sequence with early
-- exits (a branch runs only when the lookup named a row for it), and
-- because a plpgsql statement's plan is kept for the connection: this
-- runs for every picture on a screen.
CREATE OR REPLACE FUNCTION private.customer_media_rows(
  p_path text,
  OUT message_ids uuid[],
  OUT document_ids uuid[],
  OUT group_message_ids uuid[],
  OUT submission_message_ids bigint[],
  OUT contact_ids uuid[],
  OUT template_ids uuid[],
  OUT broadcast_ids uuid[]
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  message_ids := ARRAY(
    SELECT m.id FROM public.messages m
     WHERE m.media_url LIKE '%/chat-media/%'
       AND public.customer_media_key(m.media_url) = p_path);
  document_ids := ARRAY(
    SELECT d.id FROM public.customer_documents d
     WHERE d.media_url LIKE '%/chat-media/%'
       AND public.customer_media_key(d.media_url) = p_path);
  group_message_ids := ARRAY(
    SELECT g.id FROM public.whatsapp_group_messages g
     WHERE g.media ->> 'link' LIKE '%/chat-media/%'
       AND public.customer_media_key(g.media ->> 'link') = p_path);
  submission_message_ids := ARRAY(
    SELECT s.id FROM public.submission_group_messages s
     WHERE s.media ->> 'link' LIKE '%/chat-media/%'
       AND public.customer_media_key(s.media ->> 'link') = p_path);
  contact_ids := ARRAY(
    SELECT c.id FROM public.contacts c
     WHERE c.avatar_url LIKE '%/chat-media/%'
       AND public.customer_media_key(c.avatar_url) = p_path);
  template_ids := ARRAY(
    SELECT t.id FROM public.message_templates t
     WHERE t.header_media_url LIKE '%/chat-media/%'
       AND public.customer_media_key(t.header_media_url) = p_path);
  broadcast_ids := ARRAY(
    SELECT b.id FROM public.broadcasts b
     WHERE b.header_media_url LIKE '%/chat-media/%'
       AND public.customer_media_key(b.header_media_url) = p_path);
END
$$;
COMMENT ON FUNCTION private.customer_media_rows(text) IS
  'The ids of the rows that name a chat-media object, read without row-level security. Decides nothing: customer_media_visible reads those rows again under the caller''s row-level security. Not reachable from the API (schema private). Migration 407.';

REVOKE ALL ON FUNCTION private.customer_media_rows(text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION private.customer_media_rows(text) TO authenticated;

-- Each branch: the row is one the lookup named (a primary-key probe),
-- AND it names the object, under the caller's row-level security.
--
-- Two things here are shaped by the planner, measured on a copy of
-- production; change neither without measuring again:
--   * A branch is skipped when the lookup named no row of its table. A
--     file is normally named by one row of one table, so one statement
--     runs, not seven.
--   * A branch repeats 382's key condition but NOT its partial predicate
--     (`... LIKE '%/chat-media/%'`). The predicate is implied (a URL has
--     a key only if it holds /chat-media/). With it written out, the
--     plan seen on the copy went back to 382's index and tested the
--     policy on every row before the id (the policy's conditions stood
--     ahead of `id = ANY (...)` in the filter; the submission groups
--     policy alone took 111 ms to build its sets). Without it the row
--     is found by its id: the primary key, or a unique index that
--     starts with the id.
CREATE OR REPLACE FUNCTION public.customer_media_visible(p_path text)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  r record;
BEGIN
  IF p_path IS NULL OR p_path = '' THEN
    RETURN false;
  END IF;

  -- /api/media reads "function does not exist" (42883) as "382 is not
  -- applied" and falls back to the workspace rule. Nothing in here may
  -- ever read as that. A missing lookup refuses under a code of its own,
  -- and so does anything else that raises 42883 below: a lookup dropped
  -- between the test and the call, or one whose ids are of another type
  -- than the table's ("operator does not exist" is the same code).
  BEGIN
    IF to_regprocedure('private.customer_media_rows(text)') IS NULL THEN
      RAISE EXCEPTION 'customer_media_visible: its lookup private.customer_media_rows is missing (migration 407)'
        USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;

    SELECT * INTO r FROM private.customer_media_rows(p_path);

    IF cardinality(r.message_ids) > 0 THEN
      IF EXISTS (SELECT 1 FROM public.messages m
                  WHERE m.id = ANY (r.message_ids)
                    AND public.customer_media_key(m.media_url) = p_path) THEN
        RETURN true;
      END IF;
    END IF;
    IF cardinality(r.document_ids) > 0 THEN
      IF EXISTS (SELECT 1 FROM public.customer_documents d
                  WHERE d.id = ANY (r.document_ids)
                    AND public.customer_media_key(d.media_url) = p_path) THEN
        RETURN true;
      END IF;
    END IF;
    IF cardinality(r.group_message_ids) > 0 THEN
      IF EXISTS (SELECT 1 FROM public.whatsapp_group_messages g
                  WHERE g.id = ANY (r.group_message_ids)
                    AND public.customer_media_key(g.media ->> 'link') = p_path) THEN
        RETURN true;
      END IF;
    END IF;
    IF cardinality(r.submission_message_ids) > 0 THEN
      IF EXISTS (SELECT 1 FROM public.submission_group_messages s
                  WHERE s.id = ANY (r.submission_message_ids)
                    AND public.customer_media_key(s.media ->> 'link') = p_path) THEN
        RETURN true;
      END IF;
    END IF;
    IF cardinality(r.contact_ids) > 0 THEN
      IF EXISTS (SELECT 1 FROM public.contacts c
                  WHERE c.id = ANY (r.contact_ids)
                    AND public.customer_media_key(c.avatar_url) = p_path) THEN
        RETURN true;
      END IF;
    END IF;
    IF cardinality(r.template_ids) > 0 THEN
      IF EXISTS (SELECT 1 FROM public.message_templates t
                  WHERE t.id = ANY (r.template_ids)
                    AND public.customer_media_key(t.header_media_url) = p_path) THEN
        RETURN true;
      END IF;
    END IF;
    IF cardinality(r.broadcast_ids) > 0 THEN
      IF EXISTS (SELECT 1 FROM public.broadcasts b
                  WHERE b.id = ANY (r.broadcast_ids)
                    AND public.customer_media_key(b.header_media_url) = p_path) THEN
        RETURN true;
      END IF;
    END IF;

    -- Its uploader, before any row names it (a composer preview). 283's
    -- restrictive policy leaves the storage row to its owner alone.
    RETURN EXISTS (SELECT 1 FROM storage.objects o
                    WHERE o.bucket_id = 'chat-media' AND o.name = p_path);
  EXCEPTION
    WHEN undefined_function THEN
      RAISE EXCEPTION 'customer_media_visible: its lookup private.customer_media_rows does not fit (migration 407): %', SQLERRM
        USING ERRCODE = 'object_not_in_prerequisite_state';
  END;
END
$$;
COMMENT ON FUNCTION public.customer_media_visible(text) IS
  'Whether the caller, under their own row-level security, can see a message, customer document, group message, contact picture, template or broadcast header that names this chat-media object, or uploaded it themselves. Asked by /api/media for the inbound/, staged/, groups/ and avatars/ folders. Migration 382; since 407 it reads only the rows private.customer_media_rows names.';

REVOKE ALL ON FUNCTION public.customer_media_visible(text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.customer_media_visible(text) TO authenticated;

DO $$
DECLARE
  f pg_catalog.pg_proc;
  v pg_catalog.pg_proc;
BEGIN
  IF to_regprocedure('private.customer_media_rows(text)') IS NULL THEN
    RAISE EXCEPTION '407 did not apply completely';
  END IF;
  SELECT * INTO f FROM pg_catalog.pg_proc WHERE oid = 'private.customer_media_rows(text)'::regprocedure;
  SELECT * INTO v FROM pg_catalog.pg_proc WHERE oid = 'public.customer_media_visible(text)'::regprocedure;
  IF NOT f.prosecdef
     OR v.prosecdef
     OR NOT (SELECT r.rolsuper OR r.rolbypassrls FROM pg_catalog.pg_roles r WHERE r.oid = f.proowner)
     OR has_function_privilege('anon', 'private.customer_media_rows(text)', 'EXECUTE')
     OR has_function_privilege('service_role', 'private.customer_media_rows(text)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'private.customer_media_rows(text)', 'EXECUTE')
     OR has_schema_privilege('anon', 'private', 'USAGE')
     OR NOT has_schema_privilege('authenticated', 'private', 'USAGE')
     OR has_schema_privilege('authenticated', 'private', 'CREATE')
     OR has_function_privilege('anon', 'public.customer_media_visible(text)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.customer_media_visible(text)', 'EXECUTE')
     OR pg_catalog.pg_get_functiondef(v.oid) !~ 'private\.customer_media_rows' THEN
    RAISE EXCEPTION '407 did not apply completely';
  END IF;
END $$;

RESET lock_timeout;
NOTIFY pgrst, 'reload schema';
