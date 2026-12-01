-- Behavioural regression suite for migration 378 (chat media repair).
--
-- sg_set_inbound_media_link(message, account, expected_link, link) is a
-- compare-and-set of media.link on an inbound file row (image, sticker,
-- video, audio, document) of that account: true when the row changed,
-- false and nothing written for a stale expected link, an 'out' row, a
-- text row or another account's row. It refuses (22023) a link that is
-- not an http(s) chat-media URL in the account's own folder (another
-- account, another bucket, a query or fragment, a `..` segment, not a
-- URL); a path prefix before /storage is accepted. Only media.link
-- changes; the settle trigger still refuses any other UPDATE, and the
-- repair flag is not left on. service_role only.
--
-- personal_history_import_chats gains media_status (NULL, CHECK done |
-- none | failed), media_attempts and media_recovered (NOT NULL DEFAULT
-- 0) and conversation_id (FK to conversations, ON DELETE SET NULL),
-- none of them granted to anon or authenticated.
--
-- claim_personal_history_import takes first a job with text still to
-- import (queued, listing, or a chat still pending), then the oldest:
-- a newer queued job beats an older job with only its media phase left,
-- a running job with a pending chat beats a media-only one either way
-- round, two media-only jobs go oldest first, and a job under an
-- unexpired lease is never returned. service_role only.
--
-- ONE statement on purpose: `supabase db query --file` sends the file
-- as a single prepared statement and rejects several. The fixtures are
-- rolled back by a sentinel exception; the results survive in plpgsql
-- variables.

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000378001';
  u_agent UUID := '00000000-0000-4000-8000-000000378002';
  a_other UUID := '00000000-0000-4000-8000-000000378999';
  a_acct  UUID;
  w1      UUID;
  wa      UUID;
  wb      UUID;
  wc      UUID;
  wd      UUID;
  v_cfg   UUID;
  v_cnt   INT;
  c1      UUID;
  g1      UUID;
  tok     UUID;
  m_in    BIGINT;
  m_doc   BIGINT;
  m_out   BIGINT;
  m_txt   BIGINT;
  b1      BOOLEAN;
  base    TEXT;
  l_whapi TEXT := 'https://gate.whapi.cloud/media/abc.jpg';
  l1      TEXT;
  l2      TEXT;
  r       TEXT;
  rec     RECORD;
  acl     JSONB;
  n       INT := 0;
  failed  TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.cmr_try(p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text;
    BEGIN
      BEGIN
        IF p_sql ILIKE 'select%' THEN
          EXECUTE p_sql INTO v;
        ELSE
          EXECUTE p_sql;
        END IF;
        RETURN coalesce(v, 'ok');
      EXCEPTION WHEN OTHERS THEN
        RETURN 'ERROR ' || SQLSTATE || ': ' || SQLERRM;
      END;
    END $body$
  $fn$;

  -- ---------- the function and its grants ----------
  n := n + 1;
  IF to_regprocedure('public.sg_set_inbound_media_link(bigint,uuid,text,text)') IS NULL THEN
    RAISE EXCEPTION 'sg_set_inbound_media_link(bigint, uuid, text, text) does not exist';
  END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM pg_proc
                  WHERE oid = 'public.sg_set_inbound_media_link(bigint,uuid,text,text)'::regprocedure
                    AND prorettype = 'boolean'::regtype AND prosecdef) THEN
    failed := failed || 'sg_set_inbound_media_link is not a SECURITY DEFINER function returning boolean'::text;
  END IF;
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    n := n + 1;
    IF has_function_privilege(r, 'public.sg_set_inbound_media_link(bigint,uuid,text,text)', 'EXECUTE') THEN
      failed := failed || format('%s may execute sg_set_inbound_media_link', r);
    END IF;
  END LOOP;
  n := n + 1;
  IF NOT has_function_privilege('service_role', 'public.sg_set_inbound_media_link(bigint,uuid,text,text)', 'EXECUTE') THEN
    failed := failed || 'service_role may not execute sg_set_inbound_media_link'::text;
  END IF;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'cmr378-owner@example.invalid'),
    (u_agent, 'cmr378-agent@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id = u_agent;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'CMR-378-A1', 'x', 'connected', true) RETURNING id INTO w1;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_owner, '971500378001', 'CMR one')
    RETURNING id INTO c1;
  acl := jsonb_build_array(jsonb_build_object('user_id', u_agent, 'label', 'agent'));
  SELECT group_id INTO g1 FROM sg_open(a_acct, 'CMR-378-1', c1, w1, 'one', NULL, acl, NULL);
  IF g1 IS NULL THEN
    RAISE EXCEPTION 'fixture: sg_open returned no group';
  END IF;
  tok := sg_claim_create(g1, 60000);
  PERFORM sg_attach_wa_group(g1, '120363000000378001@g.us', NULL, tok);

  PERFORM sg_record_inbound(g1, 'CMR-IN-1', '971500378001', 'customer', 'image', 'pic',
    jsonb_build_object('link', l_whapi, 'mime_type', 'image/jpeg', 'id', 'wa-1'), now());
  PERFORM sg_record_inbound(g1, 'CMR-IN-2', '971500378001', 'customer', 'document', NULL,
    '{"filename": "a.pdf"}'::jsonb, now());
  PERFORM sg_record_inbound(g1, 'CMR-IN-T', '971500378001', 'customer', 'text', 'q',
    jsonb_build_object('link', l_whapi), now());
  SELECT id INTO m_in FROM submission_group_messages WHERE group_id = g1 AND wa_message_id = 'CMR-IN-1';
  SELECT id INTO m_doc FROM submission_group_messages WHERE group_id = g1 AND wa_message_id = 'CMR-IN-2';
  SELECT id INTO m_txt FROM submission_group_messages WHERE group_id = g1 AND wa_message_id = 'CMR-IN-T';
  m_out := sg_send_begin_media(g1, u_agent, 'image', 'look', 'Agent (Agent): look',
                               jsonb_build_object('link', l_whapi));
  IF m_in IS NULL OR m_doc IS NULL OR m_txt IS NULL OR m_out IS NULL THEN
    RAISE EXCEPTION 'fixture: rows not written (% % % %)', m_in, m_doc, m_txt, m_out;
  END IF;

  base := 'https://h.example.invalid/storage/v1/object/public/chat-media/account-' || a_acct::text || '/';
  l1 := base || 'inbound/cmr-1.jpg';
  l2 := 'https://h.example.invalid/supabase/storage/v1/object/public/chat-media/account-'
        || a_acct::text || '/inbound/cmr-2.jpg';

  -- ---------- a matching inbound row changes ----------
  b1 := sg_set_inbound_media_link(m_in, a_acct, l_whapi, l1);
  n := n + 1;
  IF b1 IS DISTINCT FROM true THEN
    failed := failed || format('a matching inbound row returned %s', b1);
  END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM submission_group_messages
                  WHERE id = m_in AND media ->> 'link' = l1
                    AND media ->> 'mime_type' = 'image/jpeg' AND media ->> 'id' = 'wa-1'
                    AND body = 'pic' AND type = 'image') THEN
    failed := failed || 'the link was not moved, or another field changed'::text;
  END IF;
  n := n + 1;
  IF coalesce(current_setting('sg.media_repair', true), '') <> '' THEN
    failed := failed || 'the repair flag is left on after the call'::text;
  END IF;

  -- ---------- compare-and-set: a stale expected link changes nothing ----------
  b1 := sg_set_inbound_media_link(m_in, a_acct, l_whapi, base || 'inbound/stale.jpg');
  n := n + 1;
  IF b1 IS DISTINCT FROM false THEN
    failed := failed || format('a stale expected link returned %s', b1);
  END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM submission_group_messages WHERE id = m_in AND media ->> 'link' = l1) THEN
    failed := failed || 'a stale expected link overwrote the row'::text;
  END IF;

  -- ---------- the /supabase-prefixed shape is accepted ----------
  b1 := sg_set_inbound_media_link(m_in, a_acct, l1, l2);
  n := n + 1;
  IF b1 IS DISTINCT FROM true THEN
    failed := failed || format('the /supabase-prefixed link returned %s', b1);
  END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM submission_group_messages WHERE id = m_in AND media ->> 'link' = l2) THEN
    failed := failed || 'the /supabase-prefixed link was not stored'::text;
  END IF;

  -- ---------- NULL expected matches a file row without a link ----------
  b1 := sg_set_inbound_media_link(m_doc, a_acct, NULL, base || 'inbound/a.pdf');
  n := n + 1;
  IF b1 IS DISTINCT FROM true THEN
    failed := failed || format('a document row without a link returned %s', b1);
  END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM submission_group_messages
                  WHERE id = m_doc AND media ->> 'link' = base || 'inbound/a.pdf'
                    AND media ->> 'filename' = 'a.pdf') THEN
    failed := failed || 'the document row was not given its link'::text;
  END IF;

  -- ---------- false and unchanged: out, text, another account ----------
  b1 := sg_set_inbound_media_link(m_out, a_acct, l_whapi, base || 'inbound/out.jpg');
  n := n + 1;
  IF b1 IS DISTINCT FROM false THEN
    failed := failed || format('an out row returned %s', b1);
  END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM submission_group_messages WHERE id = m_out AND media ->> 'link' = l_whapi) THEN
    failed := failed || 'an out row was changed'::text;
  END IF;
  b1 := sg_set_inbound_media_link(m_txt, a_acct, l_whapi, base || 'inbound/txt.jpg');
  n := n + 1;
  IF b1 IS DISTINCT FROM false THEN
    failed := failed || format('a text row returned %s', b1);
  END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM submission_group_messages WHERE id = m_txt AND media ->> 'link' = l_whapi) THEN
    failed := failed || 'a text row was changed'::text;
  END IF;
  b1 := sg_set_inbound_media_link(m_in, a_other, l2,
    'https://h.example.invalid/storage/v1/object/public/chat-media/account-' || a_other::text || '/inbound/x.jpg');
  n := n + 1;
  IF b1 IS DISTINCT FROM false THEN
    failed := failed || format('another account''s row returned %s', b1);
  END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM submission_group_messages WHERE id = m_in AND media ->> 'link' = l2) THEN
    failed := failed || 'another account''s row was changed'::text;
  END IF;

  -- ---------- refused links (22023), nothing written ----------
  FOREACH r IN ARRAY ARRAY[
    -- another account's folder
    'https://h.example.invalid/storage/v1/object/public/chat-media/account-' || a_other::text || '/inbound/x.jpg',
    -- another bucket
    'https://h.example.invalid/storage/v1/object/public/flow-media/account-' || a_acct::text || '/inbound/x.jpg',
    -- a query string, a fragment
    base || 'inbound/x.jpg?token=1',
    base || 'inbound/x.jpg#frag',
    -- a `..` segment, plain and encoded
    base || 'inbound/../../account-' || a_other::text || '/x.jpg',
    base || '%2e%2e/x.jpg',
    base || '..',
    -- a user name before the host
    'https://x@h.example.invalid/storage/v1/object/public/chat-media/account-' || a_acct::text || '/inbound/x.jpg',
    -- not a URL, another scheme
    'not a url',
    'javascript:alert(1)//storage/v1/object/public/chat-media/account-' || a_acct::text || '/x',
    'ftp://h.example.invalid/storage/v1/object/public/chat-media/account-' || a_acct::text || '/x.jpg',
    -- no object path
    base,
    base || '/x.jpg',
    -- the account folder behind another storage path
    'https://h.example.invalid/storage/v1/object/public/chat-media/account-' || a_other::text
      || '/x/storage/v1/object/public/chat-media/account-' || a_acct::text || '/y.jpg',
    -- the marker twice
    base || 'storage/v1/object/public/chat-media/account-' || a_acct::text || '/y.jpg',
    -- whitespace, backslash
    base || 'in bound/x.jpg',
    base || 'inbound\..\x.jpg'] LOOP
    n := n + 1;
    IF pg_temp.cmr_try(format('SELECT sg_set_inbound_media_link(%s, %L, %L, %L)::text', m_in, a_acct, l2, r))
       NOT LIKE 'ERROR 22023%' THEN
      failed := failed || format('not refused with 22023: %s', r);
    END IF;
  END LOOP;
  n := n + 1;
  IF pg_temp.cmr_try(format('SELECT sg_set_inbound_media_link(%s, %L, %L, NULL)::text', m_in, a_acct, l2))
     NOT LIKE 'ERROR 22023%' THEN
    failed := failed || 'a NULL link was not refused with 22023'::text;
  END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM submission_group_messages WHERE id = m_in AND media ->> 'link' = l2) THEN
    failed := failed || 'a refused link changed the row'::text;
  END IF;

  -- ---------- the settle trigger still guards everything else ----------
  n := n + 1;
  r := pg_temp.cmr_try(format(
    'UPDATE submission_group_messages SET media = jsonb_set(media, ''{link}'', ''"https://e.invalid/x"'') WHERE id = %s', m_in));
  IF r NOT LIKE 'ERROR 42501%' THEN
    failed := failed || format('a direct media update was not refused (%s)', r);
  END IF;
  PERFORM set_config('sg.media_repair', 'on', true);
  n := n + 1;
  r := pg_temp.cmr_try(format(
    'UPDATE submission_group_messages SET media = media || ''{"mime_type": "x/y"}'' WHERE id = %s', m_in));
  IF r NOT LIKE 'ERROR 42501%' THEN
    failed := failed || format('under the flag, another media key changed (%s)', r);
  END IF;
  n := n + 1;
  r := pg_temp.cmr_try(format(
    'UPDATE submission_group_messages SET media = jsonb_set(media, ''{link}'', ''"https://e.invalid/x"''), body = ''z'' WHERE id = %s', m_in));
  IF r NOT LIKE 'ERROR 42501%' THEN
    failed := failed || format('under the flag, the body changed with the link (%s)', r);
  END IF;
  n := n + 1;
  r := pg_temp.cmr_try(format(
    'UPDATE submission_group_messages SET media = jsonb_set(media, ''{link}'', ''"https://e.invalid/x"'') WHERE id = %s', m_out));
  IF r NOT LIKE 'ERROR 42501%' THEN
    failed := failed || format('under the flag, an out row''s link changed (%s)', r);
  END IF;
  PERFORM set_config('sg.media_repair', '', true);

  -- ---------- personal_history_import_chats: the media phase columns ----------
  FOR rec IN
    SELECT * FROM (VALUES
      ('media_status',    'text',    'YES', NULL::text),
      ('media_attempts',  'integer', 'NO',  '0'),
      ('media_recovered', 'integer', 'NO',  '0'),
      ('conversation_id', 'uuid',    'YES', NULL::text)) AS v(col, typ, nullable, dflt)
  LOOP
    n := n + 1;
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns c
                    WHERE c.table_schema = 'public' AND c.table_name = 'personal_history_import_chats'
                      AND c.column_name = rec.col AND c.data_type = rec.typ
                      AND c.is_nullable = rec.nullable
                      AND c.column_default IS NOT DISTINCT FROM rec.dflt) THEN
      failed := failed || format('personal_history_import_chats.%s is not %s, nullable %s, default %s',
                                 rec.col, rec.typ, rec.nullable, coalesce(rec.dflt, 'none'));
    END IF;
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      n := n + 1;
      IF has_column_privilege(r, 'public.personal_history_import_chats', rec.col, 'SELECT,INSERT,UPDATE,REFERENCES') THEN
        failed := failed || format('%s holds a privilege on personal_history_import_chats.%s', r, rec.col);
      END IF;
    END LOOP;
  END LOOP;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint k
                   JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey)
                  WHERE k.conrelid = 'public.personal_history_import_chats'::regclass
                    AND k.contype = 'f' AND k.confrelid = 'public.conversations'::regclass
                    AND k.confdeltype = 'n' AND a.attname = 'conversation_id'
                    AND cardinality(k.conkey) = 1) THEN
    failed := failed || 'conversation_id is not a foreign key to conversations ON DELETE SET NULL'::text;
  END IF;

  INSERT INTO personal_history_imports (config_id, account_id, user_id) VALUES (w1, a_acct, u_owner);
  INSERT INTO personal_history_import_chats (config_id, chat_id, name) VALUES (w1, 'cmr378-chat@c.us', 'CMR');
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM personal_history_import_chats
                  WHERE config_id = w1 AND chat_id = 'cmr378-chat@c.us'
                    AND media_status IS NULL AND media_attempts = 0 AND media_recovered = 0
                    AND conversation_id IS NULL) THEN
    failed := failed || 'a new import chat row does not start with the media defaults'::text;
  END IF;
  n := n + 1;
  r := pg_temp.cmr_try(format(
    'UPDATE personal_history_import_chats SET media_status = ''bogus'' WHERE config_id = %L', w1));
  IF r NOT LIKE 'ERROR 23514%' OR r NOT LIKE '%personal_history_import_chats_media_status_check%' THEN
    failed := failed || format('media_status ''bogus'' was not refused by the CHECK (%s)', r);
  END IF;
  FOREACH r IN ARRAY ARRAY['done', 'none', 'failed'] LOOP
    n := n + 1;
    IF pg_temp.cmr_try(format(
         'UPDATE personal_history_import_chats SET media_status = %L WHERE config_id = %L', r, w1)) <> 'ok' THEN
      failed := failed || format('media_status %s was refused', r);
    END IF;
  END LOOP;

  -- ---------- claim_personal_history_import: text work first ----------
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    n := n + 1;
    IF has_function_privilege(r, 'public.claim_personal_history_import(int)', 'EXECUTE') THEN
      failed := failed || format('%s may execute claim_personal_history_import', r);
    END IF;
  END LOOP;
  n := n + 1;
  IF NOT has_function_privilege('service_role', 'public.claim_personal_history_import(int)', 'EXECUTE') THEN
    failed := failed || 'service_role may not execute claim_personal_history_import'::text;
  END IF;

  -- Four jobs, oldest first: wa running with every chat done (media
  -- phase only), wb queued, wc running with a chat still pending, wd
  -- running with only done and skipped chats (media phase only). Every
  -- other job is put under a lease so it cannot be claimed here. now()
  -- is fixed for the transaction, so a claimed lease stays unexpired.
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'CMR-378-CA', 'x', 'connected', false) RETURNING id INTO wa;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'CMR-378-CB', 'x', 'connected', false) RETURNING id INTO wb;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'CMR-378-CC', 'x', 'connected', false) RETURNING id INTO wc;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'CMR-378-CD', 'x', 'connected', false) RETURNING id INTO wd;
  UPDATE personal_history_imports SET lease_until = 'infinity' WHERE lease_until IS DISTINCT FROM 'infinity';
  INSERT INTO personal_history_imports (config_id, account_id, user_id, status, created_at) VALUES
    (wa, a_acct, u_owner, 'running', '2000-01-01 00:00:00+00'),
    (wb, a_acct, u_owner, 'queued',  '2000-01-02 00:00:00+00'),
    (wc, a_acct, u_owner, 'running', '2000-01-03 00:00:00+00'),
    (wd, a_acct, u_owner, 'running', '2000-01-04 00:00:00+00');
  INSERT INTO personal_history_import_chats (config_id, chat_id, name, status) VALUES
    (wa, 'cmr378-a1@c.us', 'CMR a1', 'done'),
    (wa, 'cmr378-a2@c.us', 'CMR a2', 'done'),
    (wc, 'cmr378-c1@c.us', 'CMR c1', 'done'),
    (wc, 'cmr378-c2@c.us', 'CMR c2', 'pending'),
    (wd, 'cmr378-d1@c.us', 'CMR d1', 'done'),
    (wd, 'cmr378-d2@c.us', 'CMR d2', 'skipped');

  -- A newer queued job beats an older media-only one.
  SELECT count(*), max(config_id::text)::uuid INTO v_cnt, v_cfg FROM claim_personal_history_import(60);
  n := n + 1;
  IF v_cnt IS DISTINCT FROM 1 OR v_cfg IS DISTINCT FROM wb THEN
    failed := failed || format('the claim took %s job(s) (%s), not the newer queued job ahead of the older media-only one',
                               v_cnt, coalesce(v_cfg::text, 'none'));
  END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM personal_history_imports
                  WHERE config_id = wb AND lease_until > now() AND started_at IS NOT NULL) THEN
    failed := failed || 'the claimed queued job was not leased'::text;
  END IF;

  -- wb is leased now: a newer running job with a pending chat beats the
  -- older media-only wa.
  SELECT count(*), max(config_id::text)::uuid INTO v_cnt, v_cfg FROM claim_personal_history_import(60);
  n := n + 1;
  IF v_cnt IS DISTINCT FROM 1 OR v_cfg IS DISTINCT FROM wc THEN
    failed := failed || format('the claim took %s job(s) (%s), not the newer job with a pending chat ahead of the older media-only one',
                               v_cnt, coalesce(v_cfg::text, 'none'));
  END IF;

  -- wa leased away: the older wc (pending chat, its lease released)
  -- beats the newer media-only wd.
  UPDATE personal_history_imports SET lease_until = 'infinity' WHERE config_id = wa;
  UPDATE personal_history_imports SET lease_until = NULL WHERE config_id = wc;
  SELECT count(*), max(config_id::text)::uuid INTO v_cnt, v_cfg FROM claim_personal_history_import(60);
  n := n + 1;
  IF v_cnt IS DISTINCT FROM 1 OR v_cfg IS DISTINCT FROM wc THEN
    failed := failed || format('the claim took %s job(s) (%s), not the older job with a pending chat ahead of the newer media-only one',
                               v_cnt, coalesce(v_cfg::text, 'none'));
  END IF;

  -- Two media-only jobs: the older wa (lease expired) before wd.
  UPDATE personal_history_imports SET lease_until = now() - interval '1 second' WHERE config_id = wa;
  SELECT count(*), max(config_id::text)::uuid INTO v_cnt, v_cfg FROM claim_personal_history_import(60);
  n := n + 1;
  IF v_cnt IS DISTINCT FROM 1 OR v_cfg IS DISTINCT FROM wa THEN
    failed := failed || format('the claim took %s job(s) (%s), not the older of two media-only jobs',
                               v_cnt, coalesce(v_cfg::text, 'none'));
  END IF;
  SELECT count(*), max(config_id::text)::uuid INTO v_cnt, v_cfg FROM claim_personal_history_import(60);
  n := n + 1;
  IF v_cnt IS DISTINCT FROM 1 OR v_cfg IS DISTINCT FROM wd THEN
    failed := failed || format('the claim took %s job(s) (%s), not the remaining media-only job',
                               v_cnt, coalesce(v_cfg::text, 'none'));
  END IF;

  -- Every job is under an unexpired lease now, the queued wb and the
  -- pending wc among them: nothing is returned.
  SELECT count(*) INTO v_cnt FROM claim_personal_history_import(60);
  n := n + 1;
  IF v_cnt IS DISTINCT FROM 0 THEN
    failed := failed || format('the claim returned %s job(s) under an unexpired lease', v_cnt);
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT378', MESSAGE = 'verify-chat-media-repair rollback';
  EXCEPTION WHEN SQLSTATE 'ZT378' THEN
    NULL;
  END;

  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'chat media repair verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'chat media repair verification passed (% checks)', n;
END
$verify$;
