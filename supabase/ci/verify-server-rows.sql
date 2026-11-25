-- Migration 327: automations, flows and quick replies are written by the server.
-- One statement; rolled back by the sentinel at its end.
DO $$
DECLARE
  u uuid := '00000000-0000-4000-8000-000000327001';
  u_agent uuid := '00000000-0000-4000-8000-000000327002';
  u_other uuid := '00000000-0000-4000-8000-000000327003';
  a uuid; f uuid; au uuid; st uuid; n int; q text; r jsonb;
BEGIN
  BEGIN
  INSERT INTO auth.users (id, email) VALUES (u, 'sr327-a@example.invalid'), (u_agent, 'sr327-b@example.invalid'),
    (u_other, 'sr327-c@example.invalid');
  SELECT account_id INTO a FROM profiles WHERE user_id = u;
  UPDATE profiles SET account_id = a, account_role = 'agent' WHERE user_id = u_agent;
  INSERT INTO flows (account_id, user_id, name, status, trigger_type) VALUES (a, u, 'SR327', 'draft', 'manual') RETURNING id INTO f;
  INSERT INTO automations (account_id, user_id, name, trigger_type) VALUES (a, u, 'SR327', 'new_message_received') RETURNING id INTO au;
  INSERT INTO automation_steps (automation_id, step_type, step_config, position) VALUES (au, 'wait', '{}', 0) RETURNING id INTO st;

  PERFORM set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', u::text, true);
  SET LOCAL ROLE authenticated;
  FOREACH q IN ARRAY ARRAY[
    format('UPDATE automation_steps SET parent_step_id = %L WHERE id = %L', st, st),
    format('INSERT INTO automation_steps (automation_id, step_type, step_config, position) VALUES (%L, ''wait'', ''{}'', 1)', au),
    format('DELETE FROM automation_steps WHERE id = %L', st),
    format('UPDATE automations SET is_active = true WHERE id = %L', au),
    format('INSERT INTO automations (account_id, user_id, name, trigger_type) VALUES (%L, %L, ''x'', ''new_message_received'')', a, u),
    format('DELETE FROM automations WHERE id = %L', au),
    format('UPDATE flows SET status = ''active'' WHERE id = %L', f),
    format('DELETE FROM flows WHERE id = %L', f),
    format('INSERT INTO flow_nodes (flow_id, node_key, node_type) VALUES (%L, ''k'', ''start'')', f),
    format('INSERT INTO quick_replies (account_id, user_id, title, content_text) VALUES (%L, %L, ''x'', ''x'')', a, u),
    format('INSERT INTO tags (account_id, user_id, name, color) VALUES (%L, %L, ''x'', ''x'')', a, u)
  ] LOOP
    BEGIN
      EXECUTE q;
      ASSERT false, 'written past the server: ' || q;
    EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  END LOOP;
  -- Still read, and a flow still saved, by an admin of its workspace.
  SELECT count(*) INTO n FROM automations x JOIN automation_steps s ON s.automation_id = x.id WHERE x.id = au;
  ASSERT n = 1, 'an admin no longer reads the automations';
  r := flow_save(f, '{"name":"SR327 b"}', '[{"node_key":"start","node_type":"start"}]', NULL);
  ASSERT r ? 'edited_at' AND (SELECT count(*) FROM flow_nodes WHERE flow_id = f) = 1, 'a flow is no longer saved';
  ASSERT (SELECT edited_by FROM flows WHERE id = f) = u, 'the editor is not recorded';
  RESET ROLE;

  -- Nobody else saves it: an agent, and the admin of another workspace.
  FOREACH q IN ARRAY ARRAY[u_agent::text, u_other::text] LOOP
    PERFORM set_config('request.jwt.claims', json_build_object('sub', q, 'role', 'authenticated')::text, true);
    PERFORM set_config('request.jwt.claim.sub', q, true);
    SET LOCAL ROLE authenticated;
    BEGIN
      PERFORM flow_save(f, '{"name":"stolen"}', NULL, NULL);
      ASSERT false, 'somebody else saved the flow';
    EXCEPTION WHEN no_data_found THEN NULL; END;
    RESET ROLE;
  END LOOP;

  RAISE EXCEPTION 'sr327 rollback';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'sr327 rollback' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'server rows: ok';
END $$;
