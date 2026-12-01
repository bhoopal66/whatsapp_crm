-- ============================================================
-- 379_chat_media_100mb.sql — the chat-media bucket keeps files up to
-- 100 MB (16 MB since 023/039).
--
-- Received WhatsApp files are copied into chat-media so they outlive the
-- gateway's link (039, 210, 378). A file over 16 MB was never copied: on
-- 2026-11-30 a 27.8 MB document sent into a WhatsApp group stayed on Whapi's
-- 30-day link. WhatsApp allows documents up to 100 MB. The app's mirror cap
-- (`CHAT_MEDIA_MAX_BYTES`, src/lib/storage/upload-media.ts) matches this
-- limit; what people send keeps WhatsApp's own per-kind caps.
--
-- Self-hosting: Storage has its own global `FILE_SIZE_LIMIT` (the Supabase
-- docker default is 50 MB). It must be at least 104857600 too, or uploads
-- over it still fail whatever the bucket says.
--
-- Only raises: a bucket already at 100 MB or more, or without a limit
-- (NULL), is left alone. Re-runnable. 023 and 039 set the limit with
-- ON CONFLICT DO UPDATE, so re-applying either puts it back to 16 MB:
-- apply in order, once (re-apply 379 after re-applying 023 or 039).
-- ============================================================

UPDATE storage.buckets
   SET file_size_limit = 104857600
 WHERE id = 'chat-media'
   AND file_size_limit IS NOT NULL
   AND file_size_limit < 104857600;
