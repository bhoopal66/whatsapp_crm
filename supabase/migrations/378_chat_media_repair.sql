-- ============================================================
-- 378_chat_media_repair.sql — state for repairing chat media whose
-- gateway link has expired.
--
--   1. Submission groups. An inbound file is recorded with Whapi's link,
--      which expires after about 30 days. A repair job copies the file
--      into our `chat-media` bucket and then points the row at the copy
--      through sg_set_inbound_media_link: the one narrow write it needs
--      (the tables are written by sg_* functions only). It changes only
--      `media.link` of an inbound file row of the given account, and only
--      while the link is still the one the job read (compare-and-set: a
--      row changed meanwhile keeps what it has). The new link must be a
--      public `chat-media` URL inside that account's folder
--      (`.../storage/v1/object/public/chat-media/account-<id>/<path>`,
--      any prefix before `/storage`, as behind a Supabase path prefix);
--      anything else is refused with 22023.
--
--      115's settle trigger refuses every UPDATE but a send settling, so
--      it gains one branch: under the transaction-local `sg.media_repair`
--      flag (set only by sg_set_inbound_media_link) an inbound row may
--      change `media.link` and nothing else.
--
--   2. Personal history import (191): the media phase of an imported
--      chat records its own state on personal_history_import_chats —
--      media_status (NULL until the phase ran: done | none | failed),
--      media_attempts, media_recovered and the conversation the chat was
--      imported into. Columns only; the table's grants (service role
--      only, RLS on) cover them.
--
--   3. Personal history import claim order (191). The media phase
--      reopens old finished jobs as 'running' and can hold one for hours,
--      and 191's claim takes the oldest job first, so a number linked
--      today would wait behind it before any of its chat text arrived.
--      claim_personal_history_import now takes first a job that still
--      has text to import (queued, listing, or a chat still pending),
--      then the oldest as before.
--
-- Restates 267's submission_group_messages_settle and 191's
-- claim_personal_history_import: apply in order, once (re-applying 267
-- or 191 would undo this file's version; re-apply this file after it).
-- Every statement is guarded; the file is re-runnable.
-- ============================================================

-- ---------- 1. Submission groups: an inbound file's link ----------

-- 267's body, plus the media repair branch.
CREATE OR REPLACE FUNCTION public.submission_group_messages_settle()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND (to_jsonb(NEW) - 'send_status' - 'wa_message_id') = (to_jsonb(OLD) - 'send_status' - 'wa_message_id')
     AND (NEW.send_status = 'sent') = (NEW.wa_message_id IS NOT NULL)
     AND ((OLD.send_status = 'pending' AND NEW.send_status IN ('sent', 'blocked', 'failed'))
          OR (coalesce(current_setting('sg.reconcile', true), '') = 'on'
              AND ((OLD.send_status = 'failed' AND NEW.send_status = 'sent')
                   OR (OLD.send_status = 'sent' AND NEW.send_status IN ('sent', 'pending'))))) THEN
    RETURN NEW;
  END IF;
  -- 378: the media repair moves an inbound file's link to our own copy.
  IF TG_OP = 'UPDATE'
     AND coalesce(current_setting('sg.media_repair', true), '') = 'on'
     AND OLD.direction = 'in'
     AND OLD.media IS NOT NULL
     AND jsonb_typeof(NEW.media) = 'object'
     AND (to_jsonb(NEW) - 'media') = (to_jsonb(OLD) - 'media')
     AND (NEW.media - 'link') = (OLD.media - 'link') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'public.submission_group_messages: % refused (only pending -> sent | blocked | failed, once)', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

-- Points an inbound file row at its copy in chat-media. True if the row
-- changed; false when no inbound file row of p_account_id has that id
-- with p_expected_link as its link (NULL matches a row without one).
CREATE OR REPLACE FUNCTION public.sg_set_inbound_media_link(p_message_id bigint, p_account_id uuid,
  p_expected_link text, p_link text)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_marker  text;
  v_at      int;
  v_norm    text;
  v_changed boolean;
BEGIN
  IF p_account_id IS NULL OR p_link IS NULL THEN
    RAISE EXCEPTION 'sg_set_inbound_media_link: account and link are required'
      USING ERRCODE = '22023';
  END IF;
  v_marker := '/storage/v1/object/public/chat-media/account-' || p_account_id::text || '/';
  v_at := strpos(p_link, v_marker);
  -- Encoded dots and slashes count as what they decode to.
  v_norm := replace(replace(replace(lower(p_link), '%2e', '.'), '%2f', '/'), '%5c', '/');
  -- No user name or password before the host: the app's own parser refuses them too.
  IF p_link !~ '^https?://[^/?#@]+/'
     OR p_link ~ '[?#[:space:][:cntrl:]]'
     OR strpos(p_link, chr(92)) > 0
     OR v_norm ~ '(^|/)\.\.(/|$)'
     OR v_at = 0
     -- the marker exactly once, and the only storage path in the URL
     OR strpos(substr(p_link, v_at + 1), v_marker) > 0
     OR length(p_link) - length(replace(p_link, '/storage/v1/object/', '')) <> length('/storage/v1/object/')
     -- a non-empty object path after the account folder
     OR substr(p_link, v_at + length(v_marker)) !~ '^[^/]' THEN
    RAISE EXCEPTION 'sg_set_inbound_media_link: not a chat-media link in the account''s folder'
      USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('sg.media_repair', 'on', true);
  UPDATE public.submission_group_messages
     SET media = jsonb_set(media, '{link}', to_jsonb(p_link))
   WHERE id = p_message_id
     AND account_id = p_account_id
     AND direction = 'in'
     AND type IN ('image', 'sticker', 'video', 'audio', 'document')
     AND media IS NOT NULL
     AND (media->>'link') IS NOT DISTINCT FROM p_expected_link;
  v_changed := FOUND;
  PERFORM set_config('sg.media_repair', '', true);
  RETURN v_changed;
END;
$$;

REVOKE ALL ON FUNCTION public.sg_set_inbound_media_link(bigint, uuid, text, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.sg_set_inbound_media_link(bigint, uuid, text, text) TO service_role;

COMMENT ON FUNCTION public.sg_set_inbound_media_link(bigint, uuid, text, text) IS
  'Compare-and-set of media.link on an inbound submission group file row to its copy in the account''s chat-media folder; refuses (22023) any other link. Service role only. Migration 378.';

-- ---------- 2. Personal history import: the media phase ----------

ALTER TABLE public.personal_history_import_chats
  ADD COLUMN IF NOT EXISTS media_status text,
  ADD COLUMN IF NOT EXISTS media_attempts int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS media_recovered int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS conversation_id uuid REFERENCES public.conversations(id) ON DELETE SET NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'personal_history_import_chats_media_status_check'
       AND conrelid = 'public.personal_history_import_chats'::regclass) THEN
    ALTER TABLE public.personal_history_import_chats
      ADD CONSTRAINT personal_history_import_chats_media_status_check
      CHECK (media_status IS NULL OR media_status IN ('done', 'none', 'failed'));
  END IF;
END
$$;

-- A deleted conversation sets its import rows' link to NULL: an index
-- keeps that from scanning the table.
CREATE INDEX IF NOT EXISTS personal_history_import_chats_conversation_idx
  ON public.personal_history_import_chats (conversation_id)
  WHERE conversation_id IS NOT NULL;

COMMENT ON COLUMN public.personal_history_import_chats.media_status IS
  'Media phase of the imported chat: NULL not run, done, none (nothing to recover) or failed. Migration 378.';
COMMENT ON COLUMN public.personal_history_import_chats.media_attempts IS
  'Media phase attempts so far. Migration 378.';
COMMENT ON COLUMN public.personal_history_import_chats.media_recovered IS
  'Files the media phase copied into chat-media. Migration 378.';
COMMENT ON COLUMN public.personal_history_import_chats.conversation_id IS
  'The conversation the chat was imported into; NULL once it is deleted. Migration 378.';

-- ---------- 3. Personal history import: claim text work first ----------

-- 191's body; only the ORDER BY changes. A job with text still to import
-- (queued, listing, or a chat still pending) goes before one that only
-- has its media phase left, then the oldest first as in 191.
CREATE OR REPLACE FUNCTION public.claim_personal_history_import(p_lease_seconds int)
RETURNS SETOF public.personal_history_imports
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds < 1 THEN
    RAISE EXCEPTION 'lease must be at least one second' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  UPDATE personal_history_imports i
     SET lease_until = now() + make_interval(secs => p_lease_seconds),
         started_at  = coalesce(i.started_at, now()),
         updated_at  = now()
   WHERE i.config_id = (
     SELECT j.config_id FROM personal_history_imports j
      WHERE j.status IN ('queued', 'listing', 'running', 'paused')
        AND (j.lease_until IS NULL OR j.lease_until < now())
      ORDER BY
        (j.status IN ('queued', 'listing')
           OR EXISTS (SELECT 1 FROM public.personal_history_import_chats c
                       WHERE c.config_id = j.config_id AND c.status = 'pending')) DESC,
        j.created_at, j.config_id
      LIMIT 1
      FOR UPDATE SKIP LOCKED)
  RETURNING i.*;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_personal_history_import(int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_personal_history_import(int) TO service_role;
