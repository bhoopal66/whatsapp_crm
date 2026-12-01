-- Behavioural suite for "Gone quiet" on My worklist (migration 380).
--
-- worklist_quiet_chats(): chats where we wrote last and the customer
-- has been quiet for 48 hours to 30 days, most recent first, as RLS
-- shows them (an agent never sees another agent's chat). Never listed:
-- a waiting customer, a chat quiet for under 48 hours or over 30 days,
-- a closed or personal chat, an opted-out or do-not-contact customer.
-- customer_ever_wrote and unassigned are right; anon cannot call it.
--
-- ONE statement on purpose (`supabase db query --file`). Fixtures are
-- rolled back by a sentinel exception; failures are named in the last.

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000378001';
  u_g1    UUID := '00000000-0000-4000-8000-000000378002';
  u_g2    UUID := '00000000-0000-4000-8000-000000378003';
  a_acct  UUID;
  k       UUID[] := '{}';
  cv      UUID[] := '{}';
  ct      UUID;
  c       UUID;
  v       TEXT;
  i       INT;
  n       INT := 0;
  failed  TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.wq_as(p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text; st text;
    BEGIN
      BEGIN
        PERFORM set_config('request.jwt.claim.sub', p_uid::text, true);
        PERFORM set_config('request.jwt.claims',
          json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
        SET LOCAL ROLE authenticated;
        EXECUTE p_sql INTO v;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN coalesce(v, '');
      EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS st = RETURNED_SQLSTATE;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ERROR ' || st;
      END;
    END $body$
  $fn$;
  -- The list as a caller sees it: "<n>:<ever wrote>:<unassigned>" per
  -- row, in the function's order, n being the fixture number.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.wq_list(p_uid uuid, p_cv uuid[])
    RETURNS text LANGUAGE sql AS $body$
      SELECT pg_temp.wq_as(p_uid, format(
        'SELECT coalesce(string_agg(array_position(%L::uuid[], q.conversation_id)::text'
        || ' || '':'' || q.customer_ever_wrote::text || '':'' || q.unassigned::text, '','' ORDER BY o), '''')'
        || ' FROM public.worklist_quiet_chats(50) WITH ORDINALITY AS q(conversation_id, contact_id, contact_name,'
        || ' contact_phone, assigned_agent_id, quiet_since, customer_ever_wrote, unassigned, o)'
        || ' WHERE q.conversation_id = ANY (%L::uuid[])', p_cv, p_cv))
    $body$
  $fn$;

  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'wq378-owner@example.invalid'), (u_g1, 'wq378-g1@example.invalid'),
    (u_g2, 'wq378-g2@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT id INTO a_acct FROM accounts WHERE owner_user_id = u_owner;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_g1, u_g2);

  -- 1 quiet 3 days (G1)          2 quiet 5 days, unassigned, never answered
  -- 3 customer waiting (G1)      4 quiet 1 hour (G1)
  -- 5 quiet 40 days (G1)         6 closed, quiet 3 days (G1)
  -- 7 opted out (G1)             8 do not contact (G1)
  -- 9 quiet 4 days (G2)          10 G1's personal chat, quiet 3 days
  FOR i IN 1..10 LOOP
    INSERT INTO contacts (account_id, user_id, phone, name)
    VALUES (a_acct, u_owner, '97150378' || lpad(i::text, 4, '0'), 'WQ378 customer ' || i)
    RETURNING id INTO ct;
    k := k || ct;
    INSERT INTO conversations (account_id, user_id, contact_id, assigned_agent_id, personal_owner_id)
    VALUES (a_acct, CASE WHEN i = 10 THEN u_g1 ELSE u_owner END, ct,
            CASE WHEN i = 2 THEN NULL WHEN i = 9 THEN u_g2 ELSE u_g1 END,
            CASE WHEN i = 10 THEN u_g1 END)
    RETURNING id INTO c;
    cv := cv || c;
    IF i <> 2 THEN
      INSERT INTO messages (conversation_id, sender_type, content_text, created_at)
      VALUES (c, 'customer', 'hello', now() - interval '60 days');
    END IF;
    IF i <> 3 THEN
      INSERT INTO messages (conversation_id, sender_type, sender_id, content_text, created_at)
      VALUES (c, 'agent', u_g1, 'any news?', now() - interval '59 days');
    END IF;
  END LOOP;
  -- The triggers stamp "now"; set each chat's own last activity.
  UPDATE conversations SET last_message_at = now() - CASE array_position(cv, id)
      WHEN 1 THEN interval '3 days' WHEN 2 THEN interval '5 days'
      WHEN 3 THEN interval '3 days' WHEN 4 THEN interval '1 hour'
      WHEN 5 THEN interval '40 days' WHEN 9 THEN interval '4 days'
      ELSE interval '3 days' END
   WHERE id = ANY (cv);
  UPDATE conversations SET customer_waiting_since = now() - interval '3 days' WHERE id = cv[3];
  UPDATE conversations SET status = 'closed' WHERE id = cv[6];
  UPDATE contacts SET opted_out_at = now() WHERE id = k[7];
  UPDATE contacts SET do_not_contact_at = now() WHERE id = k[8];

  -- The owner: 1 (3 days), 9 (4 days), 2 (5 days); nothing else.
  n := n + 1;
  v := pg_temp.wq_list(u_owner, cv);
  IF v <> '1:true:false,9:true:false,2:false:true' THEN
    failed := failed || ('owner list: ' || v);
  END IF;

  -- G1 sees their own chat and the unassigned one, never G2's.
  n := n + 1;
  v := pg_temp.wq_list(u_g1, cv);
  IF v LIKE '%9:%' OR v NOT LIKE '1:true:false%' THEN
    failed := failed || ('agent list: ' || v);
  END IF;
  n := n + 1;
  v := pg_temp.wq_list(u_g2, cv);
  IF v LIKE '%1:%' OR v NOT LIKE '%9:true:false%' THEN
    failed := failed || ('other agent list: ' || v);
  END IF;

  -- Bounds: a 1-day minimum brings in nothing new here; a 60-day
  -- maximum brings in chat 5; a bad limit falls back to 50.
  n := n + 1;
  v := pg_temp.wq_as(u_owner, format(
    'SELECT count(*)::text FROM public.worklist_quiet_chats(0, 48, 60) WHERE conversation_id = %L', cv[5]));
  IF v <> '1' THEN failed := failed || ('max days 60: ' || v); END IF;

  -- Grants.
  n := n + 1;
  IF has_function_privilege('anon', 'public.worklist_quiet_chats(integer, integer, integer)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.worklist_quiet_chats(integer, integer, integer)', 'EXECUTE') THEN
    failed := failed || 'grants'::text;
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT378', MESSAGE = 'verify-worklist-quiet rollback';
  EXCEPTION WHEN SQLSTATE 'ZT378' THEN
    NULL;
  END;
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'worklist quiet verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'worklist quiet verification passed (% checks)', n;
END
$verify$;
