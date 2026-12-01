-- Behavioural regression suite for migration 382: a customer's
-- chat-media file is visible (customer_media_visible) to exactly the people
-- who can see a row that uses it, under their own row-level security.
--
-- Fixture: one workspace with an owner and two agents, each agent with
-- their own customer and chat, one message with an attachment in each
-- chat, a contact picture, an upload by the second agent that no row
-- names yet, and another workspace's owner. Asserts:
--   * customer_media_key reads the path of a stored URL (any origin, ?v=),
--     and NULL for another bucket or a non-URL;
--   * for every person and every chat attachment, customer_media_visible
--     equals "they can SELECT a message that names it" (so the rule IS
--     the chats' rule), and the matrix is not vacuous (some yes, some no);
--   * by hand: the owner sees both, each agent their own chat's file,
--     the other workspace neither; the contact picture follows the
--     contact; the uploader alone sees their unsent upload;
--   * SECURITY INVOKER, granted to authenticated, not anon;
--   * the messages lookup is an index probe on the new index.
--
-- ONE statement on purpose (the pinned CLI rejects several). Fixture
-- emails carry their own prefix (pc380-); every write is rolled back by
-- a sentinel.

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000380001';
  u_agent  UUID := '00000000-0000-4000-8000-000000380002';
  u_agent2 UUID := '00000000-0000-4000-8000-000000380003';
  u_other  UUID := '00000000-0000-4000-8000-000000380004';
  a_acct   UUID;
  b_acct   UUID;
  c1 UUID; c2 UUID; cv1 UUID; cv2 UUID;
  dir      TEXT;
  base     CONSTANT TEXT := 'https://db.example/storage/v1/object/public/chat-media/';
  who      RECORD;
  f        TEXT;
  via_fn   BOOLEAN;
  via_rls  BOOLEAN;
  yes_n    INT := 0;
  no_n     INT := 0;
  plan     TEXT := '';
  line     TEXT;
  n        INT := 0;
  failed   TEXT[] := '{}';
BEGIN
  BEGIN
  -- p_sql's first value as p_uid signed in (authenticated), or ERROR.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.pc_as(p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text;
    BEGIN
      PERFORM set_config('request.jwt.claim.sub', p_uid::text, true);
      PERFORM set_config('request.jwt.claims',
        json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
      BEGIN
        SET LOCAL ROLE authenticated;
        EXECUTE p_sql INTO v;
        RESET ROLE;
      EXCEPTION WHEN OTHERS THEN
        RESET ROLE;
        v := 'ERROR ' || SQLSTATE || ': ' || SQLERRM;
      END;
      PERFORM set_config('request.jwt.claim.sub', '', true);
      PERFORM set_config('request.jwt.claims', '', true);
      RETURN coalesce(v, 'NULL');
    END $body$
  $fn$;

  -- 1. The key.
  n := n + 1;
  IF public.customer_media_key(base || 'account-x/inbound/a.jpg') IS DISTINCT FROM 'account-x/inbound/a.jpg'
     OR public.customer_media_key('http://kong:8000/supabase/storage/v1/object/public/chat-media/account-x/avatars/c.jpg?v=9')
          IS DISTINCT FROM 'account-x/avatars/c.jpg'
     OR public.customer_media_key('https://db.example/storage/v1/object/public/flow-media/account-x/a.jpg') IS NOT NULL
     OR public.customer_media_key('not a url') IS NOT NULL
     OR public.customer_media_key(NULL) IS NOT NULL THEN
    failed := failed || 'customer_media_key'::text;
  END IF;

  -- 2. Fixture.
  INSERT INTO auth.users (id, email) VALUES
    (u_owner,  'pc380-owner@example.invalid'),
    (u_agent,  'pc380-agent@example.invalid'),
    (u_agent2, 'pc380-agent2@example.invalid'),
    (u_other,  'pc380-other@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_other;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision separate accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent'
   WHERE user_id IN (u_agent, u_agent2);
  dir := 'account-' || a_acct || '/';

  INSERT INTO contacts (account_id, user_id, phone, name, avatar_url)
    VALUES (a_acct, u_agent, '971500380001', 'pc-one', NULL) RETURNING id INTO c1;
  INSERT INTO contacts (account_id, user_id, phone, name)
    VALUES (a_acct, u_agent2, '971500380002', 'pc-two') RETURNING id INTO c2;
  UPDATE contacts SET avatar_url = base || dir || 'avatars/' || c1 || '.jpg?v=1' WHERE id = c1;
  INSERT INTO conversations (account_id, user_id, contact_id)
    VALUES (a_acct, u_agent, c1) RETURNING id INTO cv1;
  INSERT INTO conversations (account_id, user_id, contact_id)
    VALUES (a_acct, u_agent2, c2) RETURNING id INTO cv2;
  INSERT INTO messages (conversation_id, sender_type, sender_id, content_type, content_text, media_url) VALUES
    (cv1, 'customer', NULL, 'image', 'one', base || dir || 'inbound/pc380-one.jpg'),
    (cv2, 'customer', NULL, 'image', 'two', base || dir || 'inbound/pc380-two.jpg');
  INSERT INTO storage.objects (bucket_id, name, owner, owner_id)
    VALUES ('chat-media', dir || 'staged/pc380-unsent.jpg', u_agent2, u_agent2::text);

  -- 3. Equivalence: the function answers what the messages policy shows.
  FOR who IN SELECT unnest(ARRAY[u_owner, u_agent, u_agent2, u_other]) AS uid LOOP
    FOREACH f IN ARRAY ARRAY['inbound/pc380-one.jpg', 'inbound/pc380-two.jpg'] LOOP
      via_fn := pg_temp.pc_as(who.uid, format('SELECT public.customer_media_visible(%L)::text', dir || f)) = 'true';
      via_rls := pg_temp.pc_as(who.uid, format(
        'SELECT (count(*) > 0)::text FROM public.messages WHERE media_url = %L', base || dir || f)) = 'true';
      n := n + 1;
      IF via_fn IS DISTINCT FROM via_rls THEN
        failed := failed || format('%s / %s: function %s, messages %s', who.uid, f, via_fn, via_rls);
      END IF;
      IF via_fn THEN yes_n := yes_n + 1; ELSE no_n := no_n + 1; END IF;
    END LOOP;
  END LOOP;
  n := n + 1;
  IF yes_n = 0 OR no_n = 0 THEN
    failed := failed || format('vacuous matrix: %s yes, %s no', yes_n, no_n);
  END IF;

  -- 4. By hand.
  n := n + 1;
  IF pg_temp.pc_as(u_owner, format('SELECT (public.customer_media_visible(%L) AND public.customer_media_visible(%L))::text',
        dir || 'inbound/pc380-one.jpg', dir || 'inbound/pc380-two.jpg')) <> 'true' THEN
    failed := failed || 'the owner does not see both chats'' files'::text;
  END IF;
  n := n + 1;
  IF pg_temp.pc_as(u_agent, format('SELECT public.customer_media_visible(%L)::text', dir || 'inbound/pc380-one.jpg')) <> 'true' THEN
    failed := failed || 'an agent does not see their own chat''s file'::text;
  END IF;
  n := n + 1;
  IF pg_temp.pc_as(u_other, format('SELECT (public.customer_media_visible(%L) OR public.customer_media_visible(%L))::text',
        dir || 'inbound/pc380-one.jpg', dir || 'inbound/pc380-two.jpg')) <> 'false' THEN
    failed := failed || 'another workspace sees a file'::text;
  END IF;
  n := n + 1;
  IF pg_temp.pc_as(u_agent, format('SELECT public.customer_media_visible(%L)::text', dir || 'avatars/' || c1 || '.jpg')) <> 'true'
     OR pg_temp.pc_as(u_other, format('SELECT public.customer_media_visible(%L)::text', dir || 'avatars/' || c1 || '.jpg')) <> 'false'
     OR pg_temp.pc_as(u_agent, format('SELECT public.customer_media_visible(%L)::text', dir || 'avatars/' || c1 || '.jpg'))
          IS DISTINCT FROM pg_temp.pc_as(u_agent, format('SELECT (count(*) > 0)::text FROM public.contacts WHERE id = %L', c1)) THEN
    failed := failed || 'a contact picture does not follow the contact'::text;
  END IF;
  n := n + 1;
  IF pg_temp.pc_as(u_agent2, format('SELECT public.customer_media_visible(%L)::text', dir || 'staged/pc380-unsent.jpg')) <> 'true'
     OR pg_temp.pc_as(u_agent, format('SELECT public.customer_media_visible(%L)::text', dir || 'staged/pc380-unsent.jpg')) <> 'false' THEN
    failed := failed || 'an unsent upload is not its uploader''s alone'::text;
  END IF;
  n := n + 1;
  IF pg_temp.pc_as(u_owner, 'SELECT (public.customer_media_visible(NULL) OR public.customer_media_visible(''''))::text') <> 'false'
     OR pg_temp.pc_as(u_owner, format('SELECT public.customer_media_visible(%L)::text', dir || 'inbound/nothing.jpg')) <> 'false' THEN
    failed := failed || 'an empty or unused path is visible'::text;
  END IF;

  -- 5. Grants and kind.
  n := n + 1;
  IF has_function_privilege('anon', 'public.customer_media_visible(text)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.customer_media_visible(text)', 'EXECUTE')
     OR (SELECT prosecdef FROM pg_proc WHERE oid = 'public.customer_media_visible(text)'::regprocedure) THEN
    failed := failed || 'grants or SECURITY INVOKER'::text;
  END IF;

  -- 6. The messages branch is an index probe.
  SET LOCAL enable_seqscan = off;
  FOR line IN EXECUTE format('EXPLAIN (FORMAT TEXT) SELECT 1 FROM public.messages m
                   WHERE m.media_url LIKE ''%%/chat-media/%%''
                     AND public.customer_media_key(m.media_url) = %L', dir || 'inbound/pc380-one.jpg') LOOP
    plan := plan || line || ' ';
  END LOOP;
  RESET enable_seqscan;
  n := n + 1;
  IF plan !~ 'messages_customer_media_key_idx' THEN
    failed := failed || ('the messages lookup does not use its index: ' || plan);
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT380', MESSAGE = 'verify-chat-media-per-chat rollback';
  EXCEPTION WHEN SQLSTATE 'ZT380' THEN
    NULL;
  END;

  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'verify-chat-media-per-chat: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'verify-chat-media-per-chat: % checks passed', n;
END $verify$;
