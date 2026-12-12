-- Behavioural regression suite for the agent results report
-- (migration 419).
--
-- Owners and admins of the ACTIVE account only (an agent or team
-- leader gets NOT_ALLOWED). Outcomes are credited to the case's
-- agent_id: approved / declined by closed_at in [from, to), money over
-- the Approved ones, commission per case at the bank's rate (411);
-- submitted counts a case once, at its FIRST move out of the
-- pre-submission stages, and only when that move is in the period.
-- Every live staff member appears (zeros included), plus anyone
-- credited in the period even if deactivated; never a viewer (a
-- credited one included) or a bank guest; totals are the sum of the
-- rows. Messages are the person's own sends in company chats on no
-- personal number; calls their outbound PBX calls. The period is
-- [from, to): a first move or a closed_at exactly at from counts,
-- exactly at to does not. ONE statement
-- on purpose (the pinned CLI rejects several); fixtures are rolled back
-- through a sentinel. Each read is its own statement after the writes.

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000413001';
  u_admin UUID := '00000000-0000-4000-8000-000000413002';
  u_lead  UUID := '00000000-0000-4000-8000-000000413003';
  u_agent UUID := '00000000-0000-4000-8000-000000413004';
  u_idle  UUID := '00000000-0000-4000-8000-000000413005';
  u_guest UUID := '00000000-0000-4000-8000-000000413006';
  u_other UUID := '00000000-0000-4000-8000-000000413007';
  u_gone  UUID := '00000000-0000-4000-8000-000000413008';
  u_demot UUID := '00000000-0000-4000-8000-000000413009';
  u_view  UUID := '00000000-0000-4000-8000-000000413010';
  u_edge  UUID := '00000000-0000-4000-8000-000000413011';
  a_acct  UUID;
  b_acct  UUID;
  c1 UUID; c2 UUID;
  conv_co UUID; conv_pe UUID; conv_pn UUID;
  w_pn UUID;
  k_x UUID; k_y UUID; k_z UUID; k_e1 UUID; k_e2 UUID;
  r       TEXT;
  j       JSONB;
  ag      JSONB;
  n       INT := 0;
  failed  TEXT[] := '{}';
  v_from  TEXT := (now() - interval '7 days')::text;
  v_to    TEXT := (now() + interval '1 minute')::text;
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ar_try(p_uid uuid, p_sql text)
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

  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'ar419-owner@example.invalid'),
    (u_admin, 'ar419-admin@example.invalid'),
    (u_lead,  'ar419-lead@example.invalid'),
    (u_agent, 'ar419-agent@example.invalid'),
    (u_idle,  'ar419-idle@example.invalid'),
    (u_guest, 'ar419-guest@example.invalid'),
    (u_other, 'ar419-other@example.invalid'),
    (u_gone,  'ar419-gone@example.invalid'),
    (u_demot, 'ar419-demoted@example.invalid'),
    (u_view,  'ar419-viewer@example.invalid'),
    (u_edge,  'ar419-edge@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_other;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision separate accounts';
  END IF;

  INSERT INTO case_banks (account_id, code, name)
  VALUES (a_acct, 'AR419A', 'Bank A'), (a_acct, 'AR419B', 'Bank B'), (b_acct, 'AR419A', 'Other bank A')
  ON CONFLICT DO NOTHING;

  UPDATE profiles SET account_id = a_acct, account_role = 'admin'       WHERE user_id = u_admin;
  UPDATE profiles SET account_id = a_acct, account_role = 'team_leader' WHERE user_id = u_lead;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent'       WHERE user_id = u_agent;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent'       WHERE user_id = u_idle;
  UPDATE profiles SET account_id = a_acct, account_role = 'bank_guest', bank_code = 'AR419A'
   WHERE user_id = u_guest;
  -- A deactivated agent, a person now a viewer (both credited below), an
  -- active viewer with nothing, and an agent for the period's edges.
  UPDATE profiles SET account_id = a_acct, account_role = 'agent', deactivated_at = now() - interval '1 hour'
   WHERE user_id = u_gone;
  UPDATE profiles SET account_id = a_acct, account_role = 'viewer' WHERE user_id = u_demot;
  UPDATE profiles SET account_id = a_acct, account_role = 'viewer' WHERE user_id = u_view;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent'  WHERE user_id = u_edge;

  -- Bank A pays 1%; Bank B has no rate. Account B's own AR419A pays 10%:
  -- a commission join that lost its account condition would show it.
  INSERT INTO case_bank_commission (account_id, bank_code, rate_percent)
  VALUES (a_acct, 'AR419A', 1), (b_acct, 'AR419A', 10) ON CONFLICT DO NOTHING;

  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500413001', 'AR one') RETURNING id INTO c1;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_lead,  '971500413002', 'AR two') RETURNING id INTO c2;

  -- The agent: Approved 1000 and 500 at Bank A and Declined, closed in
  -- the period; Approved 777 closed 30 days ago (outside).
  INSERT INTO cases (account_id, agent_id, contact_id, bank_code, stage, outcome, closed_at, amount)
  VALUES (a_acct, u_agent, c1, 'AR419A', 'Closed', 'Approved', now() - interval '1 day', 1000.00)
  RETURNING id INTO k_x;
  INSERT INTO cases (account_id, agent_id, contact_id, bank_code, stage, outcome, closed_at, amount)
  VALUES (a_acct, u_agent, c1, 'AR419A', 'Closed', 'Approved', now() - interval '1 day', 500.00)
  RETURNING id INTO k_y;
  INSERT INTO cases (account_id, agent_id, contact_id, bank_code, stage, outcome, closed_at, amount)
  VALUES (a_acct, u_agent, c1, 'AR419A', 'Closed', 'Declined', now() - interval '1 day', 9999.00)
  RETURNING id INTO k_z;
  INSERT INTO cases (account_id, agent_id, contact_id, bank_code, stage, outcome, closed_at, amount)
  VALUES (a_acct, u_agent, c1, 'AR419A', 'Closed', 'Approved', now() - interval '30 days', 777.00);
  -- 425: Unfunded 4444 closed in the period, and one 30 days ago (outside):
  -- one `unfunded`, no money.
  INSERT INTO cases (account_id, agent_id, contact_id, bank_code, stage, outcome, closed_at, amount)
  VALUES (a_acct, u_agent, c1, 'AR419A', 'Closed', 'Unfunded', now() - interval '1 day', 4444.00),
         (a_acct, u_agent, c1, 'AR419A', 'Closed', 'Unfunded', now() - interval '30 days', 4444.00);
  -- The team leader: Approved 200 at Bank B (no rate), in the period.
  INSERT INTO cases (account_id, agent_id, contact_id, bank_code, stage, outcome, closed_at, amount)
  VALUES (a_acct, u_lead, c2, 'AR419B', 'Closed', 'Approved', now() - interval '2 days', 200.00);

  -- The deactivated agent: Approved 100 at Bank B, in the period (listed,
  -- after the leader's 200). The person now a viewer: Approved 50, in the
  -- period (not listed, and not in the totals).
  INSERT INTO cases (account_id, agent_id, contact_id, bank_code, stage, outcome, closed_at, amount)
  VALUES (a_acct, u_gone, c2, 'AR419B', 'Closed', 'Approved', now() - interval '2 days', 100.00);
  INSERT INTO cases (account_id, agent_id, contact_id, bank_code, stage, outcome, closed_at, amount)
  VALUES (a_acct, u_demot, c2, 'AR419B', 'Closed', 'Approved', now() - interval '2 days', 50.00);
  -- The edges: k_e1 is Declined and first submitted exactly at from
  -- (both count); k_e2 exactly at to (neither counts).
  INSERT INTO cases (account_id, agent_id, contact_id, bank_code, stage, outcome, closed_at, amount)
  VALUES (a_acct, u_edge, c2, 'AR419B', 'Closed', 'Declined', v_from::timestamptz, 10.00)
  RETURNING id INTO k_e1;
  INSERT INTO cases (account_id, agent_id, contact_id, bank_code, stage, outcome, closed_at, amount)
  VALUES (a_acct, u_edge, c2, 'AR419B', 'Closed', 'Declined', v_to::timestamptz, 10.00)
  RETURNING id INTO k_e2;
  INSERT INTO case_stage_history (case_id, account_id, from_stage, to_stage, actor_id, actor_role, changed_at) VALUES
    (k_e1, a_acct, 'Review', 'Submitted', u_edge, 'agent', v_from::timestamptz),
    (k_e2, a_acct, 'Review', 'Submitted', u_edge, 'agent', v_to::timestamptz);

  -- Submitted: k_x left the pre-submission stages in the period and then
  -- moved to a second submitted stage (counts once); k_y first left them
  -- 20 days ago and moved again in the period (does not count); k_z
  -- only moved between pre-submission stages and to Closed (never).
  INSERT INTO case_stage_history (case_id, account_id, from_stage, to_stage, actor_id, actor_role, changed_at) VALUES
    (k_x, a_acct, 'Review', 'Submitted', u_agent, 'agent', now() - interval '3 days'),
    (k_x, a_acct, 'Submitted', 'Bank acknowledged', u_agent, 'agent', now() - interval '2 days'),
    (k_y, a_acct, 'Review', 'Submitted', u_agent, 'agent', now() - interval '20 days'),
    (k_y, a_acct, 'Submitted', 'Bank acknowledged', u_agent, 'agent', now() - interval '2 days'),
    (k_z, a_acct, 'Interested', 'Review', u_agent, 'agent', now() - interval '3 days'),
    (k_z, a_acct, 'Review', 'Closed', u_agent, 'agent', now() - interval '2 days');

  -- Activity: the agent sends 2 messages in a company chat, plus one
  -- failed, one in their personal chat and one bot message beside them;
  -- makes 1 outbound call (plus 1 inbound and 1 outbound 30 days ago).
  INSERT INTO conversations (account_id, user_id, contact_id, assigned_agent_id)
  VALUES (a_acct, u_agent, c1, u_agent) RETURNING id INTO conv_co;
  INSERT INTO conversations (account_id, user_id, contact_id, personal_owner_id)
  VALUES (a_acct, u_agent, c1, u_agent) RETURNING id INTO conv_pe;
  INSERT INTO messages (conversation_id, sender_type, sender_id, content_text, status) VALUES
    (conv_co, 'agent', u_agent, 'ar419 one', 'sent'),
    (conv_co, 'agent', u_agent, 'ar419 two', 'delivered'),
    (conv_co, 'agent', u_agent, 'ar419 failed', 'failed'),
    (conv_co, 'bot',   NULL,    'ar419 bot', 'sent'),
    (conv_pe, 'agent', u_agent, 'ar419 personal', 'sent');
  -- A company chat (personal_owner_id NULL) on a personal number, and a
  -- company-chat message sent through that number: neither counts. The
  -- guards refuse such a chat (and a number nobody was allowed), so
  -- they are off for the fixture.
  ALTER TABLE whatsapp_config DISABLE TRIGGER USER;
  ALTER TABLE conversations DISABLE TRIGGER USER;
  ALTER TABLE messages DISABLE TRIGGER USER;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_personal, is_primary)
  VALUES (u_agent, a_acct, 'openwa', 'ar419-pn', 't', true, false) RETURNING id INTO w_pn;
  INSERT INTO conversations (account_id, user_id, contact_id, assigned_agent_id, channel_id)
  VALUES (a_acct, u_agent, c2, u_agent, w_pn) RETURNING id INTO conv_pn;
  INSERT INTO messages (conversation_id, channel_id, sender_type, sender_id, content_text, status) VALUES
    (conv_pn, w_pn, 'agent', u_agent, 'ar419 on a personal number', 'sent'),
    (conv_co, w_pn, 'agent', u_agent, 'ar419 through a personal number', 'sent');
  ALTER TABLE messages ENABLE TRIGGER USER;
  ALTER TABLE conversations ENABLE TRIGGER USER;
  ALTER TABLE whatsapp_config ENABLE TRIGGER USER;
  INSERT INTO calls (account_id, pbx_call_id, direction, user_id, started_at) VALUES
    (a_acct, 'ar419-out', 'outbound', u_agent, now() - interval '1 day'),
    (a_acct, 'ar419-in',  'inbound',  u_agent, now() - interval '1 day'),
    (a_acct, 'ar419-old', 'outbound', u_agent, now() - interval '30 days');

  -- An agent and a team leader are refused.
  FOREACH r IN ARRAY ARRAY[u_agent::text, u_lead::text] LOOP
    n := n + 1;
    IF pg_temp.ar_try(r::uuid, format('SELECT agent_results_report(%L, %L)::text', v_from, v_to))
       NOT LIKE '%[42501]' THEN
      failed := array_append(failed, 'an agent or team leader opened the results report (' || r || ')');
    END IF;
  END LOOP;
  -- A bad range is refused.
  r := pg_temp.ar_try(u_admin, format('SELECT agent_results_report(%L, %L)::text', v_to, v_from));
  n := n + 1;
  IF r NOT LIKE '%[22023]' THEN failed := array_append(failed, 'a reversed range was not BAD_RANGE: ' || r); END IF;
  n := n + 1;
  IF has_function_privilege('anon', 'public.agent_results_report(timestamptz, timestamptz, text)', 'EXECUTE') THEN
    failed := array_append(failed, 'anon can run the results report');
  END IF;

  r := pg_temp.ar_try(u_admin, format('SELECT agent_results_report(%L, %L, %L)::text', v_from, v_to, 'Asia/Dubai'));
  n := n + 1;
  IF r LIKE 'ERROR:%' THEN
    failed := array_append(failed, 'the admin could not run the results report: ' || r);
  ELSE
    j := r::jsonb;
    SELECT x INTO ag FROM jsonb_array_elements(j->'rows') x WHERE x->>'user_id' = u_agent::text;
    n := n + 1;
    IF ag IS NULL THEN
      failed := array_append(failed, 'the agent has no row: ' || (j->'rows')::text);
    ELSE
      n := n + 1;
      IF (ag->>'approved')::int IS DISTINCT FROM 2 OR (ag->>'declined')::int IS DISTINCT FROM 1 THEN
        failed := array_append(failed, 'the agent is not 2 approved, 1 declined (closed_at in [from, to)): ' || ag::text);
      END IF;
      n := n + 1;
      IF (ag->>'unfunded')::int IS DISTINCT FROM 1 THEN
        failed := array_append(failed, 'the agent is not 1 unfunded (closed_at in [from, to), 425): ' || ag::text);
      END IF;
      n := n + 1;
      IF ag->>'approved_amount' IS DISTINCT FROM '1500.00' OR ag->>'expected_commission' IS DISTINCT FROM '15.00' THEN
        failed := array_append(failed, 'the agent''s money is not 1500.00 / 15.00: ' || ag::text);
      END IF;
      n := n + 1;
      IF (ag->>'submitted')::int IS DISTINCT FROM 1 THEN
        failed := array_append(failed, 'submitted is not 1 (first move only, once per case): ' || ag::text);
      END IF;
      n := n + 1;
      IF (ag->>'messages_sent')::int IS DISTINCT FROM 2 OR (ag->>'calls_made')::int IS DISTINCT FROM 1 THEN
        failed := array_append(failed, 'the agent''s activity is not 2 messages (none on a personal number), 1 call: ' || ag::text);
      END IF;
      n := n + 1;
      IF ag->>'role' IS DISTINCT FROM 'agent' OR NOT (ag ? 'name') THEN
        failed := array_append(failed, 'the agent''s row has no role or name: ' || ag::text);
      END IF;
    END IF;
    -- The idle agent appears with zeros.
    SELECT x INTO ag FROM jsonb_array_elements(j->'rows') x WHERE x->>'user_id' = u_idle::text;
    n := n + 1;
    IF ag IS NULL OR (ag->>'submitted')::int <> 0 OR (ag->>'approved')::int <> 0
       OR (ag->>'declined')::int <> 0 OR ag->>'approved_amount' <> '0.00'
       OR ag->>'expected_commission' <> '0.00'
       OR (ag->>'messages_sent')::int <> 0 OR (ag->>'calls_made')::int <> 0 THEN
      failed := array_append(failed, 'the idle agent is missing or not all zeros: ' || coalesce(ag::text, 'null'));
    END IF;
    -- No bank guest, no one from another account, no viewer (credited
    -- or not).
    n := n + 1;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(j->'rows') x
                WHERE x->>'user_id' IN (u_guest::text, u_other::text)) THEN
      failed := array_append(failed, 'a bank guest or another account''s person appears');
    END IF;
    n := n + 1;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(j->'rows') x
                WHERE x->>'user_id' IN (u_demot::text, u_view::text)) THEN
      failed := array_append(failed, 'a viewer appears (one credited with an Approved case, or an active one)');
    END IF;
    -- The deactivated agent is listed with their outcome.
    SELECT x INTO ag FROM jsonb_array_elements(j->'rows') x WHERE x->>'user_id' = u_gone::text;
    n := n + 1;
    IF ag IS NULL OR (ag->>'approved')::int IS DISTINCT FROM 1
       OR ag->>'approved_amount' IS DISTINCT FROM '100.00' OR ag->>'role' IS DISTINCT FROM 'agent' THEN
      failed := array_append(failed, 'a deactivated agent credited in the period is not listed with 1 approved / 100.00: '
        || coalesce(ag::text, 'null'));
    END IF;
    -- The period's edges: exactly at from counts, exactly at to does not.
    SELECT x INTO ag FROM jsonb_array_elements(j->'rows') x WHERE x->>'user_id' = u_edge::text;
    n := n + 1;
    IF ag IS NULL OR (ag->>'submitted')::int IS DISTINCT FROM 1 THEN
      failed := array_append(failed, 'submitted is not 1 (a first move at from counts, at to does not): '
        || coalesce(ag::text, 'null'));
    END IF;
    n := n + 1;
    IF ag IS NULL OR (ag->>'declined')::int IS DISTINCT FROM 1 THEN
      failed := array_append(failed, 'declined is not 1 (closed_at at from counts, at to does not): '
        || coalesce(ag::text, 'null'));
    END IF;
    -- Approved money first: the agent (1500) before the leader (200).
    n := n + 1;
    IF j->'rows'->0->>'user_id' IS DISTINCT FROM u_agent::text
       OR j->'rows'->1->>'user_id' IS DISTINCT FROM u_lead::text THEN
      failed := array_append(failed, 'rows are not ordered by approved_amount: ' || (j->'rows')::text);
    END IF;
    -- Totals are the sum of the rows, and the expected figures.
    n := n + 1;
    -- (The viewer's Approved 50 is in no row, so not in the totals.)
    IF (j->'totals'->>'approved')::int IS DISTINCT FROM 4
       OR (j->'totals'->>'declined')::int IS DISTINCT FROM 2
       OR (j->'totals'->>'unfunded')::int IS DISTINCT FROM 1
       OR (j->'totals'->>'submitted')::int IS DISTINCT FROM 2
       OR j->'totals'->>'approved_amount' IS DISTINCT FROM '1800.00'
       OR j->'totals'->>'expected_commission' IS DISTINCT FROM '15.00' THEN
      failed := array_append(failed, 'totals are not 4 / 2 / 2 / 1800.00 / 15.00: ' || (j->'totals')::text);
    END IF;
    n := n + 1;
    IF (SELECT sum((x->>'approved')::int) FROM jsonb_array_elements(j->'rows') x)
         IS DISTINCT FROM (j->'totals'->>'approved')::int
       OR (SELECT sum((x->>'submitted')::int) FROM jsonb_array_elements(j->'rows') x)
         IS DISTINCT FROM (j->'totals'->>'submitted')::int
       OR (SELECT sum((x->>'messages_sent')::int) FROM jsonb_array_elements(j->'rows') x)
         IS DISTINCT FROM (j->'totals'->>'messages_sent')::int
       OR (SELECT sum((x->>'approved_amount')::numeric) FROM jsonb_array_elements(j->'rows') x)
         IS DISTINCT FROM (j->'totals'->>'approved_amount')::numeric
       OR (SELECT sum((x->>'expected_commission')::numeric) FROM jsonb_array_elements(j->'rows') x)
         IS DISTINCT FROM (j->'totals'->>'expected_commission')::numeric THEN
      failed := array_append(failed, 'totals are not the sum of the rows: ' || (j->'totals')::text);
    END IF;
  END IF;

  -- Account B's owner sees only B (none of A's people or money).
  r := pg_temp.ar_try(u_other, format('SELECT agent_results_report(%L, %L)::text', v_from, v_to));
  n := n + 1;
  IF r LIKE 'ERROR:%' OR jsonb_array_length(r::jsonb->'rows') <> 1
     OR r::jsonb->'totals'->>'approved_amount' <> '0.00' THEN
    failed := array_append(failed, 'another account''s owner saw A''s figures: ' || r);
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT419', MESSAGE = 'verify-agent-results rollback';
  EXCEPTION WHEN SQLSTATE 'ZT419' THEN
    NULL;
  END;

  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'agent results verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'agent results verification passed (% checks)', n;
END
$verify$;
