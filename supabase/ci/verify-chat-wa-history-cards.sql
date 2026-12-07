-- Migration 401: an imported WhatsApp history as a Team chat card. An
-- agent who can see the contact shares a done import and reads the whole
-- card; a repeat client id answers the first message; an agent who cannot
-- see the contact cannot share it and reads only hidden = true (no name,
-- no counts); a DM, a channel with a guest member, an import not done and
-- an import of another workspace are refused; a customer's erasure takes
-- the card but leaves its message with the sharer's own text; both
-- triggers exist; anon runs nothing.
--
-- ONE statement: `supabase db query --file` rejects several. Fixtures
-- (emails prefixed wahcard-) are rolled back by a sentinel exception.
DO $verify$
DECLARE
  u_owner uuid := '00000000-0000-4000-8000-000000400001';
  u_agent uuid := '00000000-0000-4000-8000-000000400002'; -- created c1: sees it
  u_other uuid := '00000000-0000-4000-8000-000000400003'; -- agent, cannot see c1
  u_far   uuid := '00000000-0000-4000-8000-000000400004'; -- another workspace
  a_acct  uuid;
  b_acct  uuid;
  c1      uuid;
  cfar    uuid;
  imp_done uuid;
  imp_run  uuid;
  imp_far  uuid;
  ch      uuid;  -- team channel, all three staff
  gch     uuid;  -- private channel with a guest member
  dm      uuid;
  cid     uuid := gen_random_uuid();
  m1      text;
  v       text;
  share   text := 'SELECT public.chat_share_wa_history(%L, %L, %L, %L)::text';
  cards   text := 'SELECT row(hidden, import_id, contact_id, contact_name, message_count, media_count, '
                  || 'first_sent_at, last_sent_at)::text FROM public.chat_shared_wa_history_cards(ARRAY[%L]::uuid[])';
  n       int := 0;
  failed  text[] := '{}';
BEGIN
  BEGIN
  -- Run a SELECT as p_role signed in as p_uid: its value, or
  -- 'ERROR <sqlstate> [<hint>]'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.whc_try(p_role text, p_uid uuid, p_sql text)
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
    (u_owner, 'wahcard-owner@example.invalid'), (u_agent, 'wahcard-agent@example.invalid'),
    (u_other, 'wahcard-other@example.invalid'), (u_far, 'wahcard-far@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_far;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision two accounts';
  END IF;
  UPDATE accounts SET internal_chat_enabled = true WHERE id = a_acct;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_agent, u_other);
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500400001', 'WHC one')
    RETURNING id INTO c1;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (b_acct, u_far, '971500400002', 'WHC far')
    RETURNING id INTO cfar;
  INSERT INTO wa_history_imports (account_id, contact_id, status, source, requested_by, message_count, media_count, finished_at)
    VALUES (a_acct, c1, 'done', 'android_plain', u_owner, 2, 1, now()) RETURNING id INTO imp_done;
  INSERT INTO wa_history_messages (import_id, account_id, contact_id, wa_key_id, from_me, sent_at, kind, body, media_path, raw)
    VALUES (imp_done, a_acct, c1, 'K1', false, '2025-03-01T08:00:00Z', 'text', 'hello', NULL, '{}'),
           (imp_done, a_acct, c1, 'K2', true, '2026-02-01T09:00:00Z', 'image', NULL,
            'account-' || a_acct || '/wa-history/' || c1 || '/x.jpg', '{}');
  INSERT INTO wa_history_imports (account_id, contact_id, status, source, requested_by)
    VALUES (a_acct, c1, 'running', 'android_plain', u_owner) RETURNING id INTO imp_run;
  INSERT INTO wa_history_imports (account_id, contact_id, status, source, requested_by, finished_at)
    VALUES (b_acct, cfar, 'done', 'android_plain', u_far, now()) RETURNING id INTO imp_far;

  ch  := pg_temp.whc_try('authenticated', u_owner, format(
           'SELECT public.chat_create_channel(%L, %L, %L, NULL, %L::uuid[])::text',
           a_acct, 'team', 'WHC team', ARRAY[u_agent, u_other]))::uuid;
  gch := pg_temp.whc_try('authenticated', u_owner, format(
           'SELECT public.chat_create_channel(%L, %L, %L, NULL, %L::uuid[])::text',
           a_acct, 'private', 'WHC private', ARRAY[u_agent]))::uuid;
  dm  := pg_temp.whc_try('authenticated', u_agent, format(
           'SELECT public.chat_open_dm(%L, %L::uuid[])::text', a_acct, ARRAY[u_owner]))::uuid;
  IF ch IS NULL OR gch IS NULL OR dm IS NULL THEN
    RAISE EXCEPTION 'fixture: channels were not created';
  END IF;
  INSERT INTO chat_channel_members (channel_id, user_id, role) VALUES (gch, u_owner, 'guest')
    ON CONFLICT (channel_id, user_id) DO UPDATE SET role = 'guest';

  -- ---------- (a) an agent who can see the contact shares and reads ----------
  n := n + 1;
  m1 := pg_temp.whc_try('authenticated', u_agent, format(share, ch, imp_done, 'the history', cid));
  IF m1 LIKE 'ERROR%' THEN failed := failed || ('the agent who sees the contact could not share: ' || m1); END IF;
  n := n + 1;
  v := pg_temp.whc_try('authenticated', u_agent, format(cards, m1));
  IF v <> format('(f,%s,%s,"WHC one",2,1,"2025-03-01 08:00:00+00","2026-02-01 09:00:00+00")', imp_done, c1) THEN
    failed := failed || ('the sharer did not read the whole card: ' || v);
  END IF;

  -- ---------- (b) a repeat client id answers the first message ----------
  n := n + 1;
  v := pg_temp.whc_try('authenticated', u_agent, format(share, ch, imp_done, 'the history', cid));
  IF v IS DISTINCT FROM m1 OR (SELECT count(*) FROM internal_messages WHERE channel_id = ch) <> 1
     OR (SELECT count(*) FROM shared_wa_histories WHERE import_id = imp_done) <> 1 THEN
    failed := failed || ('a repeat did not answer the first message: ' || v);
  END IF;

  -- ---------- (c) an agent who cannot see the contact ----------
  n := n + 1;
  v := pg_temp.whc_try('authenticated', u_other, format(share, ch, imp_done, 'mine', gen_random_uuid()));
  IF v NOT LIKE 'ERROR 42501 [NOT_ALLOWED]%' THEN failed := failed || ('an agent who cannot see the contact shared: ' || v); END IF;
  n := n + 1;
  v := pg_temp.whc_try('authenticated', u_other, format(cards, m1));
  IF v IS DISTINCT FROM '(t,,,,,,,)' THEN
    failed := failed || ('an agent who cannot see the contact read more than a hidden card: ' || v);
  END IF;
  n := n + 1;
  v := pg_temp.whc_try('authenticated', u_other, 'SELECT count(*)::text FROM public.shared_wa_histories');
  IF v <> '0' THEN failed := failed || ('an agent who cannot see the contact reads card rows: ' || v); END IF;

  -- ---------- (d) a DM and a channel with a guest ----------
  n := n + 1;
  v := pg_temp.whc_try('authenticated', u_agent, format(share, dm, imp_done, 'dm', gen_random_uuid()));
  IF v NOT LIKE 'ERROR 42501 [DM_NOT_ALLOWED]%' THEN failed := failed || ('shared into a DM: ' || v); END IF;
  n := n + 1;
  v := pg_temp.whc_try('authenticated', u_agent, format(share, gch, imp_done, 'guest', gen_random_uuid()));
  IF v NOT LIKE 'ERROR 42501 [GUEST_IN_CHANNEL]%' THEN failed := failed || ('shared into a channel with a guest: ' || v); END IF;

  -- ---------- (e) an import not done, and another workspace's ----------
  n := n + 1;
  v := pg_temp.whc_try('authenticated', u_agent, format(share, ch, imp_run, 'running', gen_random_uuid()));
  IF v NOT LIKE 'ERROR 55000 [IMPORT_NOT_DONE]%' THEN failed := failed || ('a running import was shared: ' || v); END IF;
  n := n + 1;
  v := pg_temp.whc_try('authenticated', u_agent, format(share, ch, imp_far, 'far', gen_random_uuid()));
  IF v NOT LIKE 'ERROR 42501 [NOT_ALLOWED]%' THEN failed := failed || ('another workspace''s import was shared: ' || v); END IF;

  -- ---------- (f) a deleted message takes its card ----------
  n := n + 1;
  UPDATE internal_messages SET deleted_at = now() WHERE id = m1::uuid;
  IF EXISTS (SELECT 1 FROM shared_wa_histories WHERE message_id = m1::uuid) THEN
    failed := failed || 'a deleted message kept its card'::text;
  END IF;

  -- ---------- (f2) a customer's erasure takes the card, not the message ----------
  -- The message keeps the text its sharer typed (as erasure leaves 087's
  -- and 103's card messages); the card, and every history detail, go.
  m1 := pg_temp.whc_try('authenticated', u_agent, format(share, ch, imp_done, 'typed by the sharer', gen_random_uuid()));
  n := n + 1;
  IF m1 LIKE 'ERROR%' OR NOT EXISTS (SELECT 1 FROM shared_wa_histories WHERE message_id = m1::uuid) THEN
    failed := failed || ('the second share for the erase case: ' || m1);
  ELSE
    PERFORM public.privacy_wa_history_erase(a_acct, c1);
    IF EXISTS (SELECT 1 FROM shared_wa_histories WHERE message_id = m1::uuid OR contact_id = c1)
       OR NOT EXISTS (SELECT 1 FROM internal_messages WHERE id = m1::uuid AND body = 'typed by the sharer'
                         AND deleted_at IS NULL AND erased_at IS NULL) THEN
      failed := failed || 'the erasure did not take the card alone (card kept, or message changed)'::text;
    END IF;
    n := n + 1;
    v := pg_temp.whc_try('authenticated', u_agent, format('SELECT count(*)::text FROM public.chat_shared_wa_history_cards(ARRAY[%L]::uuid[])', m1));
    IF v IS DISTINCT FROM '0' THEN failed := failed || ('an erased history still reads as a card: ' || v); END IF;
  END IF;

  -- ---------- (f3) both triggers are there (each a DO-block swap) ----------
  n := n + 1;
  IF (SELECT count(*) FROM pg_trigger t
       WHERE NOT t.tgisinternal AND t.tgenabled = 'O'
         AND (t.tgrelid, t.tgname) IN (('public.shared_wa_histories'::regclass, 'shared_wa_histories_no_truncate'),
                                       ('public.internal_messages'::regclass, 'internal_messages_drop_wa_history_card'))) <> 2 THEN
    failed := failed || '401''s triggers are not both present and enabled'::text;
  END IF;

  -- ---------- (g) anon runs nothing ----------
  n := n + 1;
  IF has_function_privilege('anon', 'public.chat_share_wa_history(uuid, uuid, text, uuid)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.chat_shared_wa_history_cards(uuid[])', 'EXECUTE')
     OR has_function_privilege('anon', 'public.chat_can_read_wa_history_share(uuid, uuid)', 'EXECUTE')
     OR has_function_privilege('service_role', 'public.chat_share_wa_history(uuid, uuid, text, uuid)', 'EXECUTE')
     OR has_table_privilege('anon', 'public.shared_wa_histories', 'SELECT')
     OR has_table_privilege('authenticated', 'public.shared_wa_histories', 'INSERT') THEN
    failed := failed || 'anon (or a direct write) has a privilege on the card'::text;
  END IF;
  n := n + 1;
  v := pg_temp.whc_try('anon', NULL, format(share, ch, imp_done, 'anon', gen_random_uuid()));
  IF v NOT LIKE 'ERROR 42501%' THEN failed := failed || ('anon executed the share: ' || v); END IF;

  RAISE EXCEPTION 'verify_sentinel';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'verify_sentinel' THEN RAISE; END IF;
  END;

  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'verify-chat-wa-history-cards: % of % checks failed: %', array_length(failed, 1), n,
      array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'verify-chat-wa-history-cards: all % checks passed', n;
END $verify$;
