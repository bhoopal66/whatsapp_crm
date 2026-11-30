-- ============================================================
-- 375_group_intake_failed_gives_way.sql — a retried group file records
-- what really became of it.
--
-- 372 retries a group file recorded 'failed' (its processing threw) up to
-- three times. But 355's desk_group_intake_record let a 'failed' row give
-- way only to a call that brings an intake item, so a retry whose outcome
-- brings none (unknown_sender, no_copy, file_type, a refusal without an
-- item, chat) was dropped: the Group wall kept a generic failure instead
-- of the real reason, and the row was retried for nothing.
--
-- ONE behaviour change: an existing 'failed' row gives way to ANY later
-- outcome other than 'failed', with or without an intake item. 372's
-- trigger then clears retry_at, so the retries stop. A second 'failed'
-- still changes nothing (372's claim sets the next time). Every other
-- rule is 355's: no_copy, refused and unknown_sender give way only to a
-- call that brings an item; filed and the rest are final.
--
-- RESTATES 355's desk_group_intake_record: apply in order, once
-- (re-running 355 afterwards puts the old rule back). Refuses unless 372
-- is applied. Grants are 355's, unchanged (CREATE OR REPLACE keeps them).
-- supabase/ci/verify-group-intake-failed-gives-way.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$
DECLARE
  v_refusal text := '';
BEGIN
  IF to_regprocedure('public.desk_group_intake_record(uuid, uuid, text, uuid, text, timestamptz)') IS NULL THEN
    v_refusal := '375: desk_group_intake_record is missing; apply 355_desk_group_intake.sql first';
  ELSIF NOT EXISTS (SELECT 1 FROM pg_attribute
                     WHERE attrelid = 'public.desk_group_intake'::regclass
                       AND attname = 'retry_at' AND NOT attisdropped)
     OR to_regprocedure('public.desk_group_intake_retry_schedule()') IS NULL THEN
    v_refusal := '375: group intake retries are missing; apply 372_group_intake_retry.sql first';
  END IF;
  PERFORM set_config('gfg375.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('gfg375.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '%', current_setting('gfg375.refusal');
  END IF;
END $$;

-- The inbound hook: what became of a group message. First write wins;
-- answers the stored outcome (a no_copy, refused, unknown_sender or failed
-- gives way to a call that brings an intake item, and a failed to any
-- other outcome, 375). The group must be linked (not a mirror).
CREATE OR REPLACE FUNCTION public.desk_group_intake_record(p_account uuid, p_group_message_id uuid, p_outcome text,
  p_intake_item_id uuid, p_detail text, p_now timestamptz DEFAULT NULL)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_group uuid;
  v_bank  text;
  v_out   text;
BEGIN
  SELECT m.group_id INTO v_group FROM public.whatsapp_group_messages m
   WHERE m.id = p_group_message_id AND m.account_id = p_account;
  IF v_group IS NULL
     OR p_outcome IS NULL
     OR p_outcome NOT IN ('filed', 'new_case', 'queued', 'duplicate', 'refused', 'unknown_sender', 'no_copy',
                          'file_type', 'chat', 'failed')
     OR (p_detail IS NOT NULL AND p_detail !~ '^[A-Za-z0-9_]{1,64}$')
     OR (p_intake_item_id IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM public.intake_items i WHERE i.id = p_intake_item_id AND i.account_id = p_account)) THEN
    PERFORM public.desk_refuse('desk_group_intake_record', 'INVALID',
      'a group message and intake item of this workspace, a known outcome and a reason code');
  END IF;
  SELECT l.bank_code INTO v_bank FROM public.desk_group_links l
   WHERE l.account_id = p_account AND l.group_id = v_group;
  IF v_bank IS NULL OR public.desk_group_is_mirror(p_account, v_group) THEN
    PERFORM public.desk_refuse('desk_group_intake_record', 'NOT_LINKED', 'the group is not linked to a bank');
  END IF;
  INSERT INTO public.desk_group_intake (account_id, group_message_id, group_id, bank_code, outcome, intake_item_id,
                                        detail, created_at, updated_at)
  VALUES (p_account, p_group_message_id, v_group, v_bank, p_outcome, p_intake_item_id, p_detail,
          coalesce(p_now, now()), coalesce(p_now, now()))
  ON CONFLICT (group_message_id) DO NOTHING;
  -- What a redelivery can still change may be superseded: the copy of the
  -- file can arrive later (no_copy), a refusal or a failure can be
  -- transient, a sender's number can be saved meanwhile. A retry that
  -- brings an item must not be locked out, or the wall shows the old
  -- outcome and never follows the item. 'filed' and the rest are final.
  IF p_intake_item_id IS NOT NULL THEN
    UPDATE public.desk_group_intake d
       SET outcome = p_outcome, intake_item_id = p_intake_item_id, detail = p_detail,
           updated_at = coalesce(p_now, now())
     WHERE d.group_message_id = p_group_message_id AND d.account_id = p_account
       AND d.outcome IN ('no_copy', 'refused', 'unknown_sender', 'failed');
  -- 375: a failure was only that the run threw; any outcome a later run
  -- reaches is the real one (372's trigger then stops the retries). A
  -- second failure changes nothing.
  ELSIF p_outcome <> 'failed' THEN
    UPDATE public.desk_group_intake d
       SET outcome = p_outcome, intake_item_id = NULL, detail = p_detail,
           updated_at = coalesce(p_now, now())
     WHERE d.group_message_id = p_group_message_id AND d.account_id = p_account
       AND d.outcome = 'failed';
  END IF;
  SELECT d.outcome INTO v_out FROM public.desk_group_intake d
   WHERE d.group_message_id = p_group_message_id AND d.account_id = p_account;
  RETURN v_out;
END;
$$;

REVOKE ALL ON FUNCTION public.desk_group_intake_record(uuid, uuid, text, uuid, text, timestamptz)
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.desk_group_intake_record(uuid, uuid, text, uuid, text, timestamptz) TO service_role;
