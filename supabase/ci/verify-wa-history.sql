-- Migration 400: WhatsApp history import. Both tables are read only in the
-- active account, by staff who can view the contact (an agent who cannot,
-- a bank guest and another workspace see none); clients write neither
-- table and run no wa_history_* RPC; create refuses a non-admin requester
-- and a second open import of the contact; messages_add takes the scope
-- from the import (a spoofed account_id/contact_id is ignored), refuses
-- before start and refuses a media_path or thumb_path outside the
-- contact's folder; a
-- repeated (from_me, wa_key_id) counts as a duplicate, the same key with
-- the other from_me is a message of its own; a second finish is refused;
-- the wa-history-media object (media or thumbnail) follows its message,
-- staging is never
-- readable and no permissive storage SELECT policy ignores bucket_id;
-- wa_history_orphan_media lists an unnamed media object past 24 hours,
-- not a fresh or a named one; wa_history_stale_staging lists an ended or
-- unknown import's staged upload past an hour, never a running one's nor a
-- fresh one; no client runs either;
-- 262's privacy_objects_unreferenced (restated) keeps a named object; the
-- export and the erase; the stale sweep ages a queued import from
-- created_at and a running one from started_at.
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
  a_acct  uuid;
  b_acct  uuid;
  c1      uuid;
  c2      uuid;
  imp1    uuid;
  imp2    uuid;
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
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL, format('SELECT public.wa_history_import_start(%L)::text', imp1));
  IF v LIKE 'ERROR%' THEN failed := failed || ('start failed: ' || v); END IF;
  n := n + 1;
  v := pg_temp.wh_try('service_role', NULL, q);
  IF v IS DISTINCT FROM '{"inserted": 1, "duplicate": 0}' THEN failed := failed || ('the first batch: ' || v); END IF;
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
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM wa_history_messages WHERE wa_key_id = 'K1' AND import_id = imp1 AND thumb_path = tpath) THEN
    failed := failed || 'an in-folder thumb_path was not stored'::text;
  END IF;
  n := n + 1;
  IF EXISTS (SELECT 1 FROM wa_history_messages WHERE wa_key_id = 'K9') THEN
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
  -- The orphan sweep's list: an unnamed object past the 24-hour grace,
  -- never a fresh one (an import uploads before it inserts) nor a named one.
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
  -- Created 4 hours ago but started 1 hour ago: still running.
  UPDATE wa_history_imports SET created_at = now() - interval '4 hours', started_at = now() - interval '1 hour'
   WHERE id = imp2;
  PERFORM public.wa_history_import_fail_stale();
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM wa_history_imports WHERE id = imp2 AND status = 'running') THEN
    failed := failed || 'a running import started an hour ago was failed as stale'::text;
  END IF;
  UPDATE wa_history_imports SET started_at = now() - interval '4 hours' WHERE id = imp2;
  PERFORM public.wa_history_import_fail_stale();
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM wa_history_imports WHERE id = imp2 AND status = 'failed' AND error_code = 'stale') THEN
    failed := failed || 'a running import started 4 hours ago was not failed as stale'::text;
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
