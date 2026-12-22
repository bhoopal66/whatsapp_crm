-- Behavioural regression suite for changing a channel's type (468).
--
-- chat_set_channel_kind: a workspace owner or admin only, and never a
-- private channel they are not in. To private: the people named stay or
-- join, the caller is its admin, everyone else loses the channel, its
-- messages, its files and their bells; the audience goes. A member the
-- caller did not know of stops it. To an
-- announcement channel: all staff read all of it; refused while a bank
-- guest is in. The posting rules are set together, one audit row is
-- written, and a refusal changes nothing.
--
-- ONE statement on purpose: `supabase db query --file` sends the file as a
-- single prepared statement and rejects several. Fixtures are rolled back
-- on success too: the block ends by raising a sentinel. A writing RPC's
-- result is assigned first, its effect read in a later statement.

DO $verify$
DECLARE
  u_own UUID := '00000000-0000-4000-8000-000000468101';  -- owner
  u_adm UUID := '00000000-0000-4000-8000-000000468102';  -- admin
  u_ad2 UUID := '00000000-0000-4000-8000-000000468103';  -- another admin
  u_tl  UUID := '00000000-0000-4000-8000-000000468104';  -- team leader
  u_a1  UUID := '00000000-0000-4000-8000-000000468105';  -- agent, stays in
  u_a2  UUID := '00000000-0000-4000-8000-000000468106';  -- agent, in it, left out
  u_a3  UUID := '00000000-0000-4000-8000-000000468107';  -- agent, only ever read it
  u_off UUID := '00000000-0000-4000-8000-000000468108';  -- deactivated
  u_g   UUID := '00000000-0000-4000-8000-000000468109';  -- bank guest
  u_x   UUID := '00000000-0000-4000-8000-000000468110';  -- owner of another workspace
  a     UUID;
  it    UUID;  -- the announcement channel that becomes private
  tl_c  UUID;  -- announcement channel made by the team leader
  arc   UUID;  -- archived
  dm    UUID;
  tm    UUID;
  m     UUID;
  path  TEXT;
  r     TEXT;
  j     JSONB;
  who   UUID;
  before_all TEXT;
  -- the last list: the members who go
  st    TEXT := 'SELECT public.chat_set_channel_kind(%L, %L, %L::uuid[], %L, ''{00000000-0000-4000-8000-000000468101,00000000-0000-4000-8000-000000468105,00000000-0000-4000-8000-000000468106}''::uuid[])::text';
  mk_ch TEXT := 'SELECT public.chat_create_channel(%L, %L, %L, NULL, %L::uuid[], %L)::text';
  reads TEXT := 'SELECT count(*)::text FROM public.internal_messages WHERE channel_id = %L';
  post  TEXT := 'SELECT public.chat_post_message(%L, %L, NULL, NULL, ''[]''::jsonb, NULL, gen_random_uuid())::text';
  a_uuid TEXT := '________-____-____-____-____________';  -- LIKE: what a post answers
  n     INT := 0;
  failed TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ct_try(p_role text, p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text;
    BEGIN
      BEGIN
        PERFORM set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
        PERFORM set_config('request.jwt.claims', json_build_object('sub', p_uid, 'role', p_role)::text, true);
        EXECUTE format('SET LOCAL ROLE %I', p_role);
        EXECUTE p_sql INTO v;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN coalesce(nullif(v, ''), 'ok');
      EXCEPTION WHEN OTHERS THEN
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ERROR ' || SQLSTATE || ': ' || SQLERRM;
      END;
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ct_check(p_name text, p_uid uuid, p_sql text, p_like text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text := pg_temp.ct_try('authenticated', p_uid, p_sql);
    BEGIN
      RETURN CASE WHEN v LIKE p_like THEN NULL ELSE p_name || ' (' || v || ')' END;
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ct_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  -- All a refusal must leave as it was.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ct_state(p_ch uuid) RETURNS text LANGUAGE sql AS $body$
      SELECT concat_ws('|', c.kind, c.posting, c.audience_min_role, c.audience_team_restricted,
        (SELECT string_agg(right(cm.user_id::text, 3) || ':' || cm.role, ',' ORDER BY cm.user_id)
           FROM public.chat_channel_members cm WHERE cm.channel_id = c.id),
        (SELECT count(*) FROM public.chat_channel_teams ct WHERE ct.channel_id = c.id),
        (SELECT count(*) FROM public.chat_notifications cn JOIN public.internal_messages im ON im.id = cn.message_id
          WHERE im.channel_id = c.id),
        (SELECT count(*) FROM public.chat_audit_log l WHERE l.channel_id = c.id AND l.action = 'set_channel_kind'))
        FROM public.chat_channels c WHERE c.id = p_ch
    $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email)
  SELECT u, 'ci-kind-' || right(u::text, 3) || '@example.invalid'
    FROM unnest(ARRAY[u_own, u_adm, u_ad2, u_tl, u_a1, u_a2, u_a3, u_off, u_g, u_x]) u
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a FROM profiles WHERE user_id = u_own;
  IF a IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  UPDATE accounts SET internal_chat_enabled = true WHERE id = a;
  UPDATE profiles SET account_id = a, account_role = 'admin' WHERE user_id IN (u_adm, u_ad2);
  UPDATE profiles SET account_id = a, account_role = 'team_leader' WHERE user_id = u_tl;
  UPDATE profiles SET account_id = a, account_role = 'agent' WHERE user_id IN (u_a1, u_a2, u_a3, u_off);
  UPDATE profiles SET deactivated_at = now() WHERE user_id = u_off;
  INSERT INTO case_banks (account_id, code, name) VALUES (a, 'ADCB', 'ADCB Bank') ON CONFLICT DO NOTHING;
  UPDATE profiles SET account_id = a, account_role = 'bank_guest', bank_code = 'ADCB' WHERE user_id = u_g;
  INSERT INTO teams (account_id, name) VALUES (a, 'Kind team') RETURNING id INTO tm;
  INSERT INTO team_members (account_id, team_id, user_id) VALUES (a, tm, u_a1), (a, tm, u_a2), (a, tm, u_a3);

  it   := pg_temp.ct_try('authenticated', u_own, format(mk_ch, a, 'team', 'kind-it', ARRAY[u_a1, u_a2], 'admins'));
  tl_c := pg_temp.ct_try('authenticated', u_tl, format(mk_ch, a, 'team', 'kind-tl', '{}'::uuid[], 'everyone'));
  arc  := pg_temp.ct_try('authenticated', u_own, format(mk_ch, a, 'team', 'kind-old', '{}'::uuid[], 'everyone'));
  dm   := pg_temp.ct_try('authenticated', u_own, format('SELECT public.chat_open_dm(%L, %L::uuid[])::text', a, ARRAY[u_adm]));
  UPDATE chat_channels SET archived_at = now() WHERE id = arc;
  UPDATE chat_channels SET audience_min_role = 'agent', audience_team_restricted = true WHERE id = it;
  INSERT INTO chat_channel_teams (channel_id, team_id, account_id) VALUES (it, tm, a);
  -- Somebody who left the workspace keeps an old row, past 159's guard.
  ALTER TABLE chat_channel_members DISABLE TRIGGER chat_channel_members_audience_guard;
  INSERT INTO chat_channel_members (channel_id, user_id, role) VALUES (it, u_off, 'member');
  ALTER TABLE chat_channel_members ENABLE TRIGGER chat_channel_members_audience_guard;
  INSERT INTO internal_messages (channel_id, account_id, author_id, body)
  VALUES (it, a, u_own, 'ct468 the server password is changed') RETURNING id INTO m;
  path := 'account-' || a || '/channel-' || it || '/x-a.pdf';
  INSERT INTO storage.objects (bucket_id, name) VALUES ('chat-files', path);
  INSERT INTO message_attachments (message_id, storage_path, name, mime, bytes) VALUES (m, path, 'a.pdf', 'application/pdf', 10);
  -- A bell for one who stays and for one who never had a membership row.
  INSERT INTO chat_notifications (user_id, account_id, message_id, kind) VALUES (u_a1, a, m, 'mention'), (u_a3, a, m, 'mention')
  ON CONFLICT DO NOTHING;
  SELECT count(*)::text INTO r FROM notifications WHERE meta->>'channel_id' = it::text AND user_id IN (u_a1, u_a3);
  failed := failed || pg_temp.ct_ok(r = '2', 'fixture: a bell each (' || r || ')');
  failed := failed || pg_temp.ct_check('fixture: a reader reads it', u_a3, format(reads, it), '1');
  n := n + 2;

  -- ---------- who may, and what is refused ----------
  before_all := pg_temp.ct_state(it);
  failed := failed || pg_temp.ct_check('an agent', u_a1, format(st, it, 'private', ARRAY[u_a1], 'everyone'), 'ERROR 42501:%');
  failed := failed || pg_temp.ct_check('a team leader, of their own channel', u_tl, format(st, tl_c, 'private', '{}'::uuid[], 'everyone'), 'ERROR 42501: chat_set_channel_kind: owner or admin role required');
  failed := failed || pg_temp.ct_check('a bank guest', u_g, format(st, it, 'private', ARRAY[u_g], 'everyone'), 'ERROR 42501:%');
  failed := failed || pg_temp.ct_check('another workspace''s owner', u_x, format(st, it, 'private', '{}'::uuid[], 'everyone'), 'ERROR 42501:%not a member of this workspace');
  failed := failed || pg_temp.ct_check('an unknown channel', u_adm, format(st, gen_random_uuid(), 'private', '{}'::uuid[], 'everyone'), 'ERROR P0002:%');
  failed := failed || pg_temp.ct_check('an archived channel', u_adm, format(st, arc, 'private', '{}'::uuid[], 'everyone'), 'ERROR 42501:%archived');
  failed := failed || pg_temp.ct_check('a direct message', u_adm, format(st, dm, 'team', NULL, 'everyone'), 'ERROR 22023:%');
  failed := failed || pg_temp.ct_check('no such type', u_adm, format(st, it, 'deal_room', '{}'::uuid[], 'everyone'), 'ERROR 22023:%');
  failed := failed || pg_temp.ct_check('no posting rule', u_adm, format(st, it, 'private', '{}'::uuid[], NULL), 'ERROR 22023:%');
  failed := failed || pg_temp.ct_check('the type it has', u_adm, format(st, it, 'team', '{}'::uuid[], 'everyone'), 'ERROR 23505:%already has this type');
  failed := failed || pg_temp.ct_check('keeping somebody who left', u_adm, format(st, it, 'private', ARRAY[u_a1, u_off], 'everyone'), 'ERROR 42501:%active member%');
  failed := failed || pg_temp.ct_check('keeping a bank guest', u_adm, format(st, it, 'private', ARRAY[u_a1, u_g], 'everyone'), 'ERROR 42501:%bank guests are not taken over%');
  failed := failed || pg_temp.ct_check('keeping another workspace''s person', u_adm, format(st, it, 'private', ARRAY[u_x], 'everyone'), 'ERROR 42501:%active member%');
  failed := failed || pg_temp.ct_check('a member the caller named on neither list', u_adm, replace(format(st, it, 'private', ARRAY[u_a1], 'everyone'), ',' || u_a2::text, ''), 'ERROR 23505:%somebody joined the channel meanwhile');
  n := n + 1;
  UPDATE accounts SET internal_chat_enabled = false WHERE id = a;
  failed := failed || pg_temp.ct_check('team chat off', u_adm, format(st, it, 'private', '{}'::uuid[], 'everyone'), 'ERROR CH001:%');
  UPDATE accounts SET internal_chat_enabled = true WHERE id = a;
  INSERT INTO chat_role_permissions (account_id, role_class, capability, updated_by) VALUES (a, 'admin', 'create_private_channel', u_own);
  failed := failed || pg_temp.ct_check('an admin whose role may not make one', u_adm, format(st, it, 'private', '{}'::uuid[], 'everyone'), 'ERROR 42501:%your role may not create private channels');
  DELETE FROM chat_role_permissions WHERE account_id = a;
  r := pg_temp.ct_state(it);
  failed := failed || pg_temp.ct_ok(r = before_all, 'a refusal changed something: ' || before_all || ' -> ' || r);
  n := n + 16;

  -- ---------- to private, by an admin who was not in it ----------
  r := pg_temp.ct_try('authenticated', u_adm, format(st, it, 'private', ARRAY[u_a1, u_tl], 'everyone'));
  failed := failed || pg_temp.ct_ok(r = 'ok', 'to private (' || r || ')');
  SELECT concat_ws('|', kind, posting, thread_replies, mention_everyone, audience_min_role, audience_team_restricted) INTO r FROM chat_channels WHERE id = it;
  failed := failed || pg_temp.ct_ok(r = 'private|everyone|everyone|everyone|f', 'type, posting rules, no audience (' || r || ')');
  SELECT string_agg(right(user_id::text, 3) || ':' || role, ',' ORDER BY user_id) INTO r FROM chat_channel_members WHERE channel_id = it;
  failed := failed || pg_temp.ct_ok(r = '102:admin,104:member,105:member', 'who is in it (' || r || ')');
  failed := failed || pg_temp.ct_ok(NOT EXISTS (SELECT 1 FROM chat_channel_teams WHERE channel_id = it), 'its teams are gone');
  FOREACH who IN ARRAY ARRAY[u_adm, u_tl, u_a1] LOOP
    failed := failed || pg_temp.ct_check('still reads: ' || right(who::text, 3), who, format(reads, it), '1');
  END LOOP;
  FOREACH who IN ARRAY ARRAY[u_own, u_a2, u_a3, u_ad2, u_g] LOOP
    failed := failed || pg_temp.ct_check('reads no message: ' || right(who::text, 3), who, format(reads, it), '0');
    failed := failed || pg_temp.ct_check('does not see it: ' || right(who::text, 3), who, format('SELECT count(*)::text FROM public.chat_channels WHERE id = %L', it), '0');
    failed := failed || pg_temp.ct_check('opens no file: ' || right(who::text, 3), who, format('SELECT public.chat_storage_can_read(%L)::text', path), 'false');
  END LOOP;
  failed := failed || pg_temp.ct_check('cannot walk back in by writing', u_a2, format(post, it, 'hello'), 'ERROR 42501:%not a member of this channel');
  failed := failed || pg_temp.ct_check('a member writes in it', u_a1, format(post, it, 'ct468 thank you'), a_uuid);
  SELECT string_agg(right(user_id::text, 3), ',' ORDER BY user_id) INTO r FROM notifications WHERE meta->>'channel_id' = it::text AND meta->>'message_id' = m::text;
  failed := failed || pg_temp.ct_ok(r = '105', 'only the bell of the one who stayed (' || coalesce(r, 'none') || ')');
  SELECT detail INTO j FROM chat_audit_log WHERE action = 'set_channel_kind' AND channel_id = it AND actor_id = u_adm;
  failed := failed || pg_temp.ct_ok(j->>'name' = 'kind-it' AND j->>'from' = 'team' AND j->>'to' = 'private'
    AND j->'added' = to_jsonb(ARRAY[u_adm, u_tl]) AND j->'removed' = to_jsonb(ARRAY[u_own, u_a2, u_off])
    AND j->'audience' = jsonb_build_object('min_role', 'agent', 'team_ids', ARRAY[tm]), 'the audit row (' || coalesce(j::text, 'none') || ')');
  failed := failed || pg_temp.ct_ok(j::text !~ 'ct468', 'the audit row holds no message');
  n := n + 28;

  -- ---------- and back, only from inside it ----------
  before_all := pg_temp.ct_state(it);
  failed := failed || pg_temp.ct_check('an admin who is not in it', u_ad2, format(st, it, 'team', NULL, 'admins'), 'ERROR 42501:%not a member of this channel%');
  failed := failed || pg_temp.ct_check('nor the owner', u_own, format(st, it, 'team', NULL, 'admins'), 'ERROR 42501:%not a member of this channel%');
  INSERT INTO chat_channel_members (channel_id, user_id, role) VALUES (it, u_g, 'guest');
  failed := failed || pg_temp.ct_check('with a bank guest in it', u_adm, format(st, it, 'team', NULL, 'admins'), 'ERROR 42501:%bank guests are in this channel%');
  DELETE FROM chat_channel_members WHERE channel_id = it AND user_id = u_g;
  r := pg_temp.ct_state(it);
  failed := failed || pg_temp.ct_ok(r = before_all, 'a refusal changed something: ' || before_all || ' -> ' || r);
  r := pg_temp.ct_try('authenticated', u_adm, format(st, it, 'team', ARRAY[u_a3], 'admins'));
  failed := failed || pg_temp.ct_ok(r = 'ok', 'to an announcement channel (' || r || ')');
  SELECT concat_ws('|', kind, posting, thread_replies, mention_everyone) INTO r FROM chat_channels WHERE id = it;
  failed := failed || pg_temp.ct_ok(r = 'team|admins|admins|admins', 'type and posting rules (' || r || ')');
  SELECT string_agg(right(user_id::text, 3) || ':' || role, ',' ORDER BY user_id) INTO r FROM chat_channel_members WHERE channel_id = it;
  failed := failed || pg_temp.ct_ok(r = '102:admin,104:member,105:member', 'its members stay, nobody joins (' || r || ')');
  failed := failed || pg_temp.ct_check('all staff read the old messages', u_a3, format(reads, it), '2');
  failed := failed || pg_temp.ct_check('a bank guest does not', u_g, format(reads, it), '0');
  failed := failed || pg_temp.ct_check('only admins write', u_a1, format(post, it, 'hello'), 'ERROR 42501:%only channel admins can post%');
  failed := failed || pg_temp.ct_check('an admin does', u_ad2, format(post, it, 'ct468 news'), a_uuid);
  n := n + 11;

  failed := failed || pg_temp.ct_ok(
    has_function_privilege('authenticated', 'public.chat_set_channel_kind(uuid,text,uuid[],text,uuid[])', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.chat_set_channel_kind(uuid,text,uuid[],text,uuid[])', 'EXECUTE')
    AND NOT has_function_privilege('service_role', 'public.chat_set_channel_kind(uuid,text,uuid[],text,uuid[])', 'EXECUTE'), 'grants');
  -- Two sessions at once cannot be shown in one statement: that writing and
  -- adding hold the channel row before they read its type is read here.
  failed := failed || pg_temp.ct_ok(
    (SELECT count(*) = 2 FROM pg_proc p
      WHERE p.oid IN ('public.chat_assert_can_write(uuid,boolean)'::regprocedure, 'public.chat_add_members(uuid,uuid[])'::regprocedure)
        AND p.prosrc ~ 'INTO v_ch FROM public\.chat_channels WHERE id = p_channel FOR KEY SHARE'),
    'writing and adding wait for a change of type (run 468 again after 330 or 449)');
  n := n + 2;

  failed := array_remove(failed, NULL);
  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-chat-channel-type: % of % failed: %', cardinality(failed), n, array_to_string(failed, '; ');
  END IF;
  RAISE EXCEPTION USING ERRCODE = 'ZT468', MESSAGE = n::text;
  EXCEPTION WHEN SQLSTATE 'ZT468' THEN
    RAISE NOTICE 'verify-chat-channel-type: % checks passed', SQLERRM;
  END;
END
$verify$;
