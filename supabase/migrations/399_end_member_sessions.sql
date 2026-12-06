-- ============================================================
-- 399 — end every session of a login (an admin's password reset,
-- a deactivation that bans the login).
--
-- An owner or admin who sets a member's password (140) usually does it
-- because the login may be in someone else's hands. Whether GoTrue's
-- admin password change ends the person's sessions differs between its
-- versions, so a stolen session could keep refreshing as if nothing
-- had happened. A ban (069/199)
-- stops a refresh while it lasts, but the sessions outlive it and come
-- back with an unban.
--
-- end_member_sessions(p_user_id) deletes the login's rows in
-- auth.sessions (GoTrue's refresh tokens go with them, ON DELETE
-- CASCADE) and any refresh token left without a session (older GoTrue).
-- A token already issued still works until it expires (the project's
-- JWT expiry, an hour by default); nothing can refresh it. Workspace
-- data is refused at once anyway for a deactivated profile:
-- current_account_id() and current_role_rank() skip it.
--
-- Service role only, called by the app after the change itself was
-- authorised (authorize_member_password_change, the members route's
-- role checks). Returns the number of sessions ended.
--
-- The owner of this function needs DELETE on auth.sessions and
-- auth.refresh_tokens. A Supabase project's postgres role has it; where
-- it does not, the call fails, the app logs it, and the reset or
-- deactivation still stands (see the NOTICE below). Re-runnable.
-- ============================================================

CREATE OR REPLACE FUNCTION public.end_member_sessions(p_user_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  n integer := 0;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'end_member_sessions: no user' USING ERRCODE = '22023';
  END IF;

  IF to_regclass('auth.sessions') IS NOT NULL THEN
    DELETE FROM auth.sessions WHERE user_id = p_user_id;
    GET DIAGNOSTICS n = ROW_COUNT;
  END IF;
  -- refresh_tokens.user_id is varchar in GoTrue.
  IF to_regclass('auth.refresh_tokens') IS NOT NULL THEN
    DELETE FROM auth.refresh_tokens WHERE user_id = p_user_id::text;
  END IF;
  RETURN n;
END;
$$;

REVOKE ALL ON FUNCTION public.end_member_sessions(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.end_member_sessions(uuid) TO service_role;

DO $$
BEGIN
  IF to_regclass('auth.sessions') IS NOT NULL
     AND NOT has_table_privilege(current_user, 'auth.sessions', 'DELETE') THEN
    RAISE NOTICE '399: % cannot delete from auth.sessions; end_member_sessions will fail until it can (GRANT DELETE ON auth.sessions, auth.refresh_tokens TO %)', current_user, current_user;
  END IF;
END $$;
