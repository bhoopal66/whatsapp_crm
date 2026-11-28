-- ============================================================
-- 341_chat_media_private.sql — customer attachments are no longer public
--
-- chat-media holds every WhatsApp attachment customers send (IDs, trade
-- licences, bank statements), the files staff send, contact pictures and
-- voice notes. It was a public bucket because the WhatsApp gateways
-- download a file we send by its link, so anyone who ever held an
-- object's link (a removed agent, a forwarded screenshot, a proxy log)
-- could open it without signing in, forever.
--
-- The app already reads it without the public flag (own-object.ts):
--   - a person in the app, through /api/media/<bucket>/<path>
--     (`browserMediaUrl`), which checks the active workspace and reads
--     the object with the service key;
--   - a gateway, a link signed for 6 hours at the moment of sending
--     (`gatewayMediaLink`, from lib/whatsapp/provider.ts and groups.ts);
--   - the public API, links signed for a day in its answers;
--   - server readers (case files, the desk, the NAS copier, template
--     header samples), the object read with the service key.
-- Stored rows keep their public-style URL as the object's NAME; nothing
-- is rewritten. A raw public link handed out before this file stops
-- opening, which is the point.
--
-- The storage.objects policies (083, 283) are unchanged. 023 and 039
-- keep an existing bucket's public flag when re-applied, so they no
-- longer undo this file.
--
-- Re-runnable. Asserted by supabase/ci/verify-chat-media-private.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF to_regclass('storage.buckets') IS NULL THEN
    RAISE EXCEPTION '341: storage.buckets is missing (not a Supabase database?)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'chat-media') THEN
    RAISE EXCEPTION '341: apply 023_chat_media.sql first';
  END IF;
END $$;

UPDATE storage.buckets SET public = false WHERE id = 'chat-media' AND public;
