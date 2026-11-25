-- 321: what a signed-in person's own database session may reach.
--
-- PostgREST hands the browser's key straight to the database, so these are
-- the last line. 1. An invitation was redeemable by its stored hash, which
-- every admin could read (287 added the token functions and left the hash
-- ones open). 2. An admin could clear revoked_at and bring a revoked API key
-- back under its maker's name. 3. profiles took any column the guard does not
-- name (role, beta_features): people change their own name and picture, and
-- nothing else. 4. A login could hold any number of push devices, and the
-- shared dispatcher walked them all. 5. The anonymous role held the default
-- Supabase grants on 50 tables, and authenticated could TRUNCATE.
--
-- Re-run after 057, 105, 175, 287 or any file that grants again. Safe to run
-- twice. supabase/ci/verify-session-grants.sql asserts it.

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '321 must be applied by a superuser or BYPASSRLS role';
  END IF;
  IF to_regprocedure('public.redeem_invitation_token(text)') IS NULL THEN
    RAISE EXCEPTION '321: apply 287_admin_rules.sql first';
  END IF;
END $$;

-- ---------- 1. Invitations ----------
-- The token wrappers are SECURITY DEFINER: their owner keeps EXECUTE.
REVOKE EXECUTE ON FUNCTION public.redeem_invitation(text), public.peek_invitation(text)
  FROM PUBLIC, anon, authenticated;
-- A REVOKE and what is granted again are one statement everywhere below: a
-- lost connection in between would leave people without either.
DO $$ BEGIN
  REVOKE ALL ON TABLE public.account_invitations FROM anon, authenticated;
  GRANT SELECT (id, account_id, role, created_by_user_id, label, created_at, expires_at, accepted_at,
                accepted_by_user_id) ON TABLE public.account_invitations TO authenticated;
  GRANT INSERT (account_id, token_hash, role, created_by_user_id, label, expires_at)
    ON TABLE public.account_invitations TO authenticated;
  GRANT DELETE ON TABLE public.account_invitations TO authenticated;
END $$;

-- ---------- 2. A revoked API key stays revoked ----------
CREATE OR REPLACE FUNCTION public.api_key_stays_revoked()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
BEGIN
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
     AND (NEW.revoked_at IS NULL OR current_user IN ('authenticated', 'anon')) THEN
    RAISE EXCEPTION 'A revoked API key cannot be used again; create a new one'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.api_key_stays_revoked() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS api_key_stays_revoked ON public.api_keys;
CREATE TRIGGER api_key_stays_revoked BEFORE UPDATE OF revoked_at ON public.api_keys
  FOR EACH ROW EXECUTE FUNCTION public.api_key_stays_revoked();

-- ---------- 3. profiles: a person's name and picture ----------
DO $$ BEGIN
  REVOKE ALL ON TABLE public.profiles FROM anon, authenticated;
  GRANT SELECT ON TABLE public.profiles TO authenticated;
  GRANT UPDATE (full_name, avatar_url) ON TABLE public.profiles TO authenticated;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'profiles_identity_length'
                  AND conrelid = 'public.profiles'::regclass) THEN
    ALTER TABLE public.profiles ADD CONSTRAINT profiles_identity_length CHECK (
      char_length(coalesce(full_name, '')) <= 200 AND char_length(coalesce(avatar_url, '')) <= 2048
    ) NOT VALID;
  END IF;
  -- A row that is longer is refused its next change, the server's too.
  BEGIN
    ALTER TABLE public.profiles VALIDATE CONSTRAINT profiles_identity_length;
  EXCEPTION WHEN check_violation THEN
    RAISE NOTICE '321: % profiles have a name over 200 or a picture address over 2048 characters: shorten them',
      (SELECT count(*) FROM public.profiles
        WHERE char_length(coalesce(full_name, '')) > 200 OR char_length(coalesce(avatar_url, '')) > 2048);
  END;
END $$;

-- ---------- 4. Push devices ----------
-- The oldest go when a person registers more than 20 browsers.
CREATE OR REPLACE FUNCTION public.push_subscriptions_cap()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('push_subscriptions:' || NEW.user_id::text, 0));
  DELETE FROM public.push_subscriptions s
   WHERE s.user_id = NEW.user_id
     AND s.id IN (
       SELECT o.id FROM public.push_subscriptions o
        WHERE o.user_id = NEW.user_id
        ORDER BY greatest(o.created_at, coalesce(o.last_success_at, o.created_at)) DESC, o.id
        OFFSET 19
     );
  RETURN NEW;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.push_subscriptions_cap() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS push_subscriptions_cap ON public.push_subscriptions;
CREATE TRIGGER push_subscriptions_cap BEFORE INSERT ON public.push_subscriptions
  FOR EACH ROW EXECUTE FUNCTION public.push_subscriptions_cap();
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'push_subscriptions_shape'
                  AND conrelid = 'public.push_subscriptions'::regclass) THEN
    ALTER TABLE public.push_subscriptions ADD CONSTRAINT push_subscriptions_shape CHECK (
      char_length(endpoint) <= 2048 AND endpoint LIKE 'https://%'
      AND char_length(p256dh) <= 256 AND p256dh ~ '^[A-Za-z0-9_=-]+$'
      AND char_length(auth) <= 256 AND auth ~ '^[A-Za-z0-9_=-]+$'
      AND char_length(coalesce(user_agent, '')) <= 512
    ) NOT VALID;
  END IF;
END $$;
-- Not once 329 took it away: the server registers devices from then on.
DO $$ BEGIN
  IF has_any_column_privilege('authenticated', 'public.push_subscriptions', 'INSERT') THEN
    REVOKE INSERT ON TABLE public.push_subscriptions FROM authenticated;
    GRANT INSERT (user_id, endpoint, p256dh, auth, user_agent) ON TABLE public.push_subscriptions TO authenticated;
  END IF;
END $$;

-- ---------- 5. Roles ----------
DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT c.oid::regclass AS t, c.relkind
      FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
       AND pg_get_userbyid(c.relowner) IN (current_user, 'postgres')
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
  LOOP
    IF r.relkind = 'S' THEN
      EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM anon', r.t);
    ELSE
      EXECUTE format('REVOKE ALL ON TABLE %s FROM anon', r.t);
      EXECUTE format('REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE %s FROM authenticated', r.t);
      IF current_setting('server_version_num')::int >= 170000 THEN
        EXECUTE format('REVOKE MAINTAIN ON TABLE %s FROM authenticated', r.t);
      END IF;
    END IF;
  END LOOP;
END $$;
-- What a later migration creates: nothing for anon, and no TRUNCATE.
DO $$
DECLARE o name;
BEGIN
  FOREACH o IN ARRAY ARRAY[current_user::name, 'postgres'::name] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = o) AND pg_has_role(current_user, o, 'MEMBER') THEN
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON TABLES FROM anon', o);
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon', o);
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLES FROM authenticated', o);
      IF current_setting('server_version_num')::int >= 170000 THEN
        EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE MAINTAIN ON TABLES FROM authenticated', o);
      END IF;
    END IF;
  END LOOP;
END $$;

RESET lock_timeout;
