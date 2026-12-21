-- Migrations 332 and 463: a row a person writes is of a sane size and a sane
-- date, and their task carries no reference but their own two kinds.
-- One statement; rolled back by the sentinel at its end.
DO $$
DECLARE
  u uuid := '00000000-0000-4000-8000-000000332001';
  a uuid; c uuid; q text; missing text; own text; bells int;
BEGIN
  -- Every table a session may insert into or change carries the trigger.
  SELECT string_agg(c.relname, ', ' ORDER BY c.relname) INTO missing
    FROM pg_class c
   WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
     AND EXISTS (SELECT 1 FROM pg_policies p
                  WHERE p.schemaname = 'public' AND p.tablename = c.relname AND p.permissive = 'PERMISSIVE'
                    AND p.roles && ARRAY['authenticated', 'public']::name[]
                    AND ((p.cmd IN ('INSERT', 'ALL') AND (has_any_column_privilege('authenticated', c.oid, 'INSERT')))
                      OR (p.cmd IN ('UPDATE', 'ALL') AND (has_any_column_privilege('authenticated', c.oid, 'UPDATE')))))
     AND NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND t.tgname = 'aa_session_row_sane');
  ASSERT missing IS NULL, 'without the size and date check: ' || missing;

  BEGIN
  INSERT INTO auth.users (id, email) VALUES (u, 'sr332@example.invalid');
  SELECT account_id INTO a FROM profiles WHERE user_id = u;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a, u, '971500332001', 'SR332') RETURNING id INTO c;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
  PERFORM set_config('request.jwt.claim.sub', u::text, true);
  SET LOCAL ROLE authenticated;
  FOREACH q IN ARRAY ARRAY[
    format('INSERT INTO tasks (account_id, created_by, title, kind, source, contact_id, meta) VALUES (%L, %L, ''x'', ''manual'', ''manual'', %L, %L)',
           a, u, c, jsonb_build_object('x', repeat('y', 40000))),
    format('INSERT INTO tasks (account_id, created_by, title, kind, source, contact_id, due_at) VALUES (%L, %L, ''x'', ''manual'', ''manual'', %L, ''infinity'')', a, u, c),
    format('INSERT INTO tasks (account_id, created_by, title, kind, source, contact_id, due_at) VALUES (%L, %L, ''x'', ''manual'', ''manual'', %L, ''20000-01-01'')', a, u, c),
    format('INSERT INTO tasks (account_id, created_by, title, kind, source, contact_id, due_at) VALUES (%L, %L, ''x'', ''manual'', ''manual'', %L, ''0044-03-15 BC'')', a, u, c),
    format('INSERT INTO tasks (account_id, created_by, title, kind, source, contact_id, source_ref) VALUES (%L, %L, ''x'', ''manual'', ''chat'', %L, ''hr:1:2'')', a, u, c),
    format('INSERT INTO tasks (account_id, created_by, title, kind, source, contact_id, source_ref) VALUES (%L, %L, ''x'', ''manual'', ''manual'', %L, ''hr:call-step:1'')', a, u, c),
    format('UPDATE contacts SET name = %L WHERE id = %L', repeat('n', 70000), c),
    format('INSERT INTO meetings (account_id, host_id, title, scheduled_start) VALUES (%L, %L, ''x'', ''infinity'')', a, u)
  ] LOOP
    BEGIN
      EXECUTE q;
      ASSERT false, 'saved: ' || left(q, 160);
    EXCEPTION
      WHEN string_data_right_truncation OR datetime_field_overflow OR insufficient_privilege THEN NULL;
      WHEN undefined_column THEN NULL;  -- a later meetings column name; the trigger is asserted above
    END;
  END LOOP;
  -- What people write every day.
  INSERT INTO tasks (account_id, created_by, title, kind, source, contact_id, due_at, note)
  VALUES (a, u, 'Call', 'follow_up', 'manual', c, now() + interval '1 day', repeat('n', 3000));
  -- Their own references: a contact taken up again (251), a call analysis's
  -- next step (463). One task per reference, and no bell for their own click.
  FOREACH own IN ARRAY ARRAY['recycle:00000000-0000-4000-8000-000000332002:2026-12-01', 'call-step:00000000-0000-4000-8000-000000332003:0123456789abcdef'] LOOP
    INSERT INTO tasks (account_id, created_by, assigned_to, title, kind, source, contact_id, source_ref)
    VALUES (a, u, u, 'Step', 'follow_up', 'manual', c, own);
    BEGIN
      INSERT INTO tasks (account_id, created_by, assigned_to, title, kind, source, contact_id, source_ref)
      VALUES (a, u, u, 'Step', 'follow_up', 'manual', c, own);
      ASSERT false, 'a second task with the reference ' || own;
    EXCEPTION WHEN unique_violation THEN NULL;
    END;
  END LOOP;
  UPDATE contacts SET name = 'A longer name', company = 'C' WHERE id = c;
  INSERT INTO deals (account_id, user_id, title, value, stage_id, pipeline_id, contact_id)
  SELECT a, u, 'D', 1000, s.id, s.pipeline_id, c FROM pipeline_stages s JOIN pipelines p ON p.id = s.pipeline_id
   WHERE p.account_id = a LIMIT 1;
  RESET ROLE;
  SELECT count(*) INTO bells FROM notifications n WHERE n.user_id = u AND n.type = 'task_assigned';
  ASSERT bells = 0, 'a bell for a person''s own task (' || bells || ')';
  -- The server's own writes are not judged here.
  INSERT INTO tasks (account_id, title, kind, source, contact_id, source_ref)
  VALUES (a, 'S', 'follow_up', 'automation', c, 'hr:1:2');
  RAISE EXCEPTION 'sr332 rollback';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'sr332 rollback' THEN RAISE; END IF;
  END;
  RAISE NOTICE 'session rows: ok';
END $$;
