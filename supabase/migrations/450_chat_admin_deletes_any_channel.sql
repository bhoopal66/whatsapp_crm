-- ============================================================
-- 450_chat_admin_deletes_any_channel.sql — an owner or admin deletes any
-- team or private channel of their workspace.
--
-- 172 let them delete what shows in their app, so never a private channel
-- they are not in. Settings → Team chat lists those for the audited read
-- (087's chat_admin_read_private), and the delete is offered there now.
--
-- The rest of 172 stands: a team leader or coordinator only a channel they
-- created and can still read; a plain agent, viewer or bank guest none; a
-- DM or deal room never; the exact name typed; one audit row with name,
-- kind and counts, never a message.
--
-- Needs 172. Re-running 172 puts its narrower rule back: run this file
-- again after it. Re-runnable; no BEGIN/COMMIT. Must be applied by a
-- superuser or BYPASSRLS role, like 172.
-- ============================================================

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '450 must be applied by a superuser or BYPASSRLS role (the chat functions own RLS-forced tables)';
  END IF;
  IF to_regprocedure('public.chat_delete_channel(uuid,text)') IS NULL THEN
    RAISE EXCEPTION '450 needs 172_chat_delete_channel.sql: apply it first (nothing was changed)';
  END IF;
END $$;

-- Keeps 172's owner and grants (CREATE OR REPLACE).
CREATE OR REPLACE FUNCTION public.chat_can_delete_channel(p_channel uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT coalesce((
    SELECT c.kind IN ('team','private')
       AND a.internal_chat_enabled
       AND (r.class IN ('owner','admin')   -- 450: in the channel or not
            OR (c.created_by = auth.uid()
                AND public.chat_user_can_read_channel(c.id, auth.uid(), true)
                AND (r.class = 'team_leader'
                     OR (r.class = 'agent'
                         AND EXISTS (SELECT 1 FROM public.coordinator_banks cb
                                      WHERE cb.account_id = c.account_id
                                        AND cb.user_id = auth.uid())))))
      FROM public.chat_channels c
      JOIN public.accounts a ON a.id = c.account_id
      JOIN LATERAL (SELECT public.chat_role_class(c.account_id, auth.uid()) AS class) r ON r.class IS NOT NULL
     WHERE c.id = p_channel), false)
$$;
