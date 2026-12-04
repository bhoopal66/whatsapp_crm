-- Behavioural regression suite for the first and last calls per person
-- and day (migration 397, pbx_call_work_times).
--
-- Whose rows: an owner, an admin and a call reviewer the workspace, a
-- team leader themselves and the people of the teams they lead, an agent
-- themselves; a bank guest, a caller with no workspace and anon are
-- refused; another workspace's calls never count. Which calls count for
-- whom: placed (outbound, internal) whatever the status, taken (inbound
-- answered, or in progress with answered_at), the colleague on an
-- answered internal call, every id in meta.answered_user_ids (anything
-- else in it skipped, a non-array ignored), each person once; a call
-- that only rang somebody does not count for them, a call with no person
-- for nobody. Days are local (p_tz) days of the start, inside
-- [p_from, p_to); first_at/last_at are starts, last_end the latest
-- end, a call still going counting as its start. Bad periods and zones
-- are 22023. The JSON is {scope, days}, 7 entries a day, by user and day.
--
-- The period is 2025-03-03 and 04 in Asia/Dubai (UTC+4). Times in the
-- comments are UTC. The single-call checks ask for the one second a call
-- started in, so every call of the workspace starts at its own second.
--
-- ONE statement on purpose (see verify-pbx-call-stats.sql). Everything
-- is rolled back: the checks run inside a block that ends by raising a
-- sentinel, and the collected results survive it.

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000397001';   -- provisioned as the workspace's owner
  u_review UUID := '00000000-0000-4000-8000-000000397002';   -- a viewer who reviews all calls
  u_lead1  UUID := '00000000-0000-4000-8000-000000397003';   -- leads team 1
  u_lead2  UUID := '00000000-0000-4000-8000-000000397004';   -- leads team 2
  u_m1     UUID := '00000000-0000-4000-8000-000000397005';   -- in team 1
  u_m2     UUID := '00000000-0000-4000-8000-000000397006';   -- in team 2
  u_solo   UUID := '00000000-0000-4000-8000-000000397007';   -- in no team
  u_guest  UUID := '00000000-0000-4000-8000-000000397008';
  u_other  UUID := '00000000-0000-4000-8000-000000397009';   -- owner of another workspace
  u_nobody UUID := '00000000-0000-4000-8000-000000397010';
  u_admin  UUID := '00000000-0000-4000-8000-000000397011';
  a_acct   UUID;
  b_acct   UUID;
  conn     UUID;
  t1       UUID;
  t2       UUID;
  p_from   TEXT := '2025-03-02 20:00+00';
  p_to     TEXT := '2025-03-04 20:00+00';
  q        TEXT := 'SELECT pbx_call_work_times(%L, %L, %L)::text';
  -- Everything of workspace A over the period, by user and day, as
  -- '<last 3 of the uuid>/day/first_at/last_at/last_end/calls/internal'
  -- with the times in UTC.
  w_all    TEXT := '003/2025-03-04/03-04 05:00/03-04 08:30/03-04 08:40/2/0 '
                || '004/2025-03-04/03-04 07:00/03-04 07:00/03-04 07:10/1/0 '
                || '005/2025-03-03/03-03 05:00/03-03 08:00/03-03 09:00/5/1 '
                || '005/2025-03-04/03-03 21:30/03-04 06:00/03-04 06:20/2/1 '
                || '006/2025-03-04/03-04 06:00/03-04 11:00/03-04 11:00/3/1 '
                || '007/2025-03-04/03-04 07:00/03-04 07:00/03-04 07:10/1/0';
  who      RECORD;
  r        TEXT;
  j        JSONB;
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
  -- The days, in their order, as 'uuu/day/first/last/end/calls/internal'
  -- (uuu the last three digits of the person's uuid, times in UTC).
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.cw_days(j jsonb) RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce(string_agg(format('%s/%s/%s/%s/%s/%s/%s', right(e->>0, 3), e->>1,
                 to_char((e->>2)::timestamptz AT TIME ZONE 'UTC', 'MM-DD HH24:MI'),
                 to_char((e->>3)::timestamptz AT TIME ZONE 'UTC', 'MM-DD HH24:MI'),
                 to_char((e->>4)::timestamptz AT TIME ZONE 'UTC', 'MM-DD HH24:MI'),
                 e->>5, e->>6), ' ' ORDER BY o), '')
        FROM jsonb_array_elements(j->'days') WITH ORDINALITY d(e, o)
    $body$
  $fn$;
  -- One person's day from cw_days, or NULL.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.cw_day(j jsonb, who uuid, day text) RETURNS text LANGUAGE sql AS $body$
      SELECT NULLIF(pg_temp.cw_days(jsonb_build_object('days', coalesce(jsonb_agg(e), '[]'))), '')
        FROM jsonb_array_elements(j->'days') e
       WHERE e->>0 = who::text AND e->>1 = day
    $body$
  $fn$;
  -- Who a one-call answer counts the call for: 'uuu:calls:internal ...'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.cw_who(j jsonb) RETURNS text LANGUAGE sql AS $body$
      SELECT coalesce(string_agg(format('%s:%s:%s', right(e->>0, 3), e->>5, e->>6), ' ' ORDER BY o), '')
        FROM jsonb_array_elements(j->'days') WITH ORDINALITY d(e, o)
    $body$
  $fn$;

  INSERT INTO auth.users (id, email) VALUES
    (u_owner,  'cwt397-owner@example.invalid'),
    (u_review, 'cwt397-review@example.invalid'),
    (u_lead1,  'cwt397-lead1@example.invalid'),
    (u_lead2,  'cwt397-lead2@example.invalid'),
    (u_m1,     'cwt397-m1@example.invalid'),
    (u_m2,     'cwt397-m2@example.invalid'),
    (u_solo,   'cwt397-solo@example.invalid'),
    (u_guest,  'cwt397-guest@example.invalid'),
    (u_other,  'cwt397-other@example.invalid'),
    (u_admin,  'cwt397-admin@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_other;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision separate accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'admin', full_name = 'cwt Admin' WHERE user_id = u_admin;
  UPDATE profiles SET account_id = a_acct, account_role = 'viewer', full_name = 'cwt Review' WHERE user_id = u_review;
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader', full_name = 'cwt Lead1' WHERE user_id = u_lead1;
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader', full_name = 'cwt Lead2' WHERE user_id = u_lead2;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent', full_name = 'cwt M1' WHERE user_id = u_m1;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent', full_name = 'cwt M2' WHERE user_id = u_m2;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent', full_name = 'cwt Solo' WHERE user_id = u_solo;
  UPDATE profiles SET account_id = a_acct, account_role = 'bank_guest', bank_code = 'ADCB' WHERE user_id = u_guest;
  UPDATE profiles SET may_review_all_calls = true WHERE user_id = u_review;

  INSERT INTO teams (account_id, name, leader_user_id) VALUES (a_acct, 'cwt team 1', u_lead1) RETURNING id INTO t1;
  INSERT INTO teams (account_id, name, leader_user_id) VALUES (a_acct, 'cwt team 2', u_lead2) RETURNING id INTO t2;
  INSERT INTO team_members (team_id, user_id, account_id) VALUES (t1, u_m1, a_acct), (t2, u_m2, a_acct);
  INSERT INTO pbx_connections (account_id, label, edition, base_url)
  VALUES (a_acct, 'CWT PBX', 'cloud', 'https://cwt397.example.invalid') RETURNING id INTO conn;
  INSERT INTO pbx_extensions (connection_id, extension, account_id, user_id) VALUES
    (conn, '401', a_acct, u_m1), (conn, '402', a_acct, u_m2), (conn, '403', a_acct, u_solo);

  -- Every call of workspace A starts at a second of its own (see above).
  INSERT INTO calls (account_id, connection_id, pbx_call_id, direction, user_id, peer_user_id, status,
                     started_at, answered_at, ended_at, meta) VALUES
    -- m1, Dubai 2025-03-03
    (a_acct, conn, 'cw-1', 'outbound', u_m1, NULL, 'no_answer',
     '2025-03-03 05:00+00', NULL, '2025-03-03 05:01+00', '{}'),
    -- rang only: earlier than every call that counts
    (a_acct, conn, 'cw-2', 'inbound', u_m1, NULL, 'no_answer',
     '2025-03-03 04:00+00', NULL, '2025-03-03 04:01+00', '{}'),
    -- ends after the last call of the day starts
    (a_acct, conn, 'cw-3', 'inbound', u_m1, NULL, 'answered',
     '2025-03-03 06:00+00', '2025-03-03 06:00:05+00', '2025-03-03 09:00+00', '{}'),
    (a_acct, conn, 'cw-4', 'outbound', u_m1, NULL, 'answered',
     '2025-03-03 08:00+00', '2025-03-03 08:00:05+00', '2025-03-03 08:10+00', '{}'),
    (a_acct, conn, 'cw-5', 'inbound', u_m1, NULL, 'in_progress',
     '2025-03-03 07:00+00', '2025-03-03 07:00:05+00', NULL, '{}'),
    -- still ringing
    (a_acct, conn, 'cw-6', 'inbound', u_m1, NULL, 'in_progress',
     '2025-03-03 03:00+00', NULL, NULL, '{}'),
    -- m1 calls m2, nobody picks up
    (a_acct, conn, 'cw-7', 'internal', u_m1, u_m2, 'no_answer',
     '2025-03-03 07:30+00', NULL, '2025-03-03 07:31+00', '{}'),
    -- m2 calls m1, answered (Dubai 2025-03-04)
    (a_acct, conn, 'cw-8', 'internal', u_m2, u_m1, 'answered',
     '2025-03-04 06:00+00', '2025-03-04 06:00:05+00', '2025-03-04 06:20+00', '{}'),
    -- lead2's call, solo answered a leg; the rest of the list is not ids
    (a_acct, conn, 'cw-9', 'inbound', u_lead2, NULL, 'answered',
     '2025-03-04 07:00+00', '2025-03-04 07:00:05+00', '2025-03-04 07:10+00',
     jsonb_build_object('answered_user_ids',
       jsonb_build_array(u_solo, 'not-a-uuid', 42, NULL, jsonb_build_object('id', u_m2), u_lead2))),
    -- lead1 listed twice besides being the call's person
    (a_acct, conn, 'cw-10', 'outbound', u_lead1, NULL, 'answered',
     '2025-03-04 08:30+00', '2025-03-04 08:30:05+00', '2025-03-04 08:40+00',
     jsonb_build_object('answered_user_ids', jsonb_build_array(u_lead1, upper(u_lead1::text)))),
    -- the list is not an array: a bare id, then an object
    (a_acct, conn, 'cw-11', 'inbound', u_lead1, NULL, 'no_answer',
     '2025-03-03 12:00+00', NULL, '2025-03-03 12:01+00',
     jsonb_build_object('answered_user_ids', u_m2)),
    (a_acct, conn, 'cw-12', 'inbound', NULL, NULL, 'answered',
     '2025-03-03 12:30+00', '2025-03-03 12:30:05+00', '2025-03-03 12:35+00',
     jsonb_build_object('answered_user_ids', jsonb_build_object('id', u_m2))),
    -- nobody's
    (a_acct, conn, 'cw-13', 'inbound', NULL, NULL, 'answered',
     '2025-03-03 13:00+00', '2025-03-03 13:00:05+00', '2025-03-03 13:05+00', '{}'),
    -- 21:30 UTC is 01:30 the next day in Dubai
    (a_acct, conn, 'cw-14', 'outbound', u_m1, NULL, 'answered',
     '2025-03-03 21:30+00', '2025-03-03 21:30:05+00', '2025-03-03 21:40+00', '{}'),
    (a_acct, conn, 'cw-15', 'outbound', u_m2, NULL, 'answered',
     '2025-03-04 10:00+00', '2025-03-04 10:00:05+00', '2025-03-04 10:05+00', '{}'),
    -- still going, and the latest start of m2's day
    (a_acct, conn, 'cw-16', 'inbound', u_m2, NULL, 'in_progress',
     '2025-03-04 11:00+00', '2025-03-04 11:00:05+00', NULL, '{}'),
    (a_acct, conn, 'cw-17', 'outbound', u_lead1, NULL, 'busy',
     '2025-03-04 05:00+00', NULL, NULL, '{}'),
    -- a second before the period, and on its end: left out
    (a_acct, conn, 'cw-18', 'outbound', u_m1, NULL, 'answered',
     '2025-03-02 19:59:59+00', '2025-03-02 20:00+00', '2025-03-02 20:05+00', '{}'),
    (a_acct, conn, 'cw-19', 'outbound', u_m1, NULL, 'answered',
     '2025-03-04 20:00+00', '2025-03-04 20:00:05+00', '2025-03-04 20:05+00', '{}');
  -- Another workspace: one call filed under m1, one m2 answered a leg of.
  INSERT INTO calls (account_id, pbx_call_id, direction, user_id, status, started_at, answered_at, ended_at, meta) VALUES
    (b_acct, 'cw-b1', 'outbound', u_other, 'answered', '2025-03-03 06:00+00', '2025-03-03 06:00+00',
     '2025-03-03 06:10+00', '{}'),
    (b_acct, 'cw-b2', 'outbound', u_m1, 'answered', '2025-03-03 03:00+00', '2025-03-03 03:00+00',
     '2025-03-03 03:05+00', '{}'),
    (b_acct, 'cw-b3', 'inbound', u_other, 'answered', '2025-03-03 07:00+00', '2025-03-03 07:00+00',
     '2025-03-03 07:05+00', jsonb_build_object('answered_user_ids', jsonb_build_array(u_m2)));

  -- ---------- whose rows ----------
  FOR who IN SELECT * FROM (VALUES
    ('owner',    u_owner,  'workspace', w_all),
    ('admin',    u_admin,  'workspace', w_all),
    ('reviewer', u_review, 'workspace', w_all),
    -- themselves and team 1's member; not team 2's, not someone in no team
    ('leader 1', u_lead1,  'team',
     '003/2025-03-04/03-04 05:00/03-04 08:30/03-04 08:40/2/0 '
     || '005/2025-03-03/03-03 05:00/03-03 08:00/03-03 09:00/5/1 '
     || '005/2025-03-04/03-03 21:30/03-04 06:00/03-04 06:20/2/1'),
    ('leader 2', u_lead2,  'team',
     '004/2025-03-04/03-04 07:00/03-04 07:00/03-04 07:10/1/0 '
     || '006/2025-03-04/03-04 06:00/03-04 11:00/03-04 11:00/3/1'),
    ('agent',    u_m1,     'self',
     '005/2025-03-03/03-03 05:00/03-03 08:00/03-03 09:00/5/1 '
     || '005/2025-03-04/03-03 21:30/03-04 06:00/03-04 06:20/2/1'),
    ('agent without a team', u_solo, 'self', '007/2025-03-04/03-04 07:00/03-04 07:00/03-04 07:10/1/0'),
    -- the other workspace's owner: its own calls only, m1 and m2 included
    ('another workspace', u_other, 'workspace',
     '005/2025-03-03/03-03 03:00/03-03 03:00/03-03 03:05/1/0 '
     || '006/2025-03-03/03-03 07:00/03-03 07:00/03-03 07:05/1/0 '
     || '009/2025-03-03/03-03 06:00/03-03 07:00/03-03 07:05/2/0')
  ) v(k, u, scope, days) LOOP
    r := pg_temp.px_try('authenticated', who.u, format(q, p_from, p_to, 'Asia/Dubai'));
    n := n + 1;
    IF r LIKE 'ERROR%' OR r = 'ok' THEN
      failed := array_append(failed, format('%s: %s', who.k, left(r, 300)));
      CONTINUE;
    END IF;
    j := r::jsonb;
    IF j->>'scope' IS DISTINCT FROM who.scope THEN
      failed := array_append(failed, format('%s scope: %s', who.k, j->>'scope'));
    END IF;
    x := pg_temp.cw_days(j);
    IF x IS DISTINCT FROM who.days THEN
      failed := array_append(failed, format('%s days: %s', who.k, x));
    END IF;
  END LOOP;

  -- ---------- whom one call counts for (the second it started in) ----------
  FOR who IN SELECT * FROM (VALUES
    ('outbound no_answer counts for its user',                 '2025-03-03 05:00+00', '005:1:0'),
    ('inbound no_answer does not count',                       '2025-03-03 04:00+00', ''),
    ('inbound answered counts',                                '2025-03-03 06:00+00', '005:1:0'),
    ('inbound in_progress with answered_at counts',            '2025-03-03 07:00+00', '005:1:0'),
    ('inbound in_progress without answered_at does not count', '2025-03-03 03:00+00', ''),
    ('internal unanswered counts for user_id, not the peer',   '2025-03-03 07:30+00', '005:1:1'),
    ('internal answered counts for both',                      '2025-03-04 06:00+00', '005:1:1 006:1:1'),
    ('answered_user_ids count, other entries skipped, user_id once', '2025-03-04 07:00+00', '004:1:0 007:1:0'),
    ('user_id also in answered_user_ids counts once',          '2025-03-04 08:30+00', '003:1:0'),
    ('a bare id as answered_user_ids is ignored',              '2025-03-03 12:00+00', ''),
    ('an object as answered_user_ids is ignored',              '2025-03-03 12:30+00', ''),
    ('a call with no person counts for nobody',                '2025-03-03 13:00+00', ''),
    ('outbound busy counts for its user',                      '2025-03-04 05:00+00', '003:1:0')
  ) v(k, t0, counts) LOOP
    r := pg_temp.px_try('authenticated', u_admin,
           format(q, who.t0, (who.t0::timestamptz + interval '1 second')::text, 'Asia/Dubai'));
    n := n + 1;
    IF r LIKE 'ERROR%' OR r = 'ok' THEN
      failed := array_append(failed, format('%s: %s', who.k, left(r, 300)));
    ELSIF pg_temp.cw_who(r::jsonb) IS DISTINCT FROM who.counts THEN
      failed := array_append(failed, format('%s: %s', who.k, pg_temp.cw_who(r::jsonb)));
    END IF;
  END LOOP;

  -- ---------- days, bounds, values (the admin's whole period) ----------
  j := pg_temp.px_try('authenticated', u_admin, format(q, p_from, p_to, 'Asia/Dubai'))::jsonb;
  n := n + 8;
  x := pg_temp.cw_days(pg_temp.px_try('authenticated', u_admin,
         format(q, '2025-03-03 21:30+00', '2025-03-03 21:30:01+00', 'Asia/Dubai'))::jsonb);
  IF x IS DISTINCT FROM '005/2025-03-04/03-03 21:30/03-03 21:30/03-03 21:40/1/0' THEN
    failed := array_append(failed, ('21:30 UTC is the next Dubai day: ' || x)::text);
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(j->'days') e WHERE e->>1 < '2025-03-03') THEN
    failed := array_append(failed, ('a call before p_from counted: ' || pg_temp.cw_days(j))::text);
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(j->'days') e WHERE e->>1 > '2025-03-04') THEN
    failed := array_append(failed, ('a call at p_to counted: ' || pg_temp.cw_days(j))::text);
  END IF;
  -- m1's first day: cw-1 05:00 to cw-4 08:00, cw-3 (06:00) ended at 09:00
  x := pg_temp.cw_day(j, u_m1, '2025-03-03');
  IF x IS DISTINCT FROM '005/2025-03-03/03-03 05:00/03-03 08:00/03-03 09:00/5/1' THEN
    failed := array_append(failed, ('first_at, last_at, an earlier call ending last, internal: ' || coalesce(x, 'no row'))::text);
  END IF;
  -- m2's day: cw-16 is still going, its start (11:00) is the last end
  x := pg_temp.cw_day(j, u_m2, '2025-03-04');
  IF x IS DISTINCT FROM '006/2025-03-04/03-04 06:00/03-04 11:00/03-04 11:00/3/1' THEN
    failed := array_append(failed, ('a call still going ends at its start: ' || coalesce(x, 'no row'))::text);
  END IF;
  -- cw-7 rang m2 and cw-11 named m2 outside a list: no day for m2 on the 3rd
  IF pg_temp.cw_day(j, u_m2, '2025-03-03') IS NOT NULL OR pg_temp.cw_day(j, u_lead1, '2025-03-03') IS NOT NULL THEN
    failed := array_append(failed, ('a call that only rang counted: ' || pg_temp.cw_days(j))::text);
  END IF;

  -- ---------- shape ----------
  IF (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(j) k) IS DISTINCT FROM ARRAY['days', 'scope']
     OR jsonb_typeof(j->'days') IS DISTINCT FROM 'array' THEN
    failed := array_append(failed, ('keys: ' || j::text)::text);
  END IF;
  IF jsonb_array_length(j->'days') <> 6
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(j->'days') e
                 WHERE jsonb_typeof(e) <> 'array' OR jsonb_array_length(e) <> 7
                    OR jsonb_typeof(e->0) <> 'string' OR jsonb_typeof(e->1) <> 'string'
                    OR jsonb_typeof(e->2) <> 'string' OR jsonb_typeof(e->3) <> 'string'
                    OR jsonb_typeof(e->4) <> 'string' OR jsonb_typeof(e->5) <> 'number'
                    OR jsonb_typeof(e->6) <> 'number'
                    OR e->>1 !~ '^\d{4}-\d{2}-\d{2}$')
     OR EXISTS (SELECT 1 FROM (
                  SELECT o, row_number() OVER (ORDER BY (e->>0)::uuid, e->>1) AS want
                    FROM jsonb_array_elements(j->'days') WITH ORDINALITY d(e, o)) z
                 WHERE z.o <> z.want) THEN
    failed := array_append(failed, ('each day is 7 entries, by user then day: ' || (j->'days')::text)::text);
  END IF;
  n := n + 3;
  r := pg_temp.px_try('authenticated', u_admin, format(q, '2025-03-10 00:00+00', '2025-03-11 00:00+00', 'Asia/Dubai'));
  IF r IS DISTINCT FROM '{"days": [], "scope": "workspace"}' THEN
    failed := array_append(failed, ('no calls: ' || r)::text);
  END IF;
  -- exactly 100 days is allowed
  r := pg_temp.px_try('authenticated', u_admin,
         format(q, p_from, (p_from::timestamptz + interval '100 days')::text, 'Asia/Dubai'));
  IF r LIKE 'ERROR%' OR r = 'ok' OR jsonb_typeof(r::jsonb->'days') IS DISTINCT FROM 'array' THEN
    failed := array_append(failed, ('100 days: ' || left(r, 300))::text);
  END IF;
  -- a Dubai midnight is 20:00 UTC: a zone other than Dubai splits m1's days elsewhere
  r := pg_temp.px_try('authenticated', u_m1, format(q, p_from, p_to, 'UTC'));
  IF r LIKE 'ERROR%' OR pg_temp.cw_days(r::jsonb) IS DISTINCT FROM
     '005/2025-03-03/03-03 05:00/03-03 21:30/03-03 21:40/6/1 005/2025-03-04/03-04 06:00/03-04 06:00/03-04 06:20/1/1' THEN
    failed := array_append(failed, ('days follow p_tz: ' || left(r, 300))::text);
  END IF;

  -- ---------- refused ----------
  FOR who IN SELECT * FROM (VALUES
    ('a bank guest',    'authenticated', u_guest,    '42501', format(q, p_from, p_to, 'Asia/Dubai')),
    ('no workspace',    'authenticated', u_nobody,   '42501', format(q, p_from, p_to, 'Asia/Dubai')),
    ('anon',            'anon',          NULL::uuid, '42501', format(q, p_from, p_to, 'Asia/Dubai')),
    ('an empty period', 'authenticated', u_admin,    '22023', format(q, p_from, p_from, 'Asia/Dubai')),
    ('a reversed period', 'authenticated', u_admin,  '22023', format(q, p_to, p_from, 'Asia/Dubai')),
    ('no start',        'authenticated', u_admin,    '22023', format(q, NULL, p_to, 'Asia/Dubai')),
    ('no end',          'authenticated', u_admin,    '22023', format(q, p_from, NULL, 'Asia/Dubai')),
    ('over 100 days',   'authenticated', u_admin,    '22023',
     format(q, p_from, (p_from::timestamptz + interval '100 days 1 second')::text, 'Asia/Dubai')),
    ('an unknown zone', 'authenticated', u_admin,    '22023', format(q, p_from, p_to, 'Asia/Nowhere')),
    ('no zone',         'authenticated', u_admin,    '22023', format(q, p_from, p_to, NULL))
  ) v(k, as_role, u, code, sql) LOOP
    r := pg_temp.px_try(who.as_role, who.u, who.sql);
    n := n + 1;
    IF r NOT LIKE 'ERROR ' || who.code || ':%' THEN
      failed := array_append(failed, format('%s is not %s: %s', who.k, who.code, left(r, 200)));
    END IF;
  END LOOP;

  -- Undo every fixture; `failed` and `n` survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZT397', MESSAGE = 'verify-call-work-times rollback';
  EXCEPTION WHEN SQLSTATE 'ZT397' THEN
    NULL;
  END;

  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'call work times verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'call work times verification passed (% checks)', n;
END
$verify$;
