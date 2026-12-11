-- ============================================================
-- Migration 413: automatic AI reviews of new agents' calls. Off until an
-- owner or admin switches it on; no client touches the tables or the
-- job's functions; the sample is each new agent's three longest playable
-- calls of a completed Dubai day; a claim is held by one run and settled
-- only by it; the scores are read by owners, admins, HR roles and the
-- agent's leader, never by the agent, and a call id only by someone who
-- can open the call; a score outlives its recording, not its call or its
-- agent; an erased recording takes no transcript. Leaves nothing behind
-- (one rolled-back block).
--
-- pick and claim run at a fixed time (t0, 10 December 2026, 09:00 in
-- Dubai); the readers use now(), so their fixtures are relative to it.
-- Every fixture has a tag: person 'x' is vacr413-x@example.invalid, call
-- 'x' has pbx_call_id vacr413-x.
-- ============================================================
DO $verify$
DECLARE
  t0 CONSTANT timestamptz := '2026-12-10 09:00+04';
  today CONSTANT date := (now() AT TIME ZONE 'Asia/Dubai')::date;
  words CONSTANT text := 'vacr413 spoken words';
  k1 CONSTANT uuid := gen_random_uuid();   -- two runs' claim ids
  k2 CONSTANT uuid := gen_random_uuid();
  a uuid; b uuid; p uuid; q uuid; c uuid; d uuid; e uuid;
  v jsonb; w jsonb; r text; s text; x text; i int; ids text[];
  n int := 0; failed text[] := '{}';
BEGIN
  BEGIN
  -- The first value p_sql returns as p_role (and person p_tag), 'NULL' for
  -- a NULL, or the error's SQLSTATE.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.acr_as(p_role text, p_tag text, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text; st text; u text := '';
    BEGIN
      IF p_tag IS NOT NULL THEN
        SELECT id::text INTO STRICT u FROM auth.users WHERE email = 'vacr413-' || p_tag || '@example.invalid';
      END IF;
      BEGIN
        PERFORM set_config('request.jwt.claim.sub', u, true);
        PERFORM set_config('request.jwt.claims',
          json_strip_nulls(json_build_object('sub', nullif(u, ''), 'role', p_role))::text, true);
        EXECUTE format('SET LOCAL ROLE %I', p_role);
        EXECUTE p_sql INTO v;
        RESET ROLE;
      EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS st = RETURNED_SQLSTATE;
        RESET ROLE;
        v := st;
      END;
      PERFORM set_config('request.jwt.claims', '', true);
      PERFORM set_config('request.jwt.claim.sub', '', true);
      RETURN coalesce(v, 'NULL');
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.acr_uid(p_tag text) RETURNS uuid LANGUAGE sql AS
    $body$ SELECT id FROM auth.users WHERE email = 'vacr413-' || p_tag || '@example.invalid' $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.acr_cid(p_tag text) RETURNS uuid LANGUAGE sql AS
    $body$ SELECT id FROM public.calls WHERE pbx_call_id = 'vacr413-' || p_tag $body$
  $fn$;
  -- A person: in p_account with p_role, or (NULL) the owner of their own
  -- new workspace. Returns the workspace.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.acr_person(p_tag text, p_account uuid, p_role text, p_joined timestamptz)
    RETURNS uuid LANGUAGE plpgsql AS $body$
    DECLARE u uuid := gen_random_uuid(); acc uuid := p_account;
    BEGIN
      INSERT INTO auth.users (id, email) VALUES (u, 'vacr413-' || p_tag || '@example.invalid');
      IF acc IS NULL THEN
        SELECT id INTO acc FROM public.accounts WHERE owner_user_id = u;
        IF acc IS NULL THEN RAISE EXCEPTION 'fixture: no account provisioned'; END IF;
      ELSE
        UPDATE public.profiles
           SET account_id = acc, account_role = p_role::public.account_role_enum,
               bank_code = CASE WHEN p_role = 'bank_guest' THEN 'ADCB' END
         WHERE user_id = u;
      END IF;
      UPDATE public.profiles SET created_at = p_joined WHERE user_id = u;
      RETURN acc;
    END $body$
  $fn$;
  -- An answered, recorded, playable call of person p_who.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.acr_call(p_tag text, p_account uuid, p_who text, p_at timestamptz,
      p_seconds int, p_direction text DEFAULT 'outbound', p_state text DEFAULT 'fetched',
      p_announced boolean DEFAULT true)
    RETURNS uuid LANGUAGE plpgsql AS $body$
    DECLARE k uuid;
    BEGIN
      INSERT INTO public.calls (account_id, pbx_call_id, direction, user_id, status, recording_state,
                                started_at, talk_seconds)
      VALUES (p_account, 'vacr413-' || p_tag, p_direction, pg_temp.acr_uid(p_who), 'answered', p_state,
              p_at, p_seconds)
      RETURNING id INTO k;
      INSERT INTO public.call_recordings (call_id, account_id, storage_path, announcement_played)
      VALUES (k, p_account, 'account-' || p_account || '/vacr413/' || p_tag || '.mp3', p_announced);
      RETURN k;
    END $body$
  $fn$;
  -- A call and its review, in any state, without going through pick.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.acr_review(p_tag text, p_account uuid, p_who text, p_day date, p_no int,
      p_seconds int, p_state text, p_score int, p_due timestamptz)
    RETURNS void LANGUAGE plpgsql AS $body$
    DECLARE k uuid; at_ timestamptz := (p_day + time '12:00') AT TIME ZONE 'Asia/Dubai';
    BEGIN
      k := pg_temp.acr_call(p_tag, p_account, p_who, at_, p_seconds);
      INSERT INTO public.agent_call_reviews (call_id, account_id, agent_id, call_day, pick_no, started_at,
        talk_seconds, state, score, reviewed_at, claim_id, claimed_at, due_at, reason, attempts)
      VALUES (k, p_account, pg_temp.acr_uid(p_who), p_day, p_no, at_, p_seconds, p_state, p_score,
        CASE WHEN p_state = 'done' THEN now() END,
        CASE WHEN p_state = 'working' THEN gen_random_uuid() END,
        CASE WHEN p_state = 'working' THEN now() END, p_due,
        CASE WHEN p_state IN ('failed', 'skipped') THEN 'fixture' END,
        CASE WHEN p_state = 'failed' THEN 3 ELSE 0 END);
    END $body$
  $fn$;
  -- What was picked for a person: 'call/MM-DD/pick_no', in order.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.acr_picked(p_who text) RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce(string_agg(replace(k.pbx_call_id, 'vacr413-', '') || '/' || to_char(r.call_day, 'MM-DD')
                                 || '/' || r.pick_no, ' ' ORDER BY r.call_day, r.pick_no), '')
        FROM public.agent_call_reviews r JOIN public.calls k ON k.id = r.call_id
       WHERE r.agent_id = pg_temp.acr_uid(p_who) $body$
  $fn$;
  -- One review in one line: 'state/attempts/reason/score'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.acr_line(p_call text) RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce((
        SELECT concat_ws('/', r.state, r.attempts, coalesce(r.reason, '-'), coalesce(r.score::text, '-'))
          FROM public.agent_call_reviews r WHERE r.call_id = pg_temp.acr_cid(p_call)), 'no row') $body$
  $fn$;
  -- The people in a person's overview, by tag.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.acr_sees(p_tag text) RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE o text := pg_temp.acr_as('authenticated', p_tag, 'SELECT public.agent_call_review_overview()');
    BEGIN
      IF o !~ '^\{' THEN RETURN o; END IF;
      RETURN (SELECT coalesce(string_agg(split_part(replace(u.email, 'vacr413-', ''), '@', 1), ' ' ORDER BY u.email), '')
                FROM jsonb_array_elements(o::jsonb -> 'agents') g
                JOIN auth.users u ON u.id = (g ->> 'user_id')::uuid);
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.acr_calls(p_tag text, p_agent text) RETURNS text LANGUAGE sql AS $body$
      SELECT pg_temp.acr_as('authenticated', p_tag,
        format('SELECT public.agent_call_review_calls(%L)', pg_temp.acr_uid(p_agent))) $body$
  $fn$;
  -- The job's calls, as the service role.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.acr_pick(p_account uuid, p_now timestamptz) RETURNS text LANGUAGE sql AS $body$
      SELECT pg_temp.acr_as('service_role', NULL,
        format('SELECT public.agent_call_reviews_pick(%L, %L)', p_account, p_now)) $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.acr_claim(p_account uuid, p_claim uuid, p_now timestamptz) RETURNS jsonb LANGUAGE sql AS $body$
      SELECT nullif(pg_temp.acr_as('service_role', NULL,
        format('SELECT public.agent_call_reviews_claim(%L, %L, %L)', p_account, p_claim, p_now)), 'NULL')::jsonb $body$
  $fn$;
  -- p_rest: the arguments after the claim id, as SQL.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.acr_finish(p_call text, p_claim uuid, p_rest text) RETURNS text LANGUAGE sql AS $body$
      SELECT pg_temp.acr_as('service_role', NULL,
        format('SELECT public.agent_call_reviews_finish(%L, %L, %s)', pg_temp.acr_cid(p_call), p_claim, p_rest)) $body$
  $fn$;

  -- Workspace a: the switch and the readers. b: somebody else's.
  a := pg_temp.acr_person('own', NULL, NULL, now() - interval '200 days');
  b := pg_temp.acr_person('b-own', NULL, NULL, now() - interval '200 days');
  PERFORM pg_temp.acr_person('adm', a, 'admin', now() - interval '200 days');
  PERFORM pg_temp.acr_person('tl', a, 'team_leader', now() - interval '200 days');
  PERFORM pg_temp.acr_person('tl2', a, 'team_leader', now() - interval '200 days');
  PERFORM pg_temp.acr_person('ag', a, 'agent', now() - interval '200 days');
  PERFORM pg_temp.acr_person('guest', a, 'bank_guest', now() - interval '5 days');
  PERFORM pg_temp.acr_person('hr', a, 'agent', now() - interval '5 days');
  PERFORM pg_temp.acr_person('new', a, 'agent', now() - interval '20 days');
  PERFORM pg_temp.acr_person('new2', a, 'agent', now() - interval '3 days');
  PERFORM pg_temp.acr_person('d45', a, 'agent', now() - interval '45 days');
  PERFORM pg_temp.acr_person('d45none', a, 'agent', now() - interval '45 days');
  PERFORM pg_temp.acr_person('d61', a, 'agent', now() - interval '61 days');
  PERFORM pg_temp.acr_person('b-adm', b, 'admin', now() - interval '200 days');
  PERFORM pg_temp.acr_person('b-new', b, 'agent', now() - interval '3 days');
  WITH t AS (
    INSERT INTO teams (account_id, name, leader_user_id)
    VALUES (a, 'vacr413 one', pg_temp.acr_uid('tl')), (a, 'vacr413 two', pg_temp.acr_uid('tl2'))
    RETURNING id, name)
  INSERT INTO team_members (team_id, user_id, account_id)
    SELECT t.id, pg_temp.acr_uid(CASE t.name WHEN 'vacr413 one' THEN 'new' ELSE 'new2' END), a FROM t;
  INSERT INTO hr_team_members (account_id, user_id, inbox, role)
    VALUES (a, pg_temp.acr_uid('hr'), 'recruiter', 'member');

  -- ----------------------------------------------------------
  -- a. Privileges
  -- ----------------------------------------------------------
  FOREACH x IN ARRAY ARRAY['agent_call_reviews', 'agent_call_review_settings'] LOOP
    FOREACH s IN ARRAY ARRAY[
      'SELECT ''read'' FROM (SELECT count(*) FROM public.' || x || ') c',
      'INSERT INTO public.' || x || ' DEFAULT VALUES RETURNING ''ins''',
      'UPDATE public.' || x || ' SET updated_at = now() RETURNING ''upd''',
      'DELETE FROM public.' || x || ' RETURNING ''del'''] LOOP
      n := n + 1;
      r := pg_temp.acr_as('authenticated', 'adm', s);
      IF r <> '42501' THEN failed := failed || ('privileges: an admin may run ' || s || ': ' || r); END IF;
      n := n + 1;
      r := pg_temp.acr_as('service_role', NULL, s);
      IF (s LIKE 'SELECT%' AND r <> 'read') OR (s NOT LIKE 'SELECT%' AND r <> '42501') THEN
        failed := failed || ('privileges: the service role, ' || s || ': ' || r); END IF;
    END LOOP;
    n := n + 1;
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass('public.' || x))
       OR has_table_privilege('anon', 'public.' || x, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
       OR has_table_privilege('authenticated', 'public.' || x, 'TRUNCATE, REFERENCES, TRIGGER')
       OR has_table_privilege('service_role', 'public.' || x, 'TRUNCATE') THEN
      failed := failed || ('privileges: ' || x || ' has no RLS, or a client grant'); END IF;
  END LOOP;
  -- Who may call what, over all ten functions. Read from the catalogue:
  -- the switch's own refusal is 42501 too.
  FOR x, s IN VALUES
    ('anon', ''), ('public', ''),
    ('authenticated', 'agent_call_review_calls agent_call_review_overview agent_call_review_retry_failed agent_call_review_set_enabled'),
    ('service_role', 'agent_call_reviews_claim agent_call_reviews_finish agent_call_reviews_note_run agent_call_reviews_pick')
  LOOP
    n := n + 1;
    SELECT coalesce(string_agg(f.proname, ' ' ORDER BY f.proname::text COLLATE "C"), '') INTO r
      FROM unnest(ARRAY[
        'public.call_transcripts_refuse_erased()',
        'public.agent_call_review_set_enabled(boolean)', 'public.agent_call_review_retry_failed()',
        'public.agent_call_reviews_pick(uuid, timestamptz)', 'public.agent_call_reviews_claim(uuid, uuid, timestamptz)',
        'public.agent_call_reviews_finish(uuid, uuid, text, integer, text, integer, boolean)',
        'public.agent_call_reviews_note_run(uuid, text)', 'public.agent_call_review_can_view(uuid, uuid)',
        'public.agent_call_review_overview()', 'public.agent_call_review_calls(uuid)']::regprocedure[]) o
      JOIN pg_proc f ON f.oid = o
     WHERE has_function_privilege(x, f.oid, 'EXECUTE');
    IF r <> s THEN failed := failed || ('privileges: ' || x || ' may call [' || r || ']'); END IF;
  END LOOP;
  -- And for real, with arguments that would do something.
  FOREACH s IN ARRAY ARRAY[
    format('SELECT public.agent_call_reviews_pick(%L)', a),
    format('SELECT public.agent_call_reviews_claim(%L, %L)', a, k1),
    format('SELECT public.agent_call_reviews_finish(%L, %L, ''done'', 10)', k1, k1),
    format('SELECT public.agent_call_reviews_note_run(%L, NULL)', a),
    format('SELECT public.agent_call_review_can_view(%L, %L)', a, pg_temp.acr_uid('new'))] LOOP
    n := n + 1;
    r := pg_temp.acr_as('authenticated', 'adm', s);
    IF r <> '42501' THEN failed := failed || ('privileges: an admin runs ' || s || ': ' || r); END IF;
  END LOOP;

  -- ----------------------------------------------------------
  -- b. The switch
  -- ----------------------------------------------------------
  PERFORM pg_temp.acr_call('sw', a, 'new', ((today - 2) + time '12:00') AT TIME ZONE 'Asia/Dubai', 300);
  n := n + 1;
  r := pg_temp.acr_pick(a, now());
  IF r <> '0' OR EXISTS (SELECT 1 FROM agent_call_reviews WHERE account_id = a) THEN
    failed := failed || ('switch: no row, and pick adds ' || r); END IF;
  n := n + 1;
  v := pg_temp.acr_as('authenticated', 'adm', 'SELECT public.agent_call_review_overview()')::jsonb;
  IF v -> 'enabled' IS DISTINCT FROM 'false'::jsonb THEN
    failed := failed || ('switch: no row is not off in overview: ' || v::text); END IF;
  FOREACH x IN ARRAY ARRAY['ag', 'tl', 'hr', 'guest'] LOOP
    n := n + 1;
    r := pg_temp.acr_as('authenticated', x, 'SELECT public.agent_call_review_set_enabled(true)');
    IF r <> '42501' OR EXISTS (SELECT 1 FROM agent_call_review_settings WHERE account_id = a) THEN
      failed := failed || ('switch: ' || x || ' is not refused: ' || r); END IF;
  END LOOP;
  n := n + 1;
  r := pg_temp.acr_as('authenticated', 'adm', 'SELECT public.agent_call_review_set_enabled(NULL)');
  IF r <> '22023' THEN failed := failed || ('switch: NULL is accepted: ' || r); END IF;
  n := n + 1;
  r := pg_temp.acr_as('authenticated', 'adm', 'SELECT public.agent_call_review_set_enabled(true)');
  IF r <> 'true' OR NOT EXISTS (SELECT 1 FROM agent_call_review_settings
                                 WHERE account_id = a AND enabled AND updated_by = pg_temp.acr_uid('adm'))
     OR EXISTS (SELECT 1 FROM agent_call_review_settings WHERE account_id = b) THEN
    failed := failed || ('switch: an admin cannot switch their own workspace on: ' || r); END IF;
  n := n + 1;
  r := pg_temp.acr_pick(a, now());
  s := pg_temp.acr_picked('new');
  IF r <> '1' OR s NOT LIKE 'sw/%/1' THEN
    failed := failed || ('switch: on, and pick adds ' || r || ' [' || s || ']'); END IF;
  -- The same value again changes nothing.
  UPDATE agent_call_review_settings
     SET last_run_at = now() - interval '1 hour', paused_reason = 'ai_down', paused_since = now() - interval '2 hours'
   WHERE account_id = a;
  SELECT to_jsonb(z) INTO v FROM agent_call_review_settings z WHERE account_id = a;
  n := n + 1;
  r := pg_temp.acr_as('authenticated', 'own', 'SELECT public.agent_call_review_set_enabled(true)');
  SELECT to_jsonb(z) INTO w FROM agent_call_review_settings z WHERE account_id = a;
  IF r <> 'true' OR v IS DISTINCT FROM w THEN
    failed := failed || ('switch: the same value again changes the row: ' || r || ' ' || w::text); END IF;
  n := n + 1;
  r := pg_temp.acr_as('authenticated', 'own', 'SELECT public.agent_call_review_set_enabled(false)');
  IF r <> 'false' OR NOT EXISTS (SELECT 1 FROM agent_call_review_settings WHERE account_id = a AND NOT enabled) THEN
    failed := failed || ('switch: the owner cannot switch it off: ' || r); END IF;
  n := n + 1;
  UPDATE agent_call_reviews SET due_at = now() - interval '1 hour' WHERE account_id = a;
  v := pg_temp.acr_claim(a, k1, now());
  r := pg_temp.acr_line('sw');
  IF v IS NOT NULL OR r <> 'queued/0/-/-' THEN
    failed := failed || ('switch: off, and claim hands out a queued row: ' || r); END IF;
  n := n + 1;
  r := pg_temp.acr_as('authenticated', 'own', 'SELECT public.agent_call_review_set_enabled(true)');
  IF NOT EXISTS (SELECT 1 FROM agent_call_review_settings
                  WHERE account_id = a AND enabled AND last_run_at IS NULL
                    AND paused_reason IS NULL AND paused_since IS NULL) THEN
    failed := failed || 'switch: off and on keeps last_run_at or the paused fields'::text; END IF;
  n := n + 1;
  v := pg_temp.acr_claim(a, k1, now());
  IF v ->> 'call_id' IS DISTINCT FROM pg_temp.acr_cid('sw')::text THEN
    failed := failed || ('switch: on again, and claim does not hand out the row: ' || coalesce(v::text, 'NULL')); END IF;
  DELETE FROM calls WHERE id = pg_temp.acr_cid('sw');

  -- ----------------------------------------------------------
  -- c. Picking, in workspace p at t0: the days are 3 to 9 December
  -- ----------------------------------------------------------
  p := pg_temp.acr_person('p-own', NULL, NULL, '2026-01-01 00:00+04');
  q := pg_temp.acr_person('q-own', NULL, NULL, '2026-01-01 00:00+04');
  INSERT INTO agent_call_review_settings (account_id, enabled) VALUES (p, true), (q, true);
  FOR x, s IN VALUES
    ('five', '2026-12-01 10:00+04'), ('short', '2026-12-01 10:00+04'), ('intern', '2026-12-01 10:00+04'),
    ('peer', '2026-12-01 10:00+04'), ('join', '2026-12-05 12:00+04'), ('month', '2026-11-08 12:00+04'),
    ('month1', '2026-11-03 06:00+04'), ('veteran', '2026-10-01 10:00+04'), ('gone', '2026-12-01 10:00+04'),
    ('zone', '2026-12-01 10:00+04'), ('now', '2026-12-01 10:00+04'), ('week', '2026-11-20 10:00+04'),
    ('mute', '2026-12-01 10:00+04'), ('two-ws', '2026-12-01 10:00+04'), ('eight', '2026-12-01 10:00+04'),
    ('stale', '2026-11-20 10:00+04')
  LOOP
    PERFORM pg_temp.acr_person(x, p, 'agent', s::timestamptz);
  END LOOP;
  PERFORM pg_temp.acr_person('p-guest', p, 'bank_guest', '2026-12-01 10:00+04');
  UPDATE profiles SET deactivated_at = '2026-12-09 20:00+04' WHERE user_id = pg_temp.acr_uid('gone');

  FOR x, s, r, i IN VALUES
    ('f300', 'five', '2026-12-09 09:00+04', 300), ('f600', 'five', '2026-12-09 10:00+04', 600),
    ('f120', 'five', '2026-12-09 11:00+04', 120), ('f500', 'five', '2026-12-09 12:00+04', 500),
    ('f400', 'five', '2026-12-09 13:00+04', 400),
    ('s59', 'short', '2026-12-09 09:00+04', 59), ('s60', 'short', '2026-12-09 10:00+04', 60),
    ('in100', 'intern', '2026-12-09 10:00+04', 100),
    ('vet', 'veteran', '2026-12-09 10:00+04', 300), ('vetpeer', 'veteran', '2026-12-09 11:00+04', 300),
    ('j-before', 'join', '2026-12-05 11:59:59+04', 300), ('j-at', 'join', '2026-12-05 12:00+04', 200),
    ('m-last', 'month', '2026-12-08 11:59:59+04', 200), ('m-31st', 'month', '2026-12-08 12:00+04', 300),
    ('m-later', 'month', '2026-12-09 12:00+04', 300),
    ('m1-last', 'month1', '2026-12-03 05:59:59+04', 200), ('m1-31st', 'month1', '2026-12-03 06:00+04', 300),
    ('gone1', 'gone', '2026-12-09 10:00+04', 300), ('guest1', 'p-guest', '2026-12-09 10:00+04', 300),
    ('z-2359', 'zone', '2026-12-07 23:59:30+04', 100), ('z-0000', 'zone', '2026-12-08 00:00:30+04', 200),
    ('z-2030z', 'zone', '2026-12-05 20:30+00', 100),
    ('n-0000', 'now', '2026-12-10 00:00+04', 300), ('n-0800', 'now', '2026-12-10 08:00+04', 300),
    ('w-8', 'week', '2026-12-02 23:59:59+04', 300), ('w-7', 'week', '2026-12-03 00:00+04', 200),
    ('mu100', 'mute', '2026-12-09 12:00+04', 100)
  LOOP
    PERFORM pg_temp.acr_call(x, p, s, r::timestamptz, i, CASE WHEN i % 200 = 0 THEN 'inbound' ELSE 'outbound' END);
  END LOOP;
  PERFORM pg_temp.acr_call('in900', p, 'intern', '2026-12-09 09:00+04', 900, 'internal');
  -- The veteran's call that also rang 'peer' is the veteran's.
  UPDATE calls SET peer_user_id = pg_temp.acr_uid('peer'),
         meta = jsonb_build_object('rang_user_ids', jsonb_build_array(pg_temp.acr_uid('peer')))
   WHERE id = pg_temp.acr_cid('vetpeer');
  PERFORM pg_temp.acr_call('mu900', p, 'mute', '2026-12-09 09:00+04', 900, 'outbound', 'fetched', false);
  PERFORM pg_temp.acr_call('mu800', p, 'mute', '2026-12-09 10:00+04', 800, 'outbound', 'held', true);
  PERFORM pg_temp.acr_call('other-ws', q, 'two-ws', '2026-12-09 10:00+04', 300);
  FOR i IN 1..10 LOOP
    PERFORM pg_temp.acr_call('e' || i, p, 'eight', '2026-12-09 08:00+04'::timestamptz + i * interval '1 hour', 1000 - i);
  END LOOP;
  PERFORM pg_temp.acr_review('st15', p, 'stale', '2026-11-25', 1, 300, 'queued', NULL, t0);
  PERFORM pg_temp.acr_review('st14', p, 'stale', '2026-11-26', 1, 300, 'queued', NULL, t0);

  r := pg_temp.acr_pick(p, t0);
  n := n + 1;
  SELECT count(*)::text INTO s FROM agent_call_reviews WHERE account_id = p AND call_day >= '2026-12-01';
  IF r <> s OR r = '0' THEN failed := failed || ('pick: it says ' || r || ' and added ' || s); END IF;
  FOR x, s, r IN VALUES
    ('five', 'f600/12-09/1 f500/12-09/2 f400/12-09/3', 'the three longest of five, by length'),
    ('short', 's60/12-09/1', 'a call of 60 s and none of 59 s'),
    ('intern', 'in100/12-09/1', 'never an internal call'),
    ('peer', '', 'never a call of someone else'),
    ('veteran', '', 'nobody who joined too long ago'),
    ('join', 'j-at/12-05/1', 'no call from before they joined'),
    ('month', 'm-last/12-08/1', 'no call from the 31st day on'),
    ('month1', 'm1-last/12-03/1', 'the 30th day, when it is the oldest day looked at'),
    ('gone', '', 'nobody deactivated'),
    ('p-guest', '', 'no bank guest'),
    ('zone', 'z-2030z/12-06/1 z-2359/12-07/1 z-0000/12-08/1', 'the day is Dubai''s'),
    ('now', '', 'never today''s calls'),
    ('week', 'w-7/12-03/1', 'seven days back, not eight'),
    ('mute', 'mu100/12-09/1', 'no recording playback refuses'),
    ('two-ws', '', 'never another workspace''s call'),
    ('eight', 'e1/12-09/1 e2/12-09/2 e3/12-09/3', 'three a day')
  LOOP
    n := n + 1;
    IF pg_temp.acr_picked(x) <> s THEN
      failed := failed || ('pick: ' || r || ': [' || pg_temp.acr_picked(x) || ']'); END IF;
  END LOOP;
  n := n + 1;
  IF EXISTS (SELECT 1 FROM agent_call_reviews WHERE account_id = p AND call_day >= '2026-12-01'
                AND (state <> 'queued' OR attempts <> 0)) THEN
    failed := failed || 'pick: a new row is not queued with no tries'::text; END IF;
  n := n + 1;
  r := pg_temp.acr_line('st15') || ' ' || pg_temp.acr_line('st14');
  IF r <> 'skipped/0/expired/- queued/0/-/-' THEN
    failed := failed || ('pick: a queued row older than 14 days expires, one of 14 does not: ' || r); END IF;
  n := n + 1;
  r := pg_temp.acr_pick(p, t0);
  IF r <> '0' THEN failed := failed || ('pick: a second run adds ' || r); END IF;

  -- A skipped call is replaced; a failed or a done one is not.
  UPDATE agent_call_reviews SET state = 'skipped', reason = 'no_speech' WHERE call_id = pg_temp.acr_cid('f600');
  r := pg_temp.acr_pick(p, t0);
  n := n + 1;
  s := pg_temp.acr_picked('five');
  IF r <> '1' OR s <> 'f600/12-09/1 f500/12-09/2 f400/12-09/3 f300/12-09/4' THEN
    failed := failed || ('pick: a skipped call is replaced by the next longest: ' || r || ' [' || s || ']'); END IF;
  UPDATE agent_call_reviews SET state = 'failed', reason = 'ai_error' WHERE call_id = pg_temp.acr_cid('f500');
  n := n + 1;
  r := pg_temp.acr_pick(p, t0);
  IF r <> '0' THEN failed := failed || ('pick: a failed call is replaced: ' || r); END IF;
  UPDATE agent_call_reviews SET state = 'done', score = 7, reviewed_at = now() WHERE call_id = pg_temp.acr_cid('f400');
  n := n + 1;
  r := pg_temp.acr_pick(p, t0);
  IF r <> '0' THEN failed := failed || ('pick: a done call is replaced: ' || r); END IF;
  -- Eight tried, then no more: 3, 3, 2, 0 of the ten.
  FOR i, s IN VALUES (2, '3'), (3, '2'), (4, '0') LOOP
    UPDATE agent_call_reviews SET state = 'skipped', reason = 'no_speech' WHERE agent_id = pg_temp.acr_uid('eight');
    n := n + 1;
    r := pg_temp.acr_pick(p, t0);
    IF r <> s THEN failed := failed || format('pick: at most eight tried: run %s adds %s, not %s', i, r, s); END IF;
  END LOOP;
  n := n + 1;
  SELECT count(*) || ' ' || max(pick_no) INTO r FROM agent_call_reviews WHERE agent_id = pg_temp.acr_uid('eight');
  IF r <> '8 8' THEN failed := failed || ('pick: at most eight tried: ' || r); END IF;

  -- Yesterday is picked from 01:00 in Dubai, in workspace q.
  PERFORM pg_temp.acr_person('late', q, 'agent', '2026-12-01 10:00+04');
  PERFORM pg_temp.acr_call('late1', q, 'late', '2026-12-10 23:30+04', 300);
  n := n + 1;
  r := pg_temp.acr_pick(q, '2026-12-11 00:59:59+04');
  IF r <> '0' THEN failed := failed || ('pick: yesterday is picked before 01:00 Dubai time: ' || r); END IF;
  n := n + 1;
  r := pg_temp.acr_pick(q, '2026-12-11 01:00+04');
  s := pg_temp.acr_picked('late');
  IF r <> '1' OR s <> 'late1/12-10/1' THEN
    failed := failed || ('pick: yesterday is not picked from 01:00 Dubai time: ' || r || ' [' || s || ']'); END IF;

  -- ----------------------------------------------------------
  -- d. Claiming, in workspace c at t0
  -- ----------------------------------------------------------
  c := pg_temp.acr_person('c-own', NULL, NULL, '2026-01-01 00:00+04');
  INSERT INTO agent_call_review_settings (account_id, enabled) VALUES (c, true);
  PERFORM pg_temp.acr_person('ca', c, 'agent', '2026-12-01 10:00+04');
  PERFORM pg_temp.acr_person('cb', c, 'agent', '2026-12-01 10:00+04');
  PERFORM pg_temp.acr_review('ca-old', c, 'ca', '2026-12-08', 1, 900, 'queued', NULL, t0);
  PERFORM pg_temp.acr_review('ca-2', c, 'ca', '2026-12-09', 2, 400, 'queued', NULL, t0);
  PERFORM pg_temp.acr_review('cb-2', c, 'cb', '2026-12-09', 2, 450, 'queued', NULL, t0);
  PERFORM pg_temp.acr_review('cb-1', c, 'cb', '2026-12-09', 1, 300, 'queued', NULL, t0);
  PERFORM pg_temp.acr_review('ca-1', c, 'ca', '2026-12-09', 1, 500, 'queued', NULL, t0);
  INSERT INTO call_transcripts (call_id, account_id, status, body) VALUES (pg_temp.acr_cid('ca-1'), c, 'done', words);
  INSERT INTO call_analyses (call_id, account_id, insights, coaching, agent_score, locale)
    VALUES (pg_temp.acr_cid('ca-1'), c, jsonb_build_object('summary', words), jsonb_build_object('improve', words), 8, 'en');

  n := n + 1;
  v := pg_temp.acr_claim(q, k1, t0);
  IF v ->> 'call_id' = ANY (SELECT call_id::text FROM agent_call_reviews WHERE account_id = c) THEN
    failed := failed || 'claim: another workspace''s call is handed out'::text; END IF;
  n := n + 1;
  v := pg_temp.acr_claim(c, NULL, t0);
  IF v IS NOT NULL THEN failed := failed || 'claim: a claim without an id is served'::text; END IF;

  v := pg_temp.acr_claim(c, k1, t0);
  n := n + 1;
  IF v ->> 'call_id' IS DISTINCT FROM pg_temp.acr_cid('ca-1')::text OR v -> 'attempts' IS DISTINCT FROM '1'::jsonb
     OR v ->> 'direction' IS DISTINCT FROM 'outbound' OR v -> 'talk_seconds' IS DISTINCT FROM '500'::jsonb
     OR v ->> 'storage_path' IS DISTINCT FROM 'account-' || c || '/vacr413/ca-1.mp3'
     OR v ->> 'transcript_status' IS DISTINCT FROM 'done' OR v -> 'report_score' IS DISTINCT FROM '8'::jsonb THEN
    failed := failed || ('claim: the answer is wrong: ' || coalesce(v::text, 'NULL')); END IF;
  n := n + 1;
  IF v::text LIKE '%' || words || '%' THEN failed := failed || ('claim: the answer carries text: ' || v::text); END IF;
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM agent_call_reviews WHERE call_id = pg_temp.acr_cid('ca-1') AND state = 'working'
                    AND attempts = 1 AND claim_id = k1 AND claimed_at = t0) THEN
    failed := failed || ('claim: the row is not marked: ' || pg_temp.acr_line('ca-1')); END IF;

  ids := ARRAY[v ->> 'call_id'];
  FOR i IN 2..5 LOOP
    v := pg_temp.acr_claim(c, k1, t0);
    ids := ids || (v ->> 'call_id');
    IF i = 2 THEN w := v; END IF;
  END LOOP;
  n := n + 1;
  SELECT string_agg(coalesce(replace(k.pbx_call_id, 'vacr413-', ''), 'NULL'), ' ' ORDER BY o.ord) INTO r
    FROM unnest(ids) WITH ORDINALITY o(id, ord) LEFT JOIN calls k ON k.id::text = o.id;
  IF r IS DISTINCT FROM 'ca-1 cb-1 cb-2 ca-2 ca-old' THEN
    failed := failed || ('claim: the newest day first, every first pick before a second: ' || coalesce(r, 'NULL')); END IF;
  n := n + 1;
  IF NOT w ? 'report_score' OR w ->> 'report_score' IS NOT NULL OR w ->> 'transcript_status' IS NOT NULL THEN
    failed := failed || ('claim: a call without a transcript or report has one: ' || w::text); END IF;

  n := n + 1;
  v := pg_temp.acr_claim(c, k2, t0 + interval '45 minutes');
  IF v IS NOT NULL THEN failed := failed || ('claim: a claimed row is handed out again within 45 minutes: ' || v::text); END IF;
  n := n + 1;
  v := pg_temp.acr_claim(c, k2, t0 + interval '45 minutes 1 second');
  IF v ->> 'call_id' IS DISTINCT FROM pg_temp.acr_cid('ca-1')::text OR v -> 'attempts' IS DISTINCT FROM '2'::jsonb
     OR NOT EXISTS (SELECT 1 FROM agent_call_reviews WHERE call_id = pg_temp.acr_cid('ca-1') AND claim_id = k2) THEN
    failed := failed || ('claim: a claimed row is not handed out again after 45 minutes: ' || coalesce(v::text, 'NULL')); END IF;
  -- Interrupted on the third try.
  UPDATE agent_call_reviews SET attempts = 3 WHERE call_id = pg_temp.acr_cid('ca-1');
  v := pg_temp.acr_claim(c, k1, t0 + interval '2 hours');
  n := n + 1;
  r := pg_temp.acr_line('ca-1');
  IF r <> 'failed/3/interrupted/-' OR v ->> 'call_id' IS DISTINCT FROM pg_temp.acr_cid('cb-1')::text THEN
    failed := failed || ('claim: a third interrupted try: ' || r || ' ' || coalesce(v::text, 'NULL')); END IF;

  -- What changed since it was picked, in workspace d: one claim walks past
  -- four calls to the fifth.
  d := pg_temp.acr_person('d-own', NULL, NULL, '2026-01-01 00:00+04');
  INSERT INTO agent_call_review_settings (account_id, enabled) VALUES (d, true);
  PERFORM pg_temp.acr_person('da', d, 'agent', '2026-12-01 10:00+04');
  PERFORM pg_temp.acr_person('dleft', d, 'agent', '2026-12-01 10:00+04');
  PERFORM pg_temp.acr_review('d-erased', d, 'da', '2026-12-09', 1, 900, 'queued', NULL, t0);
  PERFORM pg_temp.acr_review('d-moved', d, 'da', '2026-12-09', 2, 800, 'queued', NULL, t0);
  PERFORM pg_temp.acr_review('d-mute', d, 'da', '2026-12-09', 3, 700, 'queued', NULL, t0);
  PERFORM pg_temp.acr_review('d-left', d, 'dleft', '2026-12-09', 4, 600, 'queued', NULL, t0);
  PERFORM pg_temp.acr_review('d-good', d, 'da', '2026-12-09', 5, 500, 'queued', NULL, t0);
  PERFORM pg_temp.acr_review('d-later', d, 'da', '2026-12-09', 6, 400, 'queued', NULL, t0 + interval '10 minutes');
  UPDATE calls SET recording_state = 'erased', erased_at = now() WHERE id = pg_temp.acr_cid('d-erased');
  UPDATE calls SET user_id = pg_temp.acr_uid('d-own') WHERE id = pg_temp.acr_cid('d-moved');
  UPDATE call_recordings SET announcement_played = false WHERE call_id = pg_temp.acr_cid('d-mute');
  UPDATE profiles SET deactivated_at = now() WHERE user_id = pg_temp.acr_uid('dleft');
  v := pg_temp.acr_claim(d, k1, t0);
  n := n + 1;
  IF v ->> 'call_id' IS DISTINCT FROM pg_temp.acr_cid('d-good')::text THEN
    failed := failed || ('claim: the next good call is not returned: ' || coalesce(v::text, 'NULL')); END IF;
  FOR x, s IN VALUES ('d-erased', 'call_gone'), ('d-moved', 'call_moved'), ('d-mute', 'not_playable'), ('d-left', 'agent_left') LOOP
    n := n + 1;
    r := pg_temp.acr_line(x);
    IF r <> 'skipped/0/' || s || '/-' THEN failed := failed || ('claim: ' || s || ' is not skipped: ' || r); END IF;
  END LOOP;
  n := n + 1;
  v := pg_temp.acr_claim(d, k1, t0 + interval '9 minutes');
  IF v IS NOT NULL THEN failed := failed || ('claim: a future due_at does not wait: ' || v::text); END IF;
  n := n + 1;
  v := pg_temp.acr_claim(d, k1, t0 + interval '10 minutes');
  IF v ->> 'call_id' IS DISTINCT FROM pg_temp.acr_cid('d-later')::text THEN
    failed := failed || ('claim: a row is not handed out when due: ' || coalesce(v::text, 'NULL')); END IF;

  -- ----------------------------------------------------------
  -- e. Finishing, in workspace e (finish uses now())
  -- ----------------------------------------------------------
  e := pg_temp.acr_person('e-own', NULL, NULL, now() - interval '200 days');
  INSERT INTO agent_call_review_settings (account_id, enabled) VALUES (e, true);
  PERFORM pg_temp.acr_person('ea', e, 'agent', now() - interval '5 days');
  PERFORM pg_temp.acr_review('e-done', e, 'ea', today - 1, 1, 300, 'queued', NULL, now());
  v := pg_temp.acr_claim(e, k1, now());
  IF v ->> 'call_id' IS DISTINCT FROM pg_temp.acr_cid('e-done')::text THEN RAISE EXCEPTION 'fixture: e-done is not claimed'; END IF;
  -- Refused arguments, on a row the claim does hold.
  FOR x, s IN VALUES
    ('done without a score', '''done'''), ('a score with a skip', '''skipped'', 5, ''no_speech'''),
    ('a score with a retry', '''retry'', 5, ''ai_error'''), ('a score with a failure', '''failed'', 5, ''ai_error'''),
    ('skipped without a reason', '''skipped'''), ('an unknown outcome', '''queued'', NULL, ''x'''),
    ('no outcome', 'NULL, NULL, ''x''')
  LOOP
    n := n + 1;
    r := pg_temp.acr_finish('e-done', k1, s);
    IF r <> '22023' OR pg_temp.acr_line('e-done') <> 'working/1/-/-' THEN
      failed := failed || ('finish: ' || x || ' is accepted: ' || r); END IF;
  END LOOP;
  SELECT to_jsonb(z) INTO v FROM agent_call_reviews z WHERE call_id = pg_temp.acr_cid('e-done');
  n := n + 1;
  r := pg_temp.acr_finish('e-done', k2, '''done'', 9');
  SELECT to_jsonb(z) INTO w FROM agent_call_reviews z WHERE call_id = pg_temp.acr_cid('e-done');
  IF r <> 'NULL' OR v IS DISTINCT FROM w THEN
    failed := failed || ('finish: another claim id settles the call: ' || r || ' ' || w::text); END IF;
  n := n + 1;
  r := pg_temp.acr_finish('e-done', k1, '''done'', 8');
  IF r <> 'done' OR NOT EXISTS (SELECT 1 FROM agent_call_reviews WHERE call_id = pg_temp.acr_cid('e-done')
       AND state = 'done' AND score = 8 AND reviewed_at = now() AND claim_id IS NULL AND reason IS NULL) THEN
    failed := failed || ('finish: done does not store the score: ' || r || ' ' || pg_temp.acr_line('e-done')); END IF;
  n := n + 1;
  r := pg_temp.acr_finish('e-done', k1, '''done'', 3');
  IF r <> 'NULL' OR pg_temp.acr_line('e-done') <> 'done/1/-/8' THEN
    failed := failed || ('finish: a settled call is settled again: ' || r); END IF;

  -- Three tries: queued, queued, failed.
  PERFORM pg_temp.acr_review('e-retry', e, 'ea', today - 1, 2, 300, 'queued', NULL, now());
  FOR i, s, x IN VALUES (1, 'queued', 'queued/1/ai_error/-'), (2, 'queued', 'queued/2/ai_error/-'),
                        (3, 'failed', 'failed/3/ai_error/-') LOOP
    v := pg_temp.acr_claim(e, k1, now() + i * interval '1 hour');
    n := n + 1;
    r := pg_temp.acr_finish('e-retry', k1, '''retry'', NULL, ''ai_error'', 30');
    IF r <> s OR pg_temp.acr_line('e-retry') <> x
       OR (s = 'queued' AND NOT EXISTS (SELECT 1 FROM agent_call_reviews WHERE call_id = pg_temp.acr_cid('e-retry')
                                           AND due_at = now() + interval '30 minutes')) THEN
      failed := failed || format('finish: retry %s: %s %s', i, r, pg_temp.acr_line('e-retry')); END IF;
  END LOOP;
  -- With p_refund the try is given back.
  PERFORM pg_temp.acr_review('e-refund', e, 'ea', today - 1, 3, 300, 'queued', NULL, now());
  v := pg_temp.acr_claim(e, k1, now());
  n := n + 1;
  r := pg_temp.acr_finish('e-refund', k1, '''retry'', NULL, ''ai_down'', 30, true');
  IF r <> 'queued' OR pg_temp.acr_line('e-refund') <> 'queued/0/ai_down/-' THEN
    failed := failed || ('finish: a refund does not give the try back: ' || r || ' ' || pg_temp.acr_line('e-refund')); END IF;
  UPDATE agent_call_reviews SET attempts = 2 WHERE call_id = pg_temp.acr_cid('e-refund');
  v := pg_temp.acr_claim(e, k1, now() + interval '1 hour');
  n := n + 1;
  r := pg_temp.acr_finish('e-refund', k1, '''retry'', NULL, ''ai_down'', 30, true');
  IF v -> 'attempts' IS DISTINCT FROM '3'::jsonb OR r <> 'queued' OR pg_temp.acr_line('e-refund') <> 'queued/2/ai_down/-' THEN
    failed := failed || ('finish: a refunded third try is not queued again: ' || r || ' ' || pg_temp.acr_line('e-refund')); END IF;
  v := pg_temp.acr_claim(e, k1, now() + interval '2 hours');
  n := n + 1;
  r := pg_temp.acr_finish('e-refund', k1, '''skipped'', NULL, ''no_speech''');
  IF r <> 'skipped' OR pg_temp.acr_line('e-refund') <> 'skipped/3/no_speech/-' THEN
    failed := failed || ('finish: skipped keeps no reason: ' || r || ' ' || pg_temp.acr_line('e-refund')); END IF;

  -- ----------------------------------------------------------
  -- f. The end of a run, in workspace e. now() stands still in here, so an
  -- earlier time is written by hand.
  -- ----------------------------------------------------------
  s := format('SELECT public.agent_call_reviews_note_run(%L, ', e);
  n := n + 1;
  r := pg_temp.acr_as('service_role', NULL, s || 'NULL)');
  IF NOT EXISTS (SELECT 1 FROM agent_call_review_settings WHERE account_id = e AND last_run_at = now()
                    AND paused_reason IS NULL AND paused_since IS NULL) THEN
    failed := failed || ('note_run: a clean run is not noted: ' || r); END IF;
  n := n + 1;
  r := pg_temp.acr_as('service_role', NULL, s || '''ai_down'')');
  IF NOT EXISTS (SELECT 1 FROM agent_call_review_settings WHERE account_id = e
                    AND paused_reason = 'ai_down' AND paused_since = now()) THEN
    failed := failed || ('note_run: a reason does not set paused_since: ' || r); END IF;
  UPDATE agent_call_review_settings SET last_run_at = now() - interval '3 hours', paused_since = now() - interval '3 hours'
   WHERE account_id = e;
  n := n + 1;
  r := pg_temp.acr_as('service_role', NULL, s || '''speech_down'')');
  IF NOT EXISTS (SELECT 1 FROM agent_call_review_settings WHERE account_id = e AND last_run_at = now()
                    AND paused_reason = 'speech_down' AND paused_since = now() - interval '3 hours') THEN
    failed := failed || ('note_run: a further stop does not keep paused_since: ' || r); END IF;
  n := n + 1;
  r := pg_temp.acr_as('service_role', NULL, s || 'NULL)');
  IF NOT EXISTS (SELECT 1 FROM agent_call_review_settings WHERE account_id = e
                    AND paused_reason IS NULL AND paused_since IS NULL) THEN
    failed := failed || ('note_run: NULL does not clear the stop: ' || r); END IF;
  UPDATE agent_call_review_settings SET enabled = false, last_run_at = NULL WHERE account_id = e;
  n := n + 1;
  r := pg_temp.acr_as('service_role', NULL, s || '''ai_down'')');
  IF NOT EXISTS (SELECT 1 FROM agent_call_review_settings WHERE account_id = e AND last_run_at IS NULL
                    AND paused_reason IS NULL) THEN
    failed := failed || ('note_run: it writes while the switch is off: ' || r); END IF;

  -- ----------------------------------------------------------
  -- g. Readers, in workspace a
  -- ----------------------------------------------------------
  FOR x, i, s, r IN VALUES
    ('r1', 1, 'done', '8'), ('r3', 3, 'done', '5'), ('r7', 7, 'done', '4'), ('r8', 8, 'done', '2'),
    ('r-queued', 2, 'queued', NULL), ('r-working', 4, 'working', NULL), ('r-failed', 5, 'failed', NULL),
    ('r-skip1', 0, 'skipped', NULL), ('r-skip2', 6, 'skipped', NULL)
  LOOP
    PERFORM pg_temp.acr_review(x, a, 'new', today - i, 1, 300 + i, s, r::int, now());
  END LOOP;
  -- Too old to be tried again, so not counted.
  PERFORM pg_temp.acr_review('r-failed15', a, 'new', today - 15, 1, 300, 'failed', NULL, now());
  PERFORM pg_temp.acr_review('r-hr', a, 'hr', today - 1, 1, 300, 'done', 9, now());
  PERFORM pg_temp.acr_review('r-new2', a, 'new2', today - 1, 1, 300, 'done', 6, now());
  PERFORM pg_temp.acr_review('r-d45', a, 'd45', today - 20, 1, 300, 'done', 6, now());
  PERFORM pg_temp.acr_review('r-d45none', a, 'd45none', today - 20, 1, 300, 'failed', NULL, now());
  PERFORM pg_temp.acr_review('r-d61', a, 'd61', today - 35, 1, 300, 'done', 6, now());
  PERFORM pg_temp.acr_review('r-b', b, 'b-new', today - 1, 1, 300, 'failed', NULL, now());

  -- Nobody sees themselves, the 45-day person without a finished review or
  -- the 61-day one; the guest is no agent.
  FOR x, s IN VALUES
    ('own', 'd45 hr new new2'), ('adm', 'd45 hr new new2'), ('hr', 'd45 new new2'),
    ('tl', 'new'), ('tl2', 'new2'), ('ag', 'NULL'), ('new', 'NULL'), ('guest', 'NULL'), ('b-adm', 'b-new')
  LOOP
    n := n + 1;
    r := pg_temp.acr_sees(x);
    IF r <> s THEN failed := failed || ('readers: overview shows ' || x || ' [' || r || '], not [' || s || ']'); END IF;
  END LOOP;
  FOREACH x IN ARRAY ARRAY['own', 'adm', 'hr', 'tl'] LOOP
    n := n + 1;
    r := pg_temp.acr_calls(x, 'new');
    IF r !~ '^\[' OR jsonb_array_length(r::jsonb) <> 10 THEN
      failed := failed || ('readers: ' || x || ' cannot list the agent''s calls: ' || r); END IF;
    n := n + 1;
    v := pg_temp.acr_as('authenticated', x, 'SELECT public.agent_call_review_overview()')::jsonb;
    IF v -> 'can_manage' IS DISTINCT FROM to_jsonb(x IN ('own', 'adm')) OR v -> 'enabled' IS DISTINCT FROM 'true'::jsonb THEN
      failed := failed || ('readers: can_manage or enabled is wrong for ' || x || ': ' || v::text); END IF;
  END LOOP;
  FOR x, s IN VALUES ('tl2', 'new'), ('tl', 'new2'), ('ag', 'new'), ('guest', 'new'), ('new', 'new'), ('hr', 'hr') LOOP
    n := n + 1;
    r := pg_temp.acr_calls(x, s);
    IF r <> '42501' THEN failed := failed || ('readers: ' || x || ' lists the calls of ' || s || ': ' || r); END IF;
  END LOOP;
  -- Another workspace's admin is answered as for somebody with no reviews.
  n := n + 1;
  r := pg_temp.acr_calls('b-adm', 'new');
  IF r NOT IN ('[]', '42501') THEN
    failed := failed || ('readers: an admin of another workspace lists the calls: ' || r); END IF;

  n := n + 1;
  SELECT g INTO v
    FROM jsonb_array_elements(pg_temp.acr_as('authenticated', 'tl', 'SELECT public.agent_call_review_overview()')::jsonb -> 'agents') g
   WHERE g ->> 'user_id' = pg_temp.acr_uid('new')::text;
  -- Finished: 8, 5, 4 (seven days ago) and 2 (eight days ago).
  IF (v @> jsonb_build_object('reviewed', 4, 'average', 4.8, 'recent_reviewed', 3, 'recent_average', 5.7,
                              'waiting', 2, 'failed', 1, 'last_call_day', today - 1)) IS NOT TRUE THEN
    failed := failed || ('readers: the counts or averages are wrong: ' || coalesce(v::text, 'NULL')); END IF;
  n := n + 1;
  IF (v ->> 'window_ends_at')::timestamptz IS DISTINCT FROM now() + interval '10 days' THEN
    failed := failed || ('readers: the 30 days end at ' || coalesce(v ->> 'window_ends_at', 'NULL')); END IF;

  -- The call's id, only for someone who can open the call.
  n := n + 1;
  SELECT z INTO v FROM jsonb_array_elements(pg_temp.acr_calls('tl', 'new')::jsonb) z WHERE z -> 'score' = '8';
  IF v ->> 'call_id' IS DISTINCT FROM pg_temp.acr_cid('r1')::text OR v -> 'can_open' IS DISTINCT FROM 'true'::jsonb THEN
    failed := failed || ('readers: the leader gets no call id: ' || coalesce(v::text, 'NULL')); END IF;
  n := n + 1;
  w := pg_temp.acr_calls('hr', 'new')::jsonb;
  SELECT z INTO v FROM jsonb_array_elements(w) z WHERE z -> 'score' = '8';
  IF v IS NULL OR v -> 'can_open' IS DISTINCT FROM 'false'::jsonb THEN
    failed := failed || ('readers: an HR role who cannot open the call gets no score, or can_open: ' || coalesce(v::text, 'NULL')); END IF;
  n := n + 1;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(w) z WHERE z -> 'call_id' IS DISTINCT FROM 'null'::jsonb) THEN
    failed := failed || ('readers: an HR role who cannot open the call gets its id: ' || coalesce(v::text, 'NULL')); END IF;

  -- A legal hold, for the player: only to someone who can open the call.
  FOR x, s IN VALUES ('tl', 'true'), ('hr', 'false') LOOP
    FOR r IN VALUES ('false'), ('true') LOOP
      UPDATE call_recordings SET legal_hold = r::boolean WHERE call_id = pg_temp.acr_cid('r1');
      n := n + 1;
      SELECT z INTO v FROM jsonb_array_elements(pg_temp.acr_calls(x, 'new')::jsonb) z WHERE z -> 'score' = '8';
      IF v ->> 'legal_hold' IS DISTINCT FROM (r::boolean AND s::boolean)::text THEN
        failed := failed || ('readers: the legal hold is wrong for ' || x || ': ' || coalesce(v::text, 'NULL')); END IF;
    END LOOP;
  END LOOP;
  UPDATE call_recordings SET legal_hold = false WHERE call_id = pg_temp.acr_cid('r1');

  -- ----------------------------------------------------------
  -- h. Lifetime
  -- ----------------------------------------------------------
  INSERT INTO call_transcripts (call_id, account_id, status, body) VALUES (pg_temp.acr_cid('r1'), a, 'done', words);
  INSERT INTO call_analyses (call_id, account_id, insights, coaching, agent_score, locale)
    VALUES (pg_temp.acr_cid('r1'), a, '{}', '{}', 8, 'en');
  n := n + 1;
  SELECT z INTO v FROM jsonb_array_elements(pg_temp.acr_calls('tl', 'new')::jsonb) z WHERE z -> 'score' = '8';
  IF (v @> '{"has_report": true, "has_recording": true}') IS NOT TRUE THEN
    failed := failed || ('lifetime: the report or recording is not announced: ' || coalesce(v::text, 'NULL')); END IF;
  DELETE FROM call_recordings WHERE call_id = pg_temp.acr_cid('r1');
  n := n + 1;
  IF EXISTS (SELECT 1 FROM call_transcripts WHERE call_id = pg_temp.acr_cid('r1'))
     OR EXISTS (SELECT 1 FROM call_analyses WHERE call_id = pg_temp.acr_cid('r1')) THEN
    failed := failed || 'lifetime: the transcript or report outlives the recording'::text; END IF;
  n := n + 1;
  SELECT z INTO v FROM jsonb_array_elements(pg_temp.acr_calls('tl', 'new')::jsonb) z
   WHERE z ->> 'call_id' = pg_temp.acr_cid('r1')::text;
  IF v IS NULL OR NOT v @> '{"score": 8, "state": "done", "has_report": false, "has_recording": false}' THEN
    failed := failed || ('lifetime: the score does not outlive the recording: ' || coalesce(v::text, 'NULL')); END IF;
  DELETE FROM calls WHERE id = pg_temp.acr_cid('r3');
  n := n + 1;
  IF (SELECT count(*) FROM agent_call_reviews WHERE agent_id = pg_temp.acr_uid('new')) <> 9 THEN
    failed := failed || 'lifetime: deleting a call does not delete its review, or not only it'::text; END IF;
  -- The empty workspace the fixture's sign-up made would hold the login.
  DELETE FROM accounts WHERE owner_user_id = pg_temp.acr_uid('new2');
  DELETE FROM auth.users WHERE id = pg_temp.acr_uid('new2');
  n := n + 1;
  IF pg_temp.acr_cid('r-new2') IS NULL
     OR EXISTS (SELECT 1 FROM agent_call_reviews WHERE call_id = pg_temp.acr_cid('r-new2')) THEN
    failed := failed || 'lifetime: deleting the agent does not delete their reviews, or takes the call'::text; END IF;

  -- ----------------------------------------------------------
  -- i. The usage log's mode
  -- ----------------------------------------------------------
  FOR x, s IN VALUES ('call_review', 'ok'), ('vacr413_mode', '23514') LOOP
    n := n + 1;
    BEGIN
      INSERT INTO ai_usage_log (account_id, mode, provider, model) VALUES (a, x, 'openai', 'm');
      r := 'ok';
    EXCEPTION WHEN OTHERS THEN r := SQLSTATE;
    END;
    IF r <> s THEN failed := failed || ('usage log: mode ' || x || ': ' || r); END IF;
  END LOOP;

  -- ----------------------------------------------------------
  -- j. Failed reviews back in the queue
  -- ----------------------------------------------------------
  PERFORM pg_temp.acr_review('r-f14', a, 'new', today - 14, 1, 300, 'failed', NULL, now() - interval '1 day');
  n := n + 1;
  r := pg_temp.acr_as('authenticated', 'tl', 'SELECT public.agent_call_review_retry_failed()');
  IF r <> '42501' OR pg_temp.acr_line('r-failed') <> 'failed/3/fixture/-' THEN
    failed := failed || ('retry_failed: a team leader is not refused: ' || r); END IF;
  r := pg_temp.acr_as('authenticated', 'adm', 'SELECT public.agent_call_review_retry_failed()');
  n := n + 1;
  s := pg_temp.acr_line('r-failed') || ' ' || pg_temp.acr_line('r-f14');
  IF r <> '2' OR s <> 'queued/0/-/- queued/0/-/-' THEN
    failed := failed || ('retry_failed: the last 14 days are not queued afresh: ' || r || ' ' || s); END IF;
  n := n + 1;
  s := pg_temp.acr_line('r-failed15') || ' ' || pg_temp.acr_line('r-d45none');
  IF s <> 'failed/3/fixture/- failed/3/fixture/-' THEN failed := failed || ('retry_failed: an older one is queued: ' || s); END IF;
  n := n + 1;
  s := pg_temp.acr_line('r-b');
  IF s <> 'failed/3/fixture/-' THEN failed := failed || ('retry_failed: another workspace''s is queued: ' || s); END IF;

  -- ----------------------------------------------------------
  -- k. No transcript of an erased recording: refused as by the foreign key,
  -- for an insert and for the upsert the app writes with
  -- ----------------------------------------------------------
  PERFORM pg_temp.acr_call(z, a, 'ag', now() - interval '2 days', 300)
     FROM unnest(ARRAY['k-kept', 'k-erased']) z;
  UPDATE call_recordings SET erased_at = now() WHERE call_id = pg_temp.acr_cid('k-erased');
  FOR x, s IN VALUES ('k-kept', 'working'), ('k-erased', '23503') LOOP
    FOR i IN 1..2 LOOP
      n := n + 1;
      r := pg_temp.acr_as('service_role', NULL, format(
        'INSERT INTO public.call_transcripts (call_id, account_id) VALUES (%L, %L) %s RETURNING status',
        pg_temp.acr_cid(x), a,
        CASE i WHEN 2 THEN 'ON CONFLICT (call_id) DO UPDATE SET status = EXCLUDED.status' END));
      IF r <> s OR (s = '23503') = EXISTS (SELECT 1 FROM call_transcripts WHERE call_id = pg_temp.acr_cid(x)) THEN
        failed := failed || format('erased: transcript of %s, way %s: %s', x, i, r); END IF;
    END LOOP;
  END LOOP;
  -- The call is locked before the recording, or a customer's erasure under
  -- way deadlocks with it. One session cannot watch two transactions wait,
  -- so the order is read from the body.
  n := n + 1;
  r := (SELECT prosrc FROM pg_proc WHERE oid = 'public.call_transcripts_refuse_erased()'::regprocedure);
  IF r !~ 'FROM calls c WHERE c\.id = NEW\.call_id FOR KEY SHARE;.*FROM call_recordings rec' THEN
    failed := failed || 'erased: the call is not locked before its recording'::text; END IF;

  RAISE EXCEPTION 'VACR413_ROLLBACK';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'VACR413_ROLLBACK' THEN RAISE; END IF;
  END;

  IF n <> 157 THEN RAISE EXCEPTION 'verify-agent-call-reviews: % checks ran, not 157', n; END IF;
  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-agent-call-reviews: % failed: %', cardinality(failed), array_to_string(failed, '; ');
  END IF;
  RAISE NOTICE 'verify-agent-call-reviews: % checks passed', n;
END $verify$;
