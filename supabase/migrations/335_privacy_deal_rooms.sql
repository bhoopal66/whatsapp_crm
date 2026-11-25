-- 335: a customer of a deal room can be erased.
--
-- privacy_subject_erase empties the phone of the customer's participant rows,
-- which 088's CHECK refused: the whole erase of every deal-room customer (and
-- of a bank's guest who is a contact) rolled back. An erased participant has
-- no phone; no other row may lack one.
-- And the files they sent in a room without a deal, or on another customer's
-- deal, stayed with their names: an extension (229) takes them, as 265 does
-- for WhatsApp groups. The room's other files stay.
--
-- Needs 229. Safe to run twice. supabase/ci/verify-privacy-deal-rooms.sql.

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '335 must be applied by a superuser or BYPASSRLS role';
  END IF;
  IF to_regclass('public.privacy_extensions') IS NULL THEN
    RAISE EXCEPTION '335: apply 229 first (privacy_extensions)';
  END IF;
END $$;

ALTER TABLE public.deal_room_participants DROP CONSTRAINT IF EXISTS deal_room_participants_phone;
ALTER TABLE public.deal_room_participants ADD CONSTRAINT deal_room_participants_phone
  CHECK (role IS NOT DISTINCT FROM 'business' OR phone IS NOT NULL
         OR (display_name = 'Erased customer' AND wa_id IS NULL));

CREATE OR REPLACE FUNCTION public.privacy_deal_room_file_ids(p_account uuid, p_contact uuid)
RETURNS uuid[]
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(array_agg(DISTINCT f.id), '{}')
    FROM public.deal_room_participants p
    JOIN public.group_messages m ON m.sender_participant_id = p.id AND m.account_id = p.account_id
    JOIN public.deal_files f
      ON f.account_id = p.account_id AND f.ref_type = 'group_message' AND f.ref_id = m.wa_message_id
   WHERE p.account_id = p_account AND p.contact_id = p_contact
     AND p.role IS DISTINCT FROM 'business' AND m.direction = 'in'
$$;

CREATE OR REPLACE FUNCTION public.privacy_deal_room_files_export(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object('deal_room_files', coalesce(jsonb_agg(jsonb_build_object(
           'name', f.name, 'mime', f.mime, 'bytes', f.bytes, 'created_at', f.created_at)
           ORDER BY f.created_at), '[]'::jsonb))
    FROM public.deal_files f
   WHERE f.id = ANY (public.privacy_deal_room_file_ids(p_account, p_contact))
$$;

CREATE OR REPLACE FUNCTION public.privacy_deal_room_files_erase(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_ids uuid[] := public.privacy_deal_room_file_ids(p_account, p_contact);
  v_obj jsonb;
  v_n   integer;
BEGIN
  SELECT coalesce(jsonb_agg(jsonb_build_object('bucket', 'deal-files', 'path', f.storage_path)), '[]'::jsonb)
    INTO v_obj FROM public.deal_files f WHERE f.id = ANY (v_ids) AND f.storage_path IS NOT NULL;
  DELETE FROM public.deal_files f WHERE f.id = ANY (v_ids);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN jsonb_build_object('counts', jsonb_build_object('deal_room_files', v_n), 'objects', v_obj);
END
$$;

REVOKE ALL ON FUNCTION public.privacy_deal_room_file_ids(uuid, uuid),
                       public.privacy_deal_room_files_export(uuid, uuid),
                       public.privacy_deal_room_files_erase(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

INSERT INTO public.privacy_extensions (name, export_fn, erase_fn, added_in)
VALUES ('deal_room_files', 'privacy_deal_room_files_export', 'privacy_deal_room_files_erase', '335')
ON CONFLICT (name) DO UPDATE SET export_fn = EXCLUDED.export_fn, erase_fn = EXCLUDED.erase_fn;

RESET lock_timeout;
