-- Behavioural regression suite for the call quality report
-- (migration 459).
--
-- Owners and admins of the ACTIVE account only (an agent or team leader
-- gets NOT_ALLOWED, anon cannot call it). Per person credited on the
-- call (calls.user_id), calls started in [from, to): transcribed
-- (a done transcript), analysed, scored, the mean score to one decimal,
-- the 1-5 / 6-7 / 8-10 spread, mood and high engagement, and the same
-- score figures for the period of the same length before. Never a
-- viewer, never a call with no person, never another account; totals
-- are over the rows' calls. ONE statement on purpose (the pinned CLI
-- rejects several); fixtures are rolled back through a sentinel. Each
-- read is its own statement after the writes.

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000459001';
  u_admin UUID := '00000000-0000-4000-8000-000000459002';
  u_lead  UUID := '00000000-0000-4000-8000-000000459003';
  u_low   UUID := '00000000-0000-4000-8000-000000459004';
  u_high  UUID := '00000000-0000-4000-8000-000000459005';
  u_view  UUID := '00000000-0000-4000-8000-000000459006';
  u_other UUID := '00000000-0000-4000-8000-000000459007';
  a_acct  UUID;
  b_acct  UUID;
  k       UUID;
  i       INT := 0;
  r       TEXT;
  j       JSONB;
  lo      JSONB;
  hi      JSONB;
  n       INT := 0;
  failed  TEXT[] := '{}';
  v_from  TEXT := (now() - interval '7 days')::text;
  v_to    TEXT := (now() + interval '1 minute')::text;
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.cq_try(p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text;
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
        RETURN coalesce(v, 'null');
      EXCEPTION WHEN OTHERS THEN
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ERROR: ' || SQLERRM || ' [' || SQLSTATE || ']';
      END;
    END $body$
  $fn$;

  -- One call: its recording, a transcript ('done' or 'working') and, if
  -- asked, an analysis with the score, mood and engagement given.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.cq_call(
      p_acct uuid, p_user uuid, p_ref text, p_ago interval,
      p_transcript text, p_analysed boolean,
      p_score int, p_mood text, p_engagement text)
    RETURNS void LANGUAGE plpgsql AS $body$
    DECLARE v_id uuid;
    BEGIN
      INSERT INTO calls (account_id, pbx_call_id, direction, user_id, status, recording_state, started_at)
      VALUES (p_acct, p_ref, 'outbound', p_user, 'answered', 'fetched', now() - p_ago)
      RETURNING id INTO v_id;
      IF p_transcript IS NULL THEN RETURN; END IF;
      INSERT INTO call_recordings (call_id, account_id, storage_path, announcement_played)
      VALUES (v_id, p_acct, 'account-' || p_acct || '/cq459/' || v_id || '.mp3', true);
      INSERT INTO call_transcripts (call_id, account_id, status, body)
      VALUES (v_id, p_acct, p_transcript,
              CASE WHEN p_transcript = 'done' THEN 'cq459 words' END);
      IF p_analysed THEN
        INSERT INTO call_analyses (call_id, account_id, insights, coaching, agent_score, locale)
        VALUES (v_id, p_acct,
                jsonb_build_object(
                  'sentiment', jsonb_build_object('overall', p_mood, 'summary', ''),
                  'engagement', jsonb_build_object('level', p_engagement, 'summary', '')),
                CASE WHEN p_score IS NULL THEN NULL
                     ELSE jsonb_build_object('score', p_score, 'strengths', '[]'::jsonb, 'improvements', '[]'::jsonb) END,
                p_score, 'en');
      END IF;
    END $body$
  $fn$;

  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'cq459-owner@example.invalid'),
    (u_admin, 'cq459-admin@example.invalid'),
    (u_lead,  'cq459-lead@example.invalid'),
    (u_low,   'cq459-low@example.invalid'),
    (u_high,  'cq459-high@example.invalid'),
    (u_view,  'cq459-viewer@example.invalid'),
    (u_other, 'cq459-other@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_other;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision separate accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'admin'       WHERE user_id = u_admin;
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id = u_lead;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent', full_name = 'cq459 low'  WHERE user_id = u_low;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent', full_name = 'cq459 high' WHERE user_id = u_high;
  UPDATE profiles SET account_id = a_acct, account_role = 'viewer'      WHERE user_id = u_view;

  -- The low scorer, this period: 4, 5 and 3; a voicemail analysed with
  -- no score; a done transcript never analysed; a transcript still
  -- working (not transcribed). Exactly at `from` + 1 minute counts.
  PERFORM pg_temp.cq_call(a_acct, u_low, 'cq459-1', interval '1 day', 'done', true, 4, 'negative', 'low');
  PERFORM pg_temp.cq_call(a_acct, u_low, 'cq459-2', interval '2 days', 'done', true, 5, 'neutral', 'medium');
  PERFORM pg_temp.cq_call(a_acct, u_low, 'cq459-3', interval '7 days' - interval '1 minute', 'done', true, 3, 'negative', 'low');
  PERFORM pg_temp.cq_call(a_acct, u_low, 'cq459-4', interval '3 days', 'done', true, NULL, 'neutral', 'low');
  PERFORM pg_temp.cq_call(a_acct, u_low, 'cq459-5', interval '3 days', 'done', false, NULL, NULL, NULL);
  PERFORM pg_temp.cq_call(a_acct, u_low, 'cq459-6', interval '3 days', 'working', false, NULL, NULL, NULL);
  -- The high scorer: 9 and 8 now; 6 in the period before; 1 before that.
  PERFORM pg_temp.cq_call(a_acct, u_high, 'cq459-7', interval '1 day', 'done', true, 9, 'positive', 'high');
  PERFORM pg_temp.cq_call(a_acct, u_high, 'cq459-8', interval '2 days', 'done', true, 8, 'mixed', 'high');
  PERFORM pg_temp.cq_call(a_acct, u_high, 'cq459-9', interval '10 days', 'done', true, 6, 'positive', 'medium');
  PERFORM pg_temp.cq_call(a_acct, u_high, 'cq459-10', interval '20 days', 'done', true, 1, 'negative', 'low');
  -- Left out: a viewer's call, a call with no person, another account's.
  PERFORM pg_temp.cq_call(a_acct, u_view, 'cq459-11', interval '1 day', 'done', true, 2, 'negative', 'low');
  PERFORM pg_temp.cq_call(a_acct, NULL, 'cq459-12', interval '1 day', 'done', true, 2, 'negative', 'low');
  PERFORM pg_temp.cq_call(b_acct, u_other, 'cq459-13', interval '1 day', 'done', true, 1, 'negative', 'low');

  -- Who may open it.
  FOREACH k IN ARRAY ARRAY[u_lead, u_low, u_view] LOOP
    n := n + 1;
    IF pg_temp.cq_try(k, format('SELECT call_quality_report(%L, %L)::text', v_from, v_to))
         NOT LIKE '%[42501]' THEN
      failed := array_append(failed, 'a team leader, agent or viewer opened the call quality report (' || k || ')');
    END IF;
  END LOOP;
  n := n + 1;
  IF has_function_privilege('anon', 'public.call_quality_report(timestamptz, timestamptz, text)', 'EXECUTE') THEN
    failed := array_append(failed, 'anon can run the call quality report');
  END IF;
  r := pg_temp.cq_try(u_admin, format('SELECT call_quality_report(%L, %L)::text', v_to, v_from));
  n := n + 1;
  IF r NOT LIKE '%[22023]' THEN failed := array_append(failed, 'a reversed range was not BAD_RANGE: ' || r); END IF;

  r := pg_temp.cq_try(u_admin, format('SELECT call_quality_report(%L, %L, %L)::text', v_from, v_to, 'Asia/Dubai'));
  n := n + 1;
  IF r LIKE 'ERROR:%' THEN
    failed := array_append(failed, 'the admin could not run the call quality report: ' || r);
  ELSE
    j := r::jsonb;
    n := n + 1;
    IF (SELECT array_agg(x->>'user_id' ORDER BY o) FROM jsonb_array_elements(j->'rows') WITH ORDINALITY t(x, o))
         IS DISTINCT FROM ARRAY[u_low::text, u_high::text] THEN
      failed := array_append(failed, 'rows are not the low then the high scorer only (no viewer, no other account): ' || (j->'rows')::text);
    END IF;
    lo := j->'rows'->0;
    hi := j->'rows'->1;
    n := n + 1;
    IF (lo->>'transcribed')::int <> 5 OR (lo->>'analysed')::int <> 4 OR (lo->>'scored')::int <> 3
       OR lo->>'avg_score' IS DISTINCT FROM '4.0'
       OR (lo->>'low')::int <> 3 OR (lo->>'mid')::int <> 0 OR (lo->>'high')::int <> 0
       OR (lo->>'negative')::int <> 2 OR (lo->>'neutral')::int <> 2 OR (lo->>'engaged')::int <> 0
       OR (lo->>'prev_scored')::int <> 0 OR lo->>'prev_avg_score' IS NOT NULL THEN
      failed := array_append(failed, 'the low scorer is not 5 transcribed / 4 analysed / 3 scored / 4.0: ' || lo::text);
    END IF;
    n := n + 1;
    IF (hi->>'scored')::int <> 2 OR hi->>'avg_score' IS DISTINCT FROM '8.5'
       OR (hi->>'high')::int <> 2 OR (hi->>'engaged')::int <> 2
       OR (hi->>'positive')::int <> 1 OR (hi->>'mixed')::int <> 1
       OR (hi->>'prev_scored')::int <> 1 OR hi->>'prev_avg_score' IS DISTINCT FROM '6.0' THEN
      failed := array_append(failed, 'the high scorer is not 8.5 now, 6.0 before (the call 20 days ago in neither): ' || hi::text);
    END IF;
    n := n + 1;
    IF (j->'totals'->>'analysed')::int <> 6 OR (j->'totals'->>'scored')::int <> 5
       OR j->'totals'->>'avg_score' IS DISTINCT FROM '5.8'
       OR j->'totals'->>'prev_avg_score' IS DISTINCT FROM '6.0' THEN
      failed := array_append(failed, 'totals are not 6 analysed / 5 scored / 5.8 (every scored call): ' || (j->'totals')::text);
    END IF;
  END IF;

  -- Account B's owner sees only B.
  r := pg_temp.cq_try(u_other, format('SELECT call_quality_report(%L, %L)::text', v_from, v_to));
  n := n + 1;
  IF r LIKE 'ERROR:%' OR jsonb_array_length(r::jsonb->'rows') <> 1
     OR r::jsonb->'rows'->0->>'user_id' <> u_other::text THEN
    failed := array_append(failed, 'another account''s owner saw A''s calls: ' || r);
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT459', MESSAGE = 'verify-call-quality rollback';
  EXCEPTION WHEN SQLSTATE 'ZT459' THEN
    NULL;
  END;

  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'call quality verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'call quality verification passed (% checks)', n;
END
$verify$;
