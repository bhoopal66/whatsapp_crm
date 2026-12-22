-- Migration 469: the locks of two team chat functions. A deadlock takes two
-- sessions to show; what is asserted here is the order itself, which a file
-- that writes either function from an older body would undo.
DO $verify$
DECLARE
  pin  text := (SELECT prosrc FROM pg_proc WHERE oid = 'public.chat_set_pin(uuid, boolean)'::regprocedure);
  edit text := (SELECT prosrc FROM pg_proc WHERE oid = 'public.chat_edit_message(uuid, text)'::regprocedure);
BEGIN
  IF pin ~ 'id = v_msg\.channel_id FOR UPDATE' OR pin !~ 'id = v_msg\.channel_id FOR NO KEY UPDATE' THEN
    RAISE EXCEPTION 'verify-chat-lock-order: chat_set_pin takes the channel FOR UPDATE after a read of it: apply 469 again';
  END IF;
  IF coalesce(substring(edit from 'FOR (KEY SHARE OF c|UPDATE);'), '') <> 'KEY SHARE OF c' THEN
    RAISE EXCEPTION 'verify-chat-lock-order: chat_edit_message does not take the channel before the message: apply 469 again';
  END IF;
  RAISE NOTICE 'verify-chat-lock-order: 2 checks passed';
END
$verify$;
