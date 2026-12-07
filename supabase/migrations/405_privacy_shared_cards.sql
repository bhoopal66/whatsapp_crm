-- 405: an erased customer's chat cards in Team chat are emptied.
--
-- A chat shared into Team chat keeps a frozen copy in
-- shared_conversations.snapshot (087): the customer's name, masked number,
-- company and the last two messages. privacy_subject_erase deleted the
-- messages and anonymised the contact but never touched that copy, so the
-- card kept all of it. An extension (229) now exports the copies of the
-- customer's chats and erases them: the row stays (the Team chat message
-- keeps its card), its snapshot becomes {erased: true, taken_at}, which the
-- app shows as "details erased". Customers erased before this file are
-- cleared once at its end (their contact carries the erase's phone marker).
--
-- Needs 087 and 229. Safe to run twice. supabase/ci/verify-privacy-shared-cards.sql.

SET lock_timeout = '5s';

-- shared_conversations has forced RLS and no write policy: only a superuser
-- or BYPASSRLS owner lets the erase below update it.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '405 must be applied by a superuser or BYPASSRLS role';
  END IF;
  IF to_regclass('public.privacy_extensions') IS NULL THEN
    RAISE EXCEPTION '405: apply 229 first (privacy_extensions)';
  END IF;
  IF to_regclass('public.shared_conversations') IS NULL THEN
    RAISE EXCEPTION '405: apply 087 first (shared_conversations)';
  END IF;
END $$;

-- The customer's fields of each card not yet erased; not the staff owner
-- nor the chat tag.
CREATE OR REPLACE FUNCTION public.privacy_shared_cards_export(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object('shared_conversation_cards', coalesce(jsonb_agg(jsonb_build_object(
           'shared_at', s.snapshot_at,
           'contact_name', s.snapshot -> 'contact_name',
           'phone', s.snapshot -> 'phone',
           'company', s.snapshot -> 'company',
           'last_messages', s.snapshot -> 'last_messages')
           ORDER BY s.snapshot_at, s.message_id), '[]'::jsonb))
    FROM public.shared_conversations s
   WHERE s.conversation_id IN (SELECT cv.id FROM public.conversations cv
                                WHERE cv.contact_id = p_contact AND cv.account_id = p_account)
     AND NOT coalesce((s.snapshot ->> 'erased')::boolean, false)
$$;

CREATE OR REPLACE FUNCTION public.privacy_shared_cards_erase(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_n integer;
BEGIN
  UPDATE public.shared_conversations s
     SET snapshot = jsonb_build_object('erased', true, 'taken_at', s.snapshot -> 'taken_at')
   WHERE s.conversation_id IN (SELECT cv.id FROM public.conversations cv
                                WHERE cv.contact_id = p_contact AND cv.account_id = p_account)
     AND NOT coalesce((s.snapshot ->> 'erased')::boolean, false);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN jsonb_build_object('counts', jsonb_build_object('shared_conversations', v_n), 'objects', '[]'::jsonb);
END
$$;

REVOKE ALL ON FUNCTION public.privacy_shared_cards_export(uuid, uuid),
                       public.privacy_shared_cards_erase(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

INSERT INTO public.privacy_extensions (name, export_fn, erase_fn, added_in)
VALUES ('shared_conversation_cards', 'privacy_shared_cards_export', 'privacy_shared_cards_erase', '405')
ON CONFLICT (name) DO UPDATE SET export_fn = EXCLUDED.export_fn, erase_fn = EXCLUDED.erase_fn;

-- Customers erased before this file: privacy_subject_erase leaves exactly
-- this phone on the contact (311). A second run finds nothing left to clear.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT DISTINCT cv.account_id, cv.contact_id
             FROM public.shared_conversations s
             JOIN public.conversations cv ON cv.id = s.conversation_id
             JOIN public.contacts ct ON ct.id = cv.contact_id AND ct.account_id = cv.account_id
            WHERE ct.phone = 'erased-' || left(replace(ct.id::text, '-', ''), 12)
              AND NOT coalesce((s.snapshot ->> 'erased')::boolean, false) LOOP
    PERFORM public.privacy_shared_cards_erase(r.account_id, r.contact_id);
  END LOOP;
END $$;

RESET lock_timeout;
