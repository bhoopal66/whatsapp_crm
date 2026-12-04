-- Behavioural check for migration 388: WhatsApp groups on a staff
-- member's personal OpenWA number.
--
-- whatsapp_groups_guard accepts a group on a personal OpenWA number and
-- stamps personal_owner_id from the number's owner (whatever the writer
-- sent; NULL on a company number), frozen afterwards and kept when the
-- number goes away. whatsapp_group_visible_ids / manageable_ids give a
-- personal group to its owner, the owner's team leader and admins, and
-- to nobody through a creator, a manager row or a saved staff number:
-- manager rows on a personal group are refused, 219's staff-number
-- triggers skip it. Company groups keep their creator rule.
-- desk_group_can_see agrees with visible_ids on both kinds.
--
-- ONE statement on purpose: `supabase db query --file` sends the file
-- as a single prepared statement and rejects several. The fixtures are
-- rolled back by a sentinel exception; the collected results (plpgsql
-- variables) survive it.

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000388001';
  u_admin  UUID := '00000000-0000-4000-8000-000000388002';
  u_pn     UUID := '00000000-0000-4000-8000-000000388003';  -- agent with a personal number
  u_lead   UUID := '00000000-0000-4000-8000-000000388004';  -- leads u_pn
  u_lead2  UUID := '00000000-0000-4000-8000-000000388005';  -- leads u_other
  u_other  UUID := '00000000-0000-4000-8000-000000388006';  -- agent, creator of both groups
  u_agent3 UUID := '00000000-0000-4000-8000-000000388007';  -- agent whose number joins
  a_acct   UUID;
  t1       UUID;
  t2       UUID;
  w_co     UUID;
  w_pn     UUID;
  g_pn     UUID;
  g_co     UUID;
  v_owner  UUID;
  r        TEXT;
  u        UUID;
  g        UUID;
  n        INT := 0;
  failed   TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.png_try(p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text;
    BEGIN
      BEGIN
        PERFORM set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
        PERFORM set_config('request.jwt.claims',
          json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
        SET LOCAL ROLE authenticated;
        EXECUTE p_sql INTO v;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN coalesce(v, 'ok');
      EXCEPTION WHEN OTHERS THEN
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ERROR ' || SQLSTATE || ': ' || SQLERRM;
      END;
    END $body$
  $fn$;
  -- "<can view>/<can manage>" for one person and one group.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.png_vm(p_uid uuid, p_group uuid)
    RETURNS text LANGUAGE sql AS $body$
      SELECT pg_temp.png_try(p_uid, format(
        'SELECT whatsapp_group_can_view(%L)::text || ''/'' || whatsapp_group_can_manage(%L)::text',
        p_group, p_group))
    $body$
  $fn$;

  INSERT INTO auth.users (id, email) VALUES
    (u_owner,  'png388-owner@example.invalid'),
    (u_admin,  'png388-admin@example.invalid'),
    (u_pn,     'png388-pn@example.invalid'),
    (u_lead,   'png388-lead@example.invalid'),
    (u_lead2,  'png388-lead2@example.invalid'),
    (u_other,  'png388-other@example.invalid'),
    (u_agent3, 'png388-agent3@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'admin' WHERE user_id = u_admin;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_pn, u_other, u_agent3);
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id IN (u_lead, u_lead2);
  -- Granted there: a grant does not move in with the row (265).
  UPDATE profiles SET may_connect_personal_whatsapp = true WHERE user_id = u_pn;

  INSERT INTO teams (account_id, name, leader_user_id) VALUES (a_acct, 'PNG 388 one', u_lead) RETURNING id INTO t1;
  INSERT INTO team_members (team_id, user_id, account_id) VALUES (t1, u_pn, a_acct);
  INSERT INTO teams (account_id, name, leader_user_id) VALUES (a_acct, 'PNG 388 two', u_lead2) RETURNING id INTO t2;
  INSERT INTO team_members (team_id, user_id, account_id) VALUES (t2, u_other, a_acct);

  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'openwa', 'PNG-388-CO', 'x', 'connected', true) RETURNING id INTO w_co;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary, is_personal)
  VALUES (u_pn, a_acct, 'openwa', 'PNG-388-PN', 'x', 'connected', false, true) RETURNING id INTO w_pn;

  -- The writer claims u_other on both rows; the number decides.
  INSERT INTO whatsapp_groups (account_id, channel_id, wa_group_id, name, created_by, our_role, personal_owner_id)
  VALUES (a_acct, w_pn, '120363000000388001@g.us', 'PNG on personal OpenWA', u_other, 'member', u_other)
  RETURNING id INTO g_pn;
  INSERT INTO whatsapp_groups (account_id, channel_id, wa_group_id, name, created_by, our_role, personal_owner_id)
  VALUES (a_acct, w_co, '120363000000388002@g.us', 'PNG on company OpenWA', u_other, 'admin', u_pn)
  RETURNING id INTO g_co;

  -- ---------- 1. stamped by the guard ----------
  SELECT personal_owner_id INTO v_owner FROM whatsapp_groups WHERE id = g_pn;
  n := n + 1;
  IF v_owner IS DISTINCT FROM u_pn THEN
    failed := array_append(failed, ('a personal-number group was not stamped with the number''s owner: ' || coalesce(v_owner::text, 'NULL'))::text);
  END IF;
  SELECT personal_owner_id INTO v_owner FROM whatsapp_groups WHERE id = g_co;
  n := n + 1;
  IF v_owner IS NOT NULL THEN
    failed := array_append(failed, 'a company group kept the personal owner its writer sent'::text);
  END IF;

  -- ---------- 2. who sees and sends in the personal group ----------
  r := pg_temp.png_vm(u_pn, g_pn);
  n := n + 1;
  IF r <> 'true/true' THEN
    failed := array_append(failed, ('the number''s owner view/manage: ' || r)::text);
  END IF;
  r := pg_temp.png_vm(u_lead, g_pn);
  n := n + 1;
  IF r <> 'true/true' THEN
    failed := array_append(failed, ('the owner''s team leader view/manage: ' || r)::text);
  END IF;
  r := pg_temp.png_vm(u_admin, g_pn);
  n := n + 1;
  IF r <> 'true/true' THEN
    failed := array_append(failed, ('an admin view/manage: ' || r)::text);
  END IF;
  r := pg_temp.png_vm(u_other, g_pn);
  n := n + 1;
  IF r <> 'false/false' THEN
    failed := array_append(failed, ('the creator of a personal group (another agent) view/manage: ' || r)::text);
  END IF;
  r := pg_temp.png_vm(u_lead2, g_pn);
  n := n + 1;
  IF r <> 'false/false' THEN
    failed := array_append(failed, ('the creator''s team leader view/manage on a personal group: ' || r)::text);
  END IF;

  -- ---------- 3. company groups unchanged ----------
  r := pg_temp.png_vm(u_other, g_co);
  n := n + 1;
  IF r <> 'true/true' THEN
    failed := array_append(failed, ('the creator of a company group view/manage: ' || r)::text);
  END IF;
  r := pg_temp.png_vm(u_lead2, g_co) || ' ' || pg_temp.png_vm(u_pn, g_co);
  n := n + 1;
  IF r <> 'true/false false/false' THEN
    failed := array_append(failed, ('company group: creator''s leader / unrelated agent view/manage: ' || r)::text);
  END IF;

  -- ---------- 4. no managers on a personal group ----------
  BEGIN
    INSERT INTO whatsapp_group_managers (group_id, account_id, user_id) VALUES (g_pn, a_acct, u_other);
    r := 'inserted';
  EXCEPTION WHEN OTHERS THEN r := SQLSTATE || ': ' || SQLERRM; END;
  n := n + 1;
  IF r NOT LIKE '23514: A group on a personal number has no managers%' THEN
    failed := array_append(failed, ('a manager row on a personal group was not refused: ' || r)::text);
  END IF;

  -- ---------- 5. 219's staff numbers skip the personal group ----------
  -- Number saved after it is in both groups: one INSERT ... SELECT.
  INSERT INTO whatsapp_group_participants (group_id, account_id, wa_id) VALUES
    (g_pn, a_acct, '971500388006'), (g_co, a_acct, '971500388006');
  INSERT INTO coordinator_phones (account_id, user_id, phone) VALUES (a_acct, u_other, '971500388006');
  -- Number saved first, then it joins both groups.
  INSERT INTO coordinator_phones (account_id, user_id, phone) VALUES (a_acct, u_agent3, '971500388007');
  INSERT INTO whatsapp_group_participants (group_id, account_id, wa_id) VALUES
    (g_pn, a_acct, '971500388007'), (g_co, a_acct, '971500388007');
  n := n + 1;
  IF EXISTS (SELECT 1 FROM whatsapp_group_managers WHERE group_id = g_pn) THEN
    failed := array_append(failed, 'a saved staff number made someone a manager of a personal group'::text);
  END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM whatsapp_group_managers WHERE group_id = g_co AND user_id = u_other)
     OR NOT EXISTS (SELECT 1 FROM whatsapp_group_managers WHERE group_id = g_co AND user_id = u_agent3) THEN
    failed := array_append(failed, 'a saved staff number in both groups lost its company-group grant'::text);
  END IF;
  r := pg_temp.png_vm(u_agent3, g_pn) || ' ' || pg_temp.png_vm(u_other, g_pn);
  n := n + 1;
  IF r <> 'false/false false/false' THEN
    failed := array_append(failed, ('staff numbers in the personal group view/manage: ' || r)::text);
  END IF;

  -- ---------- 6. the desk's mirror agrees ----------
  FOREACH u IN ARRAY ARRAY[u_owner, u_pn, u_lead, u_lead2, u_other] LOOP
    FOREACH g IN ARRAY ARRAY[g_pn, g_co] LOOP
      r := pg_temp.png_try(u, format('SELECT whatsapp_group_can_view(%L)::text', g));
      n := n + 1;
      IF r IS DISTINCT FROM desk_group_can_see(u, a_acct, g)::text THEN
        failed := array_append(failed, format('desk_group_can_see differs from whatsapp_group_visible_ids for %s on %s (%s)', u, g, r));
      END IF;
    END LOOP;
  END LOOP;

  -- ---------- 7. frozen ----------
  BEGIN
    UPDATE whatsapp_groups SET personal_owner_id = u_other WHERE id = g_pn;
    r := 'updated';
  EXCEPTION WHEN OTHERS THEN r := SQLSTATE || ': ' || SQLERRM; END;
  n := n + 1;
  IF r NOT LIKE '23514: A group''s personal owner cannot be changed%' THEN
    failed := array_append(failed, ('a personal group''s owner was moved: ' || r)::text);
  END IF;
  BEGIN
    UPDATE whatsapp_groups SET personal_owner_id = NULL WHERE id = g_pn;
    r := 'updated';
  EXCEPTION WHEN OTHERS THEN r := SQLSTATE || ': ' || SQLERRM; END;
  n := n + 1;
  IF r NOT LIKE '23514: A group''s personal owner cannot be changed%' THEN
    failed := array_append(failed, ('a personal group was turned into a company group: ' || r)::text);
  END IF;
  BEGIN
    UPDATE whatsapp_groups SET personal_owner_id = u_pn WHERE id = g_co;
    r := 'updated';
  EXCEPTION WHEN OTHERS THEN r := SQLSTATE || ': ' || SQLERRM; END;
  n := n + 1;
  IF r NOT LIKE '23514: A group''s personal owner cannot be changed%' THEN
    failed := array_append(failed, ('a company group was turned into a personal group: ' || r)::text);
  END IF;

  -- ---------- 8. the number goes away (ON DELETE SET NULL's write) ----------
  UPDATE whatsapp_groups SET channel_id = NULL WHERE id = g_pn;
  SELECT personal_owner_id INTO v_owner FROM whatsapp_groups WHERE id = g_pn;
  n := n + 1;
  IF v_owner IS DISTINCT FROM u_pn THEN
    failed := array_append(failed, 'a personal group lost its owner when its number went away'::text);
  END IF;
  r := pg_temp.png_vm(u_pn, g_pn) || ' ' || pg_temp.png_vm(u_lead, g_pn) || ' ' || pg_temp.png_vm(u_other, g_pn);
  n := n + 1;
  IF r <> 'true/false true/false false/false' THEN
    failed := array_append(failed, ('numberless personal group: owner / leader / other view/manage: ' || r)::text);
  END IF;

  -- Undo every fixture; `failed` and `n` survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZT388', MESSAGE = 'verify-personal-number-groups rollback';
  EXCEPTION WHEN SQLSTATE 'ZT388' THEN
    NULL;
  END;

  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'personal-number groups verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'personal-number groups verification passed (% checks)', n;
END
$verify$;
