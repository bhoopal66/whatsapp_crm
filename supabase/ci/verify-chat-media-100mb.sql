-- Migration 379: the chat-media bucket keeps files up to 100 MB, the
-- migration never lowers a larger limit, and flow-media keeps 16 MB.
-- One statement (`supabase db query --file` takes one); the trial change
-- runs in an inner block that is rolled back.
DO $$
DECLARE
  v_limit bigint;
  v_failed text := '';
BEGIN
  SELECT file_size_limit INTO v_limit FROM storage.buckets WHERE id = 'chat-media';
  IF v_limit IS DISTINCT FROM 104857600 THEN
    RAISE EXCEPTION 'chat-media file_size_limit is %, expected 104857600 (379)', v_limit;
  END IF;

  SELECT file_size_limit INTO v_limit FROM storage.buckets WHERE id = 'flow-media';
  IF v_limit IS DISTINCT FROM 16777216 THEN
    RAISE EXCEPTION 'flow-media file_size_limit changed to %', v_limit;
  END IF;

  -- 379's statement keeps a larger limit (tried, then rolled back).
  BEGIN
    UPDATE storage.buckets SET file_size_limit = 209715200 WHERE id = 'chat-media';
    UPDATE storage.buckets
       SET file_size_limit = 104857600
     WHERE id = 'chat-media'
       AND file_size_limit IS NOT NULL
       AND file_size_limit < 104857600;
    SELECT file_size_limit INTO v_limit FROM storage.buckets WHERE id = 'chat-media';
    IF v_limit IS DISTINCT FROM 209715200 THEN
      v_failed := format('379 lowered a larger limit to %s', v_limit);
    END IF;
    RAISE EXCEPTION USING ERRCODE = 'ZT379', MESSAGE = 'verify-chat-media-100mb rollback';
  EXCEPTION WHEN SQLSTATE 'ZT379' THEN
    NULL;
  END;
  IF v_failed <> '' THEN
    RAISE EXCEPTION '%', v_failed;
  END IF;

  SELECT file_size_limit INTO v_limit FROM storage.buckets WHERE id = 'chat-media';
  IF v_limit IS DISTINCT FROM 104857600 THEN
    RAISE EXCEPTION 'the trial was not rolled back: chat-media at %', v_limit;
  END IF;

  RAISE NOTICE 'chat media 100 MB verification passed';
END $$;
