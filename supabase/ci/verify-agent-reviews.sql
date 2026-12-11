-- ============================================================
-- Migration 403: agent reviews. Only a new agent's team leader writes,
-- through agent_review_create, at most three, of that agent's own
-- conversations from their first 30 days; no client writes; nobody
-- deletes or changes a review, the database owner included; the leader,
-- HR roles, admins and owners read, the agent and other staff do not;
-- an erasure or a gone transcript clears only the customer's words.
-- Leaves nothing behind (one rolled-back block).
-- ============================================================
DO $verify$
DECLARE
  u_own uuid := gen_random_uuid();   -- owner
  u_tl  uuid := gen_random_uuid();   -- team leader of the team
  u_new uuid := gen_random_uuid();   -- new agent, in the team
  u_old uuid := gen_random_uuid();   -- agent of 60 days, in the team
  u_hr  uuid := gen_random_uuid();   -- agent with an HR role
  u_x   uuid := gen_random_uuid();   -- agent outside the team
  a uuid; tm uuid; c_id uuid; cv uuid;
  k1 uuid; k2 uuid; k3 uuid; k_old uuid; k_int uuid;
  r1 uuid; v jsonb; r text; n int := 0; failed text[] := '{}';
  ins CONSTANT jsonb := '{"sentiment":{"overall":"positive","summary":"var403 customer words"}}';
  coach CONSTANT jsonb := '{"score":7,"strengths":["var403 coaching"],"improvements":[]}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.var_try(p_uid uuid, p_sql text)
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
        PERFORM set_config('request.jwt.claims', '', true);
        PERFORM set_config('request.jwt.claim.sub', '', true);
        RETURN coalesce(nullif(v, ''), 'ok');
      EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS st = RETURNED_SQLSTATE;
        RESET ROLE;
        PERFORM set_config('request.jwt.claims', '', true);
        PERFORM set_config('request.jwt.claim.sub', '', true);
        RETURN st;
      END;
    END $body$
  $fn$;
  -- The writer's refusal code (its message), or 'ok'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.var_create(p_actor uuid, p_account uuid, p_agent uuid,
      p_kind text, p_target uuid, p_ins jsonb DEFAULT NULL, p_coach jsonb DEFAULT NULL,
      p_ai integer DEFAULT NULL)
    RETURNS text LANGUAGE plpgsql AS $body$
    BEGIN
      PERFORM public.agent_review_create(p_actor, p_account, p_agent, p_kind, p_target,
        6, 'var403 leader notes', p_ins, p_coach, p_ai, 'm');
      RETURN 'ok';
    EXCEPTION WHEN OTHERS THEN
      RETURN SQLERRM;
    END $body$
  $fn$;

  INSERT INTO auth.users (id, email) VALUES
    (u_own, 'var403-own@example.invalid'), (u_tl, 'var403-tl@example.invalid'),
    (u_new, 'var403-new@example.invalid'), (u_old, 'var403-old@example.invalid'),
    (u_hr, 'var403-hr@example.invalid'), (u_x, 'var403-x@example.invalid');
  SELECT id INTO a FROM accounts WHERE owner_user_id = u_own;
  IF a IS NULL THEN RAISE EXCEPTION 'fixture: no account provisioned'; END IF;
  UPDATE profiles SET account_id = a, account_role = 'team_leader' WHERE user_id = u_tl;
  UPDATE profiles SET account_id = a, account_role = 'agent' WHERE user_id IN (u_new, u_old, u_hr, u_x);
  UPDATE profiles SET created_at = now() - interval '60 days' WHERE user_id = u_old;
  UPDATE profiles SET created_at = now() - interval '2 days' WHERE user_id = u_new;
  INSERT INTO teams (account_id, name, leader_user_id) VALUES (a, 'var403 team', u_tl) RETURNING id INTO tm;
  INSERT INTO team_members (team_id, user_id, account_id) VALUES (tm, u_new, a), (tm, u_old, a);
  INSERT INTO hr_team_members (account_id, user_id, inbox, role) VALUES (a, u_hr, 'recruiter', 'member');

  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a, u_own, '971500000403', 'var403 customer')
    RETURNING id INTO c_id;
  INSERT INTO calls (account_id, pbx_call_id, direction, user_id, status, recording_state, contact_id, started_at)
    VALUES (a, 'var403-1', 'inbound', u_new, 'answered', 'fetched', c_id, now() - interval '1 day') RETURNING id INTO k1;
  INSERT INTO calls (account_id, pbx_call_id, direction, user_id, status, recording_state, contact_id, started_at)
    VALUES (a, 'var403-2', 'outbound', u_new, 'answered', 'fetched', c_id, now() - interval '1 day') RETURNING id INTO k2;
  INSERT INTO calls (account_id, pbx_call_id, direction, user_id, status, recording_state, contact_id, started_at)
    VALUES (a, 'var403-3', 'outbound', u_new, 'answered', 'fetched', c_id, now() - interval '1 hour') RETURNING id INTO k3;
  INSERT INTO calls (account_id, pbx_call_id, direction, user_id, status, recording_state, contact_id, started_at)
    VALUES (a, 'var403-4', 'outbound', u_old, 'answered', 'fetched', c_id, now() - interval '1 hour') RETURNING id INTO k_old;
  -- A call between staff: not a sales conversation, never offered.
  INSERT INTO calls (account_id, pbx_call_id, direction, user_id, status, recording_state, contact_id, started_at)
    VALUES (a, 'var403-5', 'internal', u_new, 'answered', 'fetched', NULL, now() - interval '2 hours') RETURNING id INTO k_int;
  INSERT INTO call_recordings (call_id, account_id, storage_path, announcement_played)
    SELECT k, a, 'account-' || a || '/var403/' || k || '.mp3', true FROM unnest(ARRAY[k1, k2, k3, k_old, k_int]) k;
  INSERT INTO call_transcripts (call_id, account_id, status, body)
    SELECT k, a, 'done', 'var403 words' FROM unnest(ARRAY[k1, k2, k3, k_old, k_int]) k;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a, u_new, c_id) RETURNING id INTO cv;
  INSERT INTO messages (conversation_id, sender_type, sender_id, content_text)
    VALUES (cv, 'agent', u_new, 'var403 hello from the new agent');

  -- 1. No client writes the table, and no client calls the writer.
  n := n + 1;
  r := pg_temp.var_try(u_tl, format(
    'INSERT INTO public.agent_reviews (account_id, agent_id, reviewer_id, kind, call_id, happened_at, reviewer_score) VALUES (%L, %L, %L, ''call'', %L, now(), 9) RETURNING ''ins''',
    a, u_new, u_tl, k1));
  IF r <> '42501' THEN failed := failed || ('a client inserts a review: ' || r); END IF;
  n := n + 1;
  r := pg_temp.var_try(u_tl, format(
    'SELECT public.agent_review_create(%L, %L, %L, ''call'', %L, 9, '''', NULL, NULL, NULL, NULL)::text',
    u_tl, a, u_new, k1));
  IF r <> '42501' THEN failed := failed || ('a client calls agent_review_create: ' || r); END IF;

  -- 2. The writer's rules.
  n := n + 1;
  r := pg_temp.var_create(u_x, a, u_new, 'call', k1);
  IF r <> 'not_team_leader' THEN failed := failed || ('someone outside the team reviewed: ' || r); END IF;
  n := n + 1;
  r := pg_temp.var_create(u_tl, a, u_old, 'call', k_old);
  IF r <> 'not_new_agent' THEN failed := failed || ('an agent of 60 days was reviewed: ' || r); END IF;
  n := n + 1;
  r := pg_temp.var_create(u_tl, a, u_new, 'call', k_old);
  IF r <> 'not_agents_conversation' THEN failed := failed || ('another agent''s call was reviewed: ' || r); END IF;
  n := n + 1;
  r := pg_temp.var_create(u_tl, a, u_new, 'call', k_int);
  IF r <> 'not_agents_conversation' THEN failed := failed || ('an internal call was reviewed: ' || r); END IF;
  n := n + 1;
  r := pg_temp.var_create(u_tl, a, u_new, 'call', k1, ins, coach, 7);
  IF r <> 'ok' THEN failed := failed || ('the leader could not review a call: ' || r); END IF;
  n := n + 1;
  r := pg_temp.var_create(u_tl, a, u_new, 'call', k1);
  IF r <> 'already_reviewed' THEN failed := failed || ('a call was reviewed twice: ' || r); END IF;
  n := n + 1;
  r := pg_temp.var_create(u_tl, a, u_new, 'chat', cv, ins, NULL, NULL);
  IF r <> 'ok' THEN failed := failed || ('the leader could not review a chat: ' || r); END IF;
  -- No AI text for a call whose transcript holds no words: none yet, not
  -- finished, or deleted (here by the recording's retention erase, 357).
  -- k1 above and k2 below, with their 'done' transcripts, still save.
  DECLARE
    k_none uuid; k_work uuid; k_gone uuid; k_norec uuid;
  BEGIN
    INSERT INTO calls (account_id, pbx_call_id, direction, user_id, status, recording_state, contact_id, started_at)
      VALUES (a, 'var403-6', 'outbound', u_new, 'answered', 'fetched', c_id, now() - interval '3 hours') RETURNING id INTO k_none;
    INSERT INTO calls (account_id, pbx_call_id, direction, user_id, status, recording_state, contact_id, started_at)
      VALUES (a, 'var403-7', 'outbound', u_new, 'answered', 'fetched', c_id, now() - interval '3 hours') RETURNING id INTO k_work;
    INSERT INTO calls (account_id, pbx_call_id, direction, user_id, status, recording_state, contact_id, started_at)
      VALUES (a, 'var403-8', 'outbound', u_new, 'answered', 'fetched', c_id, now() - interval '3 hours') RETURNING id INTO k_gone;
    INSERT INTO call_recordings (call_id, account_id, storage_path, announcement_played)
      SELECT k, a, 'account-' || a || '/var403/' || k || '.mp3', true FROM unnest(ARRAY[k_none, k_work, k_gone]) k;
    INSERT INTO call_transcripts (call_id, account_id, status, body) VALUES (k_work, a, 'working', NULL);
    INSERT INTO call_transcripts (call_id, account_id, status, body) VALUES (k_gone, a, 'done', 'var403 words');
    UPDATE call_recordings SET erased_at = now() WHERE call_id = k_gone;
    -- 412: a call with neither a recording nor a transcript.
    INSERT INTO calls (account_id, pbx_call_id, direction, user_id, status, recording_state, contact_id, started_at)
      VALUES (a, 'var403-9', 'outbound', u_new, 'answered', 'none', c_id, now() - interval '3 hours') RETURNING id INTO k_norec;
    -- 412: a call the leader can play is offered without a transcript, and
    -- says so; one with nothing to play or read is not offered.
    n := n + 1;
    r := pg_temp.var_try(u_tl, format('SELECT public.agent_review_candidates(%L)::text', u_new));
    IF r NOT LIKE '%' || k_none || '%' OR r LIKE '%' || k_norec || '%' OR r LIKE '%' || k_gone || '%'
       OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(r::jsonb -> 'calls') e
                       WHERE e ->> 'id' = k_none::text AND (e ->> 'has_transcript')::boolean IS FALSE) THEN
      failed := failed || ('412: the calls offered without a transcript are wrong: ' || r); END IF;
    -- 412: 50 newer short calls do not push a call of a minute off the list.
    BEGIN
      INSERT INTO calls (account_id, pbx_call_id, direction, user_id, status, recording_state, contact_id, started_at, talk_seconds)
        SELECT a, 'var403-s' || i, 'outbound', u_new, 'answered', 'fetched', c_id, now() - make_interval(mins => i), 59 FROM generate_series(1, 50) i;
      UPDATE calls SET talk_seconds = 60 WHERE id = k_none;
      INSERT INTO call_recordings (call_id, account_id, storage_path, announcement_played)
        SELECT c.id, a, 'account-' || a || '/var403/' || c.id || '.mp3', true FROM calls c
         WHERE c.account_id = a AND c.pbx_call_id LIKE 'var403-s%';
      r := pg_temp.var_try(u_tl, format('SELECT public.agent_review_candidates(%L)::text', u_new));
      RAISE EXCEPTION 'VAR412_UNDO';
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM <> 'VAR412_UNDO' THEN RAISE; END IF;
    END;
    n := n + 1;
    IF jsonb_array_length(r::jsonb -> 'calls') <> 50 OR r NOT LIKE '%' || k_none || '%' THEN
      failed := failed || ('412: short calls push a call of a minute off the list: ' || r); END IF;
    -- 412: whether the leader may open a call or a chat takes milliseconds
    -- each, so it is asked only until the list is full: 50 times here, with
    -- more than 60 calls and 60 chats to choose from.
    BEGIN
      INSERT INTO calls (account_id, pbx_call_id, direction, user_id, status, recording_state, contact_id, started_at, talk_seconds)
        SELECT a, 'var403-t' || i, 'outbound', u_new, 'answered', 'fetched', c_id, now() - make_interval(mins => i), 90 FROM generate_series(1, 60) i;
      INSERT INTO call_recordings (call_id, account_id, storage_path, announcement_played)
        SELECT c.id, a, 'account-' || a || '/var403/' || c.id || '.mp3', true FROM calls c
         WHERE c.account_id = a AND c.pbx_call_id LIKE 'var403-t%';
      INSERT INTO contacts (account_id, user_id, phone, name)
        SELECT a, u_new, '9715011' || (40300 + i), 'var403 customer t' || i FROM generate_series(1, 60) i;
      INSERT INTO conversations (account_id, user_id, contact_id)
        SELECT a, u_new, c.id FROM contacts c WHERE c.account_id = a AND c.name LIKE 'var403 customer t%';
      INSERT INTO messages (conversation_id, sender_type, sender_id, content_text)
        SELECT x.id, 'agent', u_new, 'var403 t' FROM conversations x JOIN contacts c ON c.id = x.contact_id
         WHERE x.account_id = a AND c.name LIKE 'var403 customer t%';
      EXECUTE $fn$
        CREATE OR REPLACE FUNCTION public.pbx_can_view_call(p_call public.calls) RETURNS boolean LANGUAGE plpgsql STABLE AS $body$
        BEGIN
          PERFORM set_config('var412.calls', (coalesce(nullif(current_setting('var412.calls', true), ''), '0')::int + 1)::text, true);
          RETURN true;
        END $body$
      $fn$;
      EXECUTE $fn$
        CREATE OR REPLACE FUNCTION public.agent_review_can_open_chat(p_conversation uuid) RETURNS boolean LANGUAGE plpgsql STABLE AS $body$
        BEGIN
          PERFORM set_config('var412.chats', (coalesce(nullif(current_setting('var412.chats', true), ''), '0')::int + 1)::text, true);
          RETURN true;
        END $body$
      $fn$;
      r := pg_temp.var_try(u_tl, format('SELECT jsonb_array_length(j -> ''calls'') || '' '' || jsonb_array_length(j -> ''chats'')'
        || ' FROM public.agent_review_candidates(%L) j', u_new));
      r := r || ', asked ' || current_setting('var412.calls', true) || ' ' || current_setting('var412.chats', true);
      RAISE EXCEPTION 'VAR412_UNDO';
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM <> 'VAR412_UNDO' THEN RAISE; END IF;
    END;
    n := n + 1;
    IF r IS DISTINCT FROM '50 50, asked 50 50' THEN
      failed := failed || ('412: every call or chat is asked about, not only until the list is full: ' || coalesce(r, 'null')); END IF;
    n := n + 1;
    r := pg_temp.var_create(u_tl, a, u_new, 'call', k_norec);
    IF r <> 'recording_unavailable' THEN failed := failed || ('412: a call with nothing to play was reviewed: ' || r); END IF;
    n := n + 1;
    r := pg_temp.var_create(u_tl, a, u_new, 'call', k_gone);
    IF r <> 'recording_unavailable' THEN failed := failed || ('412: a call whose recording was erased was reviewed: ' || r); END IF;
    n := n + 1;
    r := pg_temp.var_create(u_tl, a, u_new, 'call', k_none, ins, coach, 7);
    IF r <> 'transcript_gone' THEN failed := failed || ('a call with no transcript was reviewed: ' || r); END IF;
    n := n + 1;
    r := pg_temp.var_create(u_tl, a, u_new, 'call', k_work, ins, coach, 7);
    IF r <> 'transcript_gone' THEN failed := failed || ('a call with an unfinished transcript was reviewed: ' || r); END IF;
    n := n + 1;
    r := pg_temp.var_create(u_tl, a, u_new, 'call', k_gone, ins, coach, 7);
    IF r <> 'transcript_gone' THEN failed := failed || ('a call whose transcript was erased was reviewed: ' || r); END IF;
  END;
  -- 412: the third is a call with a playable recording and no transcript,
  -- saved without AI text.
  n := n + 1;
  r := pg_temp.var_create(u_tl, a, u_new, 'call',
         (SELECT id FROM calls WHERE pbx_call_id = 'var403-6' AND account_id = a));
  IF r <> 'ok' THEN failed := failed || ('412: a call without a transcript could not be reviewed: ' || r); END IF;
  n := n + 1;
  r := pg_temp.var_create(u_tl, a, u_new, 'call', k3);
  IF r <> 'quota_reached' THEN failed := failed || ('a fourth review was saved: ' || r); END IF;
  SELECT id INTO r1 FROM agent_reviews WHERE call_id = k1;

  -- 3. Nobody deletes or changes one: not a client, not the owner of the table.
  n := n + 1;
  r := pg_temp.var_try(u_own, format('DELETE FROM public.agent_reviews WHERE id = %L RETURNING ''del''', r1));
  IF r <> '42501' THEN failed := failed || ('an owner deleted a review: ' || r); END IF;
  n := n + 1;
  BEGIN
    DELETE FROM agent_reviews WHERE id = r1;
    failed := failed || 'the database owner deleted a review'::text;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  n := n + 1;
  BEGIN
    TRUNCATE agent_reviews;
    failed := failed || 'the table was truncated'::text;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  n := n + 1;
  BEGIN
    UPDATE agent_reviews SET reviewer_score = 10 WHERE id = r1;
    failed := failed || 'a score was changed'::text;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  n := n + 1;
  BEGIN
    UPDATE agent_reviews SET insights = '{"sentiment":{"overall":"negative"}}' WHERE id = r1;
    failed := failed || 'the AI report was rewritten'::text;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- 4. Who reads: leader, HR role, owner yes; the agent and other staff no.
  n := n + 1;
  r := pg_temp.var_try(u_tl, 'SELECT count(*)::text FROM public.agent_reviews');
  IF r <> '3' THEN failed := failed || ('the leader reads ' || r || ' reviews'); END IF;
  n := n + 1;
  r := pg_temp.var_try(u_hr, 'SELECT count(*)::text FROM public.agent_reviews');
  IF r <> '3' THEN failed := failed || ('an HR role reads ' || r || ' reviews'); END IF;
  n := n + 1;
  r := pg_temp.var_try(u_own, 'SELECT count(*)::text FROM public.agent_reviews');
  IF r <> '3' THEN failed := failed || ('the owner reads ' || r || ' reviews'); END IF;
  n := n + 1;
  r := pg_temp.var_try(u_new, 'SELECT count(*)::text FROM public.agent_reviews');
  IF r <> '0' THEN failed := failed || ('the agent reads ' || r || ' of their own reviews'); END IF;
  -- An HR role does not let the agent read their own reviews.
  n := n + 1;
  INSERT INTO hr_team_members (account_id, user_id, inbox, role) VALUES (a, u_new, 'dept', 'member');
  r := pg_temp.var_try(u_new, 'SELECT count(*)::text FROM public.agent_reviews');
  IF r <> '0' THEN failed := failed || ('an agent with an HR role reads ' || r || ' of their own reviews'); END IF;
  DELETE FROM hr_team_members WHERE account_id = a AND user_id = u_new;
  n := n + 1;
  r := pg_temp.var_try(u_x, 'SELECT count(*)::text FROM public.agent_reviews');
  IF r <> '0' THEN failed := failed || ('another agent reads ' || r || ' reviews'); END IF;

  -- 4b. The AI report (insights, ai_coaching): no client column grant;
  -- agent_review_report gives it to a reader who can also open the
  -- reviewed call or chat, and NULL to everyone else.
  DECLARE
    u_adm  uuid := gen_random_uuid();   -- admin
    u_o2   uuid := gen_random_uuid();   -- owner of another workspace
    r_chat uuid; r_k2 uuid;
    both_q CONSTANT text :=
      'SELECT (x ? ''insights'' AND x ? ''ai_coaching'' AND x -> ''insights'' = %L::jsonb)::text'
      || ' FROM (SELECT public.agent_review_report(%L) AS x) s';
    null_q CONSTANT text := 'SELECT (public.agent_review_report(%L) IS NULL)::text';
  BEGIN
    INSERT INTO auth.users (id, email) VALUES
      (u_adm, 'var403-adm@example.invalid'), (u_o2, 'var403-o2@example.invalid');
    UPDATE profiles SET account_id = a, account_role = 'admin' WHERE user_id = u_adm;
    SELECT id INTO r_chat FROM agent_reviews WHERE conversation_id = cv;
    SELECT id INTO r_k2 FROM agent_reviews WHERE call_id = k2;

    -- An HR role whose account role is agent reads the review row, not
    -- its AI columns, and gets no report for a chat they can't open.
    n := n + 1;
    r := pg_temp.var_try(u_hr, format('SELECT reviewer_notes FROM public.agent_reviews WHERE id = %L', r_chat));
    IF r <> 'var403 leader notes' THEN failed := failed || ('an HR role cannot read the review row: ' || r); END IF;
    n := n + 1;
    r := pg_temp.var_try(u_hr, 'SELECT insights::text FROM public.agent_reviews');
    IF r <> '42501' THEN failed := failed || ('an HR role reads the insights column: ' || r); END IF;
    r := pg_temp.var_try(u_hr, 'SELECT ai_coaching::text FROM public.agent_reviews');
    IF r <> '42501' THEN failed := failed || ('an HR role reads the ai_coaching column: ' || r); END IF;
    n := n + 1;
    r := pg_temp.var_try(u_hr, format('SELECT count(*)::text FROM public.conversations WHERE id = %L', cv));
    IF r <> '0' THEN failed := failed || ('fixture: the HR role can open the chat: ' || r); END IF;
    r := pg_temp.var_try(u_hr, format(null_q, r_chat));
    IF r <> 'true' THEN failed := failed || ('an HR role who cannot open the chat gets its report: ' || r); END IF;

    -- The agent's leader (who can open the chat) and an admin get it.
    n := n + 1;
    r := pg_temp.var_try(u_tl, format(both_q, ins, r_chat));
    IF r <> 'true' THEN failed := failed || ('the leader does not get the chat report: ' || r); END IF;
    n := n + 1;
    r := pg_temp.var_try(u_adm, format(both_q, ins, r_chat));
    IF r <> 'true' THEN failed := failed || ('an admin does not get the chat report: ' || r); END IF;

    -- A call: only for a reader the call is visible to (pbx_can_view_call).
    n := n + 1;
    r := pg_temp.var_try(u_hr, format('SELECT count(*)::text FROM public.calls WHERE id = %L', k1));
    IF r <> '0' THEN failed := failed || ('fixture: the HR role can see the call: ' || r); END IF;
    r := pg_temp.var_try(u_hr, format(null_q, r1));
    IF r <> 'true' THEN failed := failed || ('an HR role who cannot see the call gets its report: ' || r); END IF;
    n := n + 1;
    r := pg_temp.var_try(u_tl, format(both_q, ins, r1));
    IF r <> 'true' THEN failed := failed || ('the leader does not get the call report: ' || r); END IF;
    n := n + 1;
    r := pg_temp.var_try(u_adm, format(both_q, ins, r1));
    IF r <> 'true' THEN failed := failed || ('an admin does not get the call report: ' || r); END IF;
    -- No report saved: NULL, even for the owner.
    n := n + 1;
    r := pg_temp.var_try(u_own, format(null_q, r_k2));
    IF r <> 'true' THEN failed := failed || ('a review without AI text returns a report: ' || r); END IF;

    -- Another workspace and the agent themself: nothing.
    n := n + 1;
    r := pg_temp.var_try(u_o2, format(null_q, r1)) || pg_temp.var_try(u_o2, format(null_q, r_chat));
    IF r <> 'truetrue' THEN failed := failed || ('another workspace gets a report: ' || r); END IF;
    n := n + 1;
    r := pg_temp.var_try(u_new, format(null_q, r1)) || pg_temp.var_try(u_new, format(null_q, r_chat));
    IF r <> 'truetrue' THEN failed := failed || ('the agent gets their own report: ' || r); END IF;
  END;

  -- 5. The screen's readers.
  n := n + 1;
  r := pg_temp.var_try(u_tl, 'SELECT public.agent_review_new_agents()::text');
  IF r NOT LIKE '%' || u_new || '%' OR r LIKE '%' || u_old || '%' THEN
    failed := failed || ('the leader''s new agents are wrong: ' || r); END IF;
  n := n + 1;
  r := pg_temp.var_try(u_x, 'SELECT public.agent_review_new_agents()::text');
  IF r <> '[]' THEN failed := failed || ('an agent sees new agents: ' || r); END IF;
  n := n + 1;
  r := pg_temp.var_try(u_tl, format('SELECT public.agent_review_candidates(%L)::text', u_new));
  IF r NOT LIKE '%' || k3 || '%' OR r LIKE '%' || k1 || '%' OR r LIKE '%' || k_old || '%'
     OR r LIKE '%' || k_int || '%' THEN
    failed := failed || ('the candidates are wrong: ' || r); END IF;
  n := n + 1;
  r := pg_temp.var_try(u_x, format('SELECT public.agent_review_candidates(%L)::text', u_new));
  IF r <> '42501' THEN failed := failed || ('someone outside the team lists candidates: ' || r); END IF;
  -- Only chats the leader can open: not another person's personal chat
  -- the new agent wrote in; and nothing their own RLS would not show.
  DECLARE
    c2 uuid; cv2 uuid; cvp uuid;
  BEGIN
    INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a, u_new, '971500001403', 'var403 customer 2')
      RETURNING id INTO c2;
    INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a, u_new, c2) RETURNING id INTO cv2;
    INSERT INTO conversations (account_id, user_id, personal_owner_id, contact_id) VALUES (a, u_x, u_x, c_id)
      RETURNING id INTO cvp;
    INSERT INTO messages (conversation_id, sender_type, sender_id, content_text) VALUES
      (cv2, 'agent', u_new, 'var403 in the agent''s own chat'),
      (cvp, 'agent', u_new, 'var403 in a colleague''s personal chat');
    n := n + 1;
    r := pg_temp.var_try(u_tl, format('SELECT public.agent_review_candidates(%L)::text', u_new));
    IF r NOT LIKE '%' || cv2 || '%' OR r LIKE '%' || cvp || '%' THEN
      failed := failed || ('the chat candidates ignore what the leader can open: ' || r); END IF;
    n := n + 1;
    r := pg_temp.var_try(u_tl, format(
      'SELECT count(*)::text FROM jsonb_array_elements(public.agent_review_candidates(%L) -> ''chats'') e'
      || ' WHERE (e ->> ''id'')::uuid NOT IN (SELECT id FROM public.conversations)', u_new));
    IF r <> '0' THEN failed := failed || ('candidate chats the leader''s RLS hides: ' || r); END IF;
  END;
  n := n + 1;
  r := pg_temp.var_try(u_hr, 'SELECT public.agent_review_access()::text');
  IF (r::jsonb ->> 'sees_all')::boolean IS NOT TRUE OR (r::jsonb ->> 'can_review')::boolean THEN
    failed := failed || ('HR access is wrong: ' || r); END IF;

  -- 6. The customer's words go; the review stays.
  n := n + 1;
  v := public.privacy_agent_reviews_export(a, c_id);
  IF v::text NOT LIKE '%var403 customer words%' OR v::text LIKE '%var403 coaching%'
     OR v::text LIKE '%leader notes%' THEN
    failed := failed || ('the export is wrong: ' || v::text); END IF;
  n := n + 1;
  DELETE FROM call_transcripts WHERE call_id = k1;
  IF EXISTS (SELECT 1 FROM agent_reviews WHERE id = r1
              AND (insights IS NOT NULL OR ai_coaching IS NOT NULL OR words_removed_at IS NULL)) THEN
    failed := failed || 'a gone transcript left its words in the review'::text; END IF;
  IF NOT EXISTS (SELECT 1 FROM agent_reviews WHERE id = r1 AND reviewer_score = 6
                  AND ai_score = 7 AND reviewer_notes = 'var403 leader notes') THEN
    failed := failed || 'clearing the words lost the review'::text; END IF;
  n := n + 1;
  v := public.privacy_agent_reviews_erase(a, c_id);
  IF (v -> 'counts' ->> 'agent_reviews')::int <> 1
     OR EXISTS (SELECT 1 FROM agent_reviews WHERE account_id = a AND insights IS NOT NULL) THEN
    failed := failed || ('the erasure left the words: ' || v::text); END IF;
  IF (SELECT count(*) FROM agent_reviews WHERE account_id = a) <> 3 THEN
    failed := failed || 'the erasure removed a review'::text; END IF;
  n := n + 1;
  BEGIN
    UPDATE agent_reviews SET words_removed_at = now() + interval '1 day' WHERE id = r1;
    failed := failed || 'the words-removed stamp was changed'::text;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- The export and the erasure follow the chat and the call, not only the
  -- contact id copied onto the review: after a merge, or a call linked to
  -- its contact later, the copy names nobody (or someone gone). The merge
  -- is done the way merge_duplicate_contacts (022) does it, re-pointing
  -- the chat and deleting the merged-away contact: the function itself
  -- needs two contacts with one number, which 022's unique index refuses.
  DECLARE
    u_n2 uuid := gen_random_uuid();   -- a second new agent, in the team
    c_a uuid; c_b uuid; c_d uuid; cv_a uuid; k_l uuid; rm uuid; rl uuid;
  BEGIN
    INSERT INTO auth.users (id, email) VALUES (u_n2, 'var403-n2@example.invalid');
    UPDATE profiles SET account_id = a, account_role = 'agent', created_at = now() - interval '2 days'
     WHERE user_id = u_n2;
    INSERT INTO team_members (team_id, user_id, account_id) VALUES (tm, u_n2, a);
    INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a, u_own, '971500004131', 'var403 merged away')
      RETURNING id INTO c_a;
    INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a, u_own, '971500004132', 'var403 survivor')
      RETURNING id INTO c_b;
    INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a, u_own, '971500004133', 'var403 linked later')
      RETURNING id INTO c_d;
    INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a, u_own, c_a) RETURNING id INTO cv_a;
    INSERT INTO messages (conversation_id, sender_type, sender_id, content_text)
      VALUES (cv_a, 'agent', u_n2, 'var403 hello from the second new agent');
    -- A call matched to no contact when it was reviewed.
    INSERT INTO calls (account_id, pbx_call_id, direction, user_id, status, recording_state, contact_id, started_at)
      VALUES (a, 'var403-9', 'outbound', u_n2, 'answered', 'fetched', NULL, now() - interval '1 hour') RETURNING id INTO k_l;
    INSERT INTO call_recordings (call_id, account_id, storage_path, announcement_played)
      VALUES (k_l, a, 'account-' || a || '/var403/' || k_l || '.mp3', true);
    INSERT INTO call_transcripts (call_id, account_id, status, body) VALUES (k_l, a, 'done', 'var403 words');
    r := pg_temp.var_create(u_tl, a, u_n2, 'chat', cv_a, '{"sentiment":{"summary":"var403 merged words"}}', NULL, NULL);
    IF r <> 'ok' THEN RAISE EXCEPTION 'fixture: the merged chat''s review: %', r; END IF;
    r := pg_temp.var_create(u_tl, a, u_n2, 'call', k_l, '{"sentiment":{"summary":"var403 linked words"}}', coach, 7);
    IF r <> 'ok' THEN RAISE EXCEPTION 'fixture: the linked call''s review: %', r; END IF;
    SELECT id INTO rm FROM agent_reviews WHERE conversation_id = cv_a;
    SELECT id INTO rl FROM agent_reviews WHERE call_id = k_l;

    UPDATE conversations SET contact_id = c_b WHERE contact_id = c_a;
    DELETE FROM contacts WHERE id = c_a;
    UPDATE calls SET contact_id = c_d WHERE id = k_l;

    n := n + 1;
    v := public.privacy_agent_reviews_export(a, c_b);
    IF v::text NOT LIKE '%var403 merged words%' OR v::text LIKE '%var403 linked words%' THEN
      failed := failed || ('the export after a merge is wrong: ' || v::text); END IF;
    n := n + 1;
    v := public.privacy_agent_reviews_erase(a, c_b);
    IF (v -> 'counts' ->> 'agent_reviews')::int IS DISTINCT FROM 1
       OR NOT EXISTS (SELECT 1 FROM agent_reviews WHERE id = rm
                       AND insights IS NULL AND words_removed_at IS NOT NULL
                       AND reviewer_notes = 'var403 leader notes')
       OR NOT EXISTS (SELECT 1 FROM agent_reviews WHERE id = rl AND insights IS NOT NULL) THEN
      failed := failed || ('the erasure after a merge is wrong: ' || v::text); END IF;
    n := n + 1;
    v := public.privacy_agent_reviews_export(a, c_d);
    IF v::text NOT LIKE '%var403 linked words%' THEN
      failed := failed || ('the export of a call linked later is wrong: ' || v::text); END IF;
    n := n + 1;
    v := public.privacy_agent_reviews_erase(a, c_d);
    IF (v -> 'counts' ->> 'agent_reviews')::int IS DISTINCT FROM 1
       OR NOT EXISTS (SELECT 1 FROM agent_reviews WHERE id = rl
                       AND insights IS NULL AND ai_coaching IS NULL AND words_removed_at IS NOT NULL
                       AND ai_score = 7) THEN
      failed := failed || ('the erasure of a call linked later is wrong: ' || v::text); END IF;
  END;

  -- 7. The candidate list's chat scan has its index, and it is valid.
  n := n + 1;
  IF NOT coalesce((SELECT i.indisvalid FROM pg_index i
                    WHERE i.indexrelid = to_regclass('public.messages_sender_created_idx')
                      AND pg_get_indexdef(i.indexrelid) LIKE '%(sender_id, created_at) WHERE (sender_id IS NOT NULL)'),
                  false) THEN
    failed := failed || 'messages_sender_created_idx is missing, invalid or not (sender_id, created_at)'::text; END IF;

  RAISE EXCEPTION 'VAR403_ROLLBACK';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'VAR403_ROLLBACK' THEN RAISE; END IF;
  END;

  IF n <> 57 THEN RAISE EXCEPTION 'verify-agent-reviews: only % checks ran', n; END IF;
  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-agent-reviews: % failed: %', cardinality(failed), array_to_string(failed, '; ');
  END IF;
  RAISE NOTICE 'verify-agent-reviews: % checks passed', n;
END $verify$;
