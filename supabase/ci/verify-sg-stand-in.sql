-- Behavioural suite for migration 441: a submission group still waiting for
-- its WhatsApp group moves to another connected number under its create
-- claim, and nothing else moves. ONE statement; the fixtures are rolled
-- back by a sentinel, the results survive in plpgsql variables.

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000441001';
  u_agent  UUID := '00000000-0000-4000-8000-000000441002';
  u_other  UUID := '00000000-0000-4000-8000-000000441003';
  a_acct   UUID;
  a_other  UUID;
  w1       UUID; -- the group's own number, disconnected
  w2       UUID; -- connected
  w_down   UUID;
  w_auto   UUID; -- for automatic messages only
  w_pers   UUID;
  w_out    UUID; -- another workspace's
  c1       UUID;
  acc      JSONB;
  g        UUID; -- waits, then moves
  g_made   UUID;
  g_ended  UUID;
  g_none   UUID;
  tok      UUID;
  tok_end  UUID;
  moved    BOOLEAN;
  n        INT := 0;
  failed   TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.sgs_ok(p_ok boolean, p_msg text) RETURNS text LANGUAGE sql AS
    $body$ SELECT CASE WHEN p_ok IS TRUE THEN NULL ELSE p_msg END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.sgs_try(p_sql text) RETURNS text LANGUAGE plpgsql AS $body$
    BEGIN
      EXECUTE p_sql;
      RETURN 'ok';
    EXCEPTION WHEN OTHERS THEN
      RETURN SQLSTATE;
    END $body$
  $fn$;

  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'sg-standin-owner@example.invalid'), (u_agent, 'sg-standin-agent@example.invalid'),
    (u_other, 'sg-standin-other@example.invalid');
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO a_other FROM profiles WHERE user_id = u_other;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id = u_agent;
  -- On its own: a change of workspace takes the permission away.
  UPDATE profiles SET may_connect_personal_whatsapp = true WHERE user_id = u_agent;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'SGS-1', 'x', 'disconnected', true) RETURNING id INTO w1;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'SGS-2', 'x', 'connected', false) RETURNING id INTO w2;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'SGS-3', 'x', 'disconnected', false) RETURNING id INTO w_down;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary, automation_only, access_restricted)
  VALUES (u_owner, a_acct, 'openwa', 'SGS-4', 'x', 'connected', false, true, true) RETURNING id INTO w_auto;
  -- A personal number is always OpenWA (190's CHECK).
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_personal, is_primary)
  VALUES (u_agent, a_acct, 'openwa', 'SGS-5', 'x', 'connected', true, false) RETURNING id INTO w_pers;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_other, a_other, 'whapi', 'SGS-6', 'x', 'connected', true) RETURNING id INTO w_out;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_owner, '971500441001', 'SGS one')
    RETURNING id INTO c1;
  acc := jsonb_build_array(jsonb_build_object('user_id', u_agent, 'label', 'agent'));
  g       := (SELECT o.group_id FROM sg_open(a_acct, 'SGS-A', c1, w1, 'a', NULL, acc, NULL, 'group') o);
  g_made  := (SELECT o.group_id FROM sg_open(a_acct, 'SGS-M', c1, w1, 'm', NULL, acc, NULL, 'group') o);
  g_ended := (SELECT o.group_id FROM sg_open(a_acct, 'SGS-E', c1, w1, 'e', NULL, acc, NULL, 'group') o);
  g_none  := (SELECT o.group_id FROM sg_open(a_acct, 'SGS-N', c1, NULL, 'n', NULL, acc, NULL, 'none') o);

  -- ---------- no claim ----------
  failed := array_append(failed, pg_temp.sgs_ok(pg_temp.sgs_try(format('UPDATE submission_groups SET channel_id = %L WHERE id = %L', w2, g)) = '42501',
    'guard: without a claim the number is fixed')); n := n + 1;
  moved := sg_move_create(g, NULL, w2);
  failed := array_append(failed, pg_temp.sgs_ok(moved IS FALSE AND (SELECT channel_id FROM submission_groups WHERE id = g) = w1,
    'move: no token, no move')); n := n + 1;

  -- ---------- with a claim ----------
  tok := sg_claim_create(g, 60000);
  moved := sg_move_create(g, gen_random_uuid(), w2);
  failed := array_append(failed, pg_temp.sgs_ok(moved IS FALSE AND (SELECT channel_id FROM submission_groups WHERE id = g) = w1,
    'move: another token is refused')); n := n + 1;
  moved := sg_move_create(g, tok, w_out);
  failed := array_append(failed, pg_temp.sgs_ok(moved IS FALSE AND (SELECT channel_id FROM submission_groups WHERE id = g) = w1,
    'move: another workspace''s number is refused')); n := n + 1;
  moved := sg_move_create(g, tok, w_auto);
  failed := array_append(failed, pg_temp.sgs_ok(moved IS FALSE AND (SELECT channel_id FROM submission_groups WHERE id = g) = w1,
    'move: the number for automatic messages is refused')); n := n + 1;
  moved := sg_move_create(g, tok, w_pers);
  failed := array_append(failed, pg_temp.sgs_ok(moved IS FALSE AND (SELECT channel_id FROM submission_groups WHERE id = g) = w1,
    'move: a personal number is refused')); n := n + 1;
  moved := sg_move_create(g, tok, w_down);
  failed := array_append(failed, pg_temp.sgs_ok(moved IS FALSE AND (SELECT channel_id FROM submission_groups WHERE id = g) = w1,
    'move: a disconnected number is refused')); n := n + 1;
  moved := sg_move_create(g, tok, gen_random_uuid());
  failed := array_append(failed, pg_temp.sgs_ok(moved IS FALSE AND (SELECT channel_id FROM submission_groups WHERE id = g) = w1,
    'move: an unknown number is refused')); n := n + 1;
  failed := array_append(failed, pg_temp.sgs_ok(pg_temp.sgs_try(format('UPDATE submission_groups SET channel_id = %L WHERE id = %L', w_out, g)) = '42501',
    'guard: another workspace''s number is refused under a claim too')); n := n + 1;
  failed := array_append(failed, pg_temp.sgs_ok(pg_temp.sgs_try(format('UPDATE submission_groups SET channel_id = %L WHERE id = %L', w_auto, g)) = '42501',
    'guard: the number for automatic messages is refused under a claim too')); n := n + 1;
  failed := array_append(failed, pg_temp.sgs_ok(pg_temp.sgs_try(format('UPDATE submission_groups SET channel_id = %L WHERE id = %L', w_pers, g)) = '42501',
    'guard: a personal number is refused under a claim too')); n := n + 1;
  failed := array_append(failed, pg_temp.sgs_ok(pg_temp.sgs_try(format('UPDATE submission_groups SET channel_id = %L, subject = ''x'' WHERE id = %L', w2, g)) = '42501',
    'guard: nothing else changes with the number')); n := n + 1;

  moved := sg_move_create(g, tok, w2);
  failed := array_append(failed, pg_temp.sgs_ok(moved AND (SELECT channel_id FROM submission_groups WHERE id = g) = w2,
    'move: the claim holder moves it')); n := n + 1;
  failed := array_append(failed, pg_temp.sgs_ok((SELECT status = 'ACTIVE' AND wa_group_id IS NULL AND wa_create_claim = tok AND subject = 'a' AND contact_id = c1
     FROM submission_groups WHERE id = g),
    'move: the claim and the rest are kept')); n := n + 1;
  moved := sg_move_create(g, tok, w2);
  failed := array_append(failed, pg_temp.sgs_ok(moved IS FALSE,
    'move: to its own number is no move')); n := n + 1;
  -- The claim still saves the WhatsApp group; from then on the number is fixed.
  moved := sg_attach_wa_group(g, '120363000000441001@g.us', NULL, tok);
  failed := array_append(failed, pg_temp.sgs_ok(moved AND (SELECT channel_id FROM submission_groups WHERE id = g) = w2,
    'attach: on the new number')); n := n + 1;

  -- ---------- a group that can never move ----------
  UPDATE whatsapp_config SET status = 'connected' WHERE id = w_down;
  tok := sg_claim_create(g_made, 60000);
  PERFORM sg_attach_wa_group(g_made, '120363000000441002@g.us', NULL, tok);
  moved := sg_move_create(g_made, tok, w2);
  failed := array_append(failed, pg_temp.sgs_ok(moved IS FALSE AND (SELECT channel_id FROM submission_groups WHERE id = g_made) = w1,
    'move: a group WhatsApp already has is refused')); n := n + 1;
  failed := array_append(failed, pg_temp.sgs_ok(pg_temp.sgs_try(format('UPDATE submission_groups SET channel_id = %L WHERE id = %L', w2, g_made)) = '42501',
    'guard: a group WhatsApp already has is refused')); n := n + 1;

  tok_end := sg_claim_create(g_ended, 60000);
  PERFORM sg_end(g_ended, 'test');
  moved := sg_move_create(g_ended, tok_end, w2);
  failed := array_append(failed, pg_temp.sgs_ok(moved IS FALSE AND (SELECT channel_id FROM submission_groups WHERE id = g_ended) = w1,
    'move: an ENDED group is refused')); n := n + 1;
  failed := array_append(failed, pg_temp.sgs_ok(pg_temp.sgs_try(format('UPDATE submission_groups SET channel_id = %L WHERE id = %L', w2, g_ended)) = '42501',
    'guard: an ENDED group is refused')); n := n + 1;

  tok := sg_claim_create(g_none, 60000);
  moved := sg_move_create(g_none, coalesce(tok, gen_random_uuid()), w2);
  failed := array_append(failed, pg_temp.sgs_ok(tok IS NULL AND moved IS FALSE AND (SELECT channel_id IS NULL FROM submission_groups WHERE id = g_none),
    'move: a submission without a WhatsApp group is refused')); n := n + 1;

  -- ---------- who may call it ----------
  failed := array_append(failed, pg_temp.sgs_ok(NOT has_function_privilege('anon', 'public.sg_move_create(uuid,uuid,uuid)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.sg_move_create(uuid,uuid,uuid)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.sg_move_create(uuid,uuid,uuid)', 'EXECUTE'),
    'grants: service role only')); n := n + 1;

  RAISE EXCEPTION 'SGS_ROLLBACK';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'SGS_ROLLBACK' THEN RAISE; END IF;
  END;

  failed := array_remove(failed, NULL);
  IF n < 22 THEN RAISE EXCEPTION 'verify-sg-stand-in: only % checks ran', n; END IF;
  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-sg-stand-in: % of % failed: %', cardinality(failed), n, array_to_string(failed, '; ');
  END IF;
  RAISE NOTICE 'verify-sg-stand-in: % checks passed', n;
END $verify$;
