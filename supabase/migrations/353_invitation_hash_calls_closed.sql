-- ============================================================
-- 353_invitation_hash_calls_closed.sql — an invitation opens only by
-- its link's token
--
-- 287 added peek_invitation_token / redeem_invitation_token, which take
-- the link's token and hash it in the database, and left the older
-- peek_invitation / redeem_invitation (which take the stored hash)
-- callable for the build before it. 321 revoked the hash form from
-- PUBLIC, anon and authenticated; service_role kept the EXECUTE that 099,
-- 105 and 175 granted it, and re-applying 019, 099, 105, 135 or 175
-- granted the hash form to the client roles again. While it stays
-- callable, anyone who can read a stored hash (an owner or admin reading
-- account_invitations before 321, a leaked backup or export) can redeem
-- someone else's link as themselves.
--
-- So: EXECUTE on the two hash-taking functions is revoked from every
-- client role, service_role included. They stay as the bodies the token
-- wrappers run: those are SECURITY DEFINER, owned by the migration role,
-- which keeps EXECUTE. 019, 099, 105, 135 and 175 now grant the hash form
-- only while the wrappers do not exist yet, so re-applying any of them
-- keeps it closed.
--
-- Apply after 287 and 321. Safe with the current build (no code path
-- calls the hash form; the app calls only the token form, from a
-- session). Re-runnable. Asserted by
-- supabase/ci/verify-invitation-lockdown.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF to_regprocedure('public.peek_invitation_token(text)') IS NULL
     OR to_regprocedure('public.redeem_invitation_token(text)') IS NULL THEN
    RAISE EXCEPTION '353: apply 287_admin_rules.sql first (the token-taking calls replace these)';
  END IF;
END $$;

REVOKE ALL ON FUNCTION public.peek_invitation(text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.redeem_invitation(text) FROM PUBLIC, anon, authenticated, service_role;

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF has_function_privilege(r, 'public.peek_invitation(text)', 'EXECUTE')
       OR has_function_privilege(r, 'public.redeem_invitation(text)', 'EXECUTE') THEN
      RAISE EXCEPTION '353 did not apply completely: % can still call a hash-taking invitation function', r;
    END IF;
  END LOOP;
  -- The token form is untouched: a visitor peeks, a signed-in person redeems.
  IF NOT has_function_privilege('anon', 'public.peek_invitation_token(text)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.peek_invitation_token(text)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.redeem_invitation_token(text)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.redeem_invitation_token(text)', 'EXECUTE') THEN
    RAISE EXCEPTION '353: the token-taking invitation calls are not granted as 287 left them';
  END IF;
END $$;

RESET lock_timeout;
NOTIFY pgrst, 'reload schema';
