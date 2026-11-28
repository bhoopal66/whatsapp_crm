-- Behavioural regression suite for the call report by hour and day
-- (migration 340, pbx_call_matrix).
--
-- Whose calls: an admin and a call reviewer the workspace (every team,
-- the calls with no person), a team leader their people and led teams
-- only, an agent themselves; a bank guest, a caller with no workspace
-- and anon are refused; another workspace's calls never count. Figures,
-- previous figures and cells equal pbx_call_stats for the same period,
-- and a person's cells add up to their figures. Talk time is split over
-- the hours it was spoken in, held inside the range, whole on the days
-- that change the clocks; day buckets carry it on the day of the start.
--
-- The period is 2025-03-03 and 04 in Asia/Dubai (UTC+4), compared with
-- the two days before. Times in the comments are Dubai's.
--
-- ONE statement on purpose (see verify-pbx-call-stats.sql). Everything
-- is rolled back: the checks run inside a block that ends by raising a
-- sentinel, and the collected results survive it.

DO $verify$
DECLARE
  u_admin  UUID := '00000000-0000-4000-8000-000000340001';
  u_review UUID := '00000000-0000-4000-8000-000000340002';   -- a viewer who reviews all calls
  u_lead1  UUID := '00000000-0000-4000-8000-000000340003';
  u_lead2  UUID := '00000000-0000-4000-8000-000000340004';
  u_m1     UUID := '00000000-0000-4000-8000-000000340005';   -- in team 1
  u_m2     UUID := '00000000-0000-4000-8000-000000340006';   -- in team 2
  u_solo   UUID := '00000000-0000-4000-8000-000000340007';   -- in no team
  u_dead   UUID := '00000000-0000-4000-8000-000000340008';   -- deactivated
  u_guest  UUID := '00000000-0000-4000-8000-000000340009';
  u_other  UUID := '00000000-0000-4000-8000-000000340010';   -- owner of another workspace
  u_nobody UUID := '00000000-0000-4000-8000-000000340011';
  a_acct   UUID;
  b_acct   UUID;
  conn     UUID;
  t1       UUID;
  t2       UUID;
  p_from   TEXT := '2025-03-02 20:00+00';
  p_to     TEXT := '2025-03-04 20:00+00';
  v_from   TEXT := '2025-02-28 20:00+00';
  q        TEXT := 'SELECT pbx_call_matrix(%L, %L, %L, %L, %L, %L)::text';
  q_stats  TEXT := 'SELECT pbx_call_stats(%L, %L, %L, NULL, %L, %L)::text';
  who      RECORD;
  bucket   TEXT;
  r        TEXT;
  j        JSONB;
  s        JSONB;
  x        TEXT;
  n        INT := 0;
  failed   TEXT[] := '{}';
BEGIN
  BEGIN
  -- Run a statement as p_role (a signed-in user when p_uid is given): a
  -- SELECT's value ('ok' when it is void), 'ok', or the error as
  -- 'ERROR <sqlstate>: <message>'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.px_try(p_role text, p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text;
    BEGIN
      BEGIN
        PERFORM set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
        PERFORM set_config('request.jwt.claims',
          json_build_object('sub', p_uid, 'role', p_role)::text, true);
        EXECUTE format('SET LOCAL ROLE %I', p_role);
        IF p_sql ILIKE 'select%' THEN
          EXECUTE p_sql INTO v;
        ELSE
          EXECUTE p_sql;
        END IF;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN coalesce(NULLIF(v, ''), 'ok');
      EXCEPTION WHEN OTHERS THEN
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ERROR ' || SQLSTATE || ': ' || SQLERRM;
      END;
    END $body$
  $fn$;
  -- A figures object as made/connected/inbound/answered/missed/
  -- talk_seconds/talk_calls/longest_seconds/unique_numbers.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.cm_fig(f jsonb) RETURNS text LANGUAGE sql AS $body$
      SELECT array_to_string(ARRAY(
          SELECT coalesce(f->>k, 'null')
            FROM unnest(ARRAY['made', 'connected', 'inbound', 'answered', 'missed', 'talk_seconds',
                              'talk_calls', 'longest_seconds', 'unique_numbers'])
                 WITH ORDINALITY u(k, o) ORDER BY o), '/')
    $body$
  $fn$;
  -- The same from one of pbx_call_stats' figures objects.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.cm_stats(f jsonb) RETURNS text LANGUAGE sql AS $body$
      SELECT array_to_string(ARRAY(
          SELECT coalesce(f->>k, '0')
            FROM unnest(ARRAY['outbound_total', 'outbound_answered', 'inbound_total', 'inbound_answered',
                              'missed', 'talk_seconds_total', 'talk_calls', 'longest_talk_seconds',
                              'unique_numbers'])
                 WITH ORDINALITY u(k, o) ORDER BY o), '/')
    $body$
  $fn$;
  -- A person's figures (key 'figures' or 'previous').
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.cm_of(j jsonb, who uuid, k text) RETURNS jsonb LANGUAGE sql AS $body$
      SELECT CASE WHEN who IS NULL THEN j->'unassigned'->k ELSE
        (SELECT e->k FROM jsonb_array_elements(j->'people') e WHERE e->>'user_id' = who::text) END
    $body$
  $fn$;
  -- A person's cells as 'd/h=made.connected.inbound.answered.missed.talk ...'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.cm_cells(j jsonb, who uuid) RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce(string_agg(format('%s/%s=%s.%s.%s.%s.%s.%s', c->>1, coalesce(c->>2, '-'),
                                        c->>3, c->>4, c->>5, c->>6, c->>7, c->>8), ' '
                                 ORDER BY (c->>1)::int, (c->>2)::int), '')
        FROM jsonb_array_elements(j->'cells') c
       WHERE (c->>0)::int = coalesce((SELECT o - 1 FROM jsonb_array_elements(j->'people') WITH ORDINALITY p(e, o)
                                       WHERE e->>'user_id' = who::text), -1)
    $body$
  $fn$;
  -- Everyone whose cells do not add up to their figures.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.cm_uneven(j jsonb) RETURNS text LANGUAGE sql AS $body$
      SELECT string_agg(format('%s: %s is not %s', w.p, coalesce(c.f, '-'), w.f), ', ')
        FROM (SELECT o - 1 AS p, array_to_string(ARRAY[e->'figures'->>'made', e->'figures'->>'connected',
                       e->'figures'->>'inbound', e->'figures'->>'answered', e->'figures'->>'missed',
                       e->'figures'->>'talk_seconds'], '/') AS f
                FROM (SELECT e, o FROM jsonb_array_elements(j->'people') WITH ORDINALITY p(e, o)
                      UNION ALL SELECT j->'unassigned', 0 WHERE j->'unassigned' <> 'null'::jsonb) z) w
        LEFT JOIN (SELECT (c->>0)::int AS p, concat_ws('/', sum((c->>3)::int), sum((c->>4)::int),
                          sum((c->>5)::int), sum((c->>6)::int), sum((c->>7)::int), sum((c->>8)::int)) AS f
                     FROM jsonb_array_elements(j->'cells') c GROUP BY 1) c ON c.p = w.p
       WHERE coalesce(c.f, '0/0/0/0/0/0') <> w.f
    $body$
  $fn$;

  INSERT INTO auth.users (id, email) VALUES
    (u_admin,  'cm340-admin@example.invalid'),
    (u_review, 'cm340-review@example.invalid'),
    (u_lead1,  'cm340-lead1@example.invalid'),
    (u_lead2,  'cm340-lead2@example.invalid'),
    (u_m1,     'cm340-m1@example.invalid'),
    (u_m2,     'cm340-m2@example.invalid'),
    (u_solo,   'cm340-solo@example.invalid'),
    (u_dead,   'cm340-dead@example.invalid'),
    (u_guest,  'cm340-guest@example.invalid'),
    (u_other,  'cm340-other@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_admin;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_other;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision separate accounts';
  END IF;
  UPDATE profiles SET full_name = 'cm Admin' WHERE user_id = u_admin;
  UPDATE profiles SET account_id = a_acct, account_role = 'viewer', full_name = 'cm Review' WHERE user_id = u_review;
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader', full_name = 'cm Lead1' WHERE user_id = u_lead1;
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader', full_name = 'cm Lead2' WHERE user_id = u_lead2;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent', full_name = 'cm M1' WHERE user_id = u_m1;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent', full_name = 'CM M2' WHERE user_id = u_m2;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent', full_name = 'cm Solo' WHERE user_id = u_solo;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent', full_name = 'cm Dead' WHERE user_id = u_dead;
  UPDATE profiles SET account_id = a_acct, account_role = 'bank_guest', bank_code = 'ADCB' WHERE user_id = u_guest;
  UPDATE profiles SET may_review_all_calls = true WHERE user_id = u_review;

  INSERT INTO teams (account_id, name, leader_user_id) VALUES (a_acct, 'cm team 1', u_lead1) RETURNING id INTO t1;
  INSERT INTO teams (account_id, name, leader_user_id) VALUES (a_acct, 'CM team 2', u_lead2) RETURNING id INTO t2;
  INSERT INTO team_members (team_id, user_id, account_id) VALUES
    (t1, u_m1, a_acct), (t2, u_m2, a_acct),
    -- a leader who is a member of the other team
    (t2, u_lead1, a_acct);
  INSERT INTO pbx_connections (account_id, label, edition, base_url)
  VALUES (a_acct, 'CM PBX', 'cloud', 'https://cm340.example.invalid') RETURNING id INTO conn;
  INSERT INTO pbx_extensions (connection_id, extension, account_id, user_id) VALUES
    (conn, '301', a_acct, u_m1), (conn, '302', a_acct, u_m2), (conn, '303', a_acct, u_solo),
    (conn, '304', a_acct, u_admin);                           -- an extension and no call
  UPDATE profiles SET deactivated_at = now() WHERE user_id = u_dead;

  INSERT INTO calls (account_id, connection_id, pbx_call_id, direction, user_id, status,
                     started_at, answered_at, ended_at, talk_seconds, ring_seconds, remote_number) VALUES
    -- m1: spoken 10:50 to 11:20
    (a_acct, conn, 'cm-1', 'outbound', u_m1, 'answered', '2025-03-03 06:49:50+00', '2025-03-03 06:50+00',
     '2025-03-03 07:20+00', 1800, 10, '971500340001'),
    -- carries talk and ended no_answer: connected, no talk (13:00)
    (a_acct, conn, 'cm-2', 'outbound', u_m1, 'no_answer', '2025-03-03 09:00+00', NULL, NULL, 15, 10, '971500340001'),
    (a_acct, conn, 'cm-3', 'inbound', u_m1, 'no_answer', '2025-03-03 10:00+00', NULL, NULL, 0, 30, '971500340002'),
    -- 23:55 on the last day, 15 minutes: 10 of them after the range
    (a_acct, conn, 'cm-4', 'inbound', u_m1, 'answered', '2025-03-04 19:55+00', '2025-03-04 19:55+00',
     '2025-03-04 20:10+00', 900, 0, '971500340003'),
    (a_acct, conn, 'cm-5', 'internal', u_m1, 'answered', '2025-03-03 08:00+00', '2025-03-03 08:00+00', NULL, 500, 0, NULL),
    -- in progress, never answered: incoming only
    (a_acct, conn, 'cm-6', 'inbound', u_m1, 'in_progress', '2025-03-03 11:30+00', NULL, NULL, 90, 5, NULL),
    -- answered a minute before the range starts
    (a_acct, conn, 'cm-7', 'inbound', u_m1, 'answered', '2025-03-02 20:00+00', '2025-03-02 19:59+00', NULL, 120, 0, '971500340004'),
    -- no answered_at: the end less the talk, 12:50 to 13:10
    (a_acct, conn, 'cm-8', 'inbound', u_m1, 'answered', '2025-03-03 08:49+00', NULL, '2025-03-03 09:10+00', 1200, 60, '971500340005'),
    -- nor an end: the start plus the ring, 14:59 to 15:01
    (a_acct, conn, 'cm-9', 'inbound', u_m1, 'answered', '2025-03-03 10:58+00', NULL, NULL, 120, 60, '971500340006'),
    (a_acct, conn, 'cm-p1', 'outbound', u_m1, 'answered', '2025-03-01 06:00+00', '2025-03-01 06:00:05+00', NULL, 50, 5, '971500340001'),
    -- m2, fractions of a second: 10:59:59.6 for 61 s
    (a_acct, conn, 'cm-10', 'inbound', u_m2, 'answered', '2025-03-04 06:59:50.25+00', '2025-03-04 06:59:59.6+00', NULL, 61, 9, '971500340007'),
    (a_acct, conn, 'cm-11', 'outbound', u_m2, 'failed', '2025-03-04 08:00+00', NULL, NULL, NULL, NULL, '971500340008'),
    (a_acct, conn, 'cm-12', 'outbound', u_solo, 'answered', '2025-03-04 05:00+00', '2025-03-04 05:00+00', NULL, 30, 1, '971500340009'),
    (a_acct, conn, 'cm-13', 'outbound', u_dead, 'answered', '2025-03-04 05:00+00', '2025-03-04 05:00+00', NULL, 40, 1, '971500340010'),
    (a_acct, conn, 'cm-14', 'outbound', u_lead1, 'answered', '2025-03-04 05:00+00', '2025-03-04 05:00+00', NULL, 60, 1, '971500340011'),
    -- lead2 only in the previous period
    (a_acct, conn, 'cm-p2', 'inbound', u_lead2, 'busy', '2025-03-01 05:00+00', NULL, NULL, 0, 1, '971500340012'),
    -- nobody
    (a_acct, conn, 'cm-15', 'inbound', NULL, 'abandoned', '2025-03-03 06:00+00', NULL, NULL, 0, 40, '971500340013'),
    (a_acct, conn, 'cm-p3', 'inbound', NULL, 'voicemail', '2025-03-02 19:59:59+00', NULL, NULL, 0, 15, '971500340014'),
    -- on the period's end, and before the previous one: left out
    (a_acct, conn, 'cm-16', 'inbound', u_m1, 'answered', '2025-03-04 20:00+00', '2025-03-04 20:00+00', NULL, 90, 1, '971500340015'),
    (a_acct, conn, 'cm-p4', 'inbound', u_m1, 'answered', '2025-02-28 19:59:59+00', '2025-02-28 20:00+00', NULL, 70, 1, '971500340016'),
    -- the clocks in New York: 2025-03-09 01:30 for an hour, 2025-11-02 01:30 (EDT) for 90 minutes
    (a_acct, conn, 'cm-d1', 'outbound', u_solo, 'answered', '2025-03-09 06:30+00', '2025-03-09 06:30+00', NULL, 3600, 0, '971500340017'),
    (a_acct, conn, 'cm-d2', 'outbound', u_solo, 'answered', '2025-11-02 05:30+00', '2025-11-02 05:30+00', NULL, 5400, 0, '971500340018');
  -- Another workspace, one of its calls filed under a person of this one.
  INSERT INTO calls (account_id, pbx_call_id, direction, user_id, status, started_at, answered_at, talk_seconds, remote_number) VALUES
    (b_acct, 'cm-b1', 'outbound', u_other, 'answered', '2025-03-03 06:00+00', '2025-03-03 06:00+00', 700, '971500340020'),
    (b_acct, 'cm-b2', 'outbound', u_m1, 'answered', '2025-03-03 06:00+00', '2025-03-03 06:00+00', 700, '971500340021');

  -- ---------- whose calls, and the same figures as pbx_call_stats ----------
  FOR who IN SELECT * FROM (VALUES
    ('admin', u_admin, 'workspace',
     'cm Admin:304::f cm Dead:::t cm Lead1::CM team 2:f cm Lead2:::f cm M1:301:cm team 1:f CM M2:302:CM team 2:f cm Solo:303::f',
     'cm team 1:cm Lead1 CM team 2:cm Lead2'),
    ('reviewer', u_review, 'workspace',
     'cm Admin:304::f cm Dead:::t cm Lead1::CM team 2:f cm Lead2:::f cm M1:301:cm team 1:f CM M2:302:CM team 2:f cm Solo:303::f',
     'cm team 1:cm Lead1 CM team 2:cm Lead2'),
    -- their own row and their people's; a team they do not lead is not named
    ('leader', u_lead1, 'team', 'cm Lead1:::f cm M1:301:cm team 1:f', 'cm team 1:cm Lead1'),
    ('agent', u_m1, 'self', 'cm M1:301::f', ''),
    ('agent without a team', u_solo, 'self', 'cm Solo:303::f', '')
  ) v(k, u, scope, people, teams) LOOP
    s := pg_temp.px_try('authenticated', who.u, format(q_stats, p_from, p_to, 'Asia/Dubai', v_from, p_from))::jsonb;
    FOREACH bucket IN ARRAY ARRAY['hour', 'day'] LOOP
      r := pg_temp.px_try('authenticated', who.u, format(q, p_from, p_to, 'Asia/Dubai', bucket, v_from, p_from));
      n := n + 1;
      IF r LIKE 'ERROR%' OR r = 'ok' THEN
        failed := array_append(failed, format('%s %s: %s', who.k, bucket, left(r, 300)));
        CONTINUE;
      END IF;
      j := r::jsonb;
      n := n + 5;
      SELECT string_agg(format('%s:%s:%s:%s', e->>'name', e->>'extension', t->>'name', left(e->>'left', 1)), ' ' ORDER BY o)
        INTO x
        FROM jsonb_array_elements(j->'people') WITH ORDINALITY p(e, o)
        LEFT JOIN jsonb_array_elements(j->'teams') t ON t->>'id' = e->>'team_id';
      IF j->>'scope' IS DISTINCT FROM who.scope OR x IS DISTINCT FROM who.people THEN
        failed := array_append(failed, format('%s %s people: %s %s', who.k, bucket, j->>'scope', x));
      END IF;
      -- every team_id given is one of the teams given
      IF EXISTS (SELECT 1 FROM jsonb_array_elements(j->'people') e
                  WHERE e->>'team_id' IS NOT NULL
                    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(j->'teams') t WHERE t->>'id' = e->>'team_id'))
         OR (SELECT coalesce(string_agg(format('%s:%s', t->>'name', t->>'leader_name'), ' ' ORDER BY o), '')
               FROM jsonb_array_elements(j->'teams') WITH ORDINALITY y(t, o)) IS DISTINCT FROM who.teams THEN
        failed := array_append(failed, format('%s %s teams: %s', who.k, bucket, j->>'teams'));
      END IF;
      IF (j->'unassigned' = 'null'::jsonb) IS DISTINCT FROM (who.scope <> 'workspace')
         OR EXISTS (SELECT 1 FROM jsonb_array_elements(j->'cells') c WHERE (c->>0)::int = -1) IS DISTINCT FROM (who.scope = 'workspace') THEN
        failed := array_append(failed, format('%s %s unassigned: %s', who.k, bucket, j->>'unassigned'));
      END IF;
      x := pg_temp.cm_uneven(j);
      IF x IS NOT NULL THEN
        failed := array_append(failed, format('%s %s: cells do not add up: %s', who.k, bucket, x));
      END IF;
      -- the totals of both periods (numbers are per person, longest is a maximum)
      SELECT string_agg(y.f, ' ' ORDER BY y.k) INTO x FROM (
        SELECT k, concat_ws('/', sum((f->>'made')::int), sum((f->>'connected')::int), sum((f->>'inbound')::int),
                            sum((f->>'answered')::int), sum((f->>'missed')::int), sum((f->>'talk_seconds')::int),
                            sum((f->>'talk_calls')::int), max((f->>'longest_seconds')::int)) AS f
          FROM (SELECT k, e->k AS f FROM unnest(ARRAY['figures', 'previous']) k,
                       (SELECT e FROM jsonb_array_elements(j->'people') e
                        UNION ALL SELECT j->'unassigned' WHERE j->'unassigned' <> 'null'::jsonb) z(e)) f
         GROUP BY k) y;
      IF x IS DISTINCT FROM regexp_replace(pg_temp.cm_stats(s->'summary'), '/\d+$', '') || ' '
                            || regexp_replace(pg_temp.cm_stats(s->'previous'), '/\d+$', '') THEN
        failed := array_append(failed, format('%s %s totals: %s, pbx_call_stats %s %s', who.k, bucket, x,
                                              pg_temp.cm_stats(s->'summary'), pg_temp.cm_stats(s->'previous')));
      END IF;
      -- each person, and nobody's calls
      IF jsonb_typeof(s->'people') = 'array' THEN
        SELECT string_agg(format('%s: %s is not %s', e->>'full_name',
                                 pg_temp.cm_fig(pg_temp.cm_of(j, (e->>'user_id')::uuid, 'figures')), pg_temp.cm_stats(e)), ', ')
          INTO x FROM jsonb_array_elements(s->'people') e
         WHERE pg_temp.cm_fig(pg_temp.cm_of(j, (e->>'user_id')::uuid, 'figures')) IS DISTINCT FROM pg_temp.cm_stats(e);
        n := n + 1;
        IF x IS NOT NULL THEN
          failed := array_append(failed, format('%s %s, each person: %s', who.k, bucket, x));
        END IF;
      END IF;
    END LOOP;
  END LOOP;

  -- ---------- the figures and the cells, by hand ----------
  j := pg_temp.px_try('authenticated', u_admin, format(q, p_from, p_to, 'Asia/Dubai', 'hour', v_from, p_from))::jsonb;
  n := n + 5;
  IF pg_temp.cm_fig(pg_temp.cm_of(j, u_m1, 'figures')) IS DISTINCT FROM '2/2/6/4/1/4140/5/1800/6'
     OR pg_temp.cm_fig(pg_temp.cm_of(j, u_m1, 'previous')) IS DISTINCT FROM '1/1/0/0/0/50/1/50/1'
     OR pg_temp.cm_fig(pg_temp.cm_of(j, u_lead2, 'figures')) IS DISTINCT FROM '0/0/0/0/0/0/0/0/0'
     OR pg_temp.cm_fig(pg_temp.cm_of(j, u_lead2, 'previous')) IS DISTINCT FROM '0/0/1/0/1/0/0/0/1'
     OR pg_temp.cm_fig(pg_temp.cm_of(j, NULL, 'figures')) IS DISTINCT FROM '0/0/1/0/1/0/0/0/1'
     OR pg_temp.cm_fig(pg_temp.cm_of(j, NULL, 'previous')) IS DISTINCT FROM '0/0/1/0/1/0/0/0/1' THEN
    failed := array_append(failed, format('figures: %s', j->>'people'));
  END IF;
  IF (pg_temp.cm_of(j, u_m1, 'figures')->>'first_at')::timestamptz IS DISTINCT FROM '2025-03-02 20:00+00'::timestamptz
     OR (pg_temp.cm_of(j, u_m1, 'figures')->>'last_at')::timestamptz IS DISTINCT FROM '2025-03-04 19:55+00'::timestamptz
     OR pg_temp.cm_of(j, u_lead2, 'figures')->'first_at' IS DISTINCT FROM 'null'::jsonb THEN
    failed := array_append(failed, format('first and last call: %s', pg_temp.cm_of(j, u_m1, 'figures')));
  END IF;
  -- 10:50-11:20 is 600 s of hour 10 and 1200 s of hour 11; 00:00 holds
  -- the talk from before the range and 23 that from after it.
  IF pg_temp.cm_cells(j, u_m1) IS DISTINCT FROM
     '0/0=0.0.1.1.0.120 0/10=1.1.0.0.0.600 0/11=0.0.0.0.0.1200 0/12=0.0.1.1.0.600 0/13=1.1.0.0.0.600 '
     || '0/14=0.0.2.1.1.60 0/15=0.0.1.0.0.60 1/23=0.0.1.1.0.900' THEN
    failed := array_append(failed, ('hour cells: ' || pg_temp.cm_cells(j, u_m1))::text);
  END IF;
  IF pg_temp.cm_cells(j, u_m2) IS DISTINCT FROM '1/10=0.0.1.1.0.0 1/11=0.0.0.0.0.61 1/12=1.0.0.0.0.0'
     OR pg_temp.cm_cells(j, NULL) IS DISTINCT FROM '0/10=0.0.1.0.1.0' THEN
    failed := array_append(failed, ('hour cells: ' || pg_temp.cm_cells(j, u_m2) || ' | ' || pg_temp.cm_cells(j, NULL))::text);
  END IF;
  j := pg_temp.px_try('authenticated', u_admin, format(q, p_from, p_to, 'Asia/Dubai', 'day', v_from, p_from))::jsonb;
  IF pg_temp.cm_cells(j, u_m1) IS DISTINCT FROM '0/-=2.2.5.3.1.3240 1/-=0.0.1.1.0.900' THEN
    failed := array_append(failed, ('day cells: ' || pg_temp.cm_cells(j, u_m1))::text);
  END IF;

  -- ---------- the days that change the clocks ----------
  n := n + 2;
  j := pg_temp.px_try('authenticated', u_solo, format(q, '2025-03-08 05:00+00', '2025-03-10 04:00+00', 'America/New_York',
                                                      'hour', '2025-03-06 05:00+00', '2025-03-08 05:00+00'))::jsonb;
  IF pg_temp.cm_cells(j, u_solo) IS DISTINCT FROM '1/1=1.1.0.0.0.1800 1/3=0.0.0.0.0.1800' THEN
    failed := array_append(failed, ('clocks forward: ' || pg_temp.cm_cells(j, u_solo))::text);
  END IF;
  j := pg_temp.px_try('authenticated', u_solo, format(q, '2025-11-01 04:00+00', '2025-11-03 05:00+00', 'America/New_York',
                                                      'hour', '2025-10-30 04:00+00', '2025-11-01 04:00+00'))::jsonb;
  IF pg_temp.cm_cells(j, u_solo) IS DISTINCT FROM '1/1=1.1.0.0.0.5400' THEN
    failed := array_append(failed, ('clocks back: ' || pg_temp.cm_cells(j, u_solo))::text);
  END IF;

  -- ---------- refused ----------
  FOR who IN SELECT * FROM (VALUES
    ('a bank guest',     'authenticated', u_guest,     '42501', format(q, p_from, p_to, 'Asia/Dubai', 'hour', v_from, p_from)),
    ('no workspace',     'authenticated', u_nobody,    '42501', format(q, p_from, p_to, 'Asia/Dubai', 'hour', v_from, p_from)),
    ('anon',             'anon',          NULL::uuid,  '42501', format(q, p_from, p_to, 'Asia/Dubai', 'hour', v_from, p_from)),
    ('an empty period',  'authenticated', u_admin,     '22023', format(q, p_from, p_from, 'Asia/Dubai', 'hour', v_from, p_from)),
    ('no period',        'authenticated', u_admin,     '22023', format(q, NULL, p_to, 'Asia/Dubai', 'hour', v_from, p_from)),
    ('over 100 days',    'authenticated', u_admin,     '22023', format(q, p_from, '2025-06-12 00:00+00', 'Asia/Dubai', 'hour', v_from, p_from)),
    ('previous overlaps', 'authenticated', u_admin,    '22023', format(q, p_from, p_to, 'Asia/Dubai', 'hour', v_from, p_to)),
    ('previous empty',   'authenticated', u_admin,     '22023', format(q, p_from, p_to, 'Asia/Dubai', 'hour', v_from, v_from)),
    ('previous too long', 'authenticated', u_admin,    '22023', format(q, p_from, p_to, 'Asia/Dubai', 'hour', '2024-11-01 00:00+00', p_from)),
    ('previous half given', 'authenticated', u_admin,  '22023', format(q, p_from, p_to, 'Asia/Dubai', 'hour', v_from, NULL)),
    ('an unknown zone',  'authenticated', u_admin,     '22023', format(q, p_from, p_to, 'Asia/Nowhere', 'hour', v_from, p_from)),
    ('no zone',          'authenticated', u_admin,     '22023', format(q, p_from, p_to, NULL, 'hour', v_from, p_from)),
    ('an unknown bucket', 'authenticated', u_admin,    '22023', format(q, p_from, p_to, 'Asia/Dubai', 'week', v_from, p_from)),
    ('no bucket',        'authenticated', u_admin,     '22023', format(q, p_from, p_to, 'Asia/Dubai', NULL, v_from, p_from))
  ) v(k, as_role, u, code, sql) LOOP
    r := pg_temp.px_try(who.as_role, who.u, who.sql);
    n := n + 1;
    IF r NOT LIKE 'ERROR ' || who.code || ':%' THEN
      failed := array_append(failed, format('%s is not %s: %s', who.k, who.code, left(r, 200)));
    END IF;
  END LOOP;

  -- Undo every fixture; `failed` and `n` survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZT340', MESSAGE = 'verify-call-matrix rollback';
  EXCEPTION WHEN SQLSTATE 'ZT340' THEN
    NULL;
  END;

  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'call matrix verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'call matrix verification passed (% checks)', n;
END
$verify$;
