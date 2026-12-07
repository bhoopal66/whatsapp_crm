-- Migration 400: WhatsApp history import. Both tables are read only in the
-- active account, by staff who can view the contact (an agent who cannot,
-- a bank guest and another workspace see none); clients write neither
-- table and run no wa_history_* RPC; create refuses a non-admin requester
-- and a second open import of the contact; messages_add takes the scope
-- from the import (a spoofed account_id/contact_id is ignored), refuses
-- before start and refuses a media_path or thumb_path outside the
-- contact's folder, and as INVALID_ROW (never a raw cast error) a
-- malformed from_me, media_missing, media_size or sent_at or a key over
-- 200 characters, while well-formed values at those edges go in; a
-- repeated (from_me, wa_key_id) counts as a duplicate, the same key with
-- the other from_me is a message of its own; a second finish is refused;
-- the wa-history-media object (media or thumbnail) follows its message,
-- staging is never
-- readable and no permissive storage SELECT policy ignores bucket_id;
-- wa_history_orphan_media lists an unnamed media object past 24 hours,
-- not a fresh or a named one, nor any object of a contact with a queued
-- or running import (listed again once it ends); wa_history_stale_staging lists an ended or
-- unknown import's staged upload past an hour, never a running one's nor a
-- fresh one; no client runs either;
-- 262's privacy_objects_unreferenced (restated) keeps a named object; the
-- export and the erase; start and messages_add stamp heartbeat_at and
-- wa_history_import_heartbeat moves it for a running import only and
-- answers true then, false otherwise (never an error, never a client);
-- wa_history_import_cancel ends only a QUEUED import (failed, its code or
-- 'cancelled') and refuses ZWH02 a running, done, failed or unknown one,
-- leaving it as it was; the stale sweep ages a queued import from
-- created_at (3 hours) and fails a running one after 10 minutes without
-- a heartbeat (started_at standing in for none) or 6 hours in all.
-- (c2) For an owner, an admin, two agents, a team leader, a viewer, a bank
-- guest, a deactivated agent, another workspace and two logins with a
-- second workspace (only the active profile counts), the history rows each
-- reads under RLS equal what can_view_contact allows and a hand-written
-- set; the two SELECT policies are pinned to their set-based text (an
-- admin short-circuits before the contact list).
--
-- ONE statement: `supabase db query --file` rejects several. Fixtures
-- (emails prefixed wahist-) are rolled back by a sentinel exception.
DO $verify$
DECLARE
  u_owner uuid := '00000000-0000-4000-8000-000000398001';
  u_admin uuid := '00000000-0000-4000-8000-000000398002';
  u_agent uuid := '00000000-0000-4000-8000-000000398003'; -- created c1: sees it
  u_other uuid := '00000000-0000-4000-8000-000000398004'; -- agent, cannot see c1
  u_guest uuid := '00000000-0000-4000-8000-000000398005'; -- bank_guest
  u_far   uuid := '00000000-0000-4000-8000-000000398006'; -- another workspace
  u_lead  uuid := '00000000-0000-4000-8000-000000398007'; -- team_leader over u_other
  u_view  uuid := '00000000-0000-4000-8000-000000398008'; -- viewer
  u_gone  uuid := '00000000-0000-4000-8000-000000398009'; -- deactivated agent
  u_two   uuid := '00000000-0000-4000-8000-00000039800a'; -- agent here (active), admin in the other workspace (inactive)
  u_away  uuid := '00000000-0000-4000-8000-00000039800b'; -- admin here on paper (inactive): works in the other workspace
  who     record;
  e_ids   uuid[];
  seen_new text;
  seen_old text;
  a_acct  uuid;
  b_acct  uuid;
  c1      uuid;
  c2      uuid;
  imp1    uuid;
  imp2    uuid;
  imp3    uuid;
  pfx     text;
  mpath   text;
  tpath   text;
  fpath   text;
  spath   text;
  v       text;
  q       text;
  objs    jsonb;
  n       int := 0;
  failed  text[] := '{}';
BEGIN
  BEGIN
  -- Run a SELECT as p_role signed in as p_uid: its value, or
  -- 'ERROR <sqlstate> [<hint>]'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.wh_try(p_role text, p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text; h text;
    BEGIN
      BEGIN
        PERFORM set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
        PERFORM set_config('request.jwt.claims',
          json_build_object('sub', p_uid, 'role', p_role)::text, true);
        EXECUTE format('SET LOCAL ROLE %I', p_role);
        EXECUTE p_sql INTO v;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN coalesce(v, 'NULL');
      EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS h = PG_EXCEPTION_HINT;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ERROR ' || SQLSTATE || ' [' || coalesce(h, '') || ']';
      END;
    END $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'wahist-owner@example.invalid'), (u_admin, 'wahist-admin@example.invalid'),
    (u_agent, 'wahist-agent@example.invalid'), (u_other, 'wahist-other@example.invalid'),
    (u_guest, 'wahist-guest@example.invalid'), (u_far, 'wahist-far@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_far;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision two accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'admin' WHERE user_id = u_admin;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_agent, u_other);
  UPDATE profiles SET account_id = a_acct, account_role = 'bank_guest', bank_code = 'ADCB' WHERE user_id = u_guest;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500398001', 'WH one')
    RETURNING id INTO c1;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500398002', 'WH two')
    RETURNING id INTO c2;
  pfx := 'account-' || a_acct::text || '/wa-history/' || c1::text || '/';
  mpath := pfx || repeat('ab', 32) || '.jpg';
  tpath := pfx || repeat('ef', 32) || '.jpg';  -- K1's thumbnail

  -- ---------- (a) create ----------
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL,
    format('SELECT public.wa_history_import_create(%L, %L, %L, ''android_crypt15'')::text', a_acct, c1, u_agent));
  IF v NOT LIKE 'ERROR 42501 [NOT_ALLOWED]%' THEN failed := failed || ('an agent requested an import: ' || v); END IF;
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL,
    format('SELECT public.wa_history_import_create(%L, %L, %L, ''android_crypt15'')::text', a_acct, c1, u_admin));
  IF v LIKE 'ERROR%' THEN
    failed := failed || ('the admin could not create an import: ' || v);
  ELSE
    imp1 := v::uuid;
  END IF;
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL,
    format('SELECT public.wa_history_import_create(%L, %L, %L, ''android_plain'')::text', a_acct, c1, u_owner));
  IF v NOT LIKE 'ERROR ZWH01 [IMPORT_RUNNING]%' THEN failed := failed || ('a second open import was created: ' || v); END IF;

  -- ---------- (b) messages_add ----------
  q := format('SELECT public.wa_history_messages_add(%L, %L::jsonb)::text', imp1, jsonb_build_array(jsonb_build_object(
         'wa_key_id', 'K1', 'from_me', false, 'sent_at', '2026-01-01T10:00:00Z', 'kind', 'image',
         'caption', 'a photo', 'media_path', mpath, 'thumb_path', tpath, 'raw', jsonb_build_object('key_id', 'K1'),
         'account_id', b_acct, 'contact_id', c2, 'import_id', gen_random_uuid())));
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL, q);
  IF v NOT LIKE 'ERROR ZWH03 [NOT_RUNNING]%' THEN failed := failed || ('rows were added before start: ' || v); END IF;
  -- The heartbeat moves only a running import's heartbeat_at; a queued
  -- one is left alone, without an error.
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL, format('SELECT public.wa_history_import_heartbeat(%L)::text', imp1));
  IF v IS DISTINCT FROM 'false' OR EXISTS (SELECT 1 FROM wa_history_imports WHERE id = imp1 AND heartbeat_at IS NOT NULL) THEN
    failed := failed || ('the heartbeat of a queued import: ' || v);
  END IF;
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL, format('SELECT public.wa_history_import_start(%L)::text', imp1));
  IF v LIKE 'ERROR%' THEN failed := failed || ('start failed: ' || v); END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM wa_history_imports WHERE id = imp1 AND heartbeat_at = now()) THEN
    failed := failed || 'start did not stamp heartbeat_at'::text;
  END IF;
  UPDATE wa_history_imports SET heartbeat_at = now() - interval '1 hour' WHERE id = imp1;
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL, format('SELECT public.wa_history_import_heartbeat(%L)::text', imp1));
  IF v IS DISTINCT FROM 'true' OR NOT EXISTS (SELECT 1 FROM wa_history_imports WHERE id = imp1 AND heartbeat_at = now()) THEN
    failed := failed || ('the heartbeat did not move a running import''s heartbeat_at: ' || v);
  END IF;
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL,
    format('SELECT public.wa_history_import_heartbeat(%L)::text', gen_random_uuid()));
  IF v IS DISTINCT FROM 'false' THEN failed := failed || ('the heartbeat of an unknown import: ' || v); END IF;
  FOREACH fpath IN ARRAY ARRAY['anon', 'authenticated'] LOOP  -- fpath: a role name here
    n := n + 1;
    v := pg_temp.wh_try(fpath, CASE WHEN fpath = 'anon' THEN NULL ELSE u_admin END,
           format('SELECT public.wa_history_import_heartbeat(%L)::text', imp1));
    IF v NOT LIKE 'ERROR 42501%' THEN failed := failed || (fpath || ' ran the heartbeat: ' || v); END IF;
  END LOOP;
  -- Every batch is a sign of life too.
  UPDATE wa_history_imports SET heartbeat_at = now() - interval '1 hour' WHERE id = imp1;
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL, q);
  IF v IS DISTINCT FROM '{"inserted": 1, "duplicate": 0}' THEN failed := failed || ('the first batch: ' || v); END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM wa_history_imports WHERE id = imp1 AND heartbeat_at = now()) THEN
    failed := failed || 'messages_add did not stamp heartbeat_at'::text;
  END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM wa_history_messages
                  WHERE wa_key_id = 'K1' AND import_id = imp1 AND account_id = a_acct AND contact_id = c1)
     OR EXISTS (SELECT 1 FROM wa_history_messages WHERE account_id = b_acct OR contact_id = c2) THEN
    failed := failed || 'a spoofed account_id/contact_id in p_rows was used'::text;
  END IF;
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL, format('SELECT public.wa_history_messages_add(%L, %L::jsonb)::text', imp1,
         jsonb_build_array(
           jsonb_build_object('wa_key_id', 'K1', 'from_me', false, 'sent_at', 1767261600, 'kind', 'text',
                              'body', 'again', 'raw', '{}'::jsonb),
           jsonb_build_object('wa_key_id', 'K2', 'from_me', true, 'sent_at', 1767261700, 'kind', 'text',
                              'body', 'reply', 'reply_to_key_id', 'K1', 'raw', '{}'::jsonb))));
  IF v IS DISTINCT FROM '{"inserted": 1, "duplicate": 1}' THEN failed := failed || ('a repeated key: ' || v); END IF;
  -- Another customer's folder, and a climb out of this one.
  FOREACH v IN ARRAY ARRAY['account-' || a_acct::text || '/wa-history/' || c2::text || '/x.jpg',
                           pfx || '../' || c2::text || '/x.jpg',
                           'account-' || b_acct::text || '/wa-history/' || c1::text || '/x.jpg'] LOOP
    n := n + 1;
    v := pg_temp.wh_try('service_role', NULL, format('SELECT public.wa_history_messages_add(%L, %L::jsonb)::text', imp1,
           jsonb_build_array(jsonb_build_object('wa_key_id', 'K9', 'from_me', false, 'sent_at', 1767261800,
                                                'kind', 'image', 'media_path', v, 'raw', '{}'::jsonb))));
    IF v NOT LIKE 'ERROR 22023 [INVALID_ROW]%' THEN failed := failed || ('a media_path outside the folder: ' || v); END IF;
  END LOOP;
  -- The same pin on thumb_path, beside an in-folder media_path.
  FOREACH fpath IN ARRAY ARRAY['account-' || a_acct::text || '/wa-history/' || c2::text || '/t.jpg',
                               pfx || '../' || c2::text || '/t.jpg',
                               'account-' || b_acct::text || '/wa-history/' || c1::text || '/t.jpg'] LOOP
    n := n + 1;
    v := pg_temp.wh_try('service_role', NULL, format('SELECT public.wa_history_messages_add(%L, %L::jsonb)::text', imp1,
           jsonb_build_array(jsonb_build_object('wa_key_id', 'K9', 'from_me', false, 'sent_at', 1767261800,
                                                'kind', 'image', 'media_path', mpath, 'thumb_path', fpath,
                                                'raw', '{}'::jsonb))));
    IF v NOT LIKE 'ERROR 22023 [INVALID_ROW]%' THEN failed := failed || ('a thumb_path outside the folder: ' || v); END IF;
  END LOOP;
  -- A value the insert would cast is checked first: the function's own
  -- INVALID_ROW, never a raw 22P02/22003/22008 from the cast, and the good
  -- row in front of the bad one is not kept. objs: the bad row's keys.
  FOREACH objs IN ARRAY ARRAY[
      '{"from_me": "yes"}', '{"from_me": 1}', '{"from_me": null}', '{"media_missing": "no"}',
      '{"media_size": -1}', '{"media_size": 1.5}', '{"media_size": 9223372036854775808}',
      '{"media_size": "12"}', '{"sent_at": "not a time"}', '{"sent_at": "2026-13-45T10:00:00Z"}',
      '{"sent_at": 1e15}', '{"sent_at": "infinity"}',
      jsonb_build_object('wa_key_id', repeat('k', 201)),
      jsonb_build_object('wa_key_id', (SELECT string_agg(md5(g::text), '') FROM generate_series(1, 100) g))
    ]::jsonb[] LOOP
    n := n + 1;
    v := pg_temp.wh_try('service_role', NULL, format('SELECT public.wa_history_messages_add(%L, %L::jsonb)::text', imp1,
           jsonb_build_array(
             jsonb_build_object('wa_key_id', 'K9', 'from_me', false, 'sent_at', 1767261800, 'kind', 'text',
                                'raw', '{}'::jsonb),
             jsonb_build_object('wa_key_id', 'K8', 'from_me', false, 'sent_at', 1767261800, 'kind', 'text',
                                'raw', '{}'::jsonb) || objs)));
    IF v NOT LIKE 'ERROR 22023 [INVALID_ROW]%' THEN
      failed := failed || ('a malformed row ' || left(objs::text, 60) || ': ' || v);
    END IF;
  END LOOP;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM wa_history_messages WHERE wa_key_id = 'K1' AND import_id = imp1 AND thumb_path = tpath) THEN
    failed := failed || 'an in-folder thumb_path was not stored'::text;
  END IF;
  n := n + 1;
  IF EXISTS (SELECT 1 FROM wa_history_messages WHERE wa_key_id IN ('K8', 'K9')) THEN
    failed := failed || 'a refused batch left a row'::text;
  END IF;

  -- ---------- (c) who reads the history ----------
  q := format('SELECT (SELECT count(*) FROM public.wa_history_imports WHERE contact_id = %L)::text || ''/'' ||
                      (SELECT count(*) FROM public.wa_history_messages WHERE contact_id = %L)::text', c1, c1);
  n := n + 1;
  v := pg_temp.wh_try('authenticated', u_agent, q);
  IF v <> '1/2' THEN failed := failed || ('the agent who sees the contact: ' || v); END IF;
  n := n + 1;
  v := pg_temp.wh_try('authenticated', u_admin, q);
  IF v <> '1/2' THEN failed := failed || ('an admin: ' || v); END IF;
  n := n + 1;
  v := pg_temp.wh_try('authenticated', u_other, q);
  IF v <> '0/0' THEN failed := failed || ('an agent who cannot see the contact saw history: ' || v); END IF;
  n := n + 1;
  v := pg_temp.wh_try('authenticated', u_guest, q);
  IF v <> '0/0' THEN failed := failed || ('a bank guest saw history: ' || v); END IF;
  n := n + 1;
  v := pg_temp.wh_try('authenticated', u_far, q);
  IF v <> '0/0' THEN failed := failed || ('another workspace saw history: ' || v); END IF;
  n := n + 1;
  v := pg_temp.wh_try('anon', NULL, q);
  IF v NOT LIKE 'ERROR 42501%' THEN failed := failed || ('anon read history: ' || v); END IF;

  -- ---------- (c2) the policies restate can_view_contact as sets ----------
  -- Per person, the history rows readable under RLS equal the rows whose
  -- contact can_view_contact allows (evaluated directly, as the table
  -- owner) and equal a hand-written set, so the comparison cannot pass
  -- vacuously. Contacts, named by why they are visible: the agent's own,
  -- through the agent's chat, through an assigned chat, a teammate's own,
  -- through a teammate's chat, nobody's, the deactivated agent's own.
  INSERT INTO auth.users (id, email) VALUES
    (u_lead, 'wahist-lead@example.invalid'), (u_view, 'wahist-view@example.invalid'),
    (u_gone, 'wahist-gone@example.invalid')
  ON CONFLICT DO NOTHING;
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id = u_lead;
  UPDATE profiles SET account_id = a_acct, account_role = 'viewer' WHERE user_id = u_view;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id = u_gone;
  -- Two logins with a second workspace (105): only the ACTIVE profile
  -- counts. u_two is an agent here and an inactive admin over there: that
  -- rank must open nothing here. u_away is an admin here on paper, but
  -- works in the other workspace: this one is closed to them.
  INSERT INTO auth.users (id, email) VALUES
    (u_two, 'wahist-two@example.invalid'), (u_away, 'wahist-away@example.invalid')
  ON CONFLICT DO NOTHING;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id = u_two;
  UPDATE profiles SET account_id = b_acct, account_role = 'agent' WHERE user_id = u_away;
  INSERT INTO profiles (user_id, full_name, email, account_id, account_role, is_active) VALUES
    (u_two,  '', 'wahist-two@example.invalid',  b_acct, 'admin', false),
    (u_away, '', 'wahist-away@example.invalid', a_acct, 'admin', false);
  WITH t AS (INSERT INTO teams (account_id, name, leader_user_id) VALUES (a_acct, 'WH team', u_lead) RETURNING id)
  INSERT INTO team_members (team_id, user_id, account_id) SELECT t.id, u_other, a_acct FROM t;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES
    (a_acct, u_agent, '971500398101', 'e-own'),
    (a_acct, u_owner, '971500398102', 'e-chat'),
    (a_acct, u_owner, '971500398103', 'e-assigned'),
    (a_acct, u_other, '971500398104', 'e-team-own'),
    (a_acct, u_owner, '971500398105', 'e-team-chat'),
    (a_acct, u_owner, '971500398106', 'e-nobody'),
    (a_acct, u_gone,  '971500398107', 'e-gone-own'),
    (a_acct, u_two,   '971500398108', 'e-two-own');
  INSERT INTO conversations (account_id, user_id, assigned_agent_id, contact_id)
  SELECT a_acct, CASE ct.name WHEN 'e-chat' THEN u_agent WHEN 'e-team-chat' THEN u_other ELSE u_owner END,
         CASE ct.name WHEN 'e-assigned' THEN u_agent END, ct.id
    FROM contacts ct WHERE ct.account_id = a_acct AND ct.name IN ('e-chat', 'e-assigned', 'e-team-chat');
  -- An assignment moves the contact to the assignee (169): put it back.
  UPDATE contacts SET user_id = u_owner WHERE account_id = a_acct AND name = 'e-assigned';
  UPDATE profiles SET deactivated_at = now() WHERE user_id = u_gone;
  WITH i AS (
    INSERT INTO wa_history_imports (account_id, contact_id, source, requested_by, status)
    SELECT a_acct, id, 'android_plain', u_admin, 'done' FROM contacts
     WHERE account_id = a_acct AND phone LIKE '9715003981%'
    RETURNING id, contact_id)
  INSERT INTO wa_history_messages (import_id, account_id, contact_id, wa_key_id, from_me, sent_at, kind, body, raw)
  SELECT i.id, a_acct, i.contact_id, 'E' || ct.name, false, now(), 'text', ct.name, '{}'
    FROM i JOIN contacts ct ON ct.id = i.contact_id;
  SELECT array_agg(id) INTO e_ids FROM contacts WHERE account_id = a_acct AND phone LIKE '9715003981%';
  -- p_old: the fixture contacts' names, sorted, whose history rows of
  -- p_tab can_view_contact allows p_uid (the pre-set-based rule).
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.wh_old(p_uid uuid, p_tab text, p_ids uuid[])
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text;
    BEGIN
      PERFORM set_config('request.jwt.claim.sub', p_uid::text, true);
      PERFORM set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
      EXECUTE format('SELECT coalesce(string_agg(c.name, '','' ORDER BY c.name), '''')
                        FROM public.%I w JOIN public.contacts c ON c.id = w.contact_id AND c.account_id = w.account_id
                       WHERE w.contact_id = ANY ($1)
                         AND w.account_id = public.current_account_id()
                         AND public.is_account_member(public.current_account_id(), ''viewer'')
                         AND public.can_view_contact(c.account_id, c.id, c.user_id)', p_tab)
        INTO v USING p_ids;
      PERFORM set_config('request.jwt.claim.sub', '', true);
      PERFORM set_config('request.jwt.claims', '', true);
      RETURN v;
    END $body$
  $fn$;
  FOR who IN
    SELECT * FROM (VALUES
      ('owner',  u_owner, 'e-assigned,e-chat,e-gone-own,e-nobody,e-own,e-team-chat,e-team-own,e-two-own'),
      ('admin',  u_admin, 'e-assigned,e-chat,e-gone-own,e-nobody,e-own,e-team-chat,e-team-own,e-two-own'),
      ('agent',  u_agent, 'e-assigned,e-chat,e-own'),
      ('agent2', u_other, 'e-team-chat,e-team-own'),
      ('leader', u_lead,  'e-team-chat,e-team-own'),
      ('viewer', u_view,  ''),
      ('guest',  u_guest, ''),
      ('gone',   u_gone,  ''),
      ('far',    u_far,   ''),
      ('two',    u_two,   'e-two-own'),
      ('away',   u_away,  '')
    ) AS t(label, uid, expected)
  LOOP
    FOREACH q IN ARRAY ARRAY['wa_history_imports', 'wa_history_messages'] LOOP
      -- Contact ids under RLS, named here as the owner (a join to contacts
      -- under the caller's RLS would hide a widening).
      seen_new := pg_temp.wh_try('authenticated', who.uid, format(
        'SELECT coalesce(string_agg(contact_id::text, '',''), '''') FROM public.%I WHERE contact_id = ANY (%L::uuid[])',
        q, e_ids));
      IF seen_new NOT LIKE 'ERROR%' THEN
        SELECT coalesce(string_agg(ct.name, ',' ORDER BY ct.name), '') INTO seen_new
          FROM unnest(string_to_array(seen_new, ',')) x JOIN contacts ct ON ct.id = x::uuid;
      END IF;
      seen_old := pg_temp.wh_old(who.uid, q, e_ids);
      n := n + 1;
      IF seen_new IS DISTINCT FROM seen_old OR seen_new IS DISTINCT FROM who.expected THEN
        failed := failed || format('%s %s: policy [%s], can_view_contact [%s], expected [%s]',
          who.label, q, seen_new, seen_old, who.expected);
      END IF;
    END LOOP;
  END LOOP;
  -- Shape: set-based, never a per-row can_view_contact. Pinned to the
  -- exact text, so a later edit must come through here (and its
  -- equivalence above) to land.
  n := n + 1;
  SELECT string_agg(policyname, ', ') INTO v FROM pg_policies
   WHERE schemaname = 'public' AND policyname IN ('wa_history_imports_select', 'wa_history_messages_select')
     AND qual IS DISTINCT FROM '((account_id = ( SELECT current_account_id() AS current_account_id)) AND ( SELECT is_account_member(current_account_id(), ''viewer''::account_role_enum) AS is_account_member) AND ((( SELECT current_role_rank() AS current_role_rank) >= 4) OR (contact_id IN ( SELECT contact_visibility_contact_ids() AS contact_visibility_contact_ids))))';
  IF v IS NOT NULL OR (SELECT count(*) FROM pg_policies WHERE schemaname = 'public'
                         AND tablename IN ('wa_history_imports', 'wa_history_messages')) <> 2 THEN
    failed := failed || ('shape: a history SELECT policy is not the set-based form: ' || coalesce(v, 'policy count'));
  END IF;
  n := n + 1;
  IF EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.contact_visibility_contact_ids()'::regprocedure
                AND (prosrc LIKE '%can_view_contact%' OR provolatile <> 's' OR NOT prosecdef))
     OR has_function_privilege('anon', 'public.contact_visibility_contact_ids()', 'EXECUTE') THEN
    failed := failed || 'shape: contact_visibility_contact_ids calls can_view_contact, is not STABLE SECURITY DEFINER, or anon may call it'::text;
  END IF;

  -- ---------- (d) clients write nothing ----------
  FOREACH q IN ARRAY ARRAY[
    format('INSERT INTO public.wa_history_imports (account_id, contact_id, source, requested_by)
            VALUES (%L, %L, ''android_plain'', %L) RETURNING id::text', a_acct, c2, u_admin),
    format('UPDATE public.wa_history_imports SET status = ''done'' WHERE id = %L RETURNING id::text', imp1),
    format('DELETE FROM public.wa_history_imports WHERE id = %L RETURNING id::text', imp1),
    format('INSERT INTO public.wa_history_messages (import_id, account_id, contact_id, wa_key_id, from_me, sent_at, kind, raw)
            VALUES (%L, %L, %L, ''K7'', false, now(), ''text'', ''{}'') RETURNING id::text', imp1, a_acct, c1),
    format('UPDATE public.wa_history_messages SET body = ''x'' WHERE import_id = %L RETURNING id::text', imp1),
    format('DELETE FROM public.wa_history_messages WHERE import_id = %L RETURNING id::text', imp1),
    format('SELECT public.wa_history_import_create(%L, %L, %L, ''android_plain'')::text', a_acct, c2, u_admin),
    format('SELECT public.wa_history_import_start(%L)::text', imp1),
    format('SELECT public.wa_history_messages_add(%L, ''[]'')::text', imp1),
    format('SELECT public.wa_history_import_finish(%L, ''failed'', ''x'', NULL, NULL)::text', imp1),
    format('SELECT public.wa_history_import_cancel(%L, ''x'')::text', imp1),
    'SELECT public.wa_history_import_fail_stale()::text',
    format('SELECT public.privacy_wa_history_export(%L, %L)::text', a_acct, c1),
    format('SELECT public.privacy_wa_history_erase(%L, %L)::text', a_acct, c1)] LOOP
    n := n + 1;
    v := pg_temp.wh_try('authenticated', u_admin, q);
    IF v NOT LIKE 'ERROR 42501%' THEN failed := failed || ('a client ran: ' || left(q, 60) || ' -> ' || v); END IF;
  END LOOP;
  n := n + 1;
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
              WHERE s.nspname = 'public' AND p.proname LIKE 'wa\_history\_%'
                AND (has_function_privilege('authenticated', p.oid, 'EXECUTE')
                     OR has_function_privilege('anon', p.oid, 'EXECUTE'))) THEN
    failed := failed || 'a client may execute a wa_history_* function'::text;
  END IF;
  n := n + 1;
  IF has_table_privilege('authenticated', 'public.wa_history_imports', 'INSERT, UPDATE, DELETE, TRUNCATE')
     OR has_table_privilege('authenticated', 'public.wa_history_messages', 'INSERT, UPDATE, DELETE, TRUNCATE') THEN
    failed := failed || 'authenticated holds a write grant on a history table'::text;
  END IF;

  -- ---------- (e) storage ----------
  spath := 'account-' || a_acct::text || '/staging/' || imp1::text || '/backup';
  INSERT INTO storage.objects (bucket_id, name, created_at, updated_at) VALUES
    ('wa-history-media', mpath, now() - interval '2 days', now() - interval '2 days'),
    ('wa-history-media', tpath, now() - interval '2 days', now() - interval '2 days'),
    ('wa-history-media', pfx || 'unnamed.jpg', now(), now()),  -- no row names it, fresh
    ('wa-history-media', pfx || 'old-orphan.jpg', now() - interval '2 days', now() - interval '2 days'),
    ('wa-history-staging', spath, now(), now()),
    -- the running import's key file, past the grace: kept while it runs
    ('wa-history-staging', 'account-' || a_acct::text || '/staging/' || imp1::text || '/key_file',
       now() - interval '2 hours', now() - interval '2 hours'),
    -- no import names these: the old one goes, the fresh one waits
    ('wa-history-staging', 'account-' || a_acct::text || '/staging/00000000-0000-4000-8000-000000399aaa/backup',
       now() - interval '2 hours', now() - interval '2 hours'),
    ('wa-history-staging', 'account-' || a_acct::text || '/staging/00000000-0000-4000-8000-000000399bbb/backup',
       now(), now());
  q := format('SELECT (SELECT count(*) FROM storage.objects WHERE bucket_id = ''wa-history-media'' AND name = %L)::text
                      || ''/'' || (SELECT count(*) FROM storage.objects WHERE bucket_id = ''wa-history-media'' AND name = %L)::text
                      || ''/'' || (SELECT count(*) FROM storage.objects WHERE bucket_id = ''wa-history-media'')::text
                      || ''/'' || (SELECT count(*) FROM storage.objects WHERE bucket_id = ''wa-history-staging'')::text',
              mpath, tpath);
  n := n + 1;
  v := pg_temp.wh_try('authenticated', u_agent, q);
  IF v <> '1/1/2/0' THEN failed := failed || ('media/thumb/all media/staging for the agent who sees the contact: ' || v); END IF;
  n := n + 1;
  v := pg_temp.wh_try('authenticated', u_admin, q);
  IF v <> '1/1/2/0' THEN failed := failed || ('media/thumb/all media/staging for an admin: ' || v); END IF;
  FOREACH v IN ARRAY ARRAY[u_other::text, u_guest::text, u_far::text] LOOP
    n := n + 1;
    v := v || ': ' || pg_temp.wh_try('authenticated', v::uuid, q);
    IF v NOT LIKE '%: 0/0/0/0' THEN failed := failed || ('a hidden contact''s media or staging was visible to ' || v); END IF;
  END LOOP;
  -- Any permissive storage SELECT policy that ignores bucket_id would
  -- expose these buckets by some other rule (an account-<id>/ prefix).
  n := n + 1;
  SELECT string_agg(policyname, ', ') INTO v FROM pg_policies
   WHERE schemaname = 'storage' AND tablename = 'objects' AND permissive = 'PERMISSIVE'
     AND cmd IN ('SELECT', 'ALL') AND coalesce(qual, '') NOT LIKE '%bucket_id%';
  IF v IS NOT NULL THEN failed := failed || ('storage SELECT policies ignore bucket_id: ' || v); END IF;
  -- The orphan sweep skips every object of a contact with a queued or
  -- running import (a re-import counts an existing upload as done without
  -- bumping updated_at, then names it): imp1 (c1) is running, so even the
  -- old unnamed object waits. (f) lists it once imp1 has ended.
  v := pg_temp.wh_try('service_role', NULL, format(
    'SELECT coalesce(string_agg(x, '',''), ''none'') FROM public.wa_history_orphan_media(1000) x WHERE starts_with(x, %L)',
    pfx));
  n := n + 1;
  IF v IS DISTINCT FROM 'none' THEN
    failed := failed || ('media of a contact with a running import was listed as an orphan: ' || v);
  END IF;
  -- The same for a queued import (c2), until it ends.
  v := pg_temp.wh_try('service_role', NULL,
    format('SELECT public.wa_history_import_create(%L, %L, %L, ''android_plain'')::text', a_acct, c2, u_admin));
  n := n + 1;
  IF v LIKE 'ERROR%' THEN failed := failed || ('the queued import could not be created: ' || v); ELSE imp3 := v::uuid; END IF;
  fpath := 'account-' || a_acct::text || '/wa-history/' || c2::text || '/old-orphan.jpg';
  INSERT INTO storage.objects (bucket_id, name, created_at, updated_at) VALUES
    ('wa-history-media', fpath, now() - interval '2 days', now() - interval '2 days');
  q := format('SELECT coalesce(string_agg(x, '',''), ''none'') FROM public.wa_history_orphan_media(1000) x WHERE x = %L',
              fpath);
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL, q);
  IF v IS DISTINCT FROM 'none' THEN
    failed := failed || ('media of a contact with a queued import was listed as an orphan: ' || v);
  END IF;
  PERFORM pg_temp.wh_try('service_role', NULL,
    format('SELECT public.wa_history_import_finish(%L, ''failed'', ''cancelled'', NULL, NULL)::text', imp3));
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL, q);
  IF v IS DISTINCT FROM fpath THEN
    failed := failed || ('once the queued import ended, its contact''s old unnamed media was not listed: ' || v);
  END IF;
  n := n + 1;
  v := pg_temp.wh_try('authenticated', u_admin, 'SELECT count(*)::text FROM public.wa_history_orphan_media(10)');
  IF v NOT LIKE 'ERROR 42501%' THEN failed := failed || ('a client listed orphaned history media: ' || v); END IF;
  -- The staging sweep's list: an ended or unknown import's object past
  -- the 1-hour grace; never a queued or running import's, nor a fresh one.
  q := format('SELECT coalesce(string_agg(x, '',''), ''none'') FROM public.wa_history_stale_staging(1000) x
                WHERE starts_with(x, %L)', 'account-' || a_acct::text || '/staging/');
  v := pg_temp.wh_try('service_role', NULL, q);
  n := n + 1;
  IF strpos(v, '000000399aaa/backup') = 0 THEN
    failed := failed || ('an old staging object of no import was not listed: ' || v);
  END IF;
  n := n + 1;
  IF strpos(v, '000000399bbb/backup') > 0 THEN
    failed := failed || ('a fresh staging object was listed: ' || v);
  END IF;
  n := n + 1;
  IF strpos(v, imp1::text) > 0 THEN
    failed := failed || ('a running import''s staging was listed: ' || v);
  END IF;
  n := n + 1;
  v := pg_temp.wh_try('authenticated', u_admin, 'SELECT count(*)::text FROM public.wa_history_stale_staging(10)');
  IF v NOT LIKE 'ERROR 42501%' THEN failed := failed || ('a client listed staged history uploads: ' || v); END IF;
  -- 262's privacy_objects_unreferenced (restated) applies the same rule.
  n := n + 1;
  objs := privacy_objects_unreferenced(a_acct, jsonb_build_array(
            jsonb_build_object('bucket', 'wa-history-media', 'path', mpath),
            jsonb_build_object('bucket', 'wa-history-media', 'path', tpath),
            jsonb_build_object('bucket', 'wa-history-media', 'path', pfx || 'old-orphan.jpg')));
  IF objs <> jsonb_build_array(jsonb_build_object('bucket', 'wa-history-media', 'path', pfx || 'old-orphan.jpg')) THEN
    failed := failed || ('privacy_objects_unreferenced disagrees with wa_history_orphan_media: ' || objs::text);
  END IF;

  -- ---------- (f) finish ----------
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL, format(
    'SELECT public.wa_history_import_finish(%L, ''done'', NULL, ''{"message_count": 3, "media_count": 1}'', %L)::text',
    imp1, repeat('cd', 32)));
  IF v LIKE 'ERROR%' THEN failed := failed || ('finish failed: ' || v); END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM wa_history_imports WHERE id = imp1 AND status = 'done' AND message_count = 3
                    AND inserted_count = 2 AND duplicate_count = 1 AND media_count = 1 AND finished_at IS NOT NULL) THEN
    failed := failed || 'the finished import''s counts are wrong'::text;
  END IF;
  -- With imp1 ended, the orphan sweep lists c1's unnamed object past the
  -- 24-hour grace, never a fresh one (an import uploads before it
  -- inserts) nor a named one.
  v := pg_temp.wh_try('service_role', NULL, format(
    'SELECT coalesce(string_agg(x, '',''), ''none'') FROM public.wa_history_orphan_media(1000) x WHERE starts_with(x, %L)',
    pfx));
  n := n + 1;
  IF strpos(v, pfx || 'old-orphan.jpg') = 0 THEN
    failed := failed || ('an unnamed object past the grace was not listed as an orphan: ' || v);
  END IF;
  n := n + 1;
  IF strpos(v, pfx || 'unnamed.jpg') > 0 THEN
    failed := failed || ('a fresh unnamed object was listed as an orphan: ' || v);
  END IF;
  n := n + 1;
  IF strpos(v, mpath) > 0 THEN failed := failed || ('an object a history row names was listed as an orphan: ' || v); END IF;
  n := n + 1;
  IF strpos(v, tpath) > 0 THEN failed := failed || ('a thumbnail a history row names was listed as an orphan: ' || v); END IF;
  -- A finished import's heartbeat_at stays put.
  UPDATE wa_history_imports SET heartbeat_at = now() - interval '1 hour' WHERE id = imp1;
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL, format('SELECT public.wa_history_import_heartbeat(%L)::text', imp1));
  IF v IS DISTINCT FROM 'false' OR NOT EXISTS (SELECT 1 FROM wa_history_imports
                                     WHERE id = imp1 AND heartbeat_at = now() - interval '1 hour') THEN
    failed := failed || ('the heartbeat of a finished import: ' || v);
  END IF;
  -- Once the import has ended, its staged key file (past the grace) is
  -- listed for removal; the fresh backup still waits out the grace.
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL, q);
  IF strpos(v, imp1::text || '/key_file') = 0 OR strpos(v, imp1::text || '/backup') > 0 THEN
    failed := failed || ('a finished import''s staging: ' || v);
  END IF;
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL,
    format('SELECT public.wa_history_import_finish(%L, ''failed'', ''late'', NULL, NULL)::text', imp1));
  IF v NOT LIKE 'ERROR ZWH04 [ALREADY_FINISHED]%' THEN failed := failed || ('a second finish: ' || v); END IF;

  -- ---------- (f2) cancel ends only a queued import ----------
  -- c2 has no open import here (imp3 ended in (e)). Each write is read
  -- back in a statement of its own.
  FOREACH q IN ARRAY ARRAY['too_large', NULL, ''] LOOP
    v := pg_temp.wh_try('service_role', NULL,
      format('SELECT public.wa_history_import_create(%L, %L, %L, ''android_plain'')::text', a_acct, c2, u_admin));
    n := n + 1;
    IF v LIKE 'ERROR%' THEN failed := failed || ('cancel: the queued import could not be created: ' || v); CONTINUE; END IF;
    imp2 := v::uuid;
    v := pg_temp.wh_try('service_role', NULL, format('SELECT public.wa_history_import_cancel(%L, %L)::text', imp2, q));
    n := n + 1;
    IF v LIKE 'ERROR%' THEN failed := failed || ('cancel of a queued import (' || coalesce(q, 'NULL') || '): ' || v); END IF;
    n := n + 1;
    IF NOT EXISTS (SELECT 1 FROM wa_history_imports WHERE id = imp2 AND status = 'failed'
                      AND error_code = coalesce(nullif(q, ''), 'cancelled') AND finished_at IS NOT NULL) THEN
      failed := failed || ('a cancelled queued import (' || coalesce(q, 'NULL') || ') is not failed with its code'::text);
    END IF;
  END LOOP;
  -- imp2 is the last one: failed 'cancelled'. Its heartbeat answers false
  -- and moves nothing; a second cancel is refused and changes nothing.
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL, format('SELECT public.wa_history_import_heartbeat(%L)::text', imp2));
  IF v IS DISTINCT FROM 'false' OR EXISTS (SELECT 1 FROM wa_history_imports WHERE id = imp2 AND heartbeat_at IS NOT NULL) THEN
    failed := failed || ('the heartbeat of a failed import: ' || v);
  END IF;
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL, format('SELECT public.wa_history_import_cancel(%L, ''late'')::text', imp2));
  IF v NOT LIKE 'ERROR ZWH02 [NOT_QUEUED]%' THEN failed := failed || ('cancel of a failed import: ' || v); END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM wa_history_imports WHERE id = imp2 AND status = 'failed' AND error_code = 'cancelled') THEN
    failed := failed || 'cancel changed a failed import'::text;
  END IF;
  -- A done import (imp1).
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL, format('SELECT public.wa_history_import_cancel(%L, ''late'')::text', imp1));
  IF v NOT LIKE 'ERROR ZWH02 [NOT_QUEUED]%' THEN failed := failed || ('cancel of a done import: ' || v); END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM wa_history_imports WHERE id = imp1 AND status = 'done' AND error_code IS NULL) THEN
    failed := failed || 'cancel changed a done import'::text;
  END IF;
  -- An unknown id.
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL,
    format('SELECT public.wa_history_import_cancel(%L, ''late'')::text', gen_random_uuid()));
  IF v NOT LIKE 'ERROR ZWH02 [NOT_QUEUED]%' THEN failed := failed || ('cancel of an unknown import: ' || v); END IF;
  -- A running import (a cancel that lost the race with /start): refused,
  -- and the run goes on.
  v := pg_temp.wh_try('service_role', NULL,
    format('SELECT public.wa_history_import_create(%L, %L, %L, ''android_plain'')::text', a_acct, c2, u_admin));
  n := n + 1;
  IF v LIKE 'ERROR%' THEN failed := failed || ('cancel: the running import could not be created: ' || v); ELSE imp2 := v::uuid; END IF;
  PERFORM pg_temp.wh_try('service_role', NULL, format('SELECT public.wa_history_import_start(%L)::text', imp2));
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL, format('SELECT public.wa_history_import_cancel(%L, ''cancelled'')::text', imp2));
  IF v NOT LIKE 'ERROR ZWH02 [NOT_QUEUED]%' THEN failed := failed || ('cancel of a running import: ' || v); END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM wa_history_imports WHERE id = imp2 AND status = 'running'
                    AND error_code IS NULL AND finished_at IS NULL) THEN
    failed := failed || 'cancel ended a running import'::text;
  END IF;
  -- End it, so (h) can open imports of c2.
  PERFORM pg_temp.wh_try('service_role', NULL,
    format('SELECT public.wa_history_import_finish(%L, ''failed'', ''x'', NULL, NULL)::text', imp2));
  imp2 := NULL;

  -- ---------- (g) export and erase ----------
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM privacy_extensions WHERE name = 'wa_history'
                    AND export_fn = 'privacy_wa_history_export' AND erase_fn = 'privacy_wa_history_erase') THEN
    failed := failed || 'wa_history is not registered in privacy_extensions'::text;
  END IF;
  n := n + 1;
  objs := privacy_wa_history_export(a_acct, c1);
  IF jsonb_array_length(objs -> 'imports') <> 1 OR jsonb_array_length(objs -> 'messages') <> 2
     OR NOT (objs -> 'messages') @> jsonb_build_array(jsonb_build_object('wa_key_id', 'K1', 'thumb_path', tpath))
     OR jsonb_array_length(privacy_wa_history_export(b_acct, c1) -> 'messages') <> 0 THEN
    failed := failed || ('the export: ' || left(objs::text, 200));
  END IF;
  n := n + 1;
  objs := privacy_objects_unreferenced(a_acct, jsonb_build_array(
            jsonb_build_object('bucket', 'wa-history-media', 'path', mpath)));
  IF objs <> '[]'::jsonb THEN failed := failed || ('an object a history row names was unreferenced: ' || objs::text); END IF;
  objs := privacy_wa_history_erase(a_acct, c1);
  n := n + 1;
  IF (objs #>> '{counts,wa_history_messages}')::int <> 2 OR (objs #>> '{counts,wa_history_imports}')::int <> 1
     OR EXISTS (SELECT 1 FROM wa_history_messages WHERE contact_id = c1)
     OR EXISTS (SELECT 1 FROM wa_history_imports WHERE contact_id = c1) THEN
    failed := failed || ('the erase left rows: ' || objs::text);
  END IF;
  n := n + 1;
  IF NOT (objs -> 'objects') @> jsonb_build_array(jsonb_build_object('bucket', 'wa-history-media', 'path', mpath))
     OR NOT (objs -> 'objects') @> jsonb_build_array(jsonb_build_object('bucket', 'wa-history-media', 'path', tpath))
     OR NOT (objs -> 'objects') @> jsonb_build_array(jsonb_build_object('bucket', 'wa-history-staging', 'path', spath)) THEN
    failed := failed || ('the erase did not return the media and staging objects: ' || objs::text);
  END IF;
  n := n + 1;
  objs := privacy_objects_unreferenced(a_acct, jsonb_build_array(
            jsonb_build_object('bucket', 'wa-history-media', 'path', mpath)));
  IF NOT objs @> jsonb_build_array(jsonb_build_object('bucket', 'wa-history-media', 'path', mpath)) THEN
    failed := failed || ('an erased media object stayed referenced: ' || objs::text);
  END IF;

  -- ---------- (h) identity includes from_me; the stale sweep ----------
  v := pg_temp.wh_try('service_role', NULL,
    format('SELECT public.wa_history_import_create(%L, %L, %L, ''android_plain'')::text', a_acct, c2, u_admin));
  n := n + 1;
  IF v LIKE 'ERROR%' THEN failed := failed || ('the second import could not be created: ' || v); ELSE imp2 := v::uuid; END IF;
  PERFORM pg_temp.wh_try('service_role', NULL, format('SELECT public.wa_history_import_start(%L)::text', imp2));
  q := format('SELECT public.wa_history_messages_add(%L, %L::jsonb)::text', imp2, jsonb_build_array(
         jsonb_build_object('wa_key_id', 'K5', 'from_me', false, 'sent_at', 1767261600, 'kind', 'text',
                            'body', 'theirs', 'raw', '{}'::jsonb),
         jsonb_build_object('wa_key_id', 'K5', 'from_me', true, 'sent_at', 1767261600, 'kind', 'text',
                            'body', 'mine', 'raw', '{}'::jsonb)));
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL, q);
  IF v IS DISTINCT FROM '{"inserted": 2, "duplicate": 0}' THEN
    failed := failed || ('one key with both from_me values: ' || v);
  END IF;
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL, q);
  IF v IS DISTINCT FROM '{"inserted": 0, "duplicate": 2}' THEN
    failed := failed || ('the same two messages again: ' || v);
  END IF;
  -- Well-formed values at the edges of section (b)'s refusals still go in:
  -- a 200-character key, media_size 0 and 2048.0 (whole), media_missing,
  -- an ISO time with an offset.
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL, format('SELECT public.wa_history_messages_add(%L, %L::jsonb)::text', imp2,
         jsonb_build_array(
           jsonb_build_object('wa_key_id', repeat('k', 200), 'from_me', true, 'sent_at', '2026-01-01T14:00:00+04:00',
                              'kind', 'text', 'media_size', 0, 'media_missing', false, 'raw', '{}'::jsonb),
           jsonb_build_object('wa_key_id', 'K6', 'from_me', false, 'sent_at', 1767261600.5, 'kind', 'document',
                              'media_size', 2048.0, 'media_missing', true, 'raw', '{}'::jsonb))));
  IF v IS DISTINCT FROM '{"inserted": 2, "duplicate": 0}'
     OR NOT EXISTS (SELECT 1 FROM wa_history_messages WHERE import_id = imp2 AND wa_key_id = 'K6'
                       AND media_size = 2048 AND media_missing)
     OR NOT EXISTS (SELECT 1 FROM wa_history_messages WHERE import_id = imp2 AND wa_key_id = repeat('k', 200)
                       AND media_size = 0 AND sent_at = '2026-01-01T10:00:00Z') THEN
    failed := failed || ('a well-formed batch at the edges: ' || v);
  END IF;
  -- Created 4 hours ago but started 1 hour ago: still running.
  UPDATE wa_history_imports SET created_at = now() - interval '4 hours', started_at = now() - interval '1 hour'
   WHERE id = imp2;
  PERFORM public.wa_history_import_fail_stale();
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM wa_history_imports WHERE id = imp2 AND status = 'running') THEN
    failed := failed || 'a running import started an hour ago was failed as stale'::text;
  END IF;
  -- A long run (started 2 hours ago) with a fresh heartbeat: still running.
  UPDATE wa_history_imports SET started_at = now() - interval '2 hours' WHERE id = imp2;
  PERFORM public.wa_history_import_fail_stale();
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM wa_history_imports WHERE id = imp2 AND status = 'running') THEN
    failed := failed || 'a run started 2 hours ago with a fresh heartbeat was failed as stale'::text;
  END IF;
  UPDATE wa_history_imports SET heartbeat_at = now() - interval '9 minutes' WHERE id = imp2;
  PERFORM public.wa_history_import_fail_stale();
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM wa_history_imports WHERE id = imp2 AND status = 'running') THEN
    failed := failed || 'a running import with a 9-minute-old heartbeat was failed as stale'::text;
  END IF;
  -- 11 minutes without a heartbeat: its worker is gone.
  UPDATE wa_history_imports SET heartbeat_at = now() - interval '11 minutes' WHERE id = imp2;
  PERFORM public.wa_history_import_fail_stale();
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM wa_history_imports WHERE id = imp2 AND status = 'failed' AND error_code = 'stale') THEN
    failed := failed || 'a running import with an 11-minute-old heartbeat was not failed as stale'::text;
  END IF;
  -- Started 7 hours ago, heartbeat fresh: past the 6-hour ceiling.
  v := pg_temp.wh_try('service_role', NULL,
    format('SELECT public.wa_history_import_create(%L, %L, %L, ''android_plain'')::text', a_acct, c2, u_admin));
  PERFORM pg_temp.wh_try('service_role', NULL, format('SELECT public.wa_history_import_start(%L)::text', v));
  n := n + 1;
  UPDATE wa_history_imports SET created_at = now() - interval '8 hours', started_at = now() - interval '7 hours'
   WHERE id::text = v AND status = 'running' AND heartbeat_at = now();
  IF NOT FOUND THEN failed := failed || ('the 7-hour run could not be set up: ' || v); END IF;
  PERFORM public.wa_history_import_fail_stale();
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM wa_history_imports WHERE id::text = v AND status = 'failed' AND error_code = 'stale') THEN
    failed := failed || ('a run started 7 hours ago with a fresh heartbeat was not failed as stale: ' || v);
  END IF;
  -- No heartbeat at all: started_at stands in.
  v := pg_temp.wh_try('service_role', NULL,
    format('SELECT public.wa_history_import_create(%L, %L, %L, ''android_plain'')::text', a_acct, c2, u_admin));
  PERFORM pg_temp.wh_try('service_role', NULL, format('SELECT public.wa_history_import_start(%L)::text', v));
  n := n + 1;
  UPDATE wa_history_imports SET heartbeat_at = NULL, started_at = now() - interval '5 minutes'
   WHERE id::text = v AND status = 'running';
  IF NOT FOUND THEN failed := failed || ('the heartbeat-less run could not be set up: ' || v); END IF;
  PERFORM public.wa_history_import_fail_stale();
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM wa_history_imports WHERE id::text = v AND status = 'running') THEN
    failed := failed || ('a run started 5 minutes ago with no heartbeat was failed as stale: ' || v);
  END IF;
  UPDATE wa_history_imports SET started_at = now() - interval '11 minutes' WHERE id::text = v;
  PERFORM public.wa_history_import_fail_stale();
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM wa_history_imports WHERE id::text = v AND status = 'failed' AND error_code = 'stale') THEN
    failed := failed || ('a run started 11 minutes ago with no heartbeat was not failed as stale: ' || v);
  END IF;
  -- Queued 4 hours ago (never started): stale.
  v := pg_temp.wh_try('service_role', NULL,
    format('SELECT public.wa_history_import_create(%L, %L, %L, ''android_plain'')::text', a_acct, c2, u_admin));
  UPDATE wa_history_imports SET created_at = now() - interval '4 hours' WHERE id::text = v;
  PERFORM public.wa_history_import_fail_stale();
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM wa_history_imports WHERE id::text = v AND status = 'failed' AND error_code = 'stale') THEN
    failed := failed || ('a queued import created 4 hours ago was not failed as stale: ' || v);
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT400', MESSAGE = 'verify-wa-history rollback';
  EXCEPTION WHEN SQLSTATE 'ZT400' THEN NULL;
  END;
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'wa-history verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'wa-history verification passed (% checks)', n;
END
$verify$;
