-- ============================================================
-- 382_chat_media_per_chat.sql — a customer's attachment opens for the
-- people who can see where it was sent
--
-- /api/media/chat-media/… admitted any staff member of the workspace the
-- path names (341 made the bucket private; the route checked the folder,
-- not the chat). Customer files (passports, trade licences, statements)
-- live in four folders of account-<id>/:
--
--   inbound/   what a customer or a group member sent (mirrored, 039)
--   staged/    what staff attached in the inbox composer (155)
--   groups/    what staff attached in a group composer (210)
--   avatars/   a contact's WhatsApp picture
--
-- (386 adds doc-enhanced/, a sharper copy of a customer's document: no
-- row names it here, so it opens only with the reading route's pass.)
--
-- customer_media_visible(path) answers, under the CALLER's row-level
-- security (SECURITY INVOKER), whether they can see at least one row that
-- uses the object: a message, a customer document, a WhatsApp or
-- submission group message, a contact's picture, a template or broadcast
-- header, or the object itself as its uploader (283 leaves an object's
-- storage row to whoever uploaded it). The route asks it for those four
-- folders; the rest (template and broadcast headers, the voice library)
-- are staff content and stay open to the workspace's staff.
--
-- Screens that decide access their own way (the case desk tray, case file
-- downloads) hand out a short-lived signed pass instead
-- (src/lib/media/media-grant.ts); this function is not asked then.
--
-- customer_media_key(url) is the object path a stored URL names, compared on
-- the path only (the origin changes with the tunnel; a contact picture
-- carries ?v=). The indexes are on that expression, partial on rows that
-- name chat-media at all. messages' is built CONCURRENTLY so the inbox
-- keeps writing while it builds: apply with psql -f in autocommit (no -1).
-- If that build is interrupted it leaves an INVALID index that IF NOT
-- EXISTS then skips; the check at the end refuses it: DROP INDEX
-- CONCURRENTLY IF EXISTS public.messages_customer_media_key_idx (never a
-- plain DROP, which locks messages) and apply again.
--
-- Re-runnable. Asserted by supabase/ci/verify-chat-media-per-chat.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF to_regclass('public.customer_documents') IS NULL
     OR to_regclass('public.whatsapp_group_messages') IS NULL
     OR to_regclass('public.submission_group_messages') IS NULL THEN
    RAISE EXCEPTION '382: apply 115, 114 and 178 first';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.customer_media_key(p_url text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT pg_catalog.substring(p_url, '/storage/v1/object/public/chat-media/([^?#]+)')
$$;
COMMENT ON FUNCTION public.customer_media_key(text) IS
  'The chat-media object path a stored public-style URL names (the path after /chat-media/, without query or fragment), else NULL. Migration 382.';

-- No lock timeout for this one statement: CONCURRENTLY waits out every
-- transaction older than it, and a 5 s timeout cancels that wait, leaving
-- an INVALID index behind. '5s' again after it, not RESET (RESET returns
-- to the session default, which a PGOPTIONS of 5 s would make the same).
SET lock_timeout = 0;
CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_customer_media_key_idx
  ON public.messages (public.customer_media_key(media_url))
  WHERE media_url LIKE '%/chat-media/%';
SET lock_timeout = '5s';
CREATE INDEX IF NOT EXISTS customer_documents_customer_media_key_idx
  ON public.customer_documents (public.customer_media_key(media_url))
  WHERE media_url LIKE '%/chat-media/%';
CREATE INDEX IF NOT EXISTS whatsapp_group_messages_customer_media_key_idx
  ON public.whatsapp_group_messages (public.customer_media_key(media ->> 'link'))
  WHERE media ->> 'link' LIKE '%/chat-media/%';
CREATE INDEX IF NOT EXISTS submission_group_messages_customer_media_key_idx
  ON public.submission_group_messages (public.customer_media_key(media ->> 'link'))
  WHERE media ->> 'link' LIKE '%/chat-media/%';
CREATE INDEX IF NOT EXISTS contacts_customer_media_key_idx
  ON public.contacts (public.customer_media_key(avatar_url))
  WHERE avatar_url LIKE '%/chat-media/%';

-- Each branch is the indexed expression and its partial predicate, then
-- the table's own SELECT policy for the caller. It was meant to be one
-- index probe a branch and is not: under row-level security the planner
-- may not compare the key before the policy has passed the row
-- (customer_media_key is not LEAKPROOF), so the index is walked whole
-- and the policy runs on every row that names any chat-media file
-- (980 ms a call on production, 2026-12-08). 407 replaces this body
-- with one that reads only the rows its lookup names.
--
-- So this body is defined only while 407's lookup does not exist:
-- applying this file again after 407 must not put the slow body back.
DO $do$ BEGIN
  IF to_regprocedure('private.customer_media_rows(text)') IS NULL THEN
    -- The statement is kept at its own indentation on purpose: the text
    -- between the $body$ marks is the function's stored source, and it
    -- stays byte for byte what 382 has always created.
    EXECUTE $fn$
CREATE OR REPLACE FUNCTION public.customer_media_visible(p_path text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $body$
  SELECT p_path IS NOT NULL AND p_path <> '' AND (
       EXISTS (SELECT 1 FROM public.messages m
                WHERE m.media_url LIKE '%/chat-media/%'
                  AND public.customer_media_key(m.media_url) = p_path)
    OR EXISTS (SELECT 1 FROM public.customer_documents d
                WHERE d.media_url LIKE '%/chat-media/%'
                  AND public.customer_media_key(d.media_url) = p_path)
    OR EXISTS (SELECT 1 FROM public.whatsapp_group_messages g
                WHERE g.media ->> 'link' LIKE '%/chat-media/%'
                  AND public.customer_media_key(g.media ->> 'link') = p_path)
    OR EXISTS (SELECT 1 FROM public.submission_group_messages s
                WHERE s.media ->> 'link' LIKE '%/chat-media/%'
                  AND public.customer_media_key(s.media ->> 'link') = p_path)
    OR EXISTS (SELECT 1 FROM public.contacts c
                WHERE c.avatar_url LIKE '%/chat-media/%'
                  AND public.customer_media_key(c.avatar_url) = p_path)
    OR EXISTS (SELECT 1 FROM public.message_templates t
                WHERE t.header_media_url LIKE '%/chat-media/%'
                  AND public.customer_media_key(t.header_media_url) = p_path)
    OR EXISTS (SELECT 1 FROM public.broadcasts b
                WHERE b.header_media_url LIKE '%/chat-media/%'
                  AND public.customer_media_key(b.header_media_url) = p_path)
    -- Its uploader, before any row names it (a composer preview). 283's
    -- restrictive policy leaves the storage row to its owner alone.
    OR EXISTS (SELECT 1 FROM storage.objects o
                WHERE o.bucket_id = 'chat-media' AND o.name = p_path)
  )
$body$
    $fn$;
    COMMENT ON FUNCTION public.customer_media_visible(text) IS
      'Whether the caller, under their own row-level security, can see a message, customer document, group message, contact picture, template or broadcast header that names this chat-media object, or uploaded it themselves. Asked by /api/media for the inbound/, staged/, groups/ and avatars/ folders. Migration 382.';
  END IF;
END $do$;

REVOKE ALL ON FUNCTION public.customer_media_visible(text) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.customer_media_visible(text) TO authenticated;
REVOKE ALL ON FUNCTION public.customer_media_key(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.customer_media_key(text) TO authenticated, service_role;

DO $$ BEGIN
  IF to_regprocedure('public.customer_media_visible(text)') IS NULL
     OR has_function_privilege('anon', 'public.customer_media_visible(text)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.customer_media_visible(text)', 'EXECUTE')
     OR (SELECT prosecdef FROM pg_proc WHERE oid = 'public.customer_media_visible(text)'::regprocedure)
     OR to_regclass('public.messages_customer_media_key_idx') IS NULL THEN
    RAISE EXCEPTION '382 did not apply completely';
  END IF;
  -- An interrupted CONCURRENTLY build leaves an INVALID index, which IF
  -- NOT EXISTS skipped on this run: no lookup would use it.
  IF NOT (SELECT i.indisvalid FROM pg_catalog.pg_index i
           WHERE i.indexrelid = 'public.messages_customer_media_key_idx'::regclass) THEN
    RAISE EXCEPTION '382: messages_customer_media_key_idx is INVALID (an interrupted build): DROP INDEX CONCURRENTLY IF EXISTS public.messages_customer_media_key_idx; (never a plain DROP: it locks messages) then apply 382 again';
  END IF;
END $$;

RESET lock_timeout;
NOTIFY pgrst, 'reload schema';
