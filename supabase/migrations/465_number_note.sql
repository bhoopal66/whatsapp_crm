-- 465: a note on a WhatsApp number, written by an admin.
--
-- The office has many phones and one phone can hold several WhatsApp numbers:
-- the note says which phone a number is on. Settings -> WhatsApp -> Numbers
-- shows it on the number's line, and it is written there.
--
-- No session reads it: like the secrets the column gets no grant (285), and
-- the app's server hands it to owners and admins alone. Somebody who may use
-- a number must not read what an admin wrote about its phone.
--
-- A column without a default: no row is rewritten. Safe to run twice.
-- supabase/ci/verify-number-note.sql asserts it.

SET lock_timeout = '5s';

ALTER TABLE public.whatsapp_config
  ADD COLUMN IF NOT EXISTS note text;

DO $check$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.whatsapp_config'::regclass
      AND conname = 'whatsapp_config_note_check'
  ) THEN
    -- MAX_CHANNEL_NOTE_LEN in lib/whatsapp/channel-management.ts.
    ALTER TABLE public.whatsapp_config
      ADD CONSTRAINT whatsapp_config_note_check
      CHECK (note IS NULL OR (btrim(note) <> '' AND char_length(note) <= 200));
  END IF;
END
$check$;

COMMENT ON COLUMN public.whatsapp_config.note IS
  'An admin''s note on the number, such as which phone it is on. Not granted to a session: the server shows it to owners and admins only (465).';

RESET lock_timeout;

-- The app writes the column through PostgREST, which has to know it first.
NOTIFY pgrst, 'reload schema';
