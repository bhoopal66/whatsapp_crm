-- ============================================================
-- 401: an imported WhatsApp history as a Team chat card
-- ============================================================
-- "Share to Team chat" on a customer's imported history (400) posts a
-- card into a team or private channel, on the pattern of 103's call
-- cards (chat_share_call, its once-only body in 307): a card row hangs
-- off an internal message, the sharer must be able to see the customer,
-- and what the card says is re-checked at read time. Internal only:
-- nothing here reaches the customer or a WhatsApp chat.
--
--  * shared_wa_histories: ids only (message, import, contact, account).
--    No snapshot: chat_shared_wa_history_cards reads the history live, so
--    an erasure (400's privacy_wa_history_erase, or the contact's delete)
--    leaves no history data behind: the import row cascades and takes the
--    card. The internal message the card hung off stays, with the text
--    its sharer typed (p_body; the app's default is a fixed "Shared a
--    WhatsApp history."), as a plain message without a card. (087's
--    conversation card is a different design: it stores a snapshot of
--    its own, which this card deliberately does not.)
--  * Sharing: chat_share_wa_history, a separate function so 276's
--    chat_post_message keeps its signature. 087's write gate
--    (chat_assert_can_write: membership, CH001 when internal chat is
--    off), 157's share_cards permission and posting rule, then the post
--    through chat_post_message with 276's client id, in one transaction.
--    The sharer must pass can_view_contact for the import's contact, and
--    the import must be in the caller's ACTIVE account (and the
--    channel's) and done. Refused into a DM and into any channel with a
--    guest member (channel role guest, or bank_guest in the workspace),
--    deal rooms included: the card is customer data. A guest added later
--    is held off by the read check.
--  * Posts once: the client id is required. A repeat answers the message
--    posted first, before any rule (307's chat_share_call pattern).
--  * Reading: chat_shared_wa_history_cards re-runs can_view_contact (and
--    the active account) at read time; a reader who fails learns only
--    that a card is there (hidden = true, every detail NULL).
--  * The card row goes when its message is deleted or erased (a trigger,
--    as 103's), and with its message (FK, ON DELETE CASCADE: 172's
--    chat_delete_channel deletes the channel's messages, which takes the
--    cards; verify-chat-delete-channel.sql lists the FK).
--  * Grants: authenticated only; nothing to the service role, so
--    verify-internal-chat-admin.sql's list is unchanged.
--
-- Refusals (chat_share_wa_history): 22023 HINT CLIENT_ID_REQUIRED /
-- CLIENT_ID_REUSED; 42501 HINT NOT_ALLOWED (no such import, another
-- workspace, or the contact is not visible); 55000 HINT IMPORT_NOT_DONE;
-- 42501 HINT DM_NOT_ALLOWED / GUEST_IN_CHANNEL; plus 087/157's write
-- refusals (CH001 and 42501).
--
-- Needs 087, 157, 276 (internal_messages.client_id) and 400. Re-runnable:
-- IF NOT EXISTS, CREATE OR REPLACE, DROP ... IF EXISTS. Apply as a
-- superuser or BYPASSRLS role. Asserted by
-- supabase/ci/verify-chat-wa-history-cards.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '401 must be applied by a superuser or BYPASSRLS role (the chat functions own RLS-forced tables)';
  END IF;
  IF to_regclass('public.internal_messages_client_id_key') IS NULL THEN
    RAISE EXCEPTION '401: apply 276 first (internal_messages.client_id)';
  END IF;
  IF to_regclass('public.wa_history_imports') IS NULL THEN
    RAISE EXCEPTION '401: apply 400_wa_history.sql first';
  END IF;
END $$;

-- ---------- 1. The card table ----------

CREATE TABLE IF NOT EXISTS public.shared_wa_histories (
  message_id uuid PRIMARY KEY REFERENCES public.internal_messages(id) ON DELETE CASCADE,
  import_id  uuid NOT NULL,
  contact_id uuid NOT NULL,
  account_id uuid NOT NULL,
  shared_by  uuid NOT NULL,
  shared_at  timestamptz NOT NULL DEFAULT now(),
  -- The import is the card's (= the channel's) workspace and contact.
  CONSTRAINT shared_wa_histories_import_fkey FOREIGN KEY (import_id, account_id, contact_id)
    REFERENCES public.wa_history_imports (id, account_id, contact_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS shared_wa_histories_import_idx ON public.shared_wa_histories (import_id);

-- Each DROP/CREATE pair is one DO block, so one transaction: a lock
-- timeout between the two would otherwise leave the table without its
-- trigger until the file is re-run (217's policy swap).
DO $swap$
BEGIN
DROP TRIGGER IF EXISTS shared_wa_histories_no_truncate ON public.shared_wa_histories;
CREATE TRIGGER shared_wa_histories_no_truncate BEFORE TRUNCATE ON public.shared_wa_histories
  FOR EACH STATEMENT EXECUTE FUNCTION public.chat_block_truncate();
END $swap$;

-- ---------- 2. Access helper ----------

-- The card row's read check (its RLS policy): the message is readable,
-- and the caller may see the contact now, in their active account.
CREATE OR REPLACE FUNCTION public.chat_can_read_wa_history_share(p_message uuid, p_contact uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT auth.uid() IS NOT NULL
     AND public.chat_can_read_message(p_message)
     AND EXISTS (SELECT 1 FROM public.contacts ct
                  WHERE ct.id = p_contact
                    AND ct.account_id = public.current_account_id()
                    AND public.can_view_contact(ct.account_id, ct.id, ct.user_id))
$$;

-- ---------- 3. Sharing ----------

CREATE OR REPLACE FUNCTION public.chat_share_wa_history(p_channel uuid, p_import uuid, p_body text, p_client_id uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_ch      public.chat_channels;
  v_imp     public.wa_history_imports;
  v_id      uuid;
  v_channel uuid;
  v_of      uuid;
BEGIN
  IF p_client_id IS NULL THEN
    RAISE EXCEPTION 'chat_share_wa_history: a client id is required'
      USING ERRCODE = '22023', HINT = 'CLIENT_ID_REQUIRED';
  END IF;

  -- A repeat of a share that went through answers the card posted
  -- first, before any rule (307). One deleted or erased since is posted
  -- again (chat_post_message takes its id back).
  SELECT m.id, m.channel_id, sw.import_id INTO v_id, v_channel, v_of
    FROM public.internal_messages m LEFT JOIN public.shared_wa_histories sw ON sw.message_id = m.id
   WHERE m.author_id = auth.uid() AND m.client_id = p_client_id
     AND m.deleted_at IS NULL AND m.erased_at IS NULL;
  IF FOUND THEN
    IF v_channel <> p_channel OR v_of IS DISTINCT FROM p_import THEN
      RAISE EXCEPTION 'chat_share_wa_history: this client id was used for another message'
        USING ERRCODE = '22023', HINT = 'CLIENT_ID_REUSED';
    END IF;
    RETURN v_id;
  END IF;

  -- 087's write gate, without the team autojoin (chat_post_message
  -- joins below, once every check here has passed).
  v_ch := public.chat_assert_can_write(p_channel, false);

  SELECT * INTO v_imp FROM public.wa_history_imports WHERE id = p_import;
  IF NOT FOUND
     OR v_imp.account_id IS DISTINCT FROM v_ch.account_id
     OR v_imp.account_id IS DISTINCT FROM public.current_account_id()
     OR NOT EXISTS (SELECT 1 FROM public.contacts ct
                     WHERE ct.id = v_imp.contact_id AND ct.account_id = v_imp.account_id
                       AND public.can_view_contact(ct.account_id, ct.id, ct.user_id)) THEN
    RAISE EXCEPTION 'chat_share_wa_history: you cannot share this history'
      USING ERRCODE = '42501', HINT = 'NOT_ALLOWED';
  END IF;
  IF v_imp.status <> 'done' THEN
    RAISE EXCEPTION 'chat_share_wa_history: this import has not finished'
      USING ERRCODE = '55000', HINT = 'IMPORT_NOT_DONE';
  END IF;
  IF v_ch.kind = 'dm' THEN
    RAISE EXCEPTION 'chat_share_wa_history: a history cannot be shared into a direct message'
      USING ERRCODE = '42501', HINT = 'DM_NOT_ALLOWED';
  END IF;
  IF EXISTS (SELECT 1 FROM public.chat_channel_members cm
              WHERE cm.channel_id = p_channel
                AND (cm.role = 'guest'
                     OR public.chat_user_role(v_ch.account_id, cm.user_id) = 'bank_guest')) THEN
    RAISE EXCEPTION 'chat_share_wa_history: a history cannot be shared into a channel with a bank guest'
      USING ERRCODE = '42501', HINT = 'GUEST_IN_CHANNEL';
  END IF;
  -- 157: share_cards and the posting rule (chat_post_message below
  -- checks the rule again, and @channel in p_body).
  PERFORM public.chat_assert_permission(v_ch.account_id, 'share_cards');
  PERFORM public.chat_assert_post_rules(v_ch, NULL);

  v_id := public.chat_post_message(p_channel, p_body, NULL, NULL, '[]'::jsonb, NULL, p_client_id);
  INSERT INTO public.shared_wa_histories (message_id, import_id, contact_id, account_id, shared_by)
  VALUES (v_id, p_import, v_imp.contact_id, v_imp.account_id, auth.uid())
  -- There already when a concurrent first attempt won.
  ON CONFLICT (message_id) DO NOTHING;
  IF NOT EXISTS (SELECT 1 FROM public.shared_wa_histories sw WHERE sw.message_id = v_id AND sw.import_id = p_import) THEN
    RAISE EXCEPTION 'chat_share_wa_history: this client id was used for another message'
      USING ERRCODE = '22023', HINT = 'CLIENT_ID_REUSED';
  END IF;
  RETURN v_id;
END $$;

-- ---------- 4. Reading ----------

-- History cards of messages the caller can read. Every reader learns that
-- a card is there; the details go only to a caller who may see the
-- contact now, in their active account (can_view_contact, re-run here).
-- Anyone else gets hidden = true and NULLs. Counts and dates are live,
-- over the contact's stored history (every import of it).
CREATE OR REPLACE FUNCTION public.chat_shared_wa_history_cards(p_message_ids uuid[])
RETURNS TABLE (message_id uuid, hidden boolean, import_id uuid, contact_id uuid, contact_name text,
               message_count bigint, media_count bigint, first_sent_at timestamptz,
               last_sent_at timestamptz, imported_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT s.message_id,
         NOT v.see,
         CASE WHEN v.see THEN s.import_id END,
         CASE WHEN v.see THEN ct.id END,
         CASE WHEN v.see THEN ct.name END,
         CASE WHEN v.see THEN h.n END,
         CASE WHEN v.see THEN h.media END,
         CASE WHEN v.see THEN h.first_at END,
         CASE WHEN v.see THEN h.last_at END,
         CASE WHEN v.see THEN i.finished_at END
    FROM public.shared_wa_histories s
    JOIN public.internal_messages m ON m.id = s.message_id
    JOIN public.wa_history_imports i ON i.id = s.import_id
    JOIN public.contacts ct ON ct.id = s.contact_id AND ct.account_id = s.account_id
    CROSS JOIN LATERAL (SELECT s.account_id = public.current_account_id()
                          AND public.can_view_contact(ct.account_id, ct.id, ct.user_id) AS see) v
    LEFT JOIN LATERAL (SELECT count(*) AS n, count(w.media_path) AS media,
                              min(w.sent_at) AS first_at, max(w.sent_at) AS last_at
                         FROM public.wa_history_messages w
                        WHERE v.see AND w.account_id = s.account_id AND w.contact_id = s.contact_id) h ON true
   WHERE s.message_id = ANY (coalesce(p_message_ids, '{}'))
     AND auth.uid() IS NOT NULL
     AND m.deleted_at IS NULL AND m.erased_at IS NULL
     AND public.chat_user_can_read_channel(m.channel_id, auth.uid(), true)
   ORDER BY m.created_at, s.message_id
$$;

-- ---------- 5. A deleted or erased message takes its card ----------

CREATE OR REPLACE FUNCTION public.chat_drop_wa_history_card()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  DELETE FROM public.shared_wa_histories WHERE message_id = NEW.id;
  RETURN NULL;
END $$;
DO $swap$
BEGIN
DROP TRIGGER IF EXISTS internal_messages_drop_wa_history_card ON public.internal_messages;
CREATE TRIGGER internal_messages_drop_wa_history_card
  AFTER UPDATE OF deleted_at, erased_at ON public.internal_messages
  FOR EACH ROW
  WHEN ((NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL)
        OR (NEW.erased_at IS NOT NULL AND OLD.erased_at IS NULL))
  EXECUTE FUNCTION public.chat_drop_wa_history_card();
END $swap$;

-- ---------- 6. Row-level security (reads only; chat_share_wa_history writes) ----------

ALTER TABLE public.shared_wa_histories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.shared_wa_histories FORCE ROW LEVEL SECURITY;
DO $swap$
BEGIN
DROP POLICY IF EXISTS shared_wa_histories_read ON public.shared_wa_histories;
CREATE POLICY shared_wa_histories_read ON public.shared_wa_histories
  FOR SELECT TO authenticated
  USING (public.chat_can_read_wa_history_share(message_id, contact_id));
END
$swap$;

-- ---------- 7. Privileges ----------

REVOKE ALL ON public.shared_wa_histories FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.shared_wa_histories TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.chat_can_read_wa_history_share(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.chat_share_wa_history(uuid, uuid, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.chat_shared_wa_history_cards(uuid[]) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.chat_drop_wa_history_card() FROM PUBLIC, anon, authenticated, service_role;
-- authenticated: the client API, plus the helper the RLS policy calls.
GRANT EXECUTE ON FUNCTION public.chat_can_read_wa_history_share(uuid, uuid),
  public.chat_share_wa_history(uuid, uuid, text, uuid),
  public.chat_shared_wa_history_cards(uuid[])
  TO authenticated;

NOTIFY pgrst, 'reload schema';
