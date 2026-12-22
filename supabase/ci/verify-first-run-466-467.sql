-- Migrations 466 and 467: what the first run does to a workspace that already
-- has sending rules and a bot, and what a second run leaves alone. The replay
-- applied both before there was any row, so this file puts the state before
-- them back, adds two such workspaces and applies them again.
-- Rolled back. Run with psql as a superuser: \ir reads the migrations. A
-- failed check raises.
BEGIN;

ALTER TABLE public.accounts DROP COLUMN share_new_chats;
ALTER TABLE public.ai_configs ALTER COLUMN reply_on_all_numbers SET DEFAULT false;

DO $seed$
DECLARE
  u_a uuid := '00000000-0000-4000-8000-000000466101';  -- the default number is a phone
  u_b uuid := '00000000-0000-4000-8000-000000466102';  -- the default number is official
  a uuid; b uuid; w_def uuid; w_two uuid; w_off uuid;
BEGIN
  INSERT INTO auth.users (id, email) VALUES
    (u_a, 'fr466-a@example.invalid'), (u_b, 'fr466-b@example.invalid');
  SELECT id INTO a FROM accounts WHERE owner_user_id = u_a;
  SELECT id INTO b FROM accounts WHERE owner_user_id = u_b;
  IF a IS NULL OR b IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision the accounts';
  END IF;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_primary, status)
  VALUES (u_a, a, 'whapi', 'fr466-default', 't', true, 'connected') RETURNING id INTO w_def;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_primary, status)
  VALUES (u_a, a, 'openwa', 'fr466-second', 't', false, 'connected') RETURNING id INTO w_two;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, is_primary, status)
  VALUES (u_b, b, 'meta', 'fr466-official', 't', true, 'connected') RETURNING id INTO w_off;
  INSERT INTO whatsapp_routes (account_id, surface, config_id) VALUES
    (a, 'inbox', w_def), (a, 'api', w_def), (a, 'ai_reply', w_def), (a, 'broadcast', w_two),
    (b, 'broadcast', w_off);
  INSERT INTO ai_configs (account_id, provider, model, api_key) VALUES (a, 'openai', 'gpt-x', 'enc');
END
$seed$;

\ir ../migrations/466_share_new_chats.sql
\ir ../migrations/467_ai_reply_every_number.sql

-- What is in place: "sharing/its rules/the bot on every number" of each.
CREATE FUNCTION pg_temp.fr466_now() RETURNS text LANGUAGE sql AS $fn$
  SELECT string_agg(concat_ws('/', c.share_new_chats,
           (SELECT string_agg(r.surface || '=' || w.phone_number_id, ',' ORDER BY r.surface)
              FROM whatsapp_routes r JOIN whatsapp_config w ON w.id = r.config_id
             WHERE r.account_id = c.id),
           (SELECT i.reply_on_all_numbers FROM ai_configs i WHERE i.account_id = c.id)),
         ' ' ORDER BY c.owner_user_id)
  FROM accounts c
  WHERE c.owner_user_id IN ('00000000-0000-4000-8000-000000466101', '00000000-0000-4000-8000-000000466102')
$fn$;

-- Sharing is on, the rules that named the default phone are gone, the AI's,
-- another number's and an official default's stay, the bot answers everywhere.
DO $first$
BEGIN
  IF pg_temp.fr466_now() IS DISTINCT FROM
     't/ai_reply=fr466-default,broadcast=fr466-second/t t/broadcast=fr466-official' THEN
    RAISE EXCEPTION 'verify-first-run-466-467: after the first run: %', pg_temp.fr466_now();
  END IF;
END
$first$;

-- An admin goes back to one number for each, and names it in a rule.
UPDATE accounts SET share_new_chats = false
 WHERE owner_user_id = '00000000-0000-4000-8000-000000466101';
UPDATE ai_configs SET reply_on_all_numbers = false
 WHERE account_id = (SELECT id FROM accounts WHERE owner_user_id = '00000000-0000-4000-8000-000000466101');
INSERT INTO whatsapp_routes (account_id, surface, config_id)
SELECT w.account_id, 'inbox', w.id FROM whatsapp_config w WHERE w.phone_number_id = 'fr466-default';

\ir ../migrations/466_share_new_chats.sql
\ir ../migrations/467_ai_reply_every_number.sql

DO $second$
BEGIN
  IF pg_temp.fr466_now() IS DISTINCT FROM
     'f/ai_reply=fr466-default,broadcast=fr466-second,inbox=fr466-default/f t/broadcast=fr466-official' THEN
    RAISE EXCEPTION 'verify-first-run-466-467: a second run undid an admin''s choice: %', pg_temp.fr466_now();
  END IF;
  RAISE NOTICE 'verify-first-run-466-467: 2 checks passed';
END
$second$;

ROLLBACK;
