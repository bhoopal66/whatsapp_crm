-- 406: an erased customer's chat cards in Team chat are emptied.
--
-- A chat shared into Team chat keeps a frozen copy in
-- shared_conversations.snapshot (087): the customer's name, masked number,
-- company and the last two messages. privacy_subject_erase deleted the
-- messages and anonymised the contact but never touched that copy, so the
-- card kept all of it. An extension (229) now exports the copies of the
-- customer's chats and erases them: the row stays (the Team chat message
-- keeps its card), its snapshot becomes {erased: true, taken_at}, which the
-- app shows as "details erased".
--
-- A card has no foreign key to its chat (087), so deleting the customer
-- (which deletes the chat) used to leave the copy behind where nothing could
-- find it again. A trigger on conversations now empties the cards of every
-- deleted chat the same way. privacy_shared_cards_backfill() clears, once at
-- the end of this file, what came before: cards of customers erased earlier
-- and cards whose chat is already gone.
--
-- Needs 087, 221 and 229. Safe to run twice. supabase/ci/verify-privacy-shared-cards.sql.

SET lock_timeout = '5s';

-- shared_conversations has forced RLS and no write policy: only a superuser
-- or BYPASSRLS role that may update it lets the erase and the trigger below
-- change a card; under any other owner the erase would change nothing and
-- say so to nobody, or the trigger would fail every delete of a chat.
-- Two statements, as 130: the first stores the refusal and makes the
-- session read-only without raising, so a plain `psql -f` (which carries on
-- after an error) can run no later statement of this file; the second
-- raises it.
DO $$
DECLARE
  v_refusal text := '';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    v_refusal := '406 must be applied by a superuser or BYPASSRLS role';
  ELSIF to_regclass('public.shared_conversations') IS NULL THEN
    v_refusal := '406: apply 087 first (shared_conversations)';
  ELSIF to_regclass('public.privacy_requests') IS NULL THEN
    v_refusal := '406: apply 221 first (privacy_requests)';
  ELSIF to_regclass('public.privacy_extensions') IS NULL THEN
    v_refusal := '406: apply 229 first (privacy_extensions)';
  ELSIF NOT has_table_privilege(current_user, 'public.shared_conversations', 'UPDATE') THEN
    v_refusal := '406: the applying role may not update shared_conversations';
  END IF;
  PERFORM set_config('m406.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('m406.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '% (nothing changed; this session is now read-only: reconnect)',
      current_setting('m406.refusal');
  END IF;
END $$;

-- The trigger and the erase look cards up by chat; the primary key leads
-- with message_id.
CREATE INDEX IF NOT EXISTS shared_conversations_conversation_idx
  ON public.shared_conversations (conversation_id);

-- "Erased" is the jsonb value true and nothing else (the app counts only
-- `=== true`); a jsonb comparison, unlike a ::boolean cast, cannot throw on
-- a malformed value and abort an erase.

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
     AND s.snapshot -> 'erased' IS DISTINCT FROM 'true'::jsonb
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
     AND s.snapshot -> 'erased' IS DISTINCT FROM 'true'::jsonb;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN jsonb_build_object('counts', jsonb_build_object('shared_conversations', v_n), 'objects', '[]'::jsonb);
END
$$;

-- A card never outlives its chat: once the conversation row is gone nothing
-- finds the card again (not the erase, not the export), so its copy is
-- emptied with the chat. Statement-level: a bulk or cascaded delete (a
-- contact delete cascades to its chats, 001) costs one UPDATE.
CREATE OR REPLACE FUNCTION public.privacy_shared_cards_chat_deleted()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.shared_conversations s
     SET snapshot = jsonb_build_object('erased', true, 'taken_at', s.snapshot -> 'taken_at')
   WHERE s.conversation_id IN (SELECT d.id FROM deleted_conversations d)
     AND s.snapshot -> 'erased' IS DISTINCT FROM 'true'::jsonb;
  RETURN NULL;
END
$$;

-- OR REPLACE, as 332 does on this table: one statement, so a second run of
-- this file leaves no moment in which a delete goes unanswered.
CREATE OR REPLACE TRIGGER conversations_empty_shared_cards
  AFTER DELETE ON public.conversations
  REFERENCING OLD TABLE AS deleted_conversations
  FOR EACH STATEMENT EXECUTE FUNCTION public.privacy_shared_cards_chat_deleted();

-- What came before this file. (a) Customers erased earlier: the erase leaves
-- this phone on the contact (311), and an 'erase' row in privacy_requests
-- (221, append-only) under the contact's hash, which outlives a later phone
-- edit (280). A legal-hold refusal writes an 'erase' row too, marked
-- 'blocked': it erased nothing. Only cards shared before the erase count, so
-- a re-used contact's later card is kept. (b) Cards whose chat is gone
-- (deleted before the trigger above). Returns the number of cards emptied;
-- a second run finds nothing.
CREATE OR REPLACE FUNCTION public.privacy_shared_cards_backfill()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_n integer;
BEGIN
  UPDATE public.shared_conversations s
     SET snapshot = jsonb_build_object('erased', true, 'taken_at', s.snapshot -> 'taken_at')
   WHERE s.snapshot -> 'erased' IS DISTINCT FROM 'true'::jsonb
     AND (NOT EXISTS (SELECT 1 FROM public.conversations cv WHERE cv.id = s.conversation_id)
          OR EXISTS (
            SELECT 1
              FROM public.conversations cv
              JOIN public.contacts ct ON ct.id = cv.contact_id AND ct.account_id = cv.account_id
             WHERE cv.id = s.conversation_id
               AND (ct.phone = 'erased-' || left(replace(ct.id::text, '-', ''), 12)
                    OR EXISTS (SELECT 1 FROM public.privacy_requests pr
                                WHERE pr.account_id = ct.account_id
                                  AND pr.kind = 'erase'
                                  AND pr.contact_hash = public.privacy_contact_hash(ct.account_id, ct.id)
                                  AND NOT pr.detail ? 'blocked'
                                  AND s.snapshot_at <= pr.at))));
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END
$$;

REVOKE ALL ON FUNCTION public.privacy_shared_cards_export(uuid, uuid),
                       public.privacy_shared_cards_erase(uuid, uuid),
                       public.privacy_shared_cards_chat_deleted(),
                       public.privacy_shared_cards_backfill()
  FROM PUBLIC, anon, authenticated, service_role;

INSERT INTO public.privacy_extensions (name, export_fn, erase_fn, added_in)
VALUES ('shared_conversation_cards', 'privacy_shared_cards_export', 'privacy_shared_cards_erase', '406')
ON CONFLICT (name) DO UPDATE SET export_fn = EXCLUDED.export_fn, erase_fn = EXCLUDED.erase_fn;

DO $$ BEGIN PERFORM public.privacy_shared_cards_backfill(); END $$;

-- A lock that is not granted within lock_timeout fails its one statement,
-- and a plain `psql -f` carries on: the hooks would be registered with no
-- trigger behind them. Said here, at the end, where it is read. Running the
-- file again repairs it (the backfill clears what was deleted meanwhile).
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger t
                  WHERE t.tgrelid = 'public.conversations'::regclass
                    AND t.tgname = 'conversations_empty_shared_cards'
                    AND NOT t.tgisinternal AND t.tgenabled <> 'D')
     OR to_regclass('public.shared_conversations_conversation_idx') IS NULL THEN
    RAISE EXCEPTION '406 is incomplete: its trigger on conversations or its index is missing (a lock timeout?); run this file again';
  END IF;
END $$;

RESET lock_timeout;
