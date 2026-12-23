-- Migrations 471 and 475: the messages customers wrote while a number was down.
-- Its first run writes a row for every number that is down now or came back
-- within a week, and for no other, and says whose phone it was only of one that
-- is still down; a second run adds none. From then on the
-- trigger opens and closes a row whoever writes the status, keeps whose phone
-- it was, and never stops the status itself from being saved. One number is
-- handed out at a time, the company's first, only while it is linked and due.
-- What the CRM already holds is answered per number; for a company number it
-- includes what customers wrote on any other (475). A message that came late
-- waits, and is timed, from when it came; it starts no wait where somebody has
-- written since, gets no holding reply, and its person's draft comes half an
-- hour later. In Recruitment it is overdue no sooner than any other, and opens
-- a chat without a message of ours. Server only. Rolled back.
-- Run with psql as a superuser: \ir reads the migration. A failed check raises.
BEGIN;

CREATE FUNCTION pg_temp.mm_number(p_name text, p_cols jsonb) RETURNS uuid LANGUAGE sql AS $fn$
  INSERT INTO whatsapp_config
    (user_id, account_id, phone_number_id, access_token, provider, status, waba_id, connected_at,
     created_at, status_changed_at, is_personal, automation_only, access_restricted, is_primary)
  SELECT p.user_id, p.account_id, 'mm471-' || p_name, 't', coalesce(p_cols ->> 'provider', 'openwa'),
         coalesce(p_cols ->> 'status', 'connected'), p_cols ->> 'phone',
         (p_cols ->> 'linked')::timestamptz, coalesce((p_cols ->> 'made')::timestamptz, now() - interval '90 days'),
         (p_cols ->> 'since')::timestamptz, coalesce((p_cols ->> 'personal')::boolean, false),
         coalesce((p_cols ->> 'auto')::boolean, false), coalesce((p_cols ->> 'auto')::boolean, false), false
    FROM profiles p WHERE p.user_id = '00000000-0000-4000-8000-000000471001'
  RETURNING id
$fn$;
CREATE FUNCTION pg_temp.mm_days(p numeric) RETURNS timestamptz LANGUAGE sql AS $fn$
  SELECT now() - p * interval '1 day'
$fn$;
CREATE FUNCTION pg_temp.mm_is(p_name text, p_got text, p_want text) RETURNS void LANGUAGE plpgsql AS $fn$
BEGIN
  IF p_got IS DISTINCT FROM p_want THEN
    RAISE EXCEPTION 'verify-missed-messages: %: % instead of %', p_name, coalesce(p_got, 'NULL'), coalesce(p_want, 'NULL');
  END IF;
END
$fn$;

INSERT INTO auth.users (id, email) VALUES
  ('00000000-0000-4000-8000-000000471001', 'mm471-own@example.invalid');
UPDATE profiles SET may_connect_personal_whatsapp = true
 WHERE user_id = '00000000-0000-4000-8000-000000471001';

-- The numbers as they were before 471. 464's trigger writes "now" on an insert.
DELETE FROM whatsapp_outages;
ALTER TABLE whatsapp_config DISABLE TRIGGER whatsapp_config_status_since;
DO $seed$
DECLARE
  d1 text := pg_temp.mm_days(1); d2 text := pg_temp.mm_days(2); d3 text := pg_temp.mm_days(3);
  d4 text := pg_temp.mm_days(4); d30 text := pg_temp.mm_days(30);
BEGIN
  PERFORM pg_temp.mm_number(x.name, x.cols) FROM (VALUES
    ('steady',   jsonb_build_object('provider', 'whapi', 'phone', '+971 50 047 1001', 'linked', d30, 'since', d30)),
    ('back',     jsonb_build_object('provider', 'whapi', 'phone', '+971 50 047 1002', 'linked', d2, 'since', d2)),
    ('back-owa', jsonb_build_object('phone', '971500471003', 'linked', d2, 'since', d2)),
    ('down',     jsonb_build_object('phone', '971500471004', 'linked', d30, 'since', d3, 'status', 'disconnected')),
    ('new',      jsonb_build_object('provider', 'whapi', 'phone', '971500471005', 'linked', d1, 'since', d1, 'made', d4)),
    -- Not saved since 464: linked since stands in.
    ('unsaved',  jsonb_build_object('provider', 'whapi', 'phone', '971500471006', 'linked', d1)),
    -- None of these: official, the one for automatic messages, never linked.
    ('meta',     jsonb_build_object('provider', 'meta', 'phone', '1234', 'linked', d1, 'since', d1)),
    ('auto',     jsonb_build_object('phone', '971500471008', 'linked', d1, 'since', d1, 'auto', true)),
    ('unlinked', jsonb_build_object('since', d1, 'status', 'disconnected'))) x(name, cols);
END
$seed$;
ALTER TABLE whatsapp_config ENABLE TRIGGER whatsapp_config_status_since;

\ir ../migrations/471_missed_messages.sql

CREATE FUNCTION pg_temp.mm_rows() RETURNS text LANGUAGE sql AS $fn$
  SELECT string_agg(concat_ws('/', substr(w.phone_number_id, 7), coalesce(o.phone, '-'),
           -- In days: down, back, read from; and due.
           round(extract(epoch FROM now() - o.down_at) / 86400, 2),
           coalesce(round(extract(epoch FROM now() - o.up_at) / 86400, 2)::text, '-'),
           round(extract(epoch FROM now() - o.read_from) / 86400, 2),
           CASE WHEN o.next_pass_at <= now() THEN 'due' ELSE '-' END), ' ' ORDER BY w.phone_number_id)
    FROM whatsapp_outages o JOIN whatsapp_config w ON w.id = o.config_id
   WHERE w.phone_number_id LIKE 'mm471-%'
$fn$;
SELECT pg_temp.mm_is('the first run', pg_temp.mm_rows(),
  'back/-/2.00/2.00/9.00/due back-owa/-/2.00/2.00/9.00/due down/971500471004/3.00/-/3.25/- '
  || 'new/-/1.00/1.00/4.00/due unsaved/-/1.00/1.00/8.00/due');

UPDATE whatsapp_outages SET finished_at = now(), outcome = 'done';
\ir ../migrations/471_missed_messages.sql
\ir ../migrations/475_missed_on_another_number.sql
SELECT pg_temp.mm_is('a second run', (SELECT count(*)::text FROM whatsapp_outages WHERE finished_at IS NULL), '0');

DO $verify$
DECLARE
  own   uuid := '00000000-0000-4000-8000-000000471001';
  a     uuid := (SELECT account_id FROM profiles WHERE user_id = '00000000-0000-4000-8000-000000471001');
  w     uuid := (SELECT id FROM whatsapp_config WHERE phone_number_id = 'mm471-steady');
  w2    uuid := (SELECT id FROM whatsapp_config WHERE phone_number_id = 'mm471-back');
  mine  uuid := pg_temp.mm_number('mine', jsonb_build_object('phone', '971500471009', 'linked', now(), 'personal', true));
  t10   timestamptz := ((now() AT TIME ZONE 'Asia/Dubai')::date + time '10:00') AT TIME ZONE 'Asia/Dubai';
  o     whatsapp_outages;
  id1   uuid; id2 uuid; g uuid; sg uuid; c uuid; m uuid; pc uuid; far uuid;
  k     jsonb; r text;
  ct    uuid[]; cv uuid[] := '{}';
BEGIN
  -- ---------- the trigger ----------
  UPDATE whatsapp_config SET status = 'disconnected' WHERE id = w;
  SELECT * INTO o FROM whatsapp_outages WHERE config_id = w;
  id1 := o.id;
  PERFORM pg_temp.mm_is('down', concat_ws('/', o.phone, o.down_at = now(), now() - o.read_from, o.up_at, o.next_pass_at),
    '971500471001/t/06:00:00');
  UPDATE whatsapp_config SET label = 'mm471' WHERE id = w;
  PERFORM pg_temp.mm_is('claimed while down', (SELECT count(*)::text FROM whatsapp_outage_claim()), '0');

  UPDATE whatsapp_config SET status = 'connected' WHERE id = w;
  SELECT * INTO o FROM whatsapp_outages WHERE config_id = w;
  PERFORM pg_temp.mm_is('back', concat_ws('/', o.id = id1, o.up_at = now(), o.next_pass_at - now()), 't/t/00:01:00');
  PERFORM pg_temp.mm_is('claimed within the minute', (SELECT count(*)::text FROM whatsapp_outage_claim()), '0');

  -- Down again before all is in: the same row begins anew, from the old time.
  UPDATE whatsapp_outages SET passes = 2, messages = 4, group_messages = 1, without_file = 1, resume = '{"to": 1}', lease_until = now(),
         read_from = pg_temp.mm_days(40) WHERE id = id1;
  UPDATE whatsapp_config SET status = 'disconnected' WHERE id = w;
  SELECT * INTO o FROM whatsapp_outages WHERE config_id = w;
  PERFORM pg_temp.mm_is('down again', concat_ws('/', o.id = id1, o.passes, o.messages, o.group_messages, o.without_file, o.phone,
    o.read_from = pg_temp.mm_days(40), num_nulls(o.up_at, o.next_pass_at, o.lease_until, o.resume)), 't/0/4/1/1/971500471001/t/4');
  UPDATE whatsapp_config SET status = 'connected' WHERE id = w;
  PERFORM pg_temp.mm_is('no more than 30 days', (SELECT (now() - read_from)::text FROM whatsapp_outages WHERE id = id1), '30 days');
  -- What was told is not told again; another phone counts from its own time.
  UPDATE whatsapp_outages SET told_at = now() WHERE id = id1;
  UPDATE whatsapp_config SET waba_id = '971500471099' WHERE id = w;
  UPDATE whatsapp_config SET status = 'disconnected' WHERE id = w;
  SELECT * INTO o FROM whatsapp_outages WHERE config_id = w;
  PERFORM pg_temp.mm_is('another phone', concat_ws('/', o.id = id1, o.phone, now() - o.read_from, o.messages, o.group_messages, o.without_file, o.told_at IS NULL),
    't/971500471099/06:00:00/0/0/0/t');
  -- Not known whose it was: that stays so.
  UPDATE whatsapp_outages SET phone = NULL, read_from = pg_temp.mm_days(9) WHERE id = id1;
  UPDATE whatsapp_config SET status = 'connected' WHERE id = w;
  UPDATE whatsapp_config SET status = 'disconnected' WHERE id = w;
  PERFORM pg_temp.mm_is('phone not known', (SELECT concat_ws('/', coalesce(phone, '-'), read_from = pg_temp.mm_days(9))
    FROM whatsapp_outages WHERE id = id1), '-/t');
  UPDATE whatsapp_config SET status = 'connected' WHERE id = w;

  -- Never: official, the one for automatic messages, linked for the first time.
  UPDATE whatsapp_config SET status = CASE status WHEN 'connected' THEN 'disconnected' ELSE 'connected' END
   WHERE phone_number_id IN ('mm471-meta', 'mm471-auto', 'mm471-unlinked');
  PERFORM pg_temp.mm_is('numbers that miss nothing', (SELECT count(*)::text FROM whatsapp_outages o2
    JOIN whatsapp_config c2 ON c2.id = o2.config_id WHERE c2.phone_number_id IN ('mm471-meta', 'mm471-auto', 'mm471-unlinked')), '0');

  -- The note fails: the status is saved all the same.
  ALTER TABLE whatsapp_outages RENAME TO whatsapp_outages_away;
  UPDATE whatsapp_config SET status = 'disconnected' WHERE id = w2;
  ALTER TABLE whatsapp_outages_away RENAME TO whatsapp_outages;
  PERFORM pg_temp.mm_is('the status without the note', (SELECT status FROM whatsapp_config WHERE id = w2), 'disconnected');

  -- ---------- one number at a time ----------
  UPDATE whatsapp_config SET status = 'disconnected' WHERE id = mine;
  UPDATE whatsapp_config SET status = 'connected' WHERE id = mine;
  UPDATE whatsapp_outages SET next_pass_at = now() - interval '9 minutes' WHERE config_id = mine;
  UPDATE whatsapp_outages SET next_pass_at = now() WHERE config_id = w;
  SELECT * INTO o FROM whatsapp_outage_claim(200);
  PERFORM pg_temp.mm_is('the company''s first', concat_ws('/', o.config_id = w, o.lease_until - now()), 't/00:03:20');
  SELECT * INTO o FROM whatsapp_outage_claim();
  PERFORM pg_temp.mm_is('then the personal one', concat_ws('/', o.config_id = mine, o.lease_until - now()), 't/00:02:30');
  PERFORM pg_temp.mm_is('both taken', (SELECT count(*)::text FROM whatsapp_outage_claim()), '0');
  UPDATE whatsapp_outages SET lease_until = now() - interval '1 second' WHERE config_id = mine;
  SELECT * INTO o FROM whatsapp_outage_claim();
  PERFORM pg_temp.mm_is('taken over from a stopped run', (o.config_id = mine)::text, 'true');
  -- A company's number with a long backlog is due again after each run.
  UPDATE whatsapp_outages SET lease_until = NULL, next_pass_at = CASE WHEN config_id = mine THEN now() - interval '11 minutes' ELSE now() END
   WHERE config_id IN (w, mine);
  SELECT * INTO o FROM whatsapp_outage_claim();
  PERFORM pg_temp.mm_is('a personal one that waited long', (o.config_id = mine)::text, 'true');
  -- The row says due, the number is down: a trigger that failed.
  UPDATE whatsapp_outages SET lease_until = NULL WHERE config_id = w;
  ALTER TABLE whatsapp_config DISABLE TRIGGER whatsapp_outage_note;
  UPDATE whatsapp_config SET status = 'disconnected' WHERE id = w;
  PERFORM pg_temp.mm_is('claimed though not linked', (SELECT count(*)::text FROM whatsapp_outage_claim()), '0');
  UPDATE whatsapp_config SET status = 'connected' WHERE id = w;
  ALTER TABLE whatsapp_config ENABLE TRIGGER whatsapp_outage_note;
  UPDATE whatsapp_outages SET finished_at = pg_temp.mm_days(91), outcome = 'done' WHERE config_id = mine;
  PERFORM whatsapp_outage_claim();
  PERFORM pg_temp.mm_is('kept for 90 days', (SELECT count(*)::text FROM whatsapp_outages WHERE config_id = mine), '0');

  -- ---------- what the CRM holds ----------
  INSERT INTO contacts (account_id, user_id, phone, name)
  SELECT a, own, '97150047110' || x, 'mm471 ' || x FROM generate_series(1, 7) x;
  SELECT array_agg(id ORDER BY phone) INTO ct FROM contacts WHERE account_id = a;
  FOR i IN 1..7 LOOP
    INSERT INTO conversations (account_id, user_id, contact_id, channel_id) VALUES (a, own, ct[i], w) RETURNING id INTO c;
    cv := cv || c;
  END LOOP;
  UPDATE whatsapp_outages SET down_at = pg_temp.mm_days(4), read_from = pg_temp.mm_days(4) WHERE id = id1;
  INSERT INTO messages (conversation_id, sender_type, content_text, status, channel_id, message_id, created_at) VALUES
    (cv[1], 'customer', 'mm471', 'delivered', w,  'in-time', pg_temp.mm_days(3)),
    (cv[1], 'agent',    'mm471', 'sent',      w,  'ours',    pg_temp.mm_days(2)),
    (cv[1], 'agent',    'mm471', 'failed',    w,  NULL,      pg_temp.mm_days(2)),
    -- On another number, and on one that is deleted since.
    (cv[1], 'customer', 'mm471', 'delivered', w2,   'other-number',  pg_temp.mm_days(3)),
    (cv[1], 'customer', 'mm471', 'delivered', NULL, 'number-gone',   pg_temp.mm_days(3)),
    (cv[1], 'customer', 'mm471', 'delivered', w2,   'other-before',  pg_temp.mm_days(5)),
    -- Ours on the other number: as a customer's it may still be missing here.
    (cv[1], 'agent',    'mm471', 'sent',      w2,   'other-ours',    pg_temp.mm_days(3)),
    (cv[1], 'bot',      'mm471', 'sent',      w2,   'other-bot',     pg_temp.mm_days(3)),
    (cv[1], 'customer', 'mm471', 'delivered', w,  'before-1',  pg_temp.mm_days(5)),
    (cv[2], 'customer', 'mm471', 'delivered', w,  'before-2a', pg_temp.mm_days(7)),
    (cv[2], 'agent',    'mm471', 'sent',      w,  'before-2b', pg_temp.mm_days(6)),
    (cv[3], 'customer', 'mm471', 'delivered', w,  'too-old',   pg_temp.mm_days(40));
  -- On somebody's own number, and in another workspace.
  INSERT INTO conversations (account_id, user_id, contact_id, personal_owner_id, channel_id) VALUES (a, own, ct[1], own, mine) RETURNING id INTO pc;
  INSERT INTO accounts (name, owner_user_id) VALUES ('mm471 far', own) RETURNING id INTO far;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (far, own, '971500471101', 'mm471 far') RETURNING id INTO c;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (far, own, c) RETURNING id INTO c;
  INSERT INTO messages (conversation_id, sender_type, content_text, status, channel_id, message_id, created_at) VALUES
    (pc, 'customer', 'mm471', 'delivered', mine, 'personal',      pg_temp.mm_days(3)),
    (pc, 'agent',    'mm471', 'sent',      mine, 'personal-ours', pg_temp.mm_days(3)),
    (c,  'customer', 'mm471', 'delivered', NULL, 'far-away',      pg_temp.mm_days(3));
  INSERT INTO whatsapp_groups (account_id, channel_id, wa_group_id, name) VALUES (a, w, '120363471000001@g.us', 'mm471') RETURNING id INTO g;
  INSERT INTO whatsapp_groups (account_id, channel_id, wa_group_id, name) VALUES (a, w2, '120363471000002@g.us', 'mm471');
  INSERT INTO whatsapp_group_messages (account_id, group_id, wa_message_id, direction, type, created_at) VALUES
    (a, g, 'g-in-time', 'in', 'text', pg_temp.mm_days(3)), (a, g, 'g-old', 'in', 'text', pg_temp.mm_days(5));
  ALTER TABLE submission_groups DISABLE TRIGGER submission_groups_guard;
  INSERT INTO submission_groups (account_id, submission_ref, contact_id, channel_id, subject, wa_group_id)
  VALUES (a, 'MM471', ct[1], w, 'mm471', '120363471000003@g.us') RETURNING id INTO sg;
  ALTER TABLE submission_groups ENABLE TRIGGER submission_groups_guard;
  INSERT INTO submission_group_messages (account_id, group_id, direction, sender_wa_id, sender_kind, type, body, wa_message_id, wa_timestamp)
  VALUES (a, sg, 'in', '971500471101', 'customer', 'text', 'mm471', 'sg-in-time', pg_temp.mm_days(2));
  INSERT INTO privacy_requests (account_id, kind, at) VALUES (a, 'erase', pg_temp.mm_days(5)), (a, 'export', pg_temp.mm_days(1));
  k := whatsapp_outage_known(id1);
  PERFORM pg_temp.mm_is('known messages', (SELECT string_agg(x, ' ' ORDER BY x) FROM jsonb_array_elements_text(k -> 'messages') x),
    'in-time number-gone other-number ours personal');
  INSERT INTO whatsapp_outages (account_id, config_id, phone, down_at, read_from)
  VALUES (a, mine, '971500471009', pg_temp.mm_days(4), pg_temp.mm_days(4)) RETURNING id INTO id2;
  PERFORM pg_temp.mm_is('known on a personal number', (SELECT string_agg(x, ' ' ORDER BY x)
    FROM jsonb_array_elements_text(whatsapp_outage_known(id2) -> 'messages') x), 'personal personal-ours');
  DELETE FROM whatsapp_outages WHERE id = id2;
  PERFORM pg_temp.mm_is('known in groups', (SELECT string_agg(x, ' ' ORDER BY x) FROM jsonb_array_elements_text(k -> 'group_messages') x), 'g-in-time sg-in-time');
  PERFORM pg_temp.mm_is('its groups', (SELECT string_agg(x, ' ' ORDER BY x) FROM jsonb_array_elements_text(k -> 'groups') x), '120363471000001@g.us 120363471000003@g.us');
  PERFORM pg_temp.mm_is('nobody erased since', k ->> 'erased_at', NULL);
  -- The last one of each chat, newest first.
  PERFORM pg_temp.mm_is('from before', (k -> 'before')::text, '["before-1", "before-2b"]');
  UPDATE whatsapp_outages SET phone = '971500471099' WHERE id = id1;
  INSERT INTO privacy_requests (account_id, kind, at) VALUES (a, 'erase', pg_temp.mm_days(1));
  k := whatsapp_outage_known(id1);
  PERFORM pg_temp.mm_is('somebody erased', ((k ->> 'erased_at')::timestamptz = pg_temp.mm_days(1))::text, 'true');
  PERFORM pg_temp.mm_is('the phone is known', k ->> 'before', NULL);

  -- ---------- waits ----------
  DELETE FROM messages WHERE conversation_id = ANY (cv || pc || c);
  UPDATE conversations SET customer_waiting_since = NULL WHERE id = ANY (cv || pc || c);
  -- Written since: 1 nothing, 2 an answer, 3 one that failed, 4 a holding reply; 5 is live.
  INSERT INTO messages (conversation_id, sender_type, content_text, status, created_at) VALUES
    (cv[2], 'agent', 'mm471', 'sent',   pg_temp.mm_days(1)),
    (cv[3], 'agent', 'mm471', 'failed', pg_temp.mm_days(1));
  INSERT INTO messages (conversation_id, sender_type, content_text, status, created_at)
  VALUES (cv[4], 'bot', 'mm471', 'sent', pg_temp.mm_days(1)) RETURNING id INTO m;
  INSERT INTO morning_brief_holding (account_id, conversation_id, contact_id, waiting_since, status, local_date, message_id)
  VALUES (a, cv[4], ct[4], pg_temp.mm_days(1), 'sent', current_date - 1, m);
  INSERT INTO messages (conversation_id, sender_type, content_text, status, created_at, received_late_at)
  SELECT cv[i], 'customer', 'mm471', 'delivered', pg_temp.mm_days(3), CASE WHEN i < 5 THEN now() - interval '2 hours' END
    FROM generate_series(1, 5) i;
  SELECT string_agg(coalesce((now() - customer_waiting_since)::text, '-'), ' ' ORDER BY array_position(cv, id)) INTO r
    FROM conversations WHERE id = ANY (cv[1:5]);
  PERFORM pg_temp.mm_is('waiting since', r, '02:00:00 - 02:00:00 02:00:00 3 days');
  -- An answer that fails gives the wait back, from when it came.
  INSERT INTO messages (conversation_id, sender_type, content_text, status, created_at)
  VALUES (cv[1], 'agent', 'mm471', 'sent', now()) RETURNING id INTO m;
  PERFORM pg_temp.mm_is('answered', (SELECT customer_waiting_since::text FROM conversations WHERE id = cv[1]), NULL);
  UPDATE messages SET status = 'failed' WHERE id = m;
  PERFORM pg_temp.mm_is('the answer failed', (SELECT (now() - customer_waiting_since)::text FROM conversations WHERE id = cv[1]), '02:00:00');

  -- ---------- no holding reply ----------
  UPDATE conversations SET customer_waiting_since = NULL WHERE customer_waiting_since IS NOT NULL;
  UPDATE morning_brief_settings SET enabled = false;
  UPDATE morning_brief_agent_settings SET holding_reply = false;
  INSERT INTO morning_brief_settings (account_id, enabled) VALUES (a, true) ON CONFLICT (account_id) DO UPDATE SET enabled = true;
  INSERT INTO morning_brief_agent_settings (account_id, holding_reply, holding_text) VALUES (a, true, 'mm471 hold')
  ON CONFLICT (account_id) DO UPDATE SET holding_reply = true, holding_text = 'mm471 hold';
  INSERT INTO messages (conversation_id, sender_type, content_text, status, created_at, received_late_at)
  VALUES (cv[6], 'customer', 'mm471', 'delivered', t10 - interval '9 hours', t10 - interval '2 hours') RETURNING id INTO m;
  k := morning_brief_holding_claim(t10);
  PERFORM pg_temp.mm_is('a holding reply to a late one', k ->> 'conversation_id', NULL);
  UPDATE messages SET received_late_at = NULL WHERE id = m;
  k := morning_brief_holding_claim(t10);
  PERFORM pg_temp.mm_is('control: to a live one', k ->> 'conversation_id', cv[6]::text);

  -- ---------- drafts ----------
  -- For the chat's person half an hour after it came, not at once.
  DELETE FROM messages WHERE conversation_id = ANY (cv);
  UPDATE conversations SET assigned_agent_id = own WHERE id = cv[6];
  INSERT INTO messages (conversation_id, sender_type, content_text, status, created_at, received_late_at)
  VALUES (cv[6], 'customer', 'mm471', 'delivered', pg_temp.mm_days(3), now() - interval '20 minutes') RETURNING id INTO m;
  SELECT string_agg(concat_ws(' ', x.after, d.last_customer_message_id = m, now() - d.waiting_since), '/' ORDER BY x.after) INTO r
    FROM (VALUES (9), (10)) x(after)
    LEFT JOIN LATERAL ai_owner_draft_candidates(a, now() + x.after * interval '1 minute', 30, 100) d ON d.conversation_id = cv[6];
  PERFORM pg_temp.mm_is('a draft for its person', r, '9/10 t 00:20:00');
  -- The brief's own draft was written before it came: it is not sent.
  INSERT INTO morning_brief_agent_settings (account_id, reply_approve) VALUES (a, true) ON CONFLICT (account_id) DO UPDATE SET reply_approve = true;
  INSERT INTO staff_alert_sends (account_id, automation, rule_name, user_id, local_date, status)
  VALUES (a, 'morning_brief', 'mm471', own, (now() AT TIME ZONE private.staff_alert_tz(a))::date, 'sent');
  INSERT INTO morning_brief_drafts (account_id, user_id, local_date, n, conversation_id, contact_id, text, made_at)
  VALUES (a, own, (now() AT TIME ZONE private.staff_alert_tz(a))::date, 1, cv[6], ct[6], 'mm471', now() - interval '1 hour');
  k := morning_brief_draft_claim(a, own, NULL, now());
  PERFORM pg_temp.mm_is('the brief''s draft', k #>> '{drafts,0,reason}', 'customer_wrote_again');
  UPDATE messages SET received_late_at = NULL WHERE id = m;
  UPDATE morning_brief_drafts SET status = 'ready', reason = NULL, decided_at = NULL WHERE conversation_id = cv[6];
  k := morning_brief_draft_claim(a, own, NULL, now());
  PERFORM pg_temp.mm_is('control: it knew of that one', k #>> '{drafts,0,status}', 'sending');

  -- ---------- Recruitment ----------
  -- Two candidates' first messages, 3 days old, on an HR line: the first came
  -- an hour ago, the second live. A reply is overdue after 4 hours.
  DELETE FROM messages WHERE conversation_id = ANY (cv);
  INSERT INTO hr_line_settings (account_id, auto_open_recruiter) VALUES (a, true) ON CONFLICT (account_id) DO UPDATE SET auto_open_recruiter = true;
  INSERT INTO hr_lines (account_id, channel_id) VALUES (a, w) ON CONFLICT DO NOTHING;
  INSERT INTO hr_automsg_triggers (account_id, trigger, enabled) VALUES (a, 'cv_received', true) ON CONFLICT (account_id, trigger) DO UPDATE SET enabled = true;
  INSERT INTO messages (conversation_id, sender_type, content_text, status, channel_id, created_at, received_late_at) VALUES
    (cv[1], 'customer', 'mm471', 'delivered', w, pg_temp.mm_days(3), now() - interval '1 hour'),
    (cv[2], 'customer', 'mm471', 'delivered', w, pg_temp.mm_days(3), NULL);
  r := hr_auto_open_recruiter(cv[1], w) || ' ' || hr_auto_open_recruiter(cv[2], w);
  PERFORM pg_temp.mm_is('both chats open', r, 'opened opened');
  PERFORM pg_temp.mm_is('"CV received" goes to', (SELECT string_agg(array_position(cv, conversation_id)::text, ' ') FROM hr_automsg_outbox WHERE conversation_id = ANY (cv)), '2');
  -- One a person opens sends it, whatever came late there.
  INSERT INTO hr_stage_history (conversation_id, account_id, event, to_stage, to_inbox, actor) VALUES (cv[1], a, 'open', 'cv_review', 'recruiter', own);
  PERFORM pg_temp.mm_is('opened by a person', (SELECT count(*)::text FROM hr_automsg_outbox WHERE conversation_id = cv[1]), '1');
  FOREACH m IN ARRAY cv[1:2] LOOP
    PERFORM pg_temp.mm_is('who wrote last', (SELECT concat_ws('/', reply_state, now() - last_inbound_at) FROM hr_conversations WHERE conversation_id = m), 'new/3 days');
  END LOOP;
  PERFORM hr_sweep(now());
  r := (SELECT string_agg(array_position(cv, conversation_id)::text, ' ') FROM hr_rule_fired WHERE rule_key = 'reply_overdue_recruiter' AND conversation_id = ANY (cv));
  PERFORM hr_sweep(now() + interval '3 hours 1 minute');
  r := concat_ws('/', r, (SELECT string_agg(array_position(cv, conversation_id)::text, ' ' ORDER BY fired_at) FROM hr_rule_fired WHERE rule_key = 'reply_overdue_recruiter' AND conversation_id = ANY (cv)));
  PERFORM pg_temp.mm_is('overdue now, and three hours later', r, '2/2 1');
  DELETE FROM hr_conversations WHERE conversation_id = ANY (cv);

  -- ---------- answer times ----------
  -- All written 3 days ago, came 2 hours ago. One was answered 90 minutes ago,
  -- after 30 minutes; one waits for 120. The third customer had an answer after
  -- 60 minutes before that, then wrote once more, on a number that worked, and
  -- got one after 50. What we wrote before theirs came is no answer to it.
  DELETE FROM messages WHERE conversation_id = ANY (cv);
  UPDATE conversations SET assigned_agent_id = own, last_message_at = pg_temp.mm_days(3) WHERE id IN (cv[6], cv[7]);
  INSERT INTO messages (conversation_id, sender_type, sender_id, content_text, status, channel_id, created_at, received_late_at) VALUES
    (cv[6], 'customer', NULL, 'mm471', 'delivered', w, pg_temp.mm_days(3), now() - interval '2 hours'),
    (cv[7], 'customer', NULL, 'mm471', 'delivered', w, pg_temp.mm_days(3), now() - interval '2 hours'),
    (cv[7], 'agent',    own,  'mm471', 'sent',      w, now() - interval '90 minutes', NULL),
    (cv[4], 'customer', NULL, 'mm471', 'delivered', w, pg_temp.mm_days(3), now() - interval '2 hours'),
    (cv[4], 'agent',    own,  'mm471', 'sent',      w, pg_temp.mm_days(1), NULL),
    (cv[5], 'customer', NULL, 'mm471', 'delivered', w, pg_temp.mm_days(5), NULL),
    (cv[5], 'agent',    own,  'mm471', 'sent',      w, pg_temp.mm_days(5) + interval '60 minutes', NULL),
    (cv[5], 'customer', NULL, 'mm471', 'delivered', w, pg_temp.mm_days(3), now() - interval '2 hours'),
    (cv[5], 'customer', NULL, 'mm471', 'delivered', w2, pg_temp.mm_days(1), NULL),
    (cv[5], 'agent',    own,  'mm471', 'sent',      w2, pg_temp.mm_days(1) + interval '50 minutes', NULL);
  PERFORM set_config('request.jwt.claim.sub', own::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', own, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  SELECT sum(samples) || ' in ' || round(sum(total_minutes)::numeric) INTO r
    FROM dashboard_response_time(pg_temp.mm_days(6), 'UTC', pg_temp.mm_days(6), pg_temp.mm_days(13)) WHERE samples > 0;
  k := team_activity_report(pg_temp.mm_days(6), now() + interval '1 minute', 'UTC', NULL);
  RESET ROLE;
  PERFORM pg_temp.mm_is('answer time on the home page', r, '3 in 140');
  PERFORM pg_temp.mm_is('team activity', concat_ws('/', k #>> '{senders,0,response_median_min}',
    k #>> '{senders,0,waiting_recent}', k #>> '{senders,0,waiting_oldest_min}'), '50.0/1/120');

  -- ---------- the server only ----------
  SELECT string_agg(concat_ws('/', x.role,
           has_table_privilege(x.role, 'public.whatsapp_outages', 'SELECT'),
           has_function_privilege(x.role, 'public.whatsapp_outage_claim(integer)', 'EXECUTE'),
           has_function_privilege(x.role, 'public.whatsapp_outage_known(uuid)', 'EXECUTE'),
           has_function_privilege(x.role, 'private.whatsapp_outage_note()', 'EXECUTE'),
           has_column_privilege(x.role, 'public.messages', 'received_late_at', 'SELECT')), ' ' ORDER BY x.role) INTO r
    FROM (VALUES ('authenticated'), ('service_role')) x(role);
  PERFORM pg_temp.mm_is('grants', r, 'authenticated/f/f/f/f/t service_role/t/t/t/f/t');
  PERFORM pg_temp.mm_is('anon', (SELECT concat_ws('/', has_table_privilege('anon', 'public.whatsapp_outages', 'SELECT'),
    has_function_privilege('anon', 'public.whatsapp_outage_claim(integer)', 'EXECUTE'))), 'f/f');
  RAISE NOTICE 'verify-missed-messages: every check passed';
END
$verify$;

ROLLBACK;
