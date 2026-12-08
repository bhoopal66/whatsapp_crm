-- Behavioural regression suite for migration 382: a customer's
-- chat-media file is visible (customer_media_visible) to exactly the people
-- who can see a row that uses it, under their own row-level security.
--
-- Fixture: one workspace with an owner and two agents, each agent with
-- their own customer and chat, one message with an attachment in each
-- chat, a contact picture, an upload by the second agent that no row
-- names yet, and another workspace's owner. Around them: an admin, the
-- first agent's team leader, the second agent's team leader; a personal
-- chat on the first agent's personal number; a WhatsApp group the first
-- agent made; an ACTIVE submission group with the first agent on its
-- list, an ENDED one, and a post_end row on the ACTIVE one (only
-- reachable with the guard off); a customer document on the second
-- agent's chat; a template and a broadcast with a header file each. Each
-- holds one file only its own row names. Asserts:
--   * customer_media_key reads the path of a stored URL (any origin, ?v=),
--     and NULL for another bucket or a non-URL;
--   * for every person and every file, customer_media_visible equals
--     "they can SELECT a row of the file's own table that names it"
--     (messages, customer_documents, whatsapp_group_messages,
--     submission_group_messages, message_templates, broadcasts), so the
--     rule IS each table's rule, and the matrix is not vacuous (some yes,
--     some no);
--   * by hand: the owner sees both, each agent their own chat's file,
--     the other workspace neither; the contact picture follows the
--     contact; the uploader alone sees their unsent upload;
--   * by hand, the whole person x file matrix of the fixture above: a
--     leader sees their team's chats, not another team's; a personal chat
--     shows to its number's owner, their leader and admins only; a group
--     file follows the group; a relinked group message is followed to its
--     new link and the old one goes dark; an ENDED group's files and a
--     post_end row are visible to no one, the owner included (the app
--     serves those with signed passes); a customer document follows its
--     own policy; a template's or a broadcast's header shows to the whole
--     workspace and to no other;
--   * SECURITY INVOKER, granted to authenticated, not anon;
--   * (407) the lookup private.customer_media_rows decides nothing: with
--     a lookup that names EVERY row of every table (a row of each of the
--     seven, or a branch would be skipped and prove nothing), the whole
--     person x file matrix is unchanged;
--   * (407) the lookup as 407 made it: SECURITY DEFINER, owned by a role
--     that bypasses row-level security, search_path pinned, in a schema
--     of its own, for authenticated only, nothing of that name in public,
--     and its seven reads keep 382's partial predicate (without it 382's
--     partial indexes cannot serve them);
--   * (407) the read the lookup makes (written out again here) is a probe
--     of 382's index, and under a PERSON's row-level security a branch
--     tests the id before the policy and never walks 382's index (the old
--     check read the plan as the migration owner, past row-level
--     security, and matched the index name only, so it never saw the
--     walk);
--   * (407) each of the function's seven branches is "one of the lookup's
--     rows AND it names the file", and none repeats 382's partial
--     predicate (with it the planner walks 382's index again);
--   * (407) without its lookup, or with one that does not fit the tables
--     (an id of another type), the function refuses with 55000, never
--     42883, which /api/media would read as "382 is not applied".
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
  u_admin  UUID := '00000000-0000-4000-8000-000000380005';
  u_lead   UUID := '00000000-0000-4000-8000-000000380006';
  u_lead2  UUID := '00000000-0000-4000-8000-000000380007';
  a_acct   UUID;
  b_acct   UUID;
  c1 UUID; c2 UUID; cv1 UUID; cv2 UUID;
  t1 UUID; t2 UUID; w_co UUID; w_pn UUID; c_p UUID; cv_p UUID;
  wg UUID; wgm UUID; sg_act UUID; sg_end_id UUID; f_doc UUID;
  acl      JSONB;
  people   UUID[];
  files    TEXT[] := ARRAY[
    'inbound/pc380-one.jpg', 'inbound/pc380-two.jpg', 'inbound/pc380-personal.jpg',
    'inbound/pc380-doc.pdf', 'groups/pc380-wg.jpg', 'groups/pc380-wg-new.jpg',
    'groups/pc380-wg-old.jpg', 'groups/pc380-sg-active.jpg', 'groups/pc380-sg-ended.jpg',
    'groups/pc380-sg-after.jpg', 'groups/pc380-sg-postend.jpg',
    'staged/pc380-tpl.jpg', 'staged/pc380-bc.jpg'];
  -- The table (and column) whose row names files[i].
  tabs     TEXT[] := ARRAY[
    'messages WHERE media_url', 'messages WHERE media_url', 'messages WHERE media_url',
    'customer_documents WHERE media_url', 'whatsapp_group_messages WHERE media ->> ''link''',
    'whatsapp_group_messages WHERE media ->> ''link''', 'whatsapp_group_messages WHERE media ->> ''link''',
    'submission_group_messages WHERE media ->> ''link''', 'submission_group_messages WHERE media ->> ''link''',
    'submission_group_messages WHERE media ->> ''link''', 'submission_group_messages WHERE media ->> ''link''',
    'message_templates WHERE header_media_url', 'broadcasts WHERE header_media_url'];
  want     UUID[];
  i        INT;
  p        UUID;
  dir      TEXT;
  base     CONSTANT TEXT := 'https://db.example/storage/v1/object/public/chat-media/';
  via_fn   BOOLEAN;
  via_rls  BOOLEAN;
  yes_n    INT := 0;
  no_n     INT := 0;
  plan     TEXT := '';
  line     TEXT;
  pass     INT;
  note     TEXT;
  ids      UUID[];
  look     RECORD;
  src      TEXT;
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
  -- The plan of p_sql as p_uid signed in (authenticated), a line a node.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.pc_plan_as(p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text := ''; l text;
    BEGIN
      PERFORM set_config('request.jwt.claim.sub', p_uid::text, true);
      PERFORM set_config('request.jwt.claims',
        json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
      BEGIN
        SET LOCAL ROLE authenticated;
        FOR l IN EXECUTE 'EXPLAIN (COSTS OFF) ' || p_sql LOOP
          v := v || l || E'\n';
        END LOOP;
        RESET ROLE;
      EXCEPTION WHEN OTHERS THEN
        RESET ROLE;
        v := 'ERROR ' || SQLSTATE || ': ' || SQLERRM;
      END;
      PERFORM set_config('request.jwt.claim.sub', '', true);
      PERFORM set_config('request.jwt.claims', '', true);
      RETURN v;
    END $body$
  $fn$;
  -- customer_media_visible(p_path) as p_uid.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.pc_sees(p_uid uuid, p_path text)
    RETURNS text LANGUAGE sql AS $body$
      SELECT pg_temp.pc_as(p_uid, format('SELECT public.customer_media_visible(%L)::text', p_path))
    $body$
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
    (u_other,  'pc380-other@example.invalid'),
    (u_admin,  'pc380-admin@example.invalid'),
    (u_lead,   'pc380-lead@example.invalid'),
    (u_lead2,  'pc380-lead2@example.invalid')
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

  -- Teams: the lead leads the first agent, lead2 the second.
  UPDATE profiles SET account_id = a_acct, account_role = 'admin' WHERE user_id = u_admin;
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id IN (u_lead, u_lead2);
  INSERT INTO teams (account_id, name, leader_user_id) VALUES (a_acct, 'pc380 team one', u_lead) RETURNING id INTO t1;
  INSERT INTO team_members (team_id, user_id, account_id) VALUES (t1, u_agent, a_acct);
  INSERT INTO teams (account_id, name, leader_user_id) VALUES (a_acct, 'pc380 team two', u_lead2) RETURNING id INTO t2;
  INSERT INTO team_members (team_id, user_id, account_id) VALUES (t2, u_agent2, a_acct);

  -- A personal chat on the first agent's personal number (190, 191).
  UPDATE profiles SET may_connect_personal_whatsapp = true WHERE user_id = u_agent;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_personal)
    VALUES (u_agent, a_acct, 'openwa', 'pc380-sess-p', 't', true) RETURNING id INTO w_pn;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
    VALUES (u_owner, a_acct, 'whapi', 'PC380-A1', 'x', 'connected', true) RETURNING id INTO w_co;
  INSERT INTO contacts (account_id, user_id, phone, name)
    VALUES (a_acct, u_agent, '971500380003', 'pc-personal') RETURNING id INTO c_p;
  PERFORM set_config('request.jwt.claim.sub', u_owner::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u_owner, 'role', 'authenticated')::text, true);
  INSERT INTO conversations (account_id, user_id, contact_id, channel_id, personal_owner_id)
    VALUES (a_acct, u_agent, c_p, w_pn, u_agent) RETURNING id INTO cv_p;
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '', true);
  -- Without a signed-in caller: a customer message is the webhook's.
  INSERT INTO messages (conversation_id, sender_type, sender_id, content_type, content_text, media_url)
    VALUES (cv_p, 'customer', NULL, 'image', 'personal', base || dir || 'inbound/pc380-personal.jpg');

  -- A customer document on the second agent's chat, named by no message.
  INSERT INTO customer_doc_folders (account_id, contact_id, ref)
    VALUES (a_acct, c2, 'TC-PC380') RETURNING id INTO f_doc;
  INSERT INTO customer_documents (account_id, folder_id, contact_id, conversation_id,
                                  source, kind, media_url, received_at)
    VALUES (a_acct, f_doc, c2, cv2, 'chat', 'document', base || dir || 'inbound/pc380-doc.pdf', now());

  -- A WhatsApp group the first agent made (114), one file, and one
  -- message relinked after insert.
  INSERT INTO whatsapp_groups (account_id, channel_id, wa_group_id, name, created_by, our_role)
    VALUES (a_acct, w_co, '120363000000380001@g.us', 'pc380 group', u_agent, 'admin') RETURNING id INTO wg;
  INSERT INTO whatsapp_group_messages (account_id, group_id, wa_message_id, direction, type, body, media)
    VALUES (a_acct, wg, 'pc380-wg-1', 'in', 'image', 'g',
            jsonb_build_object('link', base || dir || 'groups/pc380-wg.jpg'));
  INSERT INTO whatsapp_group_messages (account_id, group_id, wa_message_id, direction, type, body, media)
    VALUES (a_acct, wg, 'pc380-wg-2', 'in', 'image', 'r',
            jsonb_build_object('link', base || dir || 'groups/pc380-wg-old.jpg'))
    RETURNING id INTO wgm;
  n := n + 1;
  IF pg_temp.pc_sees(u_owner, dir || 'groups/pc380-wg-old.jpg') <> 'true' THEN
    failed := failed || 'before the relink, the owner does not see the group file'::text;
  END IF;
  UPDATE whatsapp_group_messages
     SET media = jsonb_build_object('link', base || dir || 'groups/pc380-wg-new.jpg')
   WHERE id = wgm;

  -- Submission groups (115): one ACTIVE with the first agent on its list,
  -- one ENDED (a file from before its end, one from after: post_end),
  -- and a post_end row on the ACTIVE one, reachable only with the guard
  -- off, so the policy's own NOT post_end is what hides it.
  acl := jsonb_build_array(jsonb_build_object('user_id', u_agent, 'label', 'agent'));
  sg_act := (SELECT o.group_id FROM sg_open(a_acct, 'PC380-SG-1', c1, NULL, 'one', NULL, acl, NULL, 'none') o);
  sg_end_id := (SELECT o.group_id FROM sg_open(a_acct, 'PC380-SG-2', c1, NULL, 'two', NULL, acl, NULL, 'none') o);
  IF sg_act IS NULL OR sg_end_id IS NULL THEN
    RAISE EXCEPTION 'fixture: sg_open returned no group (% / %)', sg_act, sg_end_id;
  END IF;
  INSERT INTO submission_group_messages (group_id, account_id, direction, sender_wa_id, sender_kind, type, body, wa_message_id, media)
    VALUES (sg_act, a_acct, 'in', '971500380001', 'customer', 'image', 'a', 'pc380-sg-1',
            jsonb_build_object('link', base || dir || 'groups/pc380-sg-active.jpg')),
           (sg_end_id, a_acct, 'in', '971500380001', 'customer', 'image', 'e', 'pc380-sg-2',
            jsonb_build_object('link', base || dir || 'groups/pc380-sg-ended.jpg'));
  IF sg_end(sg_end_id, 'pc380') IS NOT TRUE THEN
    RAISE EXCEPTION 'fixture: sg_end refused';
  END IF;
  INSERT INTO submission_group_messages (group_id, account_id, direction, sender_wa_id, sender_kind, type, body, wa_message_id, media)
    VALUES (sg_end_id, a_acct, 'in', '971500380001', 'customer', 'image', 'x', 'pc380-sg-3',
            jsonb_build_object('link', base || dir || 'groups/pc380-sg-after.jpg'));
  ALTER TABLE submission_group_messages DISABLE TRIGGER submission_group_messages_guard;
  INSERT INTO submission_group_messages (group_id, account_id, direction, sender_wa_id, sender_kind, type, body, wa_message_id, media, post_end)
    VALUES (sg_act, a_acct, 'in', '971500380001', 'customer', 'image', 'p', 'pc380-sg-4',
            jsonb_build_object('link', base || dir || 'groups/pc380-sg-postend.jpg'), true);
  ALTER TABLE submission_group_messages ENABLE TRIGGER submission_group_messages_guard;

  -- A template and a broadcast, each with a header file of its own (an
  -- upload the composer staged). Their rows show to the whole workspace.
  INSERT INTO message_templates (account_id, user_id, name, body_text, header_type, header_media_url)
    VALUES (a_acct, u_owner, 'pc380_template', 'hello', 'image', base || dir || 'staged/pc380-tpl.jpg');
  INSERT INTO broadcasts (account_id, user_id, name, template_name, header_media_url)
    VALUES (a_acct, u_owner, 'pc380 broadcast', 'pc380_template', base || dir || 'staged/pc380-bc.jpg');

  -- The fixture is what the expectations assume (read as the migration
  -- owner, past row-level security): every file's row exists once.
  n := n + 1;
  IF (SELECT status FROM submission_groups WHERE id = sg_act) IS DISTINCT FROM 'ACTIVE'
     OR (SELECT status FROM submission_groups WHERE id = sg_end_id) IS DISTINCT FROM 'ENDED'
     OR (SELECT string_agg(wa_message_id || ':' || post_end, ',' ORDER BY wa_message_id)
           FROM submission_group_messages WHERE group_id IN (sg_act, sg_end_id))
          IS DISTINCT FROM 'pc380-sg-1:false,pc380-sg-2:false,pc380-sg-3:true,pc380-sg-4:true'
     OR (SELECT count(*) FROM whatsapp_group_messages WHERE media ->> 'link' = base || dir || 'groups/pc380-wg-old.jpg') <> 0
     OR (SELECT count(*) FROM whatsapp_group_messages WHERE media ->> 'link' = base || dir || 'groups/pc380-wg-new.jpg') <> 1
     OR (SELECT count(*) FROM customer_documents WHERE media_url = base || dir || 'inbound/pc380-doc.pdf') <> 1
     OR (SELECT count(*) FROM messages WHERE media_url = base || dir || 'inbound/pc380-personal.jpg') <> 1
     OR (SELECT count(*) FROM message_templates WHERE header_media_url = base || dir || 'staged/pc380-tpl.jpg') <> 1
     OR (SELECT count(*) FROM broadcasts WHERE header_media_url = base || dir || 'staged/pc380-bc.jpg') <> 1 THEN
    failed := failed || 'fixture: a file''s row is not as built'::text;
  END IF;

  people := ARRAY[u_owner, u_admin, u_lead, u_lead2, u_agent, u_agent2, u_other];

  -- 3. Equivalence: the function answers what each file's own table
  --    shows the person under their row-level security.
  FOREACH p IN ARRAY people LOOP
    FOR i IN 1 .. array_length(files, 1) LOOP
      via_fn := pg_temp.pc_sees(p, dir || files[i]) = 'true';
      via_rls := pg_temp.pc_as(p, format(
        'SELECT (count(*) > 0)::text FROM public.%s = %L', tabs[i], base || dir || files[i])) = 'true';
      n := n + 1;
      IF via_fn IS DISTINCT FROM via_rls THEN
        failed := failed || format('%s / %s: function %s, %s %s', p, files[i], via_fn,
                                   split_part(tabs[i], ' ', 1), via_rls);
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

  -- 4b. By hand, every person and every file: who should see it.
  n := n + 1;
  IF pg_temp.pc_sees(u_owner, dir || 'groups/pc380-wg-new.jpg') <> 'true'
     OR pg_temp.pc_sees(u_owner, dir || 'groups/pc380-wg-old.jpg') <> 'false' THEN
    failed := failed || 'a relinked group message is not followed to its new link (or the old one still shows)'::text;
  END IF;
  -- 4c. (407) The lookup as 407 made it, read HERE because pass 2 below
  --     puts a stand-in in its place: SECURITY DEFINER, owned by a role
  --     that bypasses row-level security (two of its tables FORCE it, so
  --     owning them is not enough to see every row), search_path pinned,
  --     in a schema the API does not serve, for signed-in staff only, and
  --     nothing of its name in public. Its seven reads keep 382's partial
  --     predicate: 382's indexes are partial, and serve only a query that
  --     states it.
  n := n + 1;
  IF to_regprocedure('private.customer_media_rows(text)') IS NULL THEN
    failed := failed || '407: there is no lookup private.customer_media_rows(text)'::text;
  ELSE
    SELECT f.prosecdef, f.prosrc, f.proconfig, o.rolsuper OR o.rolbypassrls AS sees_all
      INTO look
      FROM pg_proc f JOIN pg_roles o ON o.oid = f.proowner
     WHERE f.oid = 'private.customer_media_rows(text)'::regprocedure;
    IF NOT look.prosecdef
       OR NOT look.sees_all
       OR NOT coalesce(look.proconfig @> ARRAY['search_path=""'], false)
       OR (SELECT count(*) FROM regexp_matches(look.prosrc, 'LIKE ''%/chat-media/%''', 'g')) <> 7
       OR has_function_privilege('anon', 'private.customer_media_rows(text)', 'EXECUTE')
       OR has_function_privilege('service_role', 'private.customer_media_rows(text)', 'EXECUTE')
       OR NOT has_function_privilege('authenticated', 'private.customer_media_rows(text)', 'EXECUTE')
       OR has_schema_privilege('anon', 'private', 'USAGE')
       OR has_schema_privilege('authenticated', 'private', 'CREATE')
       OR NOT has_schema_privilege('authenticated', 'private', 'USAGE')
       OR EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace
                                          AND proname = 'customer_media_rows') THEN
      failed := failed || '407: the lookup''s kind, owner, settings, reads, grants or schema'::text;
    END IF;
  END IF;

  -- Twice. The second time (407) with a lookup that names EVERY row of
  -- every table: the answers must not move, because each branch reads
  -- its rows again under the person's row-level security and checks
  -- itself that the row names the file. A branch that trusted the lookup
  -- would now show every file to anyone who can see any row.
  FOR pass IN 1 .. 2 LOOP
    note := '';
    IF pass = 2 THEN
      note := 'with a lookup that names every row: ';
      EXECUTE $fn$
        CREATE OR REPLACE FUNCTION private.customer_media_rows(
          p_path text,
          OUT message_ids uuid[], OUT document_ids uuid[], OUT group_message_ids uuid[],
          OUT submission_message_ids bigint[], OUT contact_ids uuid[],
          OUT template_ids uuid[], OUT broadcast_ids uuid[])
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $body$
          SELECT ARRAY(SELECT id FROM public.messages),
                 ARRAY(SELECT id FROM public.customer_documents),
                 ARRAY(SELECT id FROM public.whatsapp_group_messages),
                 ARRAY(SELECT id FROM public.submission_group_messages),
                 ARRAY(SELECT id FROM public.contacts),
                 ARRAY(SELECT id FROM public.message_templates),
                 ARRAY(SELECT id FROM public.broadcasts)
        $body$
      $fn$;
      -- The stand-in is what it claims to be, or the pass proves nothing.
      n := n + 1;
      IF (SELECT cardinality(r.message_ids) FROM private.customer_media_rows('nothing') r)
           IS DISTINCT FROM (SELECT count(*)::int FROM messages)
         OR (SELECT count(*) FROM messages) < 3
         -- A row of each of the seven tables, or that table's branch is
         -- skipped and this pass says nothing about it.
         OR (SELECT least(cardinality(r.message_ids), cardinality(r.document_ids),
                          cardinality(r.group_message_ids), cardinality(r.submission_message_ids),
                          cardinality(r.contact_ids), cardinality(r.template_ids),
                          cardinality(r.broadcast_ids))
               FROM private.customer_media_rows('nothing') r) < 1 THEN
        failed := failed || 'fixture: the stand-in lookup does not name every message, or names no row of one of the seven tables'::text;
      END IF;
      n := n + 1;
      IF pg_temp.pc_sees(u_agent, dir || 'avatars/' || c1 || '.jpg') <> 'true'
         OR pg_temp.pc_sees(u_other, dir || 'avatars/' || c1 || '.jpg') <> 'false'
         OR pg_temp.pc_sees(u_agent2, dir || 'staged/pc380-unsent.jpg') <> 'true'
         OR pg_temp.pc_sees(u_agent, dir || 'staged/pc380-unsent.jpg') <> 'false'
         OR pg_temp.pc_sees(u_owner, dir || 'inbound/nothing.jpg') <> 'false' THEN
        failed := failed || (note || 'a contact picture, an unsent upload or an unused path changed');
      END IF;
    END IF;
    FOR i IN 1 .. array_length(files, 1) LOOP
      want := CASE files[i]
        -- The first agent's chat: the workspace, the agent, their leader.
        WHEN 'inbound/pc380-one.jpg'      THEN ARRAY[u_owner, u_admin, u_lead, u_agent]
        WHEN 'inbound/pc380-two.jpg'      THEN ARRAY[u_owner, u_admin, u_lead2, u_agent2]
        -- A personal chat: its number's owner, their leader, admins.
        WHEN 'inbound/pc380-personal.jpg' THEN ARRAY[u_owner, u_admin, u_lead, u_agent]
        WHEN 'inbound/pc380-doc.pdf'      THEN ARRAY[u_owner, u_admin, u_lead2, u_agent2]
        -- The group follows its maker (and their leader).
        WHEN 'groups/pc380-wg.jpg'        THEN ARRAY[u_owner, u_admin, u_lead, u_agent]
        WHEN 'groups/pc380-wg-new.jpg'    THEN ARRAY[u_owner, u_admin, u_lead, u_agent]
        -- An ACTIVE submission group: admins and its access list.
        WHEN 'groups/pc380-sg-active.jpg' THEN ARRAY[u_owner, u_admin, u_agent]
        -- A template's or a broadcast's header: the whole workspace.
        WHEN 'staged/pc380-tpl.jpg'       THEN ARRAY[u_owner, u_admin, u_lead, u_lead2, u_agent, u_agent2]
        WHEN 'staged/pc380-bc.jpg'        THEN ARRAY[u_owner, u_admin, u_lead, u_lead2, u_agent, u_agent2]
        -- The old link, an ENDED group's files, a post_end row: no one.
        ELSE '{}'::uuid[]
      END;
      FOREACH p IN ARRAY people LOOP
        n := n + 1;
        IF pg_temp.pc_sees(p, dir || files[i]) IS DISTINCT FROM (p = ANY (want))::text THEN
          failed := failed || format('%s%s / %s: expected %s', note, p, files[i], p = ANY (want));
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;

  -- 5. Grants and kind.
  n := n + 1;
  IF has_function_privilege('anon', 'public.customer_media_visible(text)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.customer_media_visible(text)', 'EXECUTE')
     OR (SELECT prosecdef FROM pg_proc WHERE oid = 'public.customer_media_visible(text)'::regprocedure) THEN
    failed := failed || 'grants or SECURITY INVOKER'::text;
  END IF;

  -- 6. (407) The plans. enable_seqscan off: the fixture's tables are a
  --    page long, where a sequential scan always wins; the question is
  --    whether the probe is POSSIBLE, not whether six rows need it.
  SET LOCAL enable_seqscan = off;
  -- 6a. The read the lookup makes for messages, written out again here
  --     (the lookup itself is pass 2's stand-in by now; 4c checked that
  --     407's text states the same predicate). As its owner, past
  --     row-level security, it is a probe of 382's index: the key is the
  --     index condition.
  FOR line IN EXECUTE format('EXPLAIN (COSTS OFF) SELECT m.id FROM public.messages m
                   WHERE m.media_url LIKE ''%%/chat-media/%%''
                     AND public.customer_media_key(m.media_url) = %L', dir || 'inbound/pc380-one.jpg') LOOP
    plan := plan || line || ' ';
  END LOOP;
  n := n + 1;
  IF plan !~ 'messages_customer_media_key_idx' OR plan !~ 'Index Cond' THEN
    failed := failed || ('the lookup does not probe 382''s index: ' || plan);
  END IF;
  -- 6b. Under a PERSON's row-level security a branch tests the id BEFORE
  --     the policy: as an index condition, alone or beside the policy's
  --     own (what a table of real size gets: on a copy of production,
  --     contacts were probed on (id, account_id) and messages on the
  --     primary key), or first in the filter (what the planner may pick
  --     on this fixture's few rows, where every index costs the same). Either
  --     way the policy runs only on the rows the lookup named. It is
  --     never a walk of 382's index, which is what the key condition
  --     alone gave (not LEAKPROOF: the planner must pass a row through
  --     the policy before it may compare the key).
  SELECT array_agg(id) INTO ids FROM messages WHERE media_url = base || dir || 'inbound/pc380-one.jpg';
  plan := pg_temp.pc_plan_as(u_agent2, format(
    'SELECT 1 FROM public.messages m WHERE m.id = ANY (%L::uuid[]) AND public.customer_media_key(m.media_url) = %L',
    ids, dir || 'inbound/pc380-one.jpg'));
  n := n + 1;
  IF plan ~ 'customer_media_key_idx'
     OR NOT (plan ~ 'Index Cond: [^\n]*\(id = ANY' OR plan ~ 'Filter: \(+id = ANY') THEN
    failed := failed || ('under row-level security the messages branch does not test the id before the policy: ' || plan);
  END IF;
  plan := pg_temp.pc_plan_as(u_agent2, format(
    'SELECT 1 FROM public.contacts c WHERE c.id = ANY (%L::uuid[]) AND public.customer_media_key(c.avatar_url) = %L',
    ARRAY[c1], dir || 'avatars/' || c1 || '.jpg'));
  n := n + 1;
  IF plan ~ 'customer_media_key_idx'
     OR NOT (plan ~ 'Index Cond: [^\n]*\(id = ANY' OR plan ~ 'Filter: \(+id = ANY') THEN
    failed := failed || ('under row-level security the contacts branch does not test the id before the policy: ' || plan);
  END IF;
  RESET enable_seqscan;
  -- 6c. The branches are the ones 6b planned: each of the seven asks for
  --     the rows the lookup named AND that the row names the file, and
  --     none repeats 382's partial predicate (with it the planner walks
  --     382's index again, policy first: see 407).
  src := (SELECT prosrc FROM pg_proc WHERE oid = 'public.customer_media_visible(text)'::regprocedure);
  n := n + 1;
  IF (SELECT count(*) FROM regexp_matches(src,
        '\.id = ANY \(r\.[a-z_]+_ids\)\s+AND public\.customer_media_key\([^)]*\) = p_path\)', 'g')) <> 7
     OR (SELECT count(*) FROM regexp_matches(src, '= ANY \(', 'g')) <> 7
     OR src ~* 'like\s' THEN
    failed := failed || '407: a branch of customer_media_visible is not "one of the lookup''s rows AND it names the file"'::text;
  END IF;

  -- 7. (407) Without its lookup the function refuses under a code of its
  --    own. /api/media reads 42883 (function does not exist) as "382 is
  --    not applied" and falls back to the workspace rule: a missing
  --    lookup must never read as that. Last, because it drops the lookup.
  DROP FUNCTION private.customer_media_rows(text);
  n := n + 1;
  IF pg_temp.pc_sees(u_owner, dir || 'inbound/pc380-one.jpg') NOT LIKE 'ERROR 55000:%' THEN
    failed := failed || ('without its lookup the function does not refuse with 55000: '
                         || left(pg_temp.pc_sees(u_owner, dir || 'inbound/pc380-one.jpg'), 60));
  END IF;

  -- 7b. (407) The same for a lookup that does not fit: here one whose
  --     submission group ids are uuids where the table's are bigint. The
  --     branch then fails with "operator does not exist", which is 42883
  --     too. The function is created again from its own text first, as a
  --     new connection would find it: this one has its statements planned
  --     for the old types and would stop earlier, on another error.
  EXECUTE $fn$
    CREATE FUNCTION private.customer_media_rows(
      p_path text,
      OUT message_ids uuid[], OUT document_ids uuid[], OUT group_message_ids uuid[],
      OUT submission_message_ids uuid[], OUT contact_ids uuid[],
      OUT template_ids uuid[], OUT broadcast_ids uuid[])
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $body$
      SELECT '{}'::uuid[], '{}'::uuid[], '{}'::uuid[],
             ARRAY['00000000-0000-4000-8000-000000380099'::uuid], '{}'::uuid[],
             '{}'::uuid[], '{}'::uuid[]
    $body$
  $fn$;
  EXECUTE pg_get_functiondef('public.customer_media_visible(text)'::regprocedure);
  n := n + 1;
  IF pg_temp.pc_sees(u_owner, dir || 'inbound/pc380-one.jpg') NOT LIKE 'ERROR 55000:%' THEN
    failed := failed || ('with a lookup that does not fit the tables the function does not refuse with 55000: '
                         || left(pg_temp.pc_sees(u_owner, dir || 'inbound/pc380-one.jpg'), 90));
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
