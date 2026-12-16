-- ============================================================
-- 441_submission_group_stand_in.sql — a submission group still waiting for
-- its WhatsApp group can be made on another number
--
-- A group is made by the one Whapi number its row names. While that number
-- is disconnected the group is never made, and the guard froze the number
-- from the first insert, so the row waited on it for ever. Until WhatsApp
-- has the group nobody is tied to the number yet: the holder of the create
-- claim (sg_claim_create) may now move the row to another connected Whapi
-- number of the workspace with sg_move_create. Once the WhatsApp group
-- exists the number stays fixed, since only a member can write in it.
--
-- The app never moves a group after an unconfirmed attempt (service.ts):
-- WhatsApp may have made that group already on the old number.
--
-- Needs 115 and 136 (the claim, wa_mode) and 267, whose
-- submission_groups_guard it restates: apply in order; re-running 267 (or
-- 115, 136, 142) takes the change away until this file is run again.
-- Additive for the previous build. Re-runnable. Asserted by
-- supabase/ci/verify-sg-stand-in.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '441 must be applied by a superuser or BYPASSRLS role (sg_move_create writes an RLS-forced table)';
  END IF;
  IF to_regprocedure('public.sg_claim_create(uuid, integer, timestamptz)') IS NULL THEN
    RAISE EXCEPTION '441: apply 115_submission_groups.sql and 136_submission_without_whatsapp.sql first (sg_claim_create)';
  END IF;
  IF to_regprocedure('public.submission_groups_guard()') IS NULL
     OR pg_get_functiondef(to_regprocedure('public.submission_groups_guard()')) NOT LIKE '%submission_status_at%' THEN
    RAISE EXCEPTION '441: apply 267_submission_group_fixes.sql first (submission_groups_guard)';
  END IF;
END $$;

-- 267's body, byte for byte, plus the one block marked 441.
CREATE OR REPLACE FUNCTION public.submission_groups_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_account  uuid;
  v_provider text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.wa_mode = 'none' THEN
      IF NEW.channel_id IS NOT NULL THEN
        RAISE EXCEPTION 'public.submission_groups: a submission without a WhatsApp group has no hosting number'
          USING ERRCODE = 'check_violation';
      END IF;
    ELSE
      SELECT w.account_id, w.provider INTO v_account, v_provider
        FROM public.whatsapp_config w WHERE w.id = NEW.channel_id;
      IF v_account IS DISTINCT FROM NEW.account_id OR v_provider IS DISTINCT FROM 'whapi' THEN
        RAISE EXCEPTION 'public.submission_groups: the hosting number must be a Whapi number of the group''s workspace'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    IF NEW.contact_id IS NULL THEN
      RAISE EXCEPTION 'public.submission_groups: a group is inserted with its customer contact'
        USING ERRCODE = 'not_null_violation';
    END IF;
    IF NEW.status <> 'ACTIVE' OR NEW.wa_group_id IS NOT NULL OR NEW.wa_create_claim IS NOT NULL THEN
      RAISE EXCEPTION 'public.submission_groups: a group is inserted ACTIVE, unclaimed and without a WhatsApp group'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.channel_id IS DISTINCT FROM OLD.channel_id OR NEW.contact_id IS DISTINCT FROM OLD.contact_id)
       AND (NEW.channel_id IS NOT DISTINCT FROM OLD.channel_id
            OR (NEW.channel_id IS NULL
                AND NOT EXISTS (SELECT 1 FROM public.whatsapp_config w WHERE w.id = OLD.channel_id)))
       AND (NEW.contact_id IS NOT DISTINCT FROM OLD.contact_id
            OR (NEW.contact_id IS NULL
                AND NOT EXISTS (SELECT 1 FROM public.contacts c WHERE c.id = OLD.contact_id)))
       AND (to_jsonb(NEW) - 'channel_id' - 'contact_id') = (to_jsonb(OLD) - 'channel_id' - 'contact_id') THEN
      RETURN NEW;
    END IF;
    -- 441: a group still waiting for its WhatsApp group, under its create claim.
    IF NEW.channel_id IS DISTINCT FROM OLD.channel_id
       AND OLD.status = 'ACTIVE' AND OLD.wa_mode = 'group' AND OLD.wa_group_id IS NULL AND OLD.wa_create_claim IS NOT NULL
       AND (to_jsonb(NEW) - 'channel_id') = (to_jsonb(OLD) - 'channel_id')
       AND EXISTS (SELECT 1 FROM public.whatsapp_config w
                    WHERE w.id = NEW.channel_id AND w.account_id = OLD.account_id
                      AND w.provider = 'whapi' AND NOT w.is_personal) THEN
      RETURN NEW;
    END IF;
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.account_id IS DISTINCT FROM OLD.account_id
       OR NEW.submission_ref IS DISTINCT FROM OLD.submission_ref
       OR NEW.contact_id IS DISTINCT FROM OLD.contact_id
       OR NEW.channel_id IS DISTINCT FROM OLD.channel_id
       OR NEW.wa_mode IS DISTINCT FROM OLD.wa_mode  -- 136
       OR NEW.coordinator_phones IS DISTINCT FROM OLD.coordinator_phones THEN  -- 142
      RAISE EXCEPTION 'public.submission_groups: the group identity is fixed (id, account_id, submission_ref, contact_id, channel_id, wa_mode, coordinator_phones; UPDATE refused)'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF OLD.wa_mode = 'none' AND (NEW.wa_group_id IS NOT NULL OR NEW.wa_create_claim IS NOT NULL) THEN
      RAISE EXCEPTION 'public.submission_groups: a submission without a WhatsApp group never gets one (UPDATE refused)'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF OLD.wa_group_id IS NOT NULL AND NEW.wa_group_id IS DISTINCT FROM OLD.wa_group_id THEN
      RAISE EXCEPTION 'public.submission_groups: the WhatsApp group id is fixed once set (UPDATE refused)'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF OLD.wa_group_id IS NULL AND NEW.wa_group_id IS NOT NULL
       AND (OLD.status <> 'ACTIVE' OR OLD.wa_create_claim IS NULL) THEN
      RAISE EXCEPTION 'public.submission_groups: attaching a WhatsApp group requires a create claim (UPDATE refused)'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF OLD.status = 'ACTIVE' THEN
      RETURN NEW;
    END IF;
    -- 267: a later status of the submission is still recorded.
    IF NEW.submission_status IS NOT NULL
       AND (to_jsonb(NEW) - 'submission_status' - 'submission_status_at')
         = (to_jsonb(OLD) - 'submission_status' - 'submission_status_at') THEN
      RETURN NEW;
    END IF;
    IF OLD.wa_closed_at IS NULL
       AND (to_jsonb(NEW) - 'wa_closed_at' - 'wa_close_error') = (to_jsonb(OLD) - 'wa_closed_at' - 'wa_close_error') THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'public.submission_groups: % refused (groups are archived, never changed after ENDED or deleted)', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

-- Moves a waiting group to another number, only for the holder of its create
-- claim. False: nothing changed.
CREATE OR REPLACE FUNCTION public.sg_move_create(p_group uuid, p_token uuid, p_channel uuid)
RETURNS boolean
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH u AS (
    UPDATE public.submission_groups g
       SET channel_id = p_channel
     WHERE g.id = p_group AND g.wa_create_claim = p_token
       AND g.status = 'ACTIVE' AND g.wa_mode = 'group' AND g.wa_group_id IS NULL
       AND g.channel_id <> p_channel
       AND EXISTS (SELECT 1 FROM public.whatsapp_config w
                    WHERE w.id = p_channel AND w.account_id = g.account_id
                      AND w.provider = 'whapi' AND NOT w.is_personal
                      AND w.status IS DISTINCT FROM 'disconnected')
    RETURNING 1)
  SELECT EXISTS (SELECT 1 FROM u)
$$;

COMMENT ON FUNCTION public.sg_move_create(uuid, uuid, uuid) IS
  'Moves a submission group that has no WhatsApp group yet to another connected Whapi number of its workspace, for the holder of its create claim (441). False: not moved.';

REVOKE ALL ON FUNCTION public.sg_move_create(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.sg_move_create(uuid, uuid, uuid) TO service_role;

RESET lock_timeout;
