-- Migration 387: a chat's conversion chance. Settings start off and only
-- an owner/admin writes them (version-checked); every member reads them,
-- another workspace does not. Clients write no score; the service role
-- inserts, never updates; a personal chat is refused for every writer; a
-- score is seen exactly by who sees its chat (an agent who cannot see
-- the chat and another workspace see none), and one whose floor or cap
-- came from a case also needs that case (a viewer, an agent who sees the
-- chat but not the case, and an unrelated agent see none); a second
-- first settings save is STALE; a score goes with its chat;
-- the export lists the scores and the erase removes them.
--
-- ONE statement: `supabase db query --file` rejects several. Fixtures
-- (emails prefixed conv387-) are rolled back by a sentinel exception.
DO $verify$
DECLARE
  u_owner uuid := '00000000-0000-4000-8000-000000387001';
  u_agent uuid := '00000000-0000-4000-8000-000000387002'; -- owns c1
  u_other uuid := '00000000-0000-4000-8000-000000387003'; -- agent, cannot see c1
  u_view  uuid := '00000000-0000-4000-8000-000000387004'; -- viewer
  u_admin uuid := '00000000-0000-4000-8000-000000387005';
  u_far   uuid := '00000000-0000-4000-8000-000000387006'; -- another workspace
  u_case  uuid := '00000000-0000-4000-8000-000000387007'; -- agent: holds cv1 and its case
  k1      uuid;
  s2      uuid;
  t1      timestamptz;
  a_acct  uuid;
  b_acct  uuid;
  c1      uuid;
  c2      uuid;
  cv1     uuid;
  cv2     uuid;
  cvp     uuid;
  s1      uuid;
  v       text;
  objs    jsonb;
  n       int := 0;
  failed  text[] := '{}';
BEGIN
  BEGIN
  -- Run a SELECT as p_role signed in as p_uid: its value, or
  -- 'ERROR <sqlstate> [<hint>]'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.cv_try(p_role text, p_uid uuid, p_sql text)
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
    (u_owner, 'conv387-owner@example.invalid'), (u_agent, 'conv387-agent@example.invalid'),
    (u_other, 'conv387-other@example.invalid'), (u_view, 'conv387-view@example.invalid'),
    (u_admin, 'conv387-admin@example.invalid'), (u_far, 'conv387-far@example.invalid'),
    (u_case, 'conv387-case@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_far;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision two accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_agent, u_other, u_case);
  UPDATE profiles SET account_id = a_acct, account_role = 'viewer' WHERE user_id = u_view;
  UPDATE profiles SET account_id = a_acct, account_role = 'admin' WHERE user_id = u_admin;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500387001', 'CV one')
    RETURNING id INTO c1;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500387002', 'CV two')
    RETURNING id INTO c2;
  -- cv1: u_agent's, handed to u_case; both see it, u_other does not.
  INSERT INTO conversations (account_id, user_id, contact_id, assigned_agent_id)
    VALUES (a_acct, u_agent, c1, u_case) RETURNING id INTO cv1;
  -- A withdrawn lead of c1's, u_case's: u_agent sees the chat, not the case.
  INSERT INTO cases (account_id, contact_id, agent_id, stage, closed_at, outcome)
    VALUES (a_acct, c1, u_case, 'Withdrawn', now(), 'Withdrawn') RETURNING id INTO k1;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a_acct, u_agent, c2) RETURNING id INTO cv2;
  INSERT INTO conversations (account_id, user_id, contact_id, personal_owner_id)
    VALUES (a_acct, u_agent, c1, u_agent) RETURNING id INTO cvp;

  -- ---------- (a) settings: off by default, owner/admin writes ----------
  n := n + 1;
  IF EXISTS (SELECT 1 FROM conversion_settings WHERE account_id = a_acct) THEN
    failed := failed || 'a new workspace has a settings row'::text;
  END IF;
  n := n + 1;
  v := pg_temp.cv_try('authenticated', u_agent,
    'SELECT (public.conversion_settings_set(true, NULL)).enabled::text');
  IF v NOT LIKE 'ERROR 42501 [NOT_ALLOWED]%' THEN failed := failed || ('an agent changed the settings: ' || v); END IF;
  n := n + 1;
  v := pg_temp.cv_try('authenticated', u_admin,
    format('INSERT INTO public.conversion_settings (account_id, enabled) VALUES (%L, true) RETURNING enabled::text', a_acct));
  IF v NOT LIKE 'ERROR 42501%' THEN failed := failed || ('a client inserted settings directly: ' || v); END IF;
  n := n + 1;
  v := pg_temp.cv_try('authenticated', u_admin, 'SELECT (public.conversion_settings_set(NULL, NULL)).enabled::text');
  IF v NOT LIKE 'ERROR 22023 [INVALID]%' THEN failed := failed || ('a missing value was accepted: ' || v); END IF;
  n := n + 1;
  v := pg_temp.cv_try('authenticated', u_admin, 'SELECT (public.conversion_settings_set(true, NULL)).enabled::text');
  IF v <> 'true' THEN failed := failed || ('the admin could not switch it on: ' || v); END IF;
  -- A second "first save" (it read no row) is STALE, not a silent overwrite.
  n := n + 1;
  v := pg_temp.cv_try('authenticated', u_owner, 'SELECT (public.conversion_settings_set(false, NULL)).enabled::text');
  IF v NOT LIKE 'ERROR 40001 [STALE]%' THEN failed := failed || ('a second first save overwrote: ' || v); END IF;
  SELECT updated_at INTO t1 FROM conversion_settings WHERE account_id = a_acct;
  n := n + 1;
  v := pg_temp.cv_try('authenticated', u_owner,
    format('SELECT (public.conversion_settings_set(true, %L)).enabled::text', t1));
  IF v <> 'true' THEN failed := failed || ('a save of the current version failed: ' || v); END IF;
  n := n + 1;
  v := pg_temp.cv_try('authenticated', u_owner,
    'SELECT (public.conversion_settings_set(false, ''2001-01-01'')).enabled::text');
  IF v NOT LIKE 'ERROR 40001 [STALE]%' THEN failed := failed || ('an outdated save was accepted: ' || v); END IF;
  n := n + 1;
  v := pg_temp.cv_try('authenticated', u_view,
    format('SELECT count(*)::text FROM public.conversion_settings WHERE account_id = %L', a_acct));
  IF v <> '1' THEN failed := failed || ('a member could not read the settings: ' || v); END IF;
  n := n + 1;
  v := pg_temp.cv_try('authenticated', u_far,
    format('SELECT count(*)::text FROM public.conversion_settings WHERE account_id = %L', a_acct));
  IF v <> '0' THEN failed := failed || ('another workspace read the settings: ' || v); END IF;

  -- ---------- (b) writes ----------
  n := n + 1;
  v := pg_temp.cv_try('authenticated', u_agent, format(
    'INSERT INTO public.conversation_conversion_scores (account_id, conversation_id, model_p, taamul_p, band, model_version)
     VALUES (%L, %L, 0.4, 50, ''medium'', ''deepmost-0.5.2'') RETURNING id::text', a_acct, cv1));
  IF v NOT LIKE 'ERROR 42501%' THEN failed := failed || ('a client inserted a score: ' || v); END IF;
  n := n + 1;
  v := pg_temp.cv_try('service_role', NULL, format(
    'INSERT INTO public.conversation_conversion_scores (account_id, conversation_id, requested_by, model_p, taamul_p, band,
       turns, factors, model_version)
     VALUES (%L, %L, %L, 0.42, 57, ''medium'', ''[{"turn":1,"speaker":"customer","probability":0.42}]'',
       ''[{"code":"documents","points":10}]'', ''deepmost-0.5.2'') RETURNING id::text', a_acct, cv1, u_agent));
  IF v LIKE 'ERROR%' THEN
    failed := failed || ('the service role could not insert a score: ' || v);
  ELSE
    s1 := v::uuid;
  END IF;
  n := n + 1;
  v := pg_temp.cv_try('service_role', NULL, format(
    'INSERT INTO public.conversation_conversion_scores (account_id, conversation_id, model_p, taamul_p, band, model_version)
     VALUES (%L, %L, 0.4, 40, ''medium'', ''deepmost-0.5.2'') RETURNING id::text', a_acct, cvp));
  IF v NOT LIKE 'ERROR 23514 [PERSONAL_CHAT]%' THEN failed := failed || ('a personal chat was scored: ' || v); END IF;
  n := n + 1;
  v := pg_temp.cv_try('service_role', NULL, format(
    'INSERT INTO public.conversation_conversion_scores (account_id, conversation_id, model_p, taamul_p, band, model_version)
     VALUES (%L, %L, 0.4, 40, ''medium'', ''deepmost-0.5.2'') RETURNING id::text', b_acct, cv1));
  IF v NOT LIKE 'ERROR 23503%' THEN failed := failed || ('a score was filed under another workspace: ' || v); END IF;
  n := n + 1;
  v := pg_temp.cv_try('service_role', NULL, format(
    'INSERT INTO public.conversation_conversion_scores (account_id, conversation_id, model_p, taamul_p, band, model_version)
     VALUES (%L, %L, 1.4, 40, ''medium'', ''deepmost-0.5.2'') RETURNING id::text', a_acct, cv1));
  IF v NOT LIKE 'ERROR 23514%' THEN failed := failed || ('a probability above 1 was stored: ' || v); END IF;
  n := n + 1;
  v := pg_temp.cv_try('service_role', NULL, format(
    'UPDATE public.conversation_conversion_scores SET taamul_p = 99 WHERE id = %L RETURNING id::text', s1));
  IF v NOT LIKE 'ERROR 42501%' THEN failed := failed || ('a score was updated: ' || v); END IF;
  n := n + 1;
  v := pg_temp.cv_try('authenticated', u_admin, format(
    'DELETE FROM public.conversation_conversion_scores WHERE id = %L RETURNING id::text', s1));
  IF v NOT LIKE 'ERROR 42501%' THEN failed := failed || ('a client deleted a score: ' || v); END IF;

  -- ---------- (c) who sees a score ----------
  n := n + 1;
  v := pg_temp.cv_try('authenticated', u_agent,
    format('SELECT count(*)::text FROM public.conversation_conversion_scores WHERE id = %L', s1));
  IF v <> '1' THEN failed := failed || ('the agent who sees the chat saw no score: ' || v); END IF;
  n := n + 1;
  v := pg_temp.cv_try('authenticated', u_admin,
    format('SELECT count(*)::text FROM public.conversation_conversion_scores WHERE id = %L', s1));
  IF v <> '1' THEN failed := failed || ('an admin saw no score: ' || v); END IF;
  -- The score follows the chat's own policy, person by person.
  FOR v IN SELECT unnest(ARRAY[u_other::text, u_view::text, u_far::text]) LOOP
    n := n + 1;
    IF pg_temp.cv_try('authenticated', v::uuid,
         format('SELECT count(*)::text FROM public.conversation_conversion_scores WHERE id = %L', s1))
       IS DISTINCT FROM pg_temp.cv_try('authenticated', v::uuid,
         format('SELECT count(*)::text FROM public.conversations WHERE id = %L', cv1)) THEN
      failed := failed || ('a score''s visibility differs from its chat''s for ' || v);
    END IF;
  END LOOP;
  n := n + 1;
  v := pg_temp.cv_try('authenticated', u_other,
    format('SELECT count(*)::text FROM public.conversation_conversion_scores WHERE id = %L', s1));
  IF v <> '0' THEN failed := failed || ('an agent who cannot see the chat saw the score: ' || v); END IF;
  n := n + 1;
  v := pg_temp.cv_try('authenticated', u_far,
    format('SELECT count(*)::text FROM public.conversation_conversion_scores WHERE id = %L', s1));
  IF v <> '0' THEN failed := failed || ('another workspace saw the score: ' || v); END IF;

  -- ---------- (c2) a score whose cap came from a case ----------
  -- The percent encodes the case's cap, so the whole row needs the case.
  INSERT INTO conversation_conversion_scores (account_id, conversation_id, model_p, taamul_p, band,
                                              factors, model_version, case_ids)
  VALUES (a_acct, cv1, 0.6, 10, 'low', '[{"code":"case_withdrawn","kind":"cap","value":10,"applied":-50}]',
          'deepmost-0.5.2', ARRAY[k1]) RETURNING id INTO s2;
  n := n + 1;
  v := pg_temp.cv_try('authenticated', u_agent,
    format('SELECT (SELECT count(*) FROM public.conversations WHERE id = %L)::text || ''/'' ||
                   (SELECT count(*) FROM public.cases WHERE id = %L)::text || ''/'' ||
                   (SELECT count(*) FROM public.conversation_conversion_scores WHERE id = %L)::text', cv1, k1, s2));
  IF v <> '1/0/0' THEN failed := failed || ('chat/case/case-score for an agent without the case: ' || v); END IF;
  n := n + 1;
  v := pg_temp.cv_try('authenticated', u_agent,
    format('SELECT count(*)::text FROM public.conversation_conversion_scores WHERE id = %L', s1));
  IF v <> '1' THEN failed := failed || ('the same agent lost the score with no case: ' || v); END IF;
  n := n + 1;
  v := pg_temp.cv_try('authenticated', u_view,
    format('SELECT count(*)::text FROM public.conversation_conversion_scores WHERE id = %L', s2));
  IF v <> '0' THEN failed := failed || ('a viewer read a case score: ' || v); END IF;
  n := n + 1;
  v := pg_temp.cv_try('authenticated', u_other,
    format('SELECT count(*)::text FROM public.conversation_conversion_scores WHERE id = %L', s2));
  IF v <> '0' THEN failed := failed || ('an unrelated agent read a case score: ' || v); END IF;
  n := n + 1;
  v := pg_temp.cv_try('authenticated', u_case,
    format('SELECT (SELECT count(*) FROM public.cases WHERE id = %L)::text || ''/'' ||
                   (SELECT count(*) FROM public.conversation_conversion_scores WHERE id = %L)::text', k1, s2));
  IF v <> '1/1' THEN failed := failed || ('the agent who reads the case and chat: ' || v); END IF;
  n := n + 1;
  v := pg_temp.cv_try('authenticated', u_admin,
    format('SELECT count(*)::text FROM public.conversation_conversion_scores WHERE id = %L', s2));
  IF v <> '1' THEN failed := failed || ('an admin could not read a case score: ' || v); END IF;
  n := n + 1;
  v := pg_temp.cv_try('service_role', NULL, format(
    'INSERT INTO public.conversation_conversion_scores (account_id, conversation_id, model_p, taamul_p, band,
       model_version, case_ids)
     VALUES (%L, %L, 0.4, 40, ''medium'', ''deepmost-0.5.2'', ARRAY[NULL::uuid]) RETURNING id::text', a_acct, cv1));
  IF v NOT LIKE 'ERROR 23514%' THEN failed := failed || ('a NULL case id was stored: ' || v); END IF;

  -- ---------- (d) goes with its chat ----------
  INSERT INTO conversation_conversion_scores (account_id, conversation_id, model_p, taamul_p, band, model_version)
  VALUES (a_acct, cv2, 0.2, 20, 'low', 'deepmost-0.5.2');
  DELETE FROM conversations WHERE id = cv2;
  n := n + 1;
  IF EXISTS (SELECT 1 FROM conversation_conversion_scores WHERE conversation_id = cv2) THEN
    failed := failed || 'a deleted chat left its score'::text;
  END IF;

  -- ---------- (e) export and erase ----------
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM privacy_extensions WHERE name = 'conversation_conversion_scores'
                    AND export_fn = 'privacy_conversion_scores_export'
                    AND erase_fn = 'privacy_conversion_scores_erase') THEN
    failed := failed || 'the scores are not registered in privacy_extensions'::text;
  END IF;
  n := n + 1;
  IF jsonb_array_length(privacy_conversion_scores_export(a_acct, c1)) <> 2
     OR jsonb_array_length(privacy_conversion_scores_export(b_acct, c1)) <> 0 THEN
    failed := failed || 'the export did not list exactly the customer''s score'::text;
  END IF;
  objs := privacy_conversion_scores_erase(a_acct, c1);
  n := n + 1;
  IF (objs #>> '{counts,conversation_conversion_scores}')::int <> 2
     OR EXISTS (SELECT 1 FROM conversation_conversion_scores WHERE conversation_id = cv1) THEN
    failed := failed || ('the erase left scores: ' || objs::text);
  END IF;
  n := n + 1;
  v := pg_temp.cv_try('authenticated', u_admin,
    format('SELECT public.privacy_conversion_scores_erase(%L, %L)::text', a_acct, c1));
  IF v NOT LIKE 'ERROR 42501%' THEN failed := failed || ('a client ran the erase: ' || v); END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT387', MESSAGE = 'verify-conversion-scores rollback';
  EXCEPTION WHEN SQLSTATE 'ZT387' THEN NULL;
  END;
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'conversion scores verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'conversion scores verification passed (% checks)', n;
END
$verify$;
