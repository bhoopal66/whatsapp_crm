-- Behavioural regression suite for owner drafts (432).
--
-- ai_configs.owner_draft_minutes takes NULL or 5..1440 and members read
-- it; conversations.ai_pending_draft_source takes NULL, 'hold' or
-- 'owner_wait', members read and write it (the draft route restores it); usage mode
-- 'owner_draft' and bell type 'ai_owner_draft' are accepted, and the
-- bell opens the chat. ai_owner_draft_candidates (service role only)
-- answers an owned chat whose customer waited from their FIRST
-- unanswered message, and not one that is unassigned, owned by a
-- deactivated person, a viewer or someone of another workspace, of
-- another workspace, personal, of an opted-out or do-not-contact
-- contact, answered last by staff, quiet for over 24 hours, holding a
-- draft, or already tried since the wait began; longest wait first,
-- the limit clamped to 1..100, bad arguments give nothing.
-- ai_owner_draft_store (service role only) gives each of its answers
-- and never overwrites a held draft; a staff message clears an
-- 'owner_wait' draft and no other; clearing a draft clears its source, and a restore
-- that sets it back keeps it until a staff message clears it.
--
-- ONE statement, as verify-case-agents.sql: the fixtures (aod432-) are
-- rolled back by a sentinel exception and the collected results
-- survive. A writing call's result is taken first and its effect read in
-- a later statement.

DO $verify$
DECLARE
  u_own   UUID := '00000000-0000-4000-8000-000000432001';
  u_ag    UUID := '00000000-0000-4000-8000-000000432002';
  u_ag2   UUID := '00000000-0000-4000-8000-000000432003';
  u_view  UUID := '00000000-0000-4000-8000-000000432004';
  u_dead  UUID := '00000000-0000-4000-8000-000000432005';
  u_bown  UUID := '00000000-0000-4000-8000-000000432006';
  u_bag   UUID := '00000000-0000-4000-8000-000000432007';
  t0      TIMESTAMPTZ := '2026-03-10 10:00:00+00';  -- "10:00"
  a_acct  UUID;
  b_acct  UUID;
  c_ok UUID; c_unass UUID; c_dead UUID; c_view UUID; c_bown UUID; c_b UUID;
  c_pers UUID; c_opt UUID; c_dnc UUID; c_agent UUID; c_bot UUID; c_old UUID;
  c_draft UUID; c_holdb UUID; c_ev UUID; c_evb UUID; c_reset UUID; c_long UUID;
  c_s1 UUID; c_s2 UUID; c_s3 UUID; c_s4 UUID; c_s5 UUID; c_hold UUID; c_null UUID;
  m1 UUID; m2 UUID; m_s2 UUID; m_s3 UUID; m_s4 UUID; m_s5 UUID; m_hold UUID;
  nid     UUID;
  rec     RECORD;
  ids     UUID[];
  r       TEXT;
  n       INT := 0;
  failed  TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.od_ok(p_cond boolean, p_name text)
    RETURNS text LANGUAGE sql AS $body$ SELECT CASE WHEN p_cond IS TRUE THEN NULL ELSE p_name END $body$
  $fn$;
  -- An error's SQLSTATE, or 'ok'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.od_try(p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    BEGIN
      EXECUTE p_sql;
      RETURN 'ok';
    EXCEPTION WHEN OTHERS THEN
      RETURN SQLSTATE;
    END $body$
  $fn$;
  -- A chat: its own contact, owned by p_owner.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.od_chat(p_acct uuid, p_user uuid, p_owner uuid, p_phone text,
                                    p_personal boolean DEFAULT false)
    RETURNS uuid LANGUAGE plpgsql AS $body$
    DECLARE v_ct uuid; v_cv uuid;
    BEGIN
      INSERT INTO public.contacts (account_id, user_id, phone, name)
      VALUES (p_acct, p_user, p_phone, 'AOD432 ' || p_phone) RETURNING id INTO v_ct;
      INSERT INTO public.conversations (account_id, user_id, contact_id, assigned_agent_id, personal_owner_id)
      VALUES (p_acct, p_user, v_ct, p_owner, CASE WHEN p_personal THEN p_user END)
      RETURNING id INTO v_cv;
      RETURN v_cv;
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.od_msg(p_cv uuid, p_sender text, p_at timestamptz)
    RETURNS uuid LANGUAGE plpgsql AS $body$
    DECLARE v uuid;
    BEGIN
      INSERT INTO public.messages (conversation_id, sender_type, sender_id, content_text, created_at)
      VALUES (p_cv, p_sender,
              CASE WHEN p_sender = 'agent' THEN '00000000-0000-4000-8000-000000432002'::uuid END,
              'AOD432 ' || p_sender, p_at)
      RETURNING id INTO v;
      RETURN v;
    END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.od_has(p_acct uuid, p_now timestamptz, p_wait integer, p_cv uuid)
    RETURNS boolean LANGUAGE sql AS $body$
      SELECT EXISTS (SELECT 1 FROM public.ai_owner_draft_candidates(p_acct, p_now, p_wait, 100) x
                      WHERE x.conversation_id = p_cv)
    $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_own, 'aod432-own@example.invalid'), (u_ag, 'aod432-ag@example.invalid'),
    (u_ag2, 'aod432-ag2@example.invalid'), (u_view, 'aod432-view@example.invalid'),
    (u_dead, 'aod432-dead@example.invalid'), (u_bown, 'aod432-bown@example.invalid'),
    (u_bag, 'aod432-bag@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_own;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_bown;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision two accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_ag, u_ag2, u_dead);
  UPDATE profiles SET account_id = a_acct, account_role = 'viewer' WHERE user_id = u_view;
  UPDATE profiles SET account_id = b_acct, account_role = 'agent' WHERE user_id = u_bag;
  UPDATE profiles SET deactivated_at = now() WHERE user_id = u_dead;
  INSERT INTO ai_configs (account_id, provider, model, api_key)
  VALUES (a_acct, 'openai', 'gpt-x', 'enc');

  -- ---------- 1. the CHECKs, the mode, the bell ----------
  n := n + 1; failed := failed || pg_temp.od_ok(
    pg_temp.od_try(format('UPDATE ai_configs SET owner_draft_minutes = 4 WHERE account_id = %L', a_acct)) = '23514'
    AND pg_temp.od_try(format('UPDATE ai_configs SET owner_draft_minutes = 1441 WHERE account_id = %L', a_acct)) = '23514',
    'owner_draft_minutes 4 or 1441 accepted');
  n := n + 1; failed := failed || pg_temp.od_ok(
    pg_temp.od_try(format('UPDATE ai_configs SET owner_draft_minutes = 5 WHERE account_id = %L', a_acct)) = 'ok'
    AND pg_temp.od_try(format('UPDATE ai_configs SET owner_draft_minutes = 1440 WHERE account_id = %L', a_acct)) = 'ok'
    AND pg_temp.od_try(format('UPDATE ai_configs SET owner_draft_minutes = NULL WHERE account_id = %L', a_acct)) = 'ok',
    'owner_draft_minutes 5, 1440 or NULL refused');

  c_hold := pg_temp.od_chat(a_acct, u_ag, u_ag, '971500432040');
  n := n + 1; failed := failed || pg_temp.od_ok(
    pg_temp.od_try(format('UPDATE conversations SET ai_pending_draft = ''x'', ai_pending_draft_source = ''bogus'' WHERE id = %L', c_hold)) = '23514',
    'ai_pending_draft_source = bogus accepted');
  n := n + 1; failed := failed || pg_temp.od_ok(
    pg_temp.od_try(format('UPDATE conversations SET ai_pending_draft = ''H'', ai_pending_draft_at = %L, ai_pending_draft_source = ''hold'' WHERE id = %L', t0 - interval '1 hour', c_hold)) = 'ok',
    'ai_pending_draft_source = hold refused');

  n := n + 1; failed := failed || pg_temp.od_ok(
    pg_temp.od_try(format('INSERT INTO ai_usage_log (account_id, mode, provider, model) VALUES (%L, ''owner_draft'', ''openai'', ''gpt-x'')', a_acct)) = 'ok',
    'usage mode owner_draft refused');
  n := n + 1; failed := failed || pg_temp.od_ok(
    pg_temp.od_try(format('INSERT INTO ai_usage_log (account_id, mode, provider, model) VALUES (%L, ''aod432_bogus'', ''openai'', ''gpt-x'')', a_acct)) = '23514',
    'usage mode aod432_bogus accepted');
  n := n + 1; failed := failed || pg_temp.od_ok(
    pg_temp.od_try(format('INSERT INTO notifications (account_id, user_id, type, title) VALUES (%L, %L, ''ai_handoff'', ''t'')', a_acct, u_ag)) = 'ok'
    AND pg_temp.od_try(format('INSERT INTO notifications (account_id, user_id, type, title) VALUES (%L, %L, ''aod432_bogus'', ''t'')', a_acct, u_ag)) = '23514',
    'bell type ai_handoff refused or a bogus type accepted');
  INSERT INTO notifications (account_id, user_id, type, title, conversation_id)
  VALUES (a_acct, u_ag, 'ai_owner_draft', 'Draft ready', c_hold) RETURNING id INTO nid;
  n := n + 1; failed := failed || pg_temp.od_ok(
    push_bell_url((SELECT x FROM notifications x WHERE x.id = nid)) = '/inbox?c=' || c_hold,
    'push_bell_url of ai_owner_draft does not open the chat');

  -- ---------- 2. candidates: the chats ----------
  -- Each chat: one customer message at 10:00 unless said otherwise.
  c_ok := pg_temp.od_chat(a_acct, u_ag, u_ag, '971500432001');
  m1 := pg_temp.od_msg(c_ok, 'customer', t0);
  m2 := pg_temp.od_msg(c_ok, 'customer', t0 + interval '25 minutes');
  c_unass := pg_temp.od_chat(a_acct, u_ag, NULL, '971500432002');
  c_dead  := pg_temp.od_chat(a_acct, u_ag, u_dead, '971500432003');
  c_view  := pg_temp.od_chat(a_acct, u_ag, u_view, '971500432004');
  c_bown  := pg_temp.od_chat(a_acct, u_ag, u_bag, '971500432005');
  c_b     := pg_temp.od_chat(b_acct, u_bown, u_bag, '971500432006');
  c_pers  := pg_temp.od_chat(a_acct, u_ag, u_ag, '971500432007', true);
  c_opt   := pg_temp.od_chat(a_acct, u_ag, u_ag, '971500432008');
  c_dnc   := pg_temp.od_chat(a_acct, u_ag, u_ag, '971500432009');
  UPDATE contacts SET opted_out_at = t0 - interval '1 day'
   WHERE id = (SELECT contact_id FROM conversations WHERE id = c_opt);
  UPDATE contacts SET do_not_contact_at = t0 - interval '1 day'
   WHERE id = (SELECT contact_id FROM conversations WHERE id = c_dnc);
  c_agent := pg_temp.od_chat(a_acct, u_ag, u_ag, '971500432010');
  c_bot   := pg_temp.od_chat(a_acct, u_ag, u_ag, '971500432011');
  c_draft := pg_temp.od_chat(a_acct, u_ag, u_ag, '971500432012');
  c_holdb := pg_temp.od_chat(a_acct, u_ag, u_ag, '971500432013');
  c_ev    := pg_temp.od_chat(a_acct, u_ag, u_ag, '971500432014');
  PERFORM pg_temp.od_msg(x, 'customer', t0)
     FROM unnest(ARRAY[c_unass, c_dead, c_view, c_bown, c_b, c_pers, c_opt, c_dnc,
                       c_agent, c_bot, c_draft, c_holdb, c_ev]) x;
  PERFORM pg_temp.od_msg(c_agent, 'agent', t0 + interval '5 minutes');
  PERFORM pg_temp.od_msg(c_bot, 'bot', t0 + interval '5 minutes');
  -- Quiet for over 24 hours: the customer's last word 25 hours before.
  c_old := pg_temp.od_chat(a_acct, u_ag, u_ag, '971500432015');
  PERFORM pg_temp.od_msg(c_old, 'customer', t0 + interval '30 minutes' - interval '25 hours');
  -- A draft stored after the wait began; a held one from before it.
  UPDATE conversations SET ai_pending_draft = 'D', ai_pending_draft_at = t0 + interval '10 minutes',
         ai_pending_draft_source = 'owner_wait' WHERE id = c_draft;
  UPDATE conversations SET ai_pending_draft = 'H', ai_pending_draft_at = t0 - interval '30 minutes',
         ai_pending_draft_source = 'hold' WHERE id = c_holdb;
  PERFORM pg_temp.od_msg(c_holdb, 'agent', t0 - interval '20 minutes');
  -- An attempt after the wait began; one before it (and another outcome).
  INSERT INTO ai_reply_events (account_id, conversation_id, outcome, created_at)
  VALUES (a_acct, c_ev, 'owner_draft_stored', t0 + interval '5 minutes');
  c_evb := pg_temp.od_chat(a_acct, u_ag, u_ag, '971500432016');
  PERFORM pg_temp.od_msg(c_evb, 'customer', t0 - interval '1 hour');
  PERFORM pg_temp.od_msg(c_evb, 'agent', t0 - interval '30 minutes');
  PERFORM pg_temp.od_msg(c_evb, 'customer', t0);
  INSERT INTO ai_reply_events (account_id, conversation_id, outcome, created_at) VALUES
    (a_acct, c_evb, 'owner_draft_stored', t0 - interval '50 minutes'),
    (a_acct, c_evb, 'replied', t0 + interval '5 minutes');
  -- A staff reply resets the wait: 09:00 customer, 09:50 agent, 10:10 customer.
  c_reset := pg_temp.od_chat(a_acct, u_ag, u_ag, '971500432017');
  PERFORM pg_temp.od_msg(c_reset, 'customer', t0 - interval '1 hour');
  PERFORM pg_temp.od_msg(c_reset, 'agent', t0 - interval '10 minutes');
  PERFORM pg_temp.od_msg(c_reset, 'customer', t0 + interval '10 minutes');
  -- The longest wait: since 08:00.
  c_long := pg_temp.od_chat(a_acct, u_ag, u_ag, '971500432018');
  PERFORM pg_temp.od_msg(c_long, 'customer', t0 - interval '2 hours');
  IF (SELECT assigned_agent_id FROM conversations WHERE id = c_dead) IS DISTINCT FROM u_dead
     OR (SELECT personal_owner_id FROM conversations WHERE id = c_pers) IS DISTINCT FROM u_ag THEN
    RAISE EXCEPTION 'fixture: the deactivated owner''s chat or the personal chat is not as set up';
  END IF;

  -- ---------- 3. candidates: eligible ----------
  SELECT * INTO rec FROM ai_owner_draft_candidates(a_acct, t0 + interval '30 minutes', 30, 100) x
   WHERE x.conversation_id = c_ok;
  n := n + 1; failed := failed || pg_temp.od_ok(
    rec.conversation_id = c_ok AND rec.waiting_since = t0 AND rec.last_customer_message_id = m2
    AND rec.last_customer_at = t0 + interval '25 minutes' AND rec.owner_id = u_ag,
    'the 10:00/10:25 chat is not a candidate at 10:30 with the right row: ' || coalesce(rec::text, 'none'));
  n := n + 1; failed := failed || pg_temp.od_ok(
    NOT pg_temp.od_has(a_acct, t0 + interval '29 minutes', 30, c_ok),
    'the 10:00/10:25 chat is a candidate at 10:29');
  n := n + 1; failed := failed || pg_temp.od_ok(
    pg_temp.od_has(a_acct, t0 + interval '30 minutes', 30, c_evb),
    'an owner_draft event before the wait began excluded the chat');
  n := n + 1; failed := failed || pg_temp.od_ok(
    pg_temp.od_has(b_acct, t0 + interval '30 minutes', 30, c_b),
    'workspace B''s own chat is not its candidate');

  -- ---------- 4. candidates: each excluded on its own ----------
  FOR rec IN SELECT * FROM (VALUES
      (c_unass, 'an unassigned chat'), (c_dead, 'a deactivated owner''s chat'),
      (c_view, 'a viewer''s chat'), (c_bown, 'a chat owned by someone of another workspace'),
      (c_b, 'another workspace''s chat'), (c_pers, 'a personal chat'),
      (c_opt, 'an opted-out contact''s chat'), (c_dnc, 'a do-not-contact contact''s chat'),
      (c_agent, 'a chat answered last by an agent'), (c_bot, 'a chat answered last by the bot'),
      (c_old, 'a chat quiet for over 24 hours'), (c_draft, 'a chat with a draft stored since the wait began'),
      (c_holdb, 'a chat holding an older draft'), (c_ev, 'a chat tried since the wait began'),
      (c_reset, 'a chat whose wait a staff reply reset')) AS t(cv, what)
  LOOP
    n := n + 1; failed := failed || pg_temp.od_ok(
      NOT pg_temp.od_has(a_acct, t0 + interval '30 minutes', 30, rec.cv), rec.what || ' is a candidate');
  END LOOP;
  SELECT * INTO rec FROM ai_owner_draft_candidates(a_acct, t0 + interval '40 minutes', 30, 100) x
   WHERE x.conversation_id = c_reset;
  n := n + 1; failed := failed || pg_temp.od_ok(rec.waiting_since = t0 + interval '10 minutes',
    'the reset chat''s wait does not start at 10:10 (' || coalesce(rec.waiting_since::text, 'none') || ')');

  -- ---------- 5. candidates: order, limit, arguments ----------
  ids := ARRAY(SELECT x.conversation_id FROM ai_owner_draft_candidates(a_acct, t0 + interval '30 minutes', 30, 100) x);
  n := n + 1; failed := failed || pg_temp.od_ok(
    ids[1] = c_long AND cardinality(ids) = 3 AND ids @> ARRAY[c_ok, c_evb],
    'workspace A''s candidates are not the longest wait first, then the two 10:00 chats: ' || ids::text);
  n := n + 1; failed := failed || pg_temp.od_ok(
    ARRAY(SELECT x.conversation_id FROM ai_owner_draft_candidates(a_acct, t0 + interval '30 minutes', 30, 0) x) = ARRAY[c_long],
    'limit 0 does not give the one longest wait');
  FOR i IN 1..101 LOOP
    PERFORM pg_temp.od_msg(pg_temp.od_chat(b_acct, u_bown, u_bown, '971500433' || lpad(i::text, 3, '0')),
                           'customer', t0 - make_interval(mins => i));
  END LOOP;
  n := n + 1; failed := failed || pg_temp.od_ok(
    (SELECT count(*) FROM ai_owner_draft_candidates(b_acct, t0 + interval '30 minutes', 30, 500)) = 100
    AND (SELECT count(*) FROM ai_owner_draft_candidates(b_acct, t0 + interval '30 minutes', 30, NULL)) = 20,
    'limit 500 is not clamped to 100, or NULL is not 20');
  n := n + 1; failed := failed || pg_temp.od_ok(
    (SELECT bool_and(a.waiting_since <= b.waiting_since)
       FROM (SELECT waiting_since, row_number() OVER () AS o
               FROM ai_owner_draft_candidates(b_acct, t0 + interval '30 minutes', 30, 100)) a
       JOIN (SELECT waiting_since, row_number() OVER () AS o
               FROM ai_owner_draft_candidates(b_acct, t0 + interval '30 minutes', 30, 100)) b
         ON b.o = a.o + 1),
    'workspace B''s candidates are not ordered by waiting_since');
  n := n + 1; failed := failed || pg_temp.od_ok(
    NOT EXISTS (SELECT 1 FROM ai_owner_draft_candidates(a_acct, NULL, 30, 100))
    AND NOT EXISTS (SELECT 1 FROM ai_owner_draft_candidates(a_acct, t0 + interval '30 minutes', NULL, 100))
    AND NOT EXISTS (SELECT 1 FROM ai_owner_draft_candidates(a_acct, t0 + interval '30 minutes', 4, 100))
    AND NOT EXISTS (SELECT 1 FROM ai_owner_draft_candidates(a_acct, t0 + interval '30 hours', 1441, 100))
    AND pg_temp.od_has(a_acct, t0 + interval '30 minutes', 5, c_ok),
    'a NULL time or wait, or a wait outside 5..1440, gave rows (or 5 gave none)');

  -- ---------- 6. store: every answer ----------
  c_s1 := pg_temp.od_chat(a_acct, u_ag, u_ag, '971500432020');
  m1 := pg_temp.od_msg(c_s1, 'customer', t0);
  c_s2 := pg_temp.od_chat(a_acct, u_ag, u_ag, '971500432021');
  m_s2 := pg_temp.od_msg(c_s2, 'customer', t0);
  PERFORM pg_temp.od_msg(c_s2, 'agent', t0 + interval '5 minutes');
  c_s3 := pg_temp.od_chat(a_acct, u_ag, u_ag, '971500432022');
  m_s3 := pg_temp.od_msg(c_s3, 'customer', t0);
  PERFORM pg_temp.od_msg(c_s3, 'customer', t0 + interval '20 minutes');
  c_s4 := pg_temp.od_chat(a_acct, u_ag, u_ag, '971500432023');
  m_s4 := pg_temp.od_msg(c_s4, 'customer', t0);
  c_s5 := pg_temp.od_chat(a_acct, u_ag, u_ag, '971500432024');
  m_s5 := pg_temp.od_msg(c_s5, 'customer', t0);
  m_hold := pg_temp.od_msg(c_hold, 'customer', t0);
  n := n + 1; failed := failed || pg_temp.od_ok(
    ai_owner_draft_store('00000000-0000-4000-8000-000000432999', u_ag, m1, 'x') = 'gone',
    'an unknown chat is not gone');
  n := n + 1; failed := failed || pg_temp.od_ok(
    ai_owner_draft_store(c_s1, u_ag2, m1, 'x') = 'reassigned', 'another owner is not reassigned');
  n := n + 1; failed := failed || pg_temp.od_ok(
    ai_owner_draft_store(c_s1, NULL, m1, 'x') = 'reassigned', 'a NULL owner is not reassigned');
  r := ai_owner_draft_store(c_hold, u_ag, m_hold, 'over the held draft');
  n := n + 1; failed := failed || pg_temp.od_ok(r = 'draft_exists', 'a held draft is not draft_exists (' || r || ')');
  n := n + 1; failed := failed || pg_temp.od_ok(
    (SELECT ai_pending_draft = 'H' AND ai_pending_draft_source = 'hold' FROM conversations WHERE id = c_hold),
    'the store overwrote a held draft');
  n := n + 1; failed := failed || pg_temp.od_ok(
    ai_owner_draft_store(c_s2, u_ag, m_s2, 'x') = 'answered', 'a chat with a later staff message is not answered');
  n := n + 1; failed := failed || pg_temp.od_ok(
    ai_owner_draft_store(c_s1, u_ag, '00000000-0000-4000-8000-000000432998', 'x') = 'answered'
    AND ai_owner_draft_store(c_s1, u_ag, m_s2, 'x') = 'answered',
    'a missing message, or another chat''s, is not answered');
  n := n + 1; failed := failed || pg_temp.od_ok(
    ai_owner_draft_store(c_s1, u_ag, m1, '') = 'empty' AND ai_owner_draft_store(c_s1, u_ag, m1, '   ') = 'empty'
    AND ai_owner_draft_store(c_s1, u_ag, m1, NULL) = 'empty', 'an empty draft is not empty');
  n := n + 1; failed := failed || pg_temp.od_ok(
    ai_owner_draft_store(c_s1, u_ag, m1, repeat('x', 4097)) = 'too_long', 'a 4097-character draft is not too_long');
  r := ai_owner_draft_store(c_s3, u_ag, m_s3, 'After a newer customer message');
  n := n + 1; failed := failed || pg_temp.od_ok(r = 'stored', 'a newer customer message blocked the store (' || r || ')');
  r := ai_owner_draft_store(c_s4, u_ag, m_s4, repeat('y', 4096));
  n := n + 1; failed := failed || pg_temp.od_ok(r = 'stored', 'a 4096-character draft was not stored (' || r || ')');
  r := ai_owner_draft_store(c_s5, u_ag, m_s5, 'Fifth');
  n := n + 1; failed := failed || pg_temp.od_ok(r = 'stored', 'the fifth chat''s draft was not stored (' || r || ')');
  n := n + 1; failed := failed || pg_temp.od_ok(
    (SELECT count(*) FROM conversations WHERE id IN (c_s3, c_s4, c_s5)
        AND ai_pending_draft_source = 'owner_wait' AND ai_pending_draft_at IS NOT NULL) = 3
    AND (SELECT ai_pending_draft FROM conversations WHERE id = c_s3) = 'After a newer customer message',
    'stored drafts are not owner_wait with a time');
  n := n + 1; failed := failed || pg_temp.od_ok(
    ai_owner_draft_store(c_s5, u_ag, m_s5, 'again') = 'draft_exists', 'a second store is not draft_exists');
  n := n + 1; failed := failed || pg_temp.od_ok(
    NOT pg_temp.od_has(a_acct, t0 + interval '30 minutes', 5, c_s5), 'a chat with a stored draft is a candidate');

  -- ---------- 7. the stale trigger ----------
  c_null := pg_temp.od_chat(a_acct, u_ag, u_ag, '971500432041');
  UPDATE conversations SET ai_pending_draft = 'N', ai_pending_draft_at = t0 WHERE id = c_null;
  PERFORM pg_temp.od_msg(c_s4, 'customer', t0 + interval '40 minutes');
  PERFORM pg_temp.od_msg(x, 'agent', t0 + interval '45 minutes') FROM unnest(ARRAY[c_s3, c_hold, c_null]) x;
  PERFORM pg_temp.od_msg(c_s5, 'bot', t0 + interval '45 minutes');
  n := n + 1; failed := failed || pg_temp.od_ok(
    (SELECT count(*) FROM conversations WHERE id IN (c_s3, c_s5) AND ai_pending_draft IS NULL
        AND ai_pending_draft_at IS NULL AND ai_pending_draft_source IS NULL) = 2,
    'an agent or bot message did not clear an owner_wait draft');
  n := n + 1; failed := failed || pg_temp.od_ok(
    (SELECT ai_pending_draft = 'H' AND ai_pending_draft_source = 'hold' FROM conversations WHERE id = c_hold)
    AND (SELECT ai_pending_draft = 'N' AND ai_pending_draft_source IS NULL AND ai_pending_draft_at = t0
           FROM conversations WHERE id = c_null),
    'an agent message touched a hold or pre-432 draft');
  n := n + 1; failed := failed || pg_temp.od_ok(
    (SELECT ai_pending_draft_source = 'owner_wait' AND char_length(ai_pending_draft) = 4096
       FROM conversations WHERE id = c_s4),
    'a customer message cleared an owner_wait draft');

  -- ---------- 8. the source-clear trigger ----------
  UPDATE conversations SET ai_pending_draft = NULL, ai_pending_draft_at = NULL WHERE id IN (c_hold, c_s4);
  n := n + 1; failed := failed || pg_temp.od_ok(
    NOT EXISTS (SELECT 1 FROM conversations WHERE id IN (c_hold, c_s4) AND ai_pending_draft_source IS NOT NULL),
    'clearing a draft left its source');
  UPDATE conversations SET ai_pending_draft = 'again', ai_pending_draft_source = 'owner_wait' WHERE id = c_hold;
  n := n + 1; failed := failed || pg_temp.od_ok(
    (SELECT ai_pending_draft_source FROM conversations WHERE id = c_hold) = 'owner_wait',
    'setting a draft with a source lost the source');

  -- ---------- 8b. the draft route's claim, restore and a later reply ----------
  UPDATE conversations SET ai_pending_draft = 'R', ai_pending_draft_at = t0, ai_pending_draft_source = 'owner_wait' WHERE id = c_s4;
  UPDATE conversations SET ai_pending_draft = NULL, ai_pending_draft_at = NULL WHERE id = c_s4;
  n := n + 1; failed := failed || pg_temp.od_ok(
    (SELECT ai_pending_draft_source IS NULL FROM conversations WHERE id = c_s4),
    'the claim left the draft source');
  UPDATE conversations SET ai_pending_draft = 'R', ai_pending_draft_at = t0, ai_pending_draft_source = 'owner_wait' WHERE id = c_s4;
  n := n + 1; failed := failed || pg_temp.od_ok(
    (SELECT ai_pending_draft = 'R' AND ai_pending_draft_source = 'owner_wait' FROM conversations WHERE id = c_s4),
    'the restore lost the draft source');
  PERFORM pg_temp.od_msg(c_s4, 'agent', t0 + interval '1 minute');
  n := n + 1; failed := failed || pg_temp.od_ok(
    (SELECT ai_pending_draft IS NULL AND ai_pending_draft_source IS NULL FROM conversations WHERE id = c_s4),
    'a staff reply left the restored owner draft');

  -- ---------- 9. grants ----------
  n := n + 1; failed := failed || pg_temp.od_ok(
    has_column_privilege('authenticated', 'public.conversations', 'ai_pending_draft_source', 'SELECT')
    AND has_column_privilege('authenticated', 'public.conversations', 'ai_pending_draft_source', 'UPDATE')
    AND NOT has_column_privilege('anon', 'public.conversations', 'ai_pending_draft_source', 'UPDATE')
    AND has_column_privilege('authenticated', 'public.ai_configs', 'owner_draft_minutes', 'SELECT'),
    'members cannot read the new columns, or a member cannot write the draft source');
  n := n + 1; failed := failed || pg_temp.od_ok(
    NOT has_function_privilege('anon', 'public.ai_owner_draft_candidates(uuid, timestamptz, integer, integer)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.ai_owner_draft_candidates(uuid, timestamptz, integer, integer)', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'public.ai_owner_draft_store(uuid, uuid, uuid, text)', 'EXECUTE')
    AND NOT has_function_privilege('authenticated', 'public.ai_owner_draft_store(uuid, uuid, uuid, text)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.ai_owner_draft_candidates(uuid, timestamptz, integer, integer)', 'EXECUTE')
    AND has_function_privilege('service_role', 'public.ai_owner_draft_store(uuid, uuid, uuid, text)', 'EXECUTE'),
    'a client can call the owner-draft functions, or the service role cannot');

  -- Undo every fixture; `failed` and `n` survive the rollback.
  RAISE EXCEPTION USING ERRCODE = 'ZT432', MESSAGE = 'verify-ai-owner-drafts rollback';
  EXCEPTION WHEN SQLSTATE 'ZT432' THEN
    NULL;
  END;

  failed := array_remove(failed, NULL);
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'verify-ai-owner-drafts: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'verify-ai-owner-drafts: passed (% checks)', n;
END
$verify$;
