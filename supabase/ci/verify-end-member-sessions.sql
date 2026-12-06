-- Regression check for migration 399: end_member_sessions ends every
-- session of one login (and its refresh tokens, a session-less one
-- included), touches no other login, and is callable by the service
-- role only. ONE statement; rolled back by the sentinel at its end.

DO $verify$
DECLARE
  u     CONSTANT uuid := '00000000-0000-4000-8000-000000399001';
  other CONSTANT uuid := '00000000-0000-4000-8000-000000399002';
  s1    CONSTANT uuid := '00000000-0000-4000-8000-000000399011';
  s2    CONSTANT uuid := '00000000-0000-4000-8000-000000399012';
  s3    CONSTANT uuid := '00000000-0000-4000-8000-000000399013';
  r TEXT;
  n INT;
  failed TEXT[] := '{}';
BEGIN
  -- 1. Only the service role may call it.
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF has_function_privilege(r, 'public.end_member_sessions(uuid)', 'EXECUTE') THEN
      failed := failed || (r || ' can call end_member_sessions');
    END IF;
  END LOOP;
  IF NOT has_function_privilege('service_role', 'public.end_member_sessions(uuid)', 'EXECUTE') THEN
    failed := failed || 'service_role cannot call end_member_sessions'::text;
  END IF;

  BEGIN
    INSERT INTO auth.users (id, email) VALUES
      (u, 'ems399-a@example.invalid'), (other, 'ems399-b@example.invalid');
    INSERT INTO auth.sessions (id, user_id) VALUES (s1, u), (s2, u), (s3, other);
    INSERT INTO auth.refresh_tokens (user_id, session_id, revoked) VALUES
      (u::text, s1, false), (u::text, s2, false),
      (u::text, NULL, false),          -- older GoTrue: no session
      (other::text, s3, false);

    -- 2. A signed-in caller is refused before the body runs.
    BEGIN
      SET LOCAL ROLE authenticated;
      PERFORM public.end_member_sessions(other);
      RESET ROLE;
      failed := failed || 'authenticated ended a login''s sessions'::text;
    EXCEPTION WHEN insufficient_privilege THEN
      RESET ROLE;
    END;

    -- 3. The service role ends this login's sessions, and only these.
    SET LOCAL ROLE service_role;
    n := public.end_member_sessions(u);
    RESET ROLE;
    IF n <> 2 THEN failed := failed || ('returned ' || n || ', not 2'); END IF;
    IF EXISTS (SELECT 1 FROM auth.sessions WHERE user_id = u) THEN
      failed := failed || 'a session of the login is left'::text; END IF;
    IF EXISTS (SELECT 1 FROM auth.refresh_tokens WHERE user_id = u::text) THEN
      failed := failed || 'a refresh token of the login is left'::text; END IF;
    IF NOT EXISTS (SELECT 1 FROM auth.sessions WHERE id = s3)
       OR NOT EXISTS (SELECT 1 FROM auth.refresh_tokens WHERE user_id = other::text) THEN
      failed := failed || 'another login lost its session'::text; END IF;

    -- 4. Nothing left to end is not an error; no user is.
    SET LOCAL ROLE service_role;
    n := public.end_member_sessions(u);
    RESET ROLE;
    IF n <> 0 THEN failed := failed || ('second call returned ' || n); END IF;
    BEGIN
      PERFORM public.end_member_sessions(NULL);
      failed := failed || 'a NULL user was accepted'::text;
    EXCEPTION WHEN invalid_parameter_value THEN NULL;
    END;

    RAISE EXCEPTION 'EMS399_ROLLBACK';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'EMS399_ROLLBACK' THEN RAISE; END IF;
  END;

  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-end-member-sessions: % failed: %', cardinality(failed), array_to_string(failed, '; ');
  END IF;
  RAISE NOTICE 'verify-end-member-sessions: ok';
END $verify$;
